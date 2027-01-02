/**
 * The MCP server's answer to the after-edit hook (#6776): the edit is recorded,
 * checked and published here, and worded for the wire.
 */
import { resolveAnalysisRoot } from "../analysis-root.js";
import { BoundedFifoMap } from "../bounded-cache.js";
import { MCP_TURN_STATE_OWNER_ID } from "../cache-manager.js";
import { type Diagnostic, unchecked } from "../dispatch/types.js";
import { bounded } from "../deadline-utils.js";
import { checkEdit } from "../edit-check.js";
import { HOOK_EDIT_ROUTE, publishEditVerdict } from "../edit-verdict.js";
import { type HookEdit, readHookEdit } from "../host/claude-edit.js";
import { toldOf } from "../host/edit-report.js";
import { createSubsystemLogger } from "../extension-log.js";
import { recordFileEdited } from "../file-edited.js";
import { detectFileKind } from "../file-kinds.js";
import { resolveLanguageRootForFile } from "../language-profile.js";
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
import { getMcpSessionContext } from "./session.js";

/**
 * The lines of each recorded call: a plugin's copy of the hook reports the same
 * call again, beside the first.
 */
const recordedCalls = new BoundedFifoMap<
	string,
	{ lines: ReturnType<typeof recordFileEdited> }
>(256);
/** The hook gives up on the server after 30 s, and would then tell nothing. */
const REPLY_WITHIN_MS = 27_000;
/** How long the dependents and the caches may hold back the edit's own answer. */
const BESIDE_CHECKS_MS = 2_000;
export const replyDeadline = (startedAt: number, checkedAt: number): number =>
	Math.min(startedAt + REPLY_WITHIN_MS, checkedAt + BESIDE_CHECKS_MS);
const dbg = createSubsystemLogger("mcp-hook-edit", "error");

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
	const startedAt = Date.now();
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
	const caches = refreshFileCaches(cwd, filePath);
	const checks = checkEdit(
		{
			filePath,
			toolName: edit.tool,
			// The host's agent wrote the bytes, and pi-lens rewrites none of them.
			bytesAuthored: false,
			canDeliverLater: HOOK_EDIT_ROUTE.canDeliverLater,
			modifiedRanges: lines,
			getFlag,
			dbg,
			cascadeOwner: runtime.captureCascadeCell(),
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
	const replyBy = replyDeadline(startedAt, Date.now());
	const { dependents } = publishEditVerdict({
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
		replyBy,
	});
	const reply = (await dependents) ?? { unchecked: [] };
	// With a blocker too: no later step of this host brings the edit in. Past the
	// bound it goes on beside the reply.
	await bounded(caches, {
		ms: Math.max(1, replyBy - Date.now()),
		signal: undefined,
		hook: "tool_result_edit",
		label: "reply-caches",
	});

	const { diagnostics = [], fixedCount = 0 } = result;
	const isBlocker = ({ semantic }: Diagnostic) => semantic === "blocking";
	return {
		filePath,
		cwd,
		fileKind: detectFileKind(filePath),
		durationMs: Date.now() - start,
		hasBlockers: result.hasBlockers,
		verdict: result.verdict ?? unchecked("no check ran"),
		told: toldOf(result, reply),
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
