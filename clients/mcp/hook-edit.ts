/**
 * What Claude Code's PostToolUse hook says of an edit, turned into the plain
 * data `clients/file-edited.ts` records (#6776). The payload's `tool_response`
 * is undocumented for `Edit`, so its patch is used only when it adds up
 * (captured from Claude Code 2.1.358); any other answer is "unknown".
 */
import { resolveAnalysisRoot } from "../analysis-root.js";
import { BoundedFifoMap } from "../bounded-cache.js";
import { MCP_TURN_STATE_OWNER_ID } from "../cache-manager.js";
import {
	type Diagnostic,
	unchecked,
	verdictUncheckedReason,
} from "../dispatch/types.js";
import { checkEdit } from "../edit-check.js";
import { HOOK_EDIT_ROUTE, publishEditVerdict } from "../edit-verdict.js";
import { createSubsystemLogger } from "../extension-log.js";
import {
	diffTouchesImports,
	type FileEdited,
	recordFileEdited,
} from "../file-edited.js";
import { detectFileKind } from "../file-kinds.js";
import { resolveLanguageRootForFile } from "../language-profile.js";
import { rangesOfLines } from "../line-alignment.js";
import type { PipelineResult } from "../pipeline.js";
import {
	admitFile,
	analyzeFile,
	type McpAnalyzeResult,
	refreshFileCaches,
	summarizeWarningTiers,
	toMcpDiagnostic,
	warmLspForFile,
} from "./analyze.js";
import { createMcpHost } from "./host-shim.js";
import type { HookEdit } from "./ipc.js";
import { getMcpSessionContext } from "./session.js";

/**
 * The lines of each recorded call: a plugin's copy of the hook reports the same
 * call again, beside the first.
 */
const recordedCalls = new BoundedFifoMap<
	string,
	{ lines: ReturnType<typeof recordFileEdited> }
>(256);
const dbg = createSubsystemLogger("mcp-hook-edit", "error");

const isLine = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The changed lines of one patch hunk, numbered as pi's own diff numbers them:
 * an added line by its place in the new file, a removed one by its place in the
 * old. Undefined when the hunk's counts and its lines disagree.
 */
function changedLines(hunk: unknown): number[] | undefined {
	const { oldStart, oldLines, newStart, newLines, lines } = (hunk ??
		{}) as Record<string, unknown>;
	if (!isLine(oldStart) || !isLine(newStart) || !Array.isArray(lines))
		return undefined;
	const changed: number[] = [];
	let before = oldStart;
	let after = newStart;
	for (const line of lines) {
		const sign = typeof line === "string" ? line[0] : undefined;
		if (sign === "+") changed.push(after++);
		else if (sign === "-") changed.push(before++);
		else if (sign === " ") {
			before += 1;
			after += 1;
		} else if (sign !== "\\") return undefined; // "\ No newline at end of file"
	}
	return before - oldStart === oldLines && after - newStart === newLines
		? changed
		: undefined;
}

/** The edit one hook event tells of. Its fields come from another process. */
export function readHookEdit({
	tool,
	patch,
}: HookEdit): Omit<FileEdited, "filePath"> {
	if (tool === "Write")
		return { kind: "write", source: "agent-write", lines: "whole" };
	const source =
		tool === "Edit" ? "agent-edit" : (`agent-tool:${tool}` as const);
	const hunks = Array.isArray(patch) ? patch.map(changedLines) : [];
	const lines = hunks.flatMap((hunk) => hunk ?? []);
	if (lines.length === 0 || hunks.includes(undefined))
		return { kind: "edit", source, lines: "unknown" };
	return {
		kind: "edit",
		source,
		lines: rangesOfLines(lines),
		importsChanged: diffTouchesImports(
			(patch as { lines: string[] }[]).flatMap((hunk) => hunk.lines).join("\n"),
		),
	};
}

/** What the agent hears of the edit; nothing only when a check found it clean. */
function toldOf({ output, told, verdict }: PipelineResult): string {
	if (told?.allClear) return "";
	// The pipeline says once that a check is not done (#5258), and the hook's
	// agent has no status line that still says so beside a later reply.
	const reason =
		!told?.uncheckedSaid && verdict && verdictUncheckedReason(verdict);
	const unsaid = reason
		? `\u26a0 not checked: ${reason} (no findings is not a clean result)`
		: "";
	return [output.trim(), unsaid].filter(Boolean).join("\n\n");
}

