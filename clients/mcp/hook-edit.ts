/**
 * What Claude Code's PostToolUse hook says of an edit, turned into the plain
 * data `clients/file-edited.ts` records (#6776). The payload's `tool_response`
 * is undocumented for `Edit`, so its patch is used only when it adds up
 * (captured from Claude Code 2.1.358); any other answer is "unknown".
 */
import { BoundedSet } from "../bounded-cache.js";
import { MCP_TURN_STATE_OWNER_ID } from "../cache-manager.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { createSubsystemLogger } from "../extension-log.js";
import {
	diffTouchesImports,
	type FileEdited,
	recordFileEdited,
} from "../file-edited.js";
import { rangesOfLines } from "../line-alignment.js";
import {
	type AnalyzeFileOptions,
	analyzeFile,
	type McpAnalyzeResult,
} from "./analyze.js";
import type { HookEdit } from "./ipc.js";
import { addWholeFilesToWorklist, getMcpSessionContext } from "./session.js";

/** A plugin's copy of the hook reports the same call again, beside the first. */
const recordedCalls = new BoundedSet<string>(256);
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

/**
 * Analyse a file for the resident session. With `edit` the file was just
 * edited, and that is recorded before the analysis. Without it the call is a
 * question (`pilens_analyze`, or a hook older than the field): the file joins
 * the next turn end's worklist, and the change log gets no row.
 */
export async function analyzeForSession(
	file: string,
	cwd: string,
	options: AnalyzeFileOptions,
	edit?: HookEdit,
): Promise<McpAnalyzeResult> {
	if (!edit) {
		const result = await analyzeFile(file, cwd, options);
		try {
			if (!result.ignored)
				addWholeFilesToWorklist(result.cwd, [result.filePath]);
		} catch (err) {
			// The analysis is done, and it is the answer.
			recordDegradationOnce({
				kind: "mcp-worklist-write-failed",
				subject: result.cwd,
				reason: `an analysed file did not join the next turn end's worklist: ${err}`,
			});
		}
		return result;
	}
	const { runtime, cacheManager } = await getMcpSessionContext();
	return analyzeFile(file, cwd, {
		...options,
		beforeAnalysis: ({ filePath, cwd: turnStateCwd, analysisRootMode }) => {
			if (edit.id) {
				if (recordedCalls.has(edit.id)) return;
				recordedCalls.add(edit.id);
			}
			recordFileEdited(
				{ filePath, ...readHookEdit(edit) },
				{
					analysisRootMode,
					runtime,
					cacheManager,
					session: runtime.captureSessionGeneration(),
					turnStateCwd,
					turnOwner: { kind: "mcp", id: MCP_TURN_STATE_OWNER_ID },
					sessionId: undefined,
					getFlag: () => undefined,
					dbg,
				},
			);
		},
	});
}