/**
 * Check a file the after-edit hook sent as pi checks its own edits (#6776):
 * the edit is recorded first, so checks that throw do not lose it, and the
 * verdict is held for `pilens_turn_end`. Nothing here writes to the file.
 * Every caller is a hook, so a call without `edit` (a hook older than the
 * field) is an edit of unknown lines. A file this project does not analyse is
 * answered as a question; asking is no edit, as for `pilens_analyze`.
 */
export async function analyzeForSession(
	file: string,
	workspaceCwd: string,
	edit: HookEdit = { tool: "unknown" },
): Promise<McpAnalyzeResult> {
	const { runtime, cacheManager, clients } = await getMcpSessionContext();
	const {
		cwd,
		absPath: filePath,
		ignored,
	} = await admitFile(file, workspaceCwd);
	const analysisRootMode = resolveAnalysisRoot(filePath, cwd);
	if (ignored || analysisRootMode === "none")
		return analyzeFile(file, workspaceCwd, { refreshCaches: true });

	const start = Date.now();
	const session = runtime.captureSessionGeneration();
	const write = {
		writeIndex: runtime.nextWriteIndex(),
		writeOrderTurn: runtime.writeOrderTurn,
	};
	const where = { runtime, analysisRootMode, turnStateCwd: cwd };
	const { getFlag } = createMcpHost(undefined, cwd);
	const landed = { filePath, ...readHookEdit(edit) };
	const known = edit.id ? recordedCalls.get(edit.id) : undefined;
	const lines = known
		? known.lines
		: recordFileEdited(landed, {
				...where,
				cacheManager,
				session,
				turnOwner: { kind: "mcp", id: MCP_TURN_STATE_OWNER_ID },
				sessionId: undefined,
				getFlag: () => undefined,
				dbg,
			});
	if (edit.id) recordedCalls.set(edit.id, { lines });

	await warmLspForFile(filePath, createMcpHost(undefined, cwd));

	// Beside the check, never after it: a first edit builds the whole project's
	// graph, and the reply has 30 s for both (#6776).
	const caches = refreshFileCaches(cwd, filePath, analysisRootMode);
	const checks = checkEdit(
		{
			filePath,
			toolName: edit.tool,
			// The host's agent wrote the bytes, and pi-lens rewrites none of them.
			bytesAuthored: false,
			// Claude Code has no moment between two edits to hear an answer.
			canDeliverLater: false,
			modifiedRanges: lines,
			getFlag,
			dbg,
			checkDependents: HOOK_EDIT_ROUTE.handOnCascade,
		},
		{
			...where,
			...write,
			dispatchCwd: resolveLanguageRootForFile(filePath, cwd),
			session,
			markScopeId: session.scopeId,
			sessionId: undefined,
			clients,
		},
	);
	const result = await checks.run;
	publishEditVerdict({
		...where,
		...write,
		route: HOOK_EDIT_ROUTE,
		cascadeWrite: checks.write(),
		cacheManager,
		filePath,
		result,
		writeSession: session,
		authored: true,
		getFlag,
		sessionId: undefined,
	});
	// With a blocker too: no later step of this host brings the edit in.
	await caches;

	const { diagnostics = [], fixedCount = 0 } = result;
	const isBlocker = ({ semantic }: Diagnostic) => semantic === "blocking";
	return {
		filePath,
		cwd,
		fileKind: detectFileKind(filePath),
		durationMs: Date.now() - start,
		hasBlockers: result.hasBlockers,
		verdict: result.verdict ?? unchecked("no check ran"),
		told: toldOf(result),
		// For a hook older than `told`.
		counts: {
			diagnostics: diagnostics.length,
			blockers: diagnostics.filter(isBlocker).length,
			...summarizeWarningTiers(diagnostics.filter((d) => !isBlocker(d))),
			fixed: fixedCount,
		},
		diagnostics: diagnostics.map(toMcpDiagnostic),
	};
}
