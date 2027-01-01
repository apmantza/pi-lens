import * as nodeFs from "node:fs";
import * as path from "node:path";
import { requestBootstrapClients } from "./bootstrap.js";
import type { CacheManager } from "./cache-manager.js";
import { resolveSessionConfigRoot } from "./analysis-root.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { CODE_KINDS, detectFileKind } from "./file-kinds.js";
import { isTestFileName } from "./file-role.js";
import { noteDeleteOperands } from "./agent-delete.js";
import { isPathIgnoredByProject } from "./file-utils.js";
import {
	adoptMissingRecordBlockers,
	commandOnlyReads,
	evaluateGitGuard,
	isGitCommitOrPushAttempt,
	resolveCommitScope,
	syncGitGuardRecord,
} from "./git-guard.js";
import { absorbLatePrimaryBlockers } from "./late-answer-drain.js";
import { gateStagedDelta } from "./staged-delta.js";
import { dropHashlineAnchorMemo } from "./hashline-anchor.js";
import { evaluateSharedCheckoutGuard } from "./shared-checkout-guard.js";
import { logLatency } from "./latency-logger.js";
import {
	captureFileStats,
	captureGitDirtyPaths,
	stampDirtyPaths,
	readGitIntegrationMarkers,
	getOpaqueBaselineStore,
	headRecordKey,
	isGitWorktree,
	opaqueBaselineSlot,
	opaquePrescanRoot,
	recordOpaqueCaptureRefused,
	recordOpaqueRootRefusals,
	resolveOpaqueRecoveryRoots,
	seedGitHeadAt,
	shouldRunOpaqueRecovery,
	type PendingOpaqueBaseline,
} from "./opaque-mutation-scan.js";
import { bounded } from "./deadline-utils.js";
import {
	MAX_TIMER_DELAY_MS,
	nonNegativeIntEnv,
	positiveIntEnv,
} from "./env-utils.js";
import { HOOK_WALL_BUDGET_MS } from "./hook-budgets.js";
import {
	normalizeForGuardMatch,
	normalizeToLF,
} from "./host-edit-normalize.js";
import { retargetReplacementIndentation } from "./indent-retarget.js";
import {
	expectationFromToolInput,
	noteAgentCallEnd,
	noteAgentCallStart,
} from "./fix-run-restore.js";
import { LANGUAGE_POLICY } from "./language-policy.js";
import {
	getSharedTreeSitterClient,
	isComplexitySupportedFile,
	resolveTreeSitterLanguage,
} from "./tree-sitter-shared.js";
import {
	captureComplexityBaseline,
	complexityBaselineKey,
} from "./metrics/complexity-baseline.js";
import {
	classifyMutatingTool,
	isProviderReplayCall,
	readMutationPathField,
} from "./mutating-tool.js";
import {
	isProvisionalLearnedAttribution,
	shouldArmObservationForTool,
} from "./mutation-attribution.js";
import { armObservedMutation } from "./observed-mutation.js";
import { extractWrittenPathsFromCommand } from "./bash-file-access.js";
import { getLSPService } from "./lsp/capabilities.js";
import {
	findDocumentSymbolAtLine,
	getOpenDocumentSymbols,
	lspSymbolKindName,
	qualifiedLspSymbolName,
} from "./lsp-document-symbols.js";
import { isLspRequestTimeoutError } from "./lsp/request-timeout-error.js";
import {
	computeTrailingWhitespaceOldTextPatch,
	findUniqueMatchLineRange,
} from "./oldtext-autopatch.js";
import { isExternalOrVendorFile, pathsEqual, toPosix } from "./path-utils.js";
import { showPath, toolBaseDir } from "./path-types.js";
import { resolveToolCallFilePath } from "./host-tool-path.js";
import {
	EXPANSION_BUDGET_MS,
	EXPANSION_LIMIT_LINES,
	tryExpandRead,
} from "./read-expansion.js";
import { scanFileLines } from "./read-guard.js";
import {
	boundedEditIndexes,
	boundedIndexesForCount,
	createReadGuardEditBatchSummary,
	formatBoundedEditIndexes,
	getReadGuardCorrelationId,
	logReadGuardEvent,
} from "./read-guard-logger.js";
import {
	getTouchedLinesForGuard,
	relocateEditRange,
	tryCorrectIndentationMismatch,
	tryCorrectIndentationMismatchFromContent,
} from "./read-guard-tool-lines.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import { publishGoneBlockedFiles } from "./out-of-band-changes.js";
import { resyncHeadMove, resyncHeadMovesAt } from "./runtime-tool-result.js";
import { isSubagentSession } from "./subagent-mode.js";
import {
	resolveReadEvidenceCorrelationId,
	resolveToolCallCorrelationId,
} from "./tool-event.js";
import { captureWriterSeeds, type WriterSeedDeps } from "./pre-edit-capture.js";
import { noteMayHaveChanged } from "./dispatch/pre-edit-seed.js";
import { sessionFacts } from "./dispatch/session-facts.js";
import { declaredToolWrites, piLensCallReads } from "./tool-config.js";

// #5419 F1: the same positive-or-default read as lsp/index.ts
// NAV_CLIENT_WAIT_TIMEOUT_MS. The tool-call knob wins when it is set, and the nav
// knob is read otherwise; 0, blank, negative and non-numeric give 1500.
// #4907: both budgets stop at the timer ceiling, which Node arms any longer
// delay as 1 ms.
export const LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS = Math.min(
	nonNegativeIntEnv(
		process.env.PI_LENS_TOOLCALL_NAV_TOUCH_MS === undefined
			? "PI_LENS_LSP_NAV_CLIENT_WAIT_MS"
			: "PI_LENS_TOOLCALL_NAV_TOUCH_MS",
		1500,
	) || 1500,
	MAX_TIMER_DELAY_MS,
);
export const LSP_TOOLCALL_TOUCH_BUDGET_MS = positiveIntEnv(
	"PI_LENS_TOOLCALL_TOUCH_MS",
	750,
	MAX_TIMER_DELAY_MS,
);

function getToolCallRawFilePath(
	toolName: string,
	event: { input?: unknown },
): string | undefined {
	const inputObj = (event.input ?? {}) as Record<string, unknown>;

	// #2423: the seam owns "does this tool target a file it mutates". No ctx is
	// passed — the path is not resolved yet, so adapters must not log here.
	const mutation = classifyMutatingTool({ ...event, toolName });
	if (mutation) return mutation.path;

	if (toolName === "read") {
		if (typeof inputObj.path === "string") return inputObj.path;
		if (typeof inputObj.filePath === "string") return inputObj.filePath;
		return undefined;
	}

	if (toolName === "lsp_navigation") {
		// #3650: the tool declares its target as `path`
		// (`tools/lsp-navigation.ts:863`). Reading `filePath` first left every
		// read-only navigation call with no path at all, so nothing resolved and
		// every path-keyed step below (`if (!filePath) return;` included) was
		// skipped for a file the call had just named. `filePath` stays as the
		// fallback the branch already accepted, in the same order as `read`.
		if (typeof inputObj.path === "string") return inputObj.path;
		// #5041: `file` is a declared alias of `path`; a rename sent through it
		// must resolve, credit and attribute like the same rename through `path`.
		if (typeof inputObj.file === "string") return inputObj.file;
		return typeof inputObj.filePath === "string"
			? inputObj.filePath
			: undefined;
	}

	return undefined;
}

/**
 * #4187 R4, folded in R5: `ast_grep_replace` is the one pi-lens-owned
 * in-process writer the generic `tool_call` site below cannot see. It names its
 * targets in a `paths` ARRAY, which `readMutationPathField` (a single-string
 * reader) does not return, so the observational net's arm never runs for it and
 * nothing else retires or licenses what it is about to rewrite. Every other
 * owned writer (`lsp_navigation` rename/rename_file/executeCommand,
 * `lens_diagnostic_mark`) names one `path`/`filePath`, which that arm already
 * retires and licenses; a second site for them was a guard no mutation could
 * red (R4-3, T3 and T4).
 *
 * The license is what makes the write's later advance sound (#4187 R4-1, the
 * third recurrence of "named path vs written set" on this seam): an apply
 * rewrites every matched file, which is a WIDER set than the one the call
 * named when `paths` is a folder or is omitted for the project default. Only a
 * path this call checked may be re-baselined; every other path the apply
 * changed ends its authorship, which costs one read and never vouches for a
 * byte the conversation did not see.
 */
function retireAstGrepApplyTargets(
	toolName: string,
	event: { input?: unknown },
	runtime: ToolCallDeps["runtime"],
	ctx: { cwd?: string },
	sessionId: string | undefined,
): void {
	const input = (event.input ?? {}) as Record<string, unknown>;
	if (toolName !== "ast_grep_replace" || input.apply !== true) return;
	if (!Array.isArray(input.paths)) return;
	const checked: string[] = [];
	for (const rawPath of input.paths) {
		if (typeof rawPath !== "string") continue;
		const resolved = resolveToolCallFilePath(
			rawPath,
			ctx.cwd,
			runtime.projectRoot,
		)?.path;
		if (!resolved) continue;
		runtime.readGuardFor(sessionId).retireChangedAuthorship?.(resolved);
		checked.push(resolved);
	}
	// A folder target resolves but authors nothing, so it licenses no file: the
	// files the apply rewrites inside it are unlicensed and end their
	// authorship. Omitted `paths` (the project default) returns above.
	runtime
		.readGuardFor(sessionId)
		.noteCheckedPaths?.(resolveToolCallCorrelationId(event), checked);
}

type ReadToolInput = {
	path?: string;
	filePath?: string;
	offset?: number;
	limit?: number;
};

function getReadToolInput(
	toolName: string,
	input: unknown,
): ReadToolInput | undefined {
	if (toolName !== "read") return undefined;
	return input as ReadToolInput;
}

function isLspCapableFile(filePath: string): boolean {
	const kind = detectFileKind(filePath);
	if (!kind) return false;
	return LANGUAGE_POLICY[kind]?.lspCapable !== false;
}

function shouldSkipLspAutoTouch(
	filePath: string,
	projectRoot: string,
): boolean {
	// #1193 P3: the separator fold is `toPosix`, not a fourth inline copy of
	// `.replace(/\\/g, "/")`. The `toLowerCase` stays and is NOT a path-key case
	// fold: `normalized` is never a map key, only the haystack for the
	// lowercase marker substrings below, which must match a mis-cased spelling
	// of the same marker directory on a case-insensitive filesystem.
	const normalized = toPosix(path.resolve(filePath)).toLowerCase();
	const base = path.basename(filePath).toLowerCase();

	if (normalized.includes("/.pi-lens/")) return true;
	if (normalized.includes("/.harness/")) return true;
	if (isExternalOrVendorFile(filePath, projectRoot)) return true;
	if (
		base === "stdout.jsonl" ||
		base === "stderr.txt" ||
		base === "prompt.txt"
	) {
		return true;
	}
	if (base === "case.json" && normalized.includes("/cases/")) {
		return true;
	}
	return false;
}

// Kept in lockstep with the gate's normalizeContent + oldtext-autopatch's
// normalizeOldTextForMatch: the host edit tool's full fuzzy-match space, so the
// autopatch passes count/locate oldText exactly where the host applies it (#257).
function normalizeOldTextForMatch(text: string): string {
	return normalizeForGuardMatch(text);
}

function countTextOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let pos = 0;
	while (pos < haystack.length) {
		const idx = haystack.indexOf(needle, pos);
		if (idx === -1) break;
		count += 1;
		pos = idx + needle.length;
	}
	return count;
}

function countOldTextMatches(
	filePath: string,
	oldText: string,
	cachedNormalizedContent?: string,
): number {
	try {
		const content =
			cachedNormalizedContent ??
			normalizeOldTextForMatch(nodeFs.readFileSync(filePath, "utf-8"));
		return countTextOccurrences(content, normalizeOldTextForMatch(oldText));
	} catch {
		return 0;
	}
}

function isIndentationOnlyChange(before: string, after: string): boolean {
	const beforeLines = normalizeToLF(before).split("\n");
	const afterLines = normalizeToLF(after).split("\n");
	if (beforeLines.length !== afterLines.length) return false;
	// Strip both leading and trailing whitespace: consistent with
	// findIndentationInsensitiveCandidate which matches via .trimEnd(), so a
	// candidate that differs only in trailing whitespace is still indentation-only.
	return beforeLines.every(
		(line, index) => line.trim() === afterLines[index].trim(),
	);
}

function getNewContentFromToolCall(event: unknown): string | undefined {
	const mutation = classifyMutatingTool(event);
	if (mutation?.kind === "write") {
		return ((event as { input?: unknown }).input as { content?: string })
			.content;
	}
	if (mutation?.kind === "edit") {
		const edits = (
			(event as { input?: unknown }).input as {
				edits?: Array<{ newText?: string }>;
			}
		).edits;
		return edits?.map((edit) => edit.newText ?? "").join("\n");
	}
	return undefined;
}

interface ToolCallEvent {
	toolName?: string;
	/**
	 * Host-assigned identity for this call, shared with the paired
	 * `tool_result` event (SDK's `ToolCallEventBase.toolCallId`). Carried
	 * through so the canonical resolved path can be correlated by identity
	 * instead of the paired tool_result re-deriving it from its own metadata
	 * (#1642).
	 */
	toolCallId?: string;
	/**
	 * Parent tool call carrying nested tool results on the transcript. Any tool
	 * that calls `ctx.executeTool` sets it; codemode is one example.
	 */
	parentToolCallId?: string;
	input?: unknown;
	details?: unknown;
	provider?: string;
	model?: string;
	sessionId?: string;
	session?: { id?: string };
}

interface ToolCallCtx {
	cwd?: string;
	host?: "pi" | "mcp";
	/**
	 * This turn's abort signal, when the host supplies one. #2430 races every
	 * observational snapshot against it so an interrupted turn cancels the walk
	 * instead of finishing it for nobody.
	 */
	signal?: AbortSignal;
	ui?: {
		setStatus: (id: string, text: string | undefined) => void;
		theme: {
			fg: (
				color: "accent" | "success" | "error" | "warning" | "dim",
				text: string,
			) => string;
		};
	};
}

interface ToolCallDeps {
	event: ToolCallEvent;
	ctx: ToolCallCtx;
	lensEnabled: boolean;
	getFlag: (name: string, filePath?: string) => boolean | string | undefined;
	dbg: (msg: string) => void;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	ensureLSPConfigInitialized: (cwd: string) => Promise<void>;
	updateLspStatus: (
		setStatus: (id: string, text: string | undefined) => void,
		theme: {
			fg: (
				color: "accent" | "success" | "error" | "warning" | "dim",
				text: string,
			) => string;
		},
	) => void;
	getTreeSitterClient?: typeof getSharedTreeSitterClient;
	/**
	 * #3613: the stable session id of the session whose tool call this is, so
	 * the post-edit pipeline a partial apply runs here records its per-turn
	 * warnings in that session's partition.
	 */
	sessionId?: string;
}

export type ToolCallResult = { block: true; reason?: string } | void;

/**
 * Total guard around the `tool_call` handler body (#1655 item 1).
 *
 * `tool_call` is the ONE pi emit path with no per-handler `try`/`catch`. Every
 * sibling wraps each handler and routes a throw to `emitError`
 * (`emitToolResult` at
 * `@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:649-707`,
 * source `src/core/extensions/runner.ts:877-930`; the generic `emit` at
 * source `runner.ts:801-832`). `emitToolCall`
 * (`dist/core/extensions/runner.js:701-717`, source `runner.ts:932-953`) calls
 * `await handler(event, ctx)` bare, and its caller
 * `AgentSession._installAgentToolHooks`'s `beforeToolCall`
 * (`dist/core/agent-session.js:229-241`, source `agent-session.ts:~228-242`)
 * rethrows: `throw new Error("Extension failed, blocking execution: ...")`.
 *
 * So an unguarded throw anywhere in pi-lens's `tool_call` handler does not
 * degrade pi-lens — it BLOCKS the user's tool call outright. Advisory
 * instrumentation must never be able to do that. Every failure degrades to
 * "pi-lens did nothing for this call" (`undefined`, which pi reads as
 * "no extension opinion") and lands one ledger entry per tool name.
 *
 * Returning `undefined` on a throw is deliberate: a partially-executed handler
 * cannot have earned a `{ block: true }` verdict, and inventing one would turn
 * a pi-lens bug into a refused user tool call — the exact outcome this guard
 * exists to prevent.
 *
 * #1642 F2 (inside the guard): a BLOCKED call (git-guard, read-guard
 * preflight, the duplicate-export check) never gets a paired `tool_result` —
 * the host never lets the tool execute. Any path attribution recorded for it
 * below would otherwise sit in the correlation cache forever (bounded by its
 * LRU cap, but pure garbage that can crowd out a live in-flight record under
 * enough blocked-edit volume — a reviewer-reproduced leak). Clear it eagerly
 * on the way out whenever the call was blocked; a no-op if nothing was
 * recorded (a gitignored SKIP is not a block, so it is unaffected). This
 * cleanup runs INSIDE the try, so a throw out of it is absorbed too.
 */
/**
 * The pre-call baseline for ONE recovery root (#2050).
 *
 * The session root keeps the strategy it has always chosen: git when it is a
 * worktree, the bounded stat snapshot otherwise. Every further root was
 * admitted by {@link resolveOpaqueRecoveryRoots} because its checkout belongs
 * to this repository, so it IS a worktree and its baseline is the timestamp.
 *
 * `startedAt` is passed in rather than taken here so every root of one call
 * shares one window floor: a timestamp taken after the first root's baseline
 * work would miss a write that landed in the meantime.
 */
async function captureOpaqueBaseline(
	root: string,
	startedAt: number,
	projectSeq: number,
	toolName: string,
): Promise<{ state: PendingOpaqueBaseline; note: string }> {
	// An admitted sibling worktree (#2050) answers the probe as a checkout and
	// takes the dirty set too, or a discard run in it (`cd ../wt && git
	// restore`) leaves no evidence (#4502).
	if (await isGitWorktree(root)) {
		// Git-first: the timestamp IS the baseline; git answers what changed, at
		// any repo size, with no file-universe cap.
		//
		// #4502: the dirty set is the second half. A same-HEAD discard
		// (`git stash`, `git checkout .`, `git restore`) moves no HEAD and
		// leaves the tree clean, so neither signal names the reverted files; the
		// pre-command dirty set is the only evidence that they were ours to
		// resync. `undefined` when git could not answer, which says "unknown",
		// never "the tree was clean".
		const [dirtyPaths, integrationMarkersBefore] = await Promise.all([
			captureGitDirtyPaths(root),
			readGitIntegrationMarkers(root),
		]);
		return {
			state: {
				startedAt,
				projectSeq,
				strategy: "git",
				integrationMarkersBefore,
				...(dirtyPaths === undefined
					? {}
					: { dirtyPaths, dirtyStamps: stampDirtyPaths(dirtyPaths) }),
			},
			note: "git",
		};
	}
	const outcome = await captureFileStats(root, { withHashes: true });
	// #4905: bash names its unknown verdict through its coverage row at the
	// result, so a refused home root would leave no ledger record for it. One
	// record per session (the ledger's once-key is the subject).
	if (outcome.unknownReason === "home-root")
		recordOpaqueCaptureRefused("home-root", toolName);
	return {
		state: outcome.snapshot
			? {
					startedAt,
					projectSeq,
					strategy: "stat-diff",
					stats: outcome.snapshot,
				}
			: {
					startedAt,
					projectSeq,
					strategy: "stat-diff",
					statsUnknownReason: outcome.unknownReason ?? "walk-failed",
				},
		note: outcome.unknownReason ?? `scanned:${outcome.scannedCount}`,
	};
}

/**
 * #4483: the files a tool call may change, now or after its result (a process it
 * leaves behind). All but the forms known to read or to name their file:
 * `unknown`.
 */
function mayChange({
	event,
	ctx,
	runtime,
}: ToolCallDeps): string[] | "unknown" {
	const { toolName = "", input } = event as {
		toolName?: string;
		input?: Record<string, unknown>;
	};
	const { path: raw, command } = input ?? {};
	const writes = declaredToolWrites(toolName);
	if (writes === "none" || piLensCallReads(toolName, input)) return [];
	if (toolName === "bash" && typeof command === "string")
		return commandOnlyReads(command) ? [] : "unknown";
	const file =
		writes === "named" && typeof raw === "string"
			? resolveToolCallFilePath(raw, ctx.cwd, runtime.projectRoot)?.path
			: undefined;
	return file === undefined ? "unknown" : [file];
}

export async function handleToolCall(
	deps: ToolCallDeps,
): Promise<ToolCallResult> {
	let changes: string[] | "unknown" = "unknown";
	try {
		changes = mayChange(deps);
		const result = await handleToolCallImpl(deps);
		if (result && (result as { block?: boolean }).block) {
			changes = [];
			// Review F2 — this cleanup gets its OWN catch, and it is not optional
			// tidiness. By the time it runs, `result` is a FINAL `{ block: true }`
			// verdict: the read guard has already refused an edit-without-read, or
			// the git guard has already refused a commit. Letting a throw out of
			// bookkeeping reach the outer catch would convert that verdict into
			// `undefined` — "pi-lens has no opinion" — and the refused edit would
			// execute. A guard that fails OPEN because its telemetry broke is
			// worse than no guard, so the verdict is returned regardless of what
			// the cleanup does.
			try {
				const toolCallId = resolveToolCallCorrelationId(deps.event);
				if (toolCallId !== undefined) {
					deps.runtime.takeToolCallAttribution(toolCallId);
				}
				noteAgentCallEnd(toolCallId);
			} catch (cleanupError) {
				const reason =
					cleanupError instanceof Error
						? cleanupError.message
						: String(cleanupError);
				recordDegradationOnce({
					kind: "tool-call-handler-throw",
					subject: `attribution-cleanup:${(deps.event as { toolName?: string } | undefined)?.toolName ?? "unknown"}`,
					reason,
				});
				try {
					deps.dbg?.(
						`tool_call blocked-attribution cleanup threw (block verdict preserved): ${reason}`,
					);
				} catch {
					// A broken `dbg` must not resurrect the throw just absorbed.
				}
			}
		}
		return result;
	} catch (error) {
		const toolName =
			(deps.event as { toolName?: string } | undefined)?.toolName ?? "unknown";
		const reason = error instanceof Error ? error.message : String(error);
		// Once per tool name per session: a wedged handler fires on every call of
		// that tool, and the ledger is a health surface, not a log.
		recordDegradationOnce({
			kind: "tool-call-handler-throw",
			subject: toolName,
			reason,
		});
		try {
			deps.dbg?.(
				`tool_call handler threw for ${toolName} (degraded, not blocking): ${reason}`,
			);
			if (error instanceof Error && error.stack) {
				deps.dbg?.(`tool_call handler stack: ${error.stack}`);
			}
		} catch {
			// A broken `dbg` must not resurrect the throw this guard just absorbed.
		}
		// Any attribution already recorded is deliberately LEFT in place: the
		// tool now executes (this returns "no opinion"), so its paired
		// `tool_result` still arrives and claims the record exactly once.
		return undefined;
	} finally {
		noteMayHaveChanged(sessionFacts, changes);
	}
}

/** #6746: the look for missing blocked files, within the read-only budget. */
async function lookForGoneBlockedFiles(
	root: string,
	runtime: RuntimeCoordinator,
	signal: AbortSignal | undefined,
): Promise<void> {
	await bounded(publishGoneBlockedFiles(root, runtime), {
		ms: HOOK_WALL_BUDGET_MS.tool_result_read_only,
		signal,
		hook: "tool_call",
		label: "gone-blocked-files",
	});
}

async function handleToolCallImpl(deps: ToolCallDeps): Promise<ToolCallResult> {
	const {
		event,
		ctx,
		lensEnabled,
		getFlag,
		dbg,
		runtime,
		cacheManager,
		ensureLSPConfigInitialized,
		updateLspStatus,
		getTreeSitterClient = getSharedTreeSitterClient,
	} = deps;
	// #4943: the calling session, which this call's read-guard log rows name
	// (an in-process subagent's call is its own, not the coordinator's).
	const callSessionId = deps.sessionId ?? runtime.telemetrySessionId;
	// #4220, #5443 review F5: the session this call belongs to, captured before
	// its first await. A `/new` inside any await below retires it; the
	// successor's session_start clears the stores, and a write taken under a
	// handle captured after that await would land this session's file in the
	// successor's store, which then never takes its own baseline.
	const callSession = runtime.captureSessionGeneration();

	// #2423 review round 4, finding F5: the hashline anchor memo is keyed by
	// mtime+size, which a same-size rewrite inside one mtime tick cannot
	// distinguish from stale content. It only ever needs to survive the
	// several `classifyMutatingTool` asks WITHIN this one tool_call, so drop
	// it here at the boundary rather than trusting mtime+size across calls.
	dropHashlineAnchorMemo();

	const readGuardCorrelationId = getReadGuardCorrelationId(event);
	let filePath: string | undefined;
	const logToolReadGuardEvent = (
		entry: Parameters<typeof logReadGuardEvent>[0],
	): void =>
		logReadGuardEvent({ ...entry, correlationId: readGuardCorrelationId });
	const toolName = (event as { toolName?: string }).toolName ?? "";
	// #2423: one classification per tool_call, reused by every branch below that
	// used to compare `toolName` to the `"write"` / `"edit"` literals. No ctx —
	// `filePath` is not resolved yet, and adapters stay silent without one.
	const mutation = classifyMutatingTool(event);
	const editInputForTelemetry = (event as { input?: unknown }).input as
		| { edits?: unknown[] }
		| undefined;
	// #1655 item 3: SNAPSHOT the requested batch width here, at handler entry.
	// `input` is a live, mutable, extension-ordered object — pi types it
	// `Record<string, unknown>` and hands the SAME reference to every handler in
	// turn (`@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:701-716`
	// passes `event` unchanged through the loop; source
	// `src/core/extensions/types.ts:914-919`), and pi-lens itself rewrites it in
	// place further down (indent correction, hashline resolution, range
	// relocation). `requestedEditIndexes` was already a snapshot; the totals
	// below used to RE-READ `editInputForTelemetry.edits.length` from the live
	// object hundreds of lines and several `await`s later, so a batch that
	// changed width in between produced an internally inconsistent summary —
	// indexes from the call-time array, totals from the mutated one.
	const requestedEditIndexes =
		mutation?.kind === "write"
			? [0]
			: Array.isArray(editInputForTelemetry?.edits)
				? boundedIndexesForCount(editInputForTelemetry.edits.length)
				: [0];
	const requestedEditTotal =
		mutation?.kind === "write"
			? 1
			: Array.isArray(editInputForTelemetry?.edits)
				? editInputForTelemetry.edits.length
				: 1;
	const logBlockedEditSummary = (source: string): void =>
		logToolReadGuardEvent({
			event: "edit_batch_summary",
			filePath: filePath ?? "",
			metadata: {
				tool: toolName,
				source,
				editBatchSummary: createReadGuardEditBatchSummary({
					requestedIndexes: requestedEditIndexes,
					requestedTotal: requestedEditTotal,
					rejectedReasons: requestedEditIndexes.map((index) => ({
						index,
						code: "preflight_blocked" as const,
					})),
					rejectedTotal: requestedEditTotal,
					terminalStatus: "blocked",
				}),
			},
		});
	if (!lensEnabled) return;
	// #4493: before every tool, a HEAD move this session has not seen (made
	// outside pi, or by a bash call still in its tool_result) resyncs the held
	// documents it rewrote, and a look already running for this session is
	// joined, so a parallel read or edit never runs against the stale primary
	// (review r1 F1). A bash call's look also records the HEAD its command
	// starts from, without which the first move of a session would read as a
	// first sight at its tool_result. Reading HEAD is a file read; the bound
	// ends the wait, and a cut look writes a `hook-await-exceeded` row.
	// #4504 r1: the head-move record resolves its root through the same owner as
	// the opaque baseline slot, so a concurrent secondary's (#473) `tool_result`
	// take finds the look this hook recorded.
	const headRoot = opaquePrescanRoot(ctx.cwd, runtime.projectRoot);
	if (headRoot)
		await bounded(
			resyncHeadMove({
				root: headRoot,
				key: headRecordKey(
					opaqueBaselineSlot(headRoot, runtime.sessionGeneration),
					deps.sessionId,
				),
				trigger: "tool_call",
				label: toolName,
				runtime,
			}),
			{
				ms: HOOK_WALL_BUDGET_MS.tool_result_read_only,
				signal: ctx.signal,
				hook: "tool_call",
				label: "head-move-resync",
			},
		);
	// #6746: after the HEAD look, which carries what a checkout moved.
	const commits =
		getFlag("lens-guard") && isGitCommitOrPushAttempt(toolName, event.input);
	if (commits)
		adoptMissingRecordBlockers(
			runtime,
			cacheManager,
			ctx.cwd ?? runtime.projectRoot,
		);
	if (headRoot) await lookForGoneBlockedFiles(headRoot, runtime, ctx.signal);
	// #5553: every writer but a classified host `write` or `edit` that names a
	// file it is about to change takes the pre-edit seed here, before the write
	// and before the baselines below, so the files a capture may create (a
	// rules cache) are not part of the diff those baselines are taken for.
	// A provider's replay is a card for work already done (#5160): its file
	// holds the post-write bytes, which no seed may describe.
	const writerPaths = isProviderReplayCall(event)
		? []
		: namedWriterPaths(deps, toolName);
	if (writerPaths.length > 0)
		await captureWriterSeeds(
			namedWriterTargets(writerPaths, runtime.projectRoot),
			writerSeedDeps(deps),
			true,
			"disk",
		);
	// #2000 phase 2: opaque-command pre-snapshot. A bash command whose writes
	// the extractor will not recognize gets a bounded stat snapshot of the
	// project source universe BEFORE it runs; the tool_result side diffs it.
	// Fire-and-forget capture is WRONG here (the child may finish first), but
	// the capture is stat-only and budgeted, so awaiting it is bounded work on
	// an already-second-scale bash path.
	const commandInput = (event as { input?: { command?: unknown } }).input;
	if (toolName === "bash") {
		// #4131: a recognized bash write credits authorship without the bytes
		// it wrote, so it may only advance an authorship whose bytes still
		// hold. One another writer broke ends here, before the command rewrites
		// around the other writer's bytes (the tool_result path's root).
		if (typeof commandInput?.command === "string" && !getFlag("no-read-guard"))
			for (const target of extractWrittenPathsFromCommand(
				commandInput.command,
				runtime.projectRoot || process.cwd(),
			))
				runtime.readGuardFor(deps.sessionId).retireChangedAuthorship?.(target);
		// #6541: what the command is about to delete is gone at its result.
		if (typeof commandInput?.command === "string")
			noteDeleteOperands(
				resolveToolCallCorrelationId(event),
				commandInput.command,
				// The folder the command runs in, as its result resolves it.
				headRoot || process.cwd(),
			);
	}
	// #4504: the record and the take resolve their root through one owner, so a
	// session whose cwd is not the coordinator's project root (a concurrent
	// secondary, #473) cannot key the two lookups apart.
	const scanRoot = opaquePrescanRoot(ctx.cwd, runtime.projectRoot);
	const callId = resolveToolCallCorrelationId(event);
	// #4732: the command text the prescan reads its roots from. bash: its
	// non-empty command, as before. Any other tool the gate does not know to be
	// read-only or structured, and whose event the structured classifier does
	// not recognize either: no text, so its one root is the session's. Such a
	// call needs its own id, because a host with none gives every call the one
	// shared slot and a non-bash take there would consume a bash call's baseline.
	const otherOpaqueTool =
		toolName !== "bash" &&
		mutation === undefined &&
		shouldRunOpaqueRecovery(toolName, scanRoot);
	if (otherOpaqueTool && callId === undefined)
		recordOpaqueCaptureRefused("no-tool-call-id", toolName);
	const opaqueCommand =
		toolName === "bash"
			? typeof commandInput?.command === "string" && commandInput.command
				? commandInput.command
				: undefined
			: otherOpaqueTool && callId !== undefined
				? ""
				: undefined;
	// #5162 r3: a provider replay's work ran before its call, so a diff of its
	// window is another writer's; its tool_result skips the recovery too.
	if (opaqueCommand !== undefined && !isProviderReplayCall(event)) {
		if (scanRoot && shouldRunOpaqueRecovery(toolName, scanRoot)) {
			const started = Date.now();
			// #5616: taken with `started`, before any await, so a write pi-lens
			// records once the command may run is newer than it.
			const seqAtStart = runtime.projectSeq;
			// #2050: the trees this command's writes must be recovered from. The
			// session root is where the host ran it; any further root is a
			// checkout the command itself named and that belongs to THIS
			// repository (a linked worktree), so its baseline is taken here and
			// its recovery happens there. Bounded by `OPAQUE_RECOVERY_ROOT_CAP`,
			// and every refused or over-cap root leaves one record per session.
			const scopes = resolveOpaqueRecoveryRoots(opaqueCommand, scanRoot);
			recordOpaqueRootRefusals(scopes);
			const turn = {
				key: runtime.turnKey(deps.sessionId),
				isLive: (key: number) => runtime.isLiveTurnKey(key),
			};
			let resultNote = "";
			for (const [index, root] of scopes.roots.entries()) {
				// Each root takes git when it is a worktree (with its dirty set,
				// #4502), the bounded stat snapshot otherwise. An admitted worktree
				// IS a checkout by admission, so its recovery is `git status` in
				// that root.
				const baseline = await captureOpaqueBaseline(
					root,
					started,
					seqAtStart,
					toolName,
				);
				if (index === 0) resultNote = baseline.note;
				// Session-stamped slot: a concurrent-secondary session (#473)
				// replacing it must yield a no-pending-snapshot UNKNOWN for us -
				// never a diff against another session's baseline. One entry per
				// call (#4137): parallel calls all record before the first
				// result. The turn lets the store retire the entry of a call that
				// never gets a result (#3613 F2: this session's own turn).
				getOpaqueBaselineStore().record(
					opaqueBaselineSlot(root, runtime.sessionGeneration),
					callId,
					baseline.state,
					turn,
				);
			}
			logLatency({
				type: "phase",
				phase: "opaque_mutation_prescan",
				// A tool with no command text is named by the tool instead.
				filePath: (opaqueCommand || toolName).slice(0, 80),
				durationMs: Date.now() - started,
				result: resultNote,
				metadata: {
					root: scanRoot,
					roots: scopes.roots.join(",").slice(0, 300),
				},
			});
			// The HEAD each named sibling worktree starts from: a command that moves
			// HEAD there (`cd ../wt && git rebase`) rewrites files `git status`
			// never names, and its tool_result can only see the move against a
			// HEAD read before the command ran. The session root's look ran above.
			const siblings = scopes.roots.slice(1);
			const siblingLookSignal = ctx.signal;
			// The baseline first, outside the bound: the look below may be cut
			// before it reads HEAD, and the host runs the command the moment this
			// hook returns (#5718 review r1). A sibling that already has a record
			// keeps it, so a move made outside pi is still the look's to publish.
			await Promise.all(
				siblings.map((root) =>
					seedGitHeadAt(
						root,
						headRecordKey(
							opaqueBaselineSlot(root, runtime.sessionGeneration),
							deps.sessionId,
						),
					),
				),
			);
			if (siblings.length > 0)
				await bounded(
					resyncHeadMovesAt({
						roots: siblings,
						sessionGeneration: runtime.sessionGeneration,
						sessionId: deps.sessionId,
						trigger: "tool_call",
						label: toolName,
						runtime,
					}),
					{
						ms: HOOK_WALL_BUDGET_MS.tool_result_read_only,
						signal: siblingLookSignal,
						hook: "tool_call",
						label: "sibling-head-move-resync",
					},
				);
		}
	}
	// #2430: the observational net. A call the seam could NOT classify, whose
	// input still names a file, gets a bounded pre-snapshot so the tool_result
	// side can see whether it actually wrote anything. `bash` is excluded
	// because it already has its own (wider, git-first) baseline above, and a
	// classified mutation never reaches here at all — that is what keeps the
	// cost of a plain write/edit at zero.
	//
	// `isProvisionalLearnedAttribution` is the ONE exception (#2449 review round
	// 2, F2): a tool attributed from a single observation IS classified from
	// here on, but its attribution has not earned persistence yet, and the only
	// thing that can earn it is a second real disk diff. Without this clause the
	// tool is classified on call two and never observed again, so
	// `PERSIST_AFTER_OBSERVATIONS = 2` is unreachable and nothing is ever
	// written to disk for the next session to learn from.
	//
	// The eligibility check inside `armObservedMutation` is a map lookup, so an
	// ineligible tool (durably attributed, or twice observed clean) pays that
	// and nothing else. The universe is the TARGET PATH alone, so an armed call
	// costs one stat plus one hash of the file it named — not a directory walk.
	if (
		(mutation === undefined || isProvisionalLearnedAttribution(toolName)) &&
		toolName !== "bash" &&
		// #5160: a provider's display-only replay ran before it arrived, so any
		// disk change in its window is another writer's, not this call's.
		!isProviderReplayCall(event) &&
		!getFlag("no-read-guard")
	) {
		const observedRawPath = readMutationPathField(event);
		const observedPath = observedRawPath
			? resolveToolCallFilePath(observedRawPath, ctx.cwd, runtime.projectRoot)
					?.path
			: undefined;
		if (observedPath) {
			// #4131: as for a bash write (above), the replay of what this tool
			// wrote credits authorship without the bytes, so a broken one ends
			// before the tool rewrites around another writer's bytes: for the
			// path it named and, for a directory, every file it may replay.
			// #4187 R4-1: those same paths are this call's licensed set, so the
			// settle's replay may advance exactly them — the universe IS the
			// population the replay can report, and every path in it was checked
			// here.
			const observedCallId = resolveToolCallCorrelationId(event);
			const retire = (target: string) => {
				runtime.readGuardFor(deps.sessionId).retireChangedAuthorship?.(target);
			};
			retire(observedPath);
			runtime
				.readGuardFor(deps.sessionId)
				.noteCheckedPaths?.(observedCallId, [observedPath]);
			await armObservedMutation({
				toolCallId: observedCallId,
				toolName,
				targetPath: observedPath,
				cwd: ctx.cwd ?? runtime.projectRoot,
				sessionGeneration: runtime.sessionGeneration,
				// #3613 F2: the budget of this session's own turn.
				turnIndex: runtime.turnKey(deps.sessionId),
				isLiveTurn: (key) => runtime.isLiveTurnKey(key),
				onUniverse: (paths) => {
					paths.forEach(retire);
					runtime
						.readGuardFor(deps.sessionId)
						.noteCheckedPaths?.(observedCallId, paths);
				},
				signal: ctx.signal,
				dbg,
			});
		}
	}
	retireAstGrepApplyTargets(toolName, event, runtime, ctx, deps.sessionId);

	if (commits) {
		// #6094: a primary error published after its clean verdict sits in
		// the LSP client cache, not in any store the (synchronous) guard
		// reads. Absorb it here — the async caller, before the guard —
		// through the same collect-later owner the deferred-runner absorb
		// uses, so the gate blocks while the late error holds. Peeks only:
		// turn end still owns delivery.
		const commitCwd = ctx.cwd ?? runtime.projectRoot;
		const absorbed = (await bounded(
			absorbLatePrimaryBlockers(runtime, commitCwd, deps.sessionId),
			{
				ms: HOOK_WALL_BUDGET_MS.agent_end,
				signal: ctx.signal,
				hook: "tool_call",
				label: "late-primary-absorb",
			},
		)) ?? { recorded: 0, retired: 0, retiredFiles: [] };
		// CR Js: persist the absorb's additions and retirements in the guard
		// record (as evaluateGitGuard does for settled runners), scoped to
		// the committing checkout, so a fresh process still sees them.
		if (absorbed.recorded > 0 || absorbed.retiredFiles.length > 0) {
			const scope = resolveCommitScope(toolName, event.input, commitCwd);
			const inScope = scope
				? (target: string) => scope.contains(path.resolve(commitCwd, target))
				: undefined;
			if (absorbed.recorded > 0) {
				syncGitGuardRecord(
					runtime,
					cacheManager,
					commitCwd,
					undefined,
					undefined,
					undefined,
					deps.sessionId,
					inScope,
				);
			}
			for (const retiredFile of absorbed.retiredFiles) {
				syncGitGuardRecord(
					runtime,
					cacheManager,
					commitCwd,
					retiredFile,
					undefined,
					undefined,
					deps.sessionId,
					inScope,
				);
			}
		}
		const guard = evaluateGitGuard(
			runtime,
			cacheManager,
			ctx.cwd ?? runtime.projectRoot,
			ctx.host ?? "pi",
			deps.sessionId,
			{ toolName, input: event.input },
		);
		if (guard.block) {
			return {
				block: true,
				reason: guard.reason,
			};
		}
		// #5553: the record above holds what pi-lens saw written; this reads the
		// staged delta itself, so bytes nobody authored are judged too.
		const gateCwd = ctx.cwd ?? runtime.projectRoot;
		const stagedGuard = await gateStagedDelta(
			toolName,
			event.input,
			{ cwd: gateCwd, projectRoot: runtime.projectRoot || gateCwd, getFlag },
			ctx.signal,
		);
		if (stagedGuard.block) {
			return {
				block: true,
				...(stagedGuard.reason === undefined
					? {}
					: { reason: stagedGuard.reason }),
			};
		}
	}

	// #2007: a sibling session's branch switch destroys uncommitted work in a
	// shared checkout. Independent of `lens-guard`: that gate is about blocker
	// hygiene before a commit, this one is about not deleting a peer's WIP.
	// The evaluator short-circuits on a pure string classification, so a
	// non-git bash command pays no I/O here.
	if (getFlag("lens-checkout-guard")) {
		const sharedCheckout = await evaluateSharedCheckoutGuard(
			toolName,
			event.input,
			ctx.cwd ?? runtime.projectRoot ?? process.cwd(),
		);
		if (sharedCheckout.block) {
			return {
				block: true,
				reason: sharedCheckout.reason,
			};
		}
	}

	const rawFilePath = getToolCallRawFilePath(toolName, event);
	const pathResolution = resolveToolCallFilePath(
		rawFilePath,
		ctx.cwd,
		runtime.projectRoot,
		mutation?.kind,
	);
	filePath = pathResolution?.path;
	if (pathResolution?.variant) {
		dbg(
			`tool_call: path resolved via host ${pathResolution.variant} variant → ${filePath}`,
		);
	}

	if (!getFlag("no-lsp")) {
		try {
			// #2657: the session registers a WORKSPACE, and the owning class
			// decides whether it registers at all. This seam answered with a raw
			// `path.dirname(filePath)`, so every touched directory became a root
			// (cycling the FIFO(128) registry out from under the operator's
			// `lsp.disabledServers` denial) and an adopted project was laundered
			// into a session root.
			const sessionRoot = ctx.cwd ?? runtime.projectRoot ?? process.cwd();
			const configRoot = filePath
				? resolveSessionConfigRoot(filePath, sessionRoot).register
				: sessionRoot;
			if (configRoot) await ensureLSPConfigInitialized(configRoot);
		} catch (cfgErr) {
			dbg(`lsp config init failed during tool_call: ${cfgErr}`);
		}
	}

	if (!filePath) return;

	dbg(
		`tool_call fired for: ${filePath} (exists: ${nodeFs.existsSync(filePath)})`,
	);
	const toolCallId = resolveToolCallCorrelationId(event);
	// #4138: a read is attributed too, so its tool_result resolves a relative
	// path against the cwd this call ran under instead of failing closed at
	// `path_attribution_missing` and never writing the delivered record.
	const attributesMutationTarget =
		toolCallId !== undefined && (mutation !== undefined || toolName === "read");
	const targetMissing = !nodeFs.existsSync(filePath);
	// #1642 F1: a brand-new file's WRITE is never a "skip" — `tool_call`
	// fires PRE-execution, so `existsSync` is false for every path a write
	// is about to CREATE. Gitignore is a pure pattern match (no existence
	// requirement), so it is checked regardless of `targetMissing`; only an
	// actual ignore verdict is a real "refuse". Folding `targetMissing` into
	// `skipped` (the pre-fix-round-2 shape of this file) made EVERY new-file
	// write's paired tool_result refuse to run diagnostics/autofix/format at
	// all — a full pipeline regression worse than the bug #1642 fixes.
	const targetIgnored = isPathIgnoredByProject(
		filePath,
		runtime.projectRoot,
		false,
	);
	if (attributesMutationTarget) {
		// #1642: record the canonical target BY TOOL-CALL IDENTITY — including
		// (especially) when it is being skipped here. The paired tool_result
		// must take this exact verdict rather than re-deriving its own path
		// from relative diff metadata, which is how a gitignored worktree
		// edit got re-attributed onto a same-relative-path parent file.
		runtime.recordToolCallAttribution(toolCallId, {
			resolvedPath: filePath,
			preWriteBinding: runtime
				.readGuardFor(deps.sessionId)
				.captureWriteBinding?.(filePath),
			skipped: targetIgnored,
			originCwd: ctx.cwd ?? runtime.projectRoot,
		});
		// #3598: this mutation is now in flight, so a running whole-package fixer
		// must not write an older capture over it. Cleared at its tool_result, or
		// below when the call is blocked. A read changes no bytes, so it is never
		// in flight here: an in-flight read would stop the restore of an agent
		// edit the fixer overwrote (#4185 round 1, F2).
		if (mutation !== undefined)
			noteAgentCallStart(
				toolCallId,
				filePath,
				expectationFromToolInput(event.input, mutation.kind),
			);
	}
	if (targetMissing) {
		// #1655 item 5: this early return used to be the whole story — pi-lens
		// did nothing, said nothing, and the file pi went on to read stayed
		// invisible to the read guard, the LSP warm, and the dispatch. The
		// variant ladder above now finds the macOS-shaped cases; when it probed
		// variants and STILL found nothing, say so rather than returning an
		// indistinguishable silence (defect shape 10). `write` is exempt for the
		// same reason #1642 F1 gives just above: a write's target legitimately
		// does not exist yet.
		//
		// Review F1: this used to also require `triedVariants.length > 0`, which
		// silenced exactly the misses the base-normalization gap produced —
		// those paths have no quote and no AM/PM, so every stage-2 candidate
		// collapses onto the base path and nothing is "tried". `unresolved` is
		// the whole condition; the tried list is detail for the reason string.
		if (mutation?.kind !== "write" && pathResolution?.unresolved) {
			const tried =
				pathResolution.triedVariants.length > 0
					? `tried ${pathResolution.triedVariants.join(", ")}`
					: "no variant differed from the resolved path";
			recordDegradationOnce({
				kind: "path-variant-unresolved",
				subject: filePath,
				reason: `${toolName}: no file at the resolved path, and none of pi's variants matched (${tried})`,
			});
		}
		// #6625: a write that creates its file has no bytes to seed. The capture
		// notes the absence, so a late run's rows there are told as new.
		if (mutation?.kind === "write")
			await captureWriterSeeds([filePath], writerSeedDeps(deps), false, "disk");
		return;
	}
	if (targetIgnored) {
		dbg(`tool_call: skipping gitignored file ${filePath}`);
		return;
	}

	const isExternalOrVendor = isExternalOrVendorFile(
		filePath,
		runtime.projectRoot,
	);

	const lspCapableFile = isLspCapableFile(filePath);
	const lspAutoTouchSkipped = shouldSkipLspAutoTouch(
		filePath,
		runtime.projectRoot,
	);
	const lspAutoTouchEligible = lspCapableFile && !lspAutoTouchSkipped;
	// No exception for a file a server already has open: a touch picks its server
	// again and can start another. A later touch's drift sweep resyncs old text.
	const inLightMode = isSubagentSession();
	const shouldWarmReadLsp =
		toolName === "read" &&
		lspAutoTouchEligible &&
		!inLightMode &&
		runtime.shouldWarmLspOnRead(filePath);
	const shouldAutoTouch =
		(mutation !== undefined ||
			toolName === "lsp_navigation" ||
			shouldWarmReadLsp) &&
		!getFlag("no-lsp") &&
		lspAutoTouchEligible;
	if (!lspCapableFile && !getFlag("no-lsp")) {
		dbg(
			`lsp auto-touch skipped: ${path.basename(filePath)} (file kind not LSP-capable)`,
		);
	} else if (lspAutoTouchSkipped && !getFlag("no-lsp")) {
		dbg(
			`lsp auto-touch skipped: ${path.basename(filePath)} (internal/support artifact)`,
		);
	}
	if (toolName === "read" && !getFlag("no-lsp") && !shouldWarmReadLsp) {
		const readSkipReason = !lspAutoTouchEligible
			? "file not eligible for LSP warm"
			: inLightMode
				? "subagent light mode"
				: "already warming or warmed recently";
		dbg(
			`lsp read warm skipped: ${path.basename(filePath)} (${readSkipReason})`,
		);
	}
	if (shouldAutoTouch) {
		try {
			// #3481: when the synced bytes were read, for the notify queue's order.
			const readStamp = performance.now();
			const fileContent = nodeFs.readFileSync(filePath, "utf-8");
			const maxClientWaitMs =
				toolName === "lsp_navigation"
					? LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS
					: LSP_TOOLCALL_TOUCH_BUDGET_MS;
			if (toolName === "read") {
				runtime.markLspReadWarmStarted(filePath);
				dbg(`lsp read warm started: ${path.basename(filePath)}`);
			}
			void getLSPService()
				.touchFile(filePath, fileContent, {
					diagnostics: "none",
					source: `tool_call:${toolName}`,
					clientScope: "primary",
					maxClientWaitMs,
					readStamp,
				})
				.then((result) => {
					if (toolName === "read") {
						if (result === undefined) {
							runtime.clearLspReadWarmState(filePath);
							dbg(
								`lsp read warm unavailable: ${path.basename(filePath)} (no LSP client ready)`,
							);
						} else {
							runtime.markLspReadWarmCompleted(filePath);
							dbg(`lsp read warm completed: ${path.basename(filePath)}`);
						}
					}
					if (ctx.ui) {
						updateLspStatus(ctx.ui.setStatus, ctx.ui.theme);
					}
				})
				.catch((err) => {
					if (toolName === "read") {
						runtime.clearLspReadWarmState(filePath);
					}
					dbg(`lsp auto-touch failed for ${filePath}: ${err}`);
				});
		} catch {
			if (toolName === "read") {
				runtime.clearLspReadWarmState(filePath);
			}
			// Best effort only; never block tool calls.
		}
	}

	const readInput = getReadToolInput(toolName, event.input);
	const requestedReadOffset = Math.max(1, readInput?.offset ?? 1);
	const requestedReadLimit = readInput?.limit;
	let effectiveReadOffset = requestedReadOffset;
	// #1649: one bounded pass serves every read-accounting consumer below: the
	// effective limit, the expansion's line count, the read_pattern total and
	// the provisional record's line hashes. None of them runs for an external
	// or vendor file, so it pays nothing.
	let readScan =
		readInput && filePath && !isExternalOrVendor
			? scanFileLines(
					filePath,
					[
						{
							offset: requestedReadOffset,
							limit: requestedReadLimit ?? Number.POSITIVE_INFINITY,
						},
					],
					{ count: true },
				)
			: undefined;
	// An unreadable file counts one line, as countFileLines always answered.
	const readTotalLines = readScan?.totalLines ?? 1;
	let effectiveReadLimit =
		readInput && filePath
			? (requestedReadLimit ??
				Math.max(1, readTotalLines - requestedReadOffset + 1))
			: undefined;

	// --- Opportunistic read expansion via tree-sitter ---
	// For partial reads (small limit, not from line 1), find the enclosing
	// symbol and expand the read range to cover it. This gives the read guard
	// accurate symbol-level coverage without requiring an LSP server.
	let enclosingSymbol:
		| {
				name: string;
				kind: string;
				startLine: number;
				endLine: number;
		  }
		| undefined;

	// #3555: a widening whose tool_result never came (a later extension
	// blocked the call, a batch was aborted) must not label a new call that
	// reuses its id.
	if (toolName === "read" && toolCallId !== undefined)
		runtime.takeReadWidening(toolCallId);
	// #3555: the widening serves the read guard, so it is off with the guard
	// (`--no-read-guard`, or `readGuard.enabled=false`, lens-flag-registry.ts),
	// and #5303 turns it off alone (`--no-read-expansion`, `readGuard.expandReads=false`).
	const readExpansionClient =
		toolName === "read" &&
		!getFlag("no-lsp") &&
		!getFlag("no-read-guard") &&
		!getFlag("no-read-expansion") &&
		!isExternalOrVendor &&
		filePath &&
		readInput &&
		requestedReadLimit != null &&
		requestedReadLimit <= EXPANSION_LIMIT_LINES
			? getTreeSitterClient()
			: null;
	if (
		readExpansionClient &&
		filePath &&
		readInput &&
		requestedReadLimit != null
	) {
		try {
			const expansion = await tryExpandRead(
				filePath,
				requestedReadOffset,
				requestedReadLimit,
				readTotalLines,
				readExpansionClient,
			);
			if (expansion) {
				readInput.offset = expansion.newOffset;
				readInput.limit = expansion.newLimit;
				effectiveReadOffset = expansion.newOffset;
				effectiveReadLimit = expansion.newLimit;
				let enriched = false;
				let lspSymbolTimedOut = false;
				let enrichedAncestry = expansion.ancestry;
				let lspSymbols;
				let lspSymbolOutcome:
					| "outer-deadline"
					| "caller-abort"
					| "failed"
					| undefined;
				let lspSymbolError: string | undefined;
				try {
					const result = await bounded(
						() =>
							getOpenDocumentSymbols(filePath).then((symbols) => ({ symbols })),
						{
							ms: EXPANSION_BUDGET_MS,
							signal: deps.ctx.signal,
							hook: "tool_call",
							label: "read-lsp-document-symbols",
						},
					);
					lspSymbols = result?.symbols;
					if (result === undefined)
						lspSymbolOutcome = deps.ctx.signal?.aborted
							? "caller-abort"
							: "outer-deadline";
				} catch (err) {
					// none: ts_range_expanded below persists timeout or failure with the file identity.
					if (isLspRequestTimeoutError(err)) lspSymbolTimedOut = true;
					else {
						lspSymbolOutcome = "failed";
						lspSymbolError = String(
							err instanceof Error ? err.message : err,
						).slice(0, 512);
					}
				}
				const located = lspSymbols
					? findDocumentSymbolAtLine(
							lspSymbols,
							expansion.enclosingSymbol.startLine,
						)
					: undefined;
				if (located) {
					enclosingSymbol = {
						...expansion.enclosingSymbol,
						name: qualifiedLspSymbolName(located, lspSymbols),
						kind: lspSymbolKindName(located.symbol.kind),
					};
					// Flat SymbolInformation results (native-ts7's real shape) carry
					// no hierarchy — an empty LSP ancestry must NOT wipe the real
					// tree-sitter chain (#951 review finding 1). Enrich only when
					// the LSP actually provided one.
					if (located.ancestry.length > 0) {
						enrichedAncestry = located.ancestry.map((entry) => ({
							name: entry.name,
							kind: lspSymbolKindName(entry.kind),
							startLine:
								((entry.range ?? entry.location?.range)?.start.line ?? 0) + 1,
							endLine:
								((entry.range ?? entry.location?.range)?.end.line ?? 0) + 1,
						}));
					}
					enriched = true;
				} else {
					enclosingSymbol = expansion.enclosingSymbol;
				}
				// #3555: the tool_result tells the agent it was shown more than
				// it asked for. A Markdown section is named by its heading, as the
				// fast path found it, whatever an LSP calls it.
				if (toolCallId !== undefined) {
					runtime.recordReadWidening(toolCallId, {
						filePath,
						inputPath: rawFilePath,
						requested: {
							offset: requestedReadOffset,
							limit: requestedReadLimit,
						},
						shown: { offset: expansion.newOffset, limit: expansion.newLimit },
						boundary:
							expansion.enclosingSymbol.kind === "markdown_section"
								? { heading: expansion.enclosingSymbol.name }
								: { symbol: enclosingSymbol },
					});
				}
				logToolReadGuardEvent({
					event: "ts_range_expanded",
					sessionId: callSessionId,
					filePath,
					requestedOffset: requestedReadOffset,
					requestedLimit: requestedReadLimit,
					effectiveOffset: expansion.newOffset,
					effectiveLimit: expansion.newLimit,
					symbol: enclosingSymbol.name,
					symbolKind: enclosingSymbol.kind,
					symbolStartLine: expansion.enclosingSymbol.startLine,
					symbolEndLine: expansion.enclosingSymbol.endLine,
					metadata: {
						enriched,
						...(lspSymbolTimedOut && { lspSymbolTimeout: true }),
						...(lspSymbolOutcome && { lspSymbolOutcome }),
						...(lspSymbolError !== undefined && { lspSymbolError }),
						durationMs: expansion.durationMs,
						budgetMs: EXPANSION_BUDGET_MS,
					},
				});
				const symbolPath = [
					...(enrichedAncestry ?? []).map((a) => a.name),
					enclosingSymbol.name,
				].join(" → ");
				dbg(
					`ts expanded read: ${path.basename(filePath)} ` +
						`lines ${requestedReadOffset}–${requestedReadOffset + requestedReadLimit - 1} ` +
						`→ ${symbolPath} ` +
						`(${expansion.newOffset}–${expansion.newOffset + expansion.newLimit - 1})`,
				);
			}
		} catch {
			// Best-effort only.
		}
		// The expansion awaited tree-sitter, so the record's evidence is read
		// again now, over the range it settled on: the capture is taken after
		// the await, next to the FileTime stamp, as it always was. Only the
		// hashes are needed, so the pass stops after the range.
		readScan = scanFileLines(
			filePath,
			[{ offset: effectiveReadOffset, limit: effectiveReadLimit ?? 1 }],
			{ count: false },
		);
	}

	// Register the host-resolved path at tool_call. This path is load-bearing for
	// the read guard and the observed-mutation settled sweep, including under
	// --no-read-guard. The paired tool_result adds the authoritative delivered
	// range after the host applies EOF and output-cap clipping (#2802 probe 3).
	if (toolName === "read" && filePath && !isExternalOrVendor) {
		const totalLines = readTotalLines;
		const deliveredLimit = effectiveReadLimit ?? 1;
		const lineHashes = readScan?.hashes(effectiveReadOffset, deliveredLimit);
		logToolReadGuardEvent({
			event: "read_pattern",
			sessionId: callSessionId,
			filePath,
			requestedOffset: requestedReadOffset,
			requestedLimit: requestedReadLimit ?? deliveredLimit,
			effectiveOffset: effectiveReadOffset,
			effectiveLimit: deliveredLimit,
			metadata: {
				totalLines,
				isPartial:
					requestedReadLimit != null && requestedReadLimit < totalLines,
				fileKind: detectFileKind(filePath) ?? "unknown",
				fractionRead:
					totalLines > 0
						? Math.round((deliveredLimit / totalLines) * 100) / 100
						: 1,
				expandedByTs: enclosingSymbol !== undefined,
			},
		});
		runtime.readGuardFor(deps.sessionId).recordRead(
			{
				filePath,
				requestedOffset: requestedReadOffset,
				requestedLimit: requestedReadLimit ?? deliveredLimit,
				effectiveOffset: effectiveReadOffset,
				effectiveLimit: deliveredLimit,
				expandedByLsp: enclosingSymbol !== undefined,
				...(enclosingSymbol !== undefined && { enclosingSymbol }),
				turnIndex: runtime.turnIndex,
				writeIndex: runtime.peekWriteIndex(),
				timestamp: Date.now(),
				provisional: true,
				...(lineHashes && { lineHashes }),
				// The call identity keys this capture for the tool_result that
				// supersedes it (unique per call, nested or not). No `toolCallId`: the
				// record showed the agent nothing yet, so no branch move may keep it.
				// A read that errors leaves only this record, and with an identity it
				// licensed an edit after /clone (#4185 round 1, F1).
				...(toolCallId !== undefined && {
					source: `native-read:${toolCallId}:provisional`,
				}),
			},
			// The scan above is the disk capture; recordRead takes none of its own.
			{ captureLineHashes: false },
		);
	}

	// Record the file's complexity baseline at its first touch (#5087): the
	// function table of the bytes on disk before this tool runs. The edit's
	// `tool_result` judges its delta against it and the default branch. The
	// metrics-history snapshot (`/lens-tdi`) is taken from the same measure,
	// until #5090 retires it.
	//
	// #2467: every client-free guard runs FIRST, so a tool call that cannot
	// produce a baseline never loads the analyzer graph. This await used to sit
	// above them and fire on EVERY tool_call — a bash command, a grep, a read
	// of a vendored file, a second read of an already-baselined file all paid
	// the analyzer-module load.
	//
	// `isComplexitySupportedFile` is the LAST of those guards and the one that
	// matters most in a real repo: complexity has node mappings for six
	// grammars, so every .md/.json/.yaml/.css/.java/.sh read is unsupported.
	// Asking the CLIENT (`isSupportedFile`) would mean loading the graph to
	// learn the answer is no — and because only a produced baseline memoizes
	// the file, the same read would pay it again on every repeat. The predicate
	// is the client's own answer, hoisted into `tree-sitter-shared.ts` where it
	// needs nothing but the extension registry; `ComplexityClient.isSupportedFile`
	// delegates to it, so this is not a second copy.
	if (
		!getFlag("no-complexity") &&
		!isExternalOrVendor &&
		filePath &&
		!runtime.complexityBaselines.has(complexityBaselineKey(filePath)) &&
		isComplexitySupportedFile(filePath)
	) {
		// Fail open: no clients means no baseline for this call, counted once in
		// the ledger, and the next touch asks again. A complexity baseline is
		// delta-analysis bookkeeping — it must never be the reason a user's tool
		// call fails or stalls.
		const complexityClient = (
			await requestBootstrapClients({
				reason: "tool-call-complexity-baseline",
				// The pre-dispatch hook. It carries no wall budget in #2523's
				// contract, which is why `LedgerHookKey` names it alongside the
				// budgeted families rather than leaving this site to spell its
				// own axis value (#2557 review F7).
				hook: "tool_call",
				// The ambient slot is populated by tool_result, AFTER this hook has
				// already run, so the live `tool_call` signal is the only one that
				// can release this await when the user presses Escape (#2523 AC4).
				// #2939 round 2 restored this after round 2's own measurement: with
				// the signal absent, an aborted caller waits the demand's whole
				// `BOOTSTRAP_LOAD_TIMEOUT_MS` out and the cancel then surfaces on the
				// ledger as a `timeout` degradation — the exact inversion
				// `requestBootstrapClients`'s `unavailableReason !== "aborted"` guard
				// exists to prevent.
				signal: deps.ctx.signal,
			})
		)?.complexityClient;
		// #5443 review F6: one measure per first touch. The baseline table is
		// the analysis' own keyed rows, not a second parse and walk of the file.
		const analysis = complexityClient
			? await complexityClient.analyzeFile(filePath)
			: undefined;
		// #4220: every write below lands in the call's session (`callSession`,
		// captured at entry) or nowhere.
		if (complexityClient) {
			callSession.guardedWrite(filePath, () =>
				runtime.complexityBaselines.set(
					complexityBaselineKey(filePath),
					captureComplexityBaseline(analysis?.measuredFunctions),
				),
			);
		}
		if (analysis && callSession.isCurrent()) {
			const { captureSnapshot } = await import("./metrics-history.js");
			callSession.guardedWrite(filePath, () =>
				captureSnapshot(filePath, {
					maintainabilityIndex: analysis.maintainabilityIndex,
					cognitiveComplexity: analysis.cognitiveComplexity,
					maxNestingDepth: analysis.maxNestingDepth,
					linesOfCode: analysis.linesOfCode,
					maxCyclomatic: analysis.maxCyclomaticComplexity,
					entropy: analysis.codeEntropy,
				}),
			);
		}
	} else if (
		getFlag("no-complexity") &&
		filePath &&
		isComplexitySupportedFile(filePath)
	) {
		recordDegradationOnce({
			kind: "startup-analyzer-disabled",
			subject: "complexity",
			reason: "skipped (disabled by config)",
		});
	} else if (
		!getFlag("no-complexity") &&
		!isExternalOrVendor &&
		filePath &&
		!isComplexitySupportedFile(filePath)
	) {
		const kind = detectFileKind(filePath);
		if (kind && CODE_KINDS.has(kind)) {
			const language = resolveTreeSitterLanguage(filePath) ?? kind;
			recordDegradationOnce({
				kind: "function-metrics-language-unsupported",
				subject: language,
				reason: `no function-metrics table for ${language}`,
			});
		}
	}

	// --- Read-Before-Edit Guard: check edits ---
	// write = full replacement; no prior read needed (you're starting fresh).
	// edit = partial modification; guard enforced to prevent blind overwrites.
	const isEditOnly = mutation?.kind === "edit";
	const isWriteOrEdit = mutation !== undefined;

	// Track any Write so recordWritten can inject a synthetic read afterward.
	// The agent authored the content (new or overwritten), so it trivially "knows" the file.
	if (
		!isEditOnly &&
		isWriteOrEdit &&
		event.toolName !== "bash" &&
		filePath &&
		!getFlag("no-read-guard")
	) {
		runtime
			.readGuardFor(deps.sessionId)
			.noteCreatedFile(
				filePath,
				runtime.turnIndex,
				runtime.peekWriteIndex(),
				resolveReadEvidenceCorrelationId(event),
			);
	}

	// --- Indentation mismatch correction ---
	// Some models output spaces in oldText when the file uses tabs (or vice versa).
	// Detect this before the read guard runs so a recoverable mismatch does not
	// degrade into a no-line-info allow path.
	if (isEditOnly && filePath) {
		const editInput = (event as { input?: unknown }).input as {
			oldText?: string;
			newText?: string;
			edits?: Array<{ oldText?: string; newText?: string }>;
		};
		type EditIndentTarget = {
			label: string;
			value: string;
			newText: string | undefined;
			apply: (corrected: string) => void;
			applyNewText: (corrected: string) => void;
		};
		const oldTexts: EditIndentTarget[] = editInput.oldText
			? [
					{
						label: "oldText",
						value: editInput.oldText,
						newText: editInput.newText,
						apply: (corrected: string) => {
							editInput.oldText = corrected;
						},
						applyNewText: (corrected: string) => {
							editInput.newText = corrected;
						},
					},
				]
			: (editInput.edits ?? [])
					.map((e, i) =>
						e.oldText
							? {
									label: `edits[${i}].oldText`,
									value: e.oldText,
									newText: e.newText,
									apply: (corrected: string) => {
										e.oldText = corrected;
									},
									applyNewText: (corrected: string) => {
										e.newText = corrected;
									},
								}
							: null,
					)
					.filter((entry): entry is EditIndentTarget => entry !== null);
		// Read the file once; derive the two normalized forms needed by
		// tryCorrectIndentationMismatchFromContent (CRLF and lone CR to LF) and
		// countOldTextMatches / the autopatch bridge (host fuzzy-match space).
		let crlfContent: string | undefined;
		let matchNormalizedContent: string | undefined;
		try {
			const raw = nodeFs.readFileSync(filePath, "utf-8");
			crlfContent = normalizeToLF(raw);
			matchNormalizedContent = normalizeOldTextForMatch(raw);
		} catch {
			// File unreadable — corrections will be skipped gracefully below.
		}

		// --- Pass 0: escaped control-char correction ---
		// Models may write literal \n or \t in oldText (JSON interprets them as actual
		// newline/tab) when the file has the two-character escape sequences (e.g. inside
		// a regex or string literal). Safety gates: original must not match at all;
		// escaped version must match exactly once.
		if (matchNormalizedContent !== undefined) {
			for (const entry of oldTexts) {
				const v = entry.value;
				if (!v.includes("\t") && !v.includes("\n")) continue;
				if (countOldTextMatches(filePath, v, matchNormalizedContent) !== 0)
					continue;
				const escaped = v.replace(/\t/g, "\\t").replace(/\n/g, "\\n");
				if (escaped === v) continue;
				if (
					countOldTextMatches(filePath, escaped, matchNormalizedContent) !== 1
				)
					continue;
				entry.apply(escaped);
				entry.value = escaped;
				logToolReadGuardEvent({
					event: "oldtext_escape_autopatched",
					sessionId: callSessionId,
					filePath,
					metadata: { tool: "edit", label: entry.label },
				});
			}
		}

		// --- Pass 1: trailing whitespace correction ---
		// Editors strip trailing whitespace on save; the model may copy content
		// that had it. Safety gates: the original raw oldText must not already
		// match, and the stripped raw candidate must match exactly once. When
		// trailing empty lines are stripped from oldText, strip the equivalent
		// suffix from newText so the replacement span is not accidentally widened.
		if (crlfContent !== undefined) {
			for (const entry of oldTexts) {
				const patch = computeTrailingWhitespaceOldTextPatch({
					oldText: entry.value,
					newText: entry.newText,
					fileContent: crlfContent,
				});
				if (!patch) continue;
				entry.apply(patch.oldText);
				entry.value = patch.oldText;
				const newTextPatched =
					patch.newText !== undefined && patch.newText !== entry.newText;
				if (newTextPatched) {
					entry.applyNewText(patch.newText!);
					entry.newText = patch.newText;
				}
				logToolReadGuardEvent({
					event: "oldtext_trailing_ws_autopatched",
					sessionId: callSessionId,
					filePath,
					metadata: {
						tool: "edit",
						label: entry.label,
						removedLineTrailingWhitespace: patch.removedLineTrailingWhitespace,
						removedTrailingEmptyLineCount: patch.removedTrailingEmptyLineCount,
						newTextTrailingEmptyLinesPatched: newTextPatched,
					},
				});
				// Bridge: same rationale as the indent autopatch — the
				// trailing-ws patcher only applies when the stripped oldText
				// matches exactly once against the file, so the agent's text
				// reflects real content at the matched span. Register a
				// synthetic read covering it so the read-guard downstream
				// doesn't fire a zero_read block after the verification.
				if (matchNormalizedContent !== undefined) {
					const range = findUniqueMatchLineRange(
						matchNormalizedContent,
						patch.oldText,
					);
					if (range) {
						runtime.readGuardFor(deps.sessionId).recordRead({
							filePath,
							requestedOffset: range.startLine,
							requestedLimit: range.endLine - range.startLine + 1,
							effectiveOffset: range.startLine,
							effectiveLimit: range.endLine - range.startLine + 1,
							expandedByLsp: false,
							turnIndex: runtime.turnIndex,
							writeIndex: 0,
							timestamp: Date.now(),
						});
					}
				}
			}
		}

		const correctedOldTexts = oldTexts
			.map(({ label, value, newText, apply, applyNewText }) => {
				const corrected =
					crlfContent !== undefined
						? tryCorrectIndentationMismatchFromContent(value, crlfContent)
						: tryCorrectIndentationMismatch(value, filePath);
				return corrected === undefined
					? undefined
					: {
							label,
							value,
							newText,
							corrected,
							apply,
							applyNewText,
							currentMatchCount: countOldTextMatches(
								filePath,
								value,
								matchNormalizedContent,
							),
							correctedMatchCount: countOldTextMatches(
								filePath,
								corrected,
								matchNormalizedContent,
							),
							indentationOnly: isIndentationOnlyChange(value, corrected),
						};
			})
			.filter(
				(
					entry,
				): entry is EditIndentTarget & {
					corrected: string;
					currentMatchCount: number;
					correctedMatchCount: number;
					indentationOnly: boolean;
				} => entry !== undefined,
			);
		// Apply safe corrections individually — each edit stands alone.
		// Unsafe corrections (non-indentation-only or ambiguous) fall through
		// to resolveOldTextEdits, which handles them per-edit with proper
		// oldtext_duplicate / oldtext_not_found reporting and partial apply.
		for (const entry of correctedOldTexts) {
			if (
				entry.indentationOnly &&
				entry.currentMatchCount === 0 &&
				entry.correctedMatchCount === 1
			) {
				entry.apply(entry.corrected);
				// The same unique-match span the synthetic-read bridge below
				// resolves, computed once and reused: it also anchors the
				// interior-mask lexer to the real file (#3116 review round 2,
				// F1) so a template literal the oldText fragment crosses the
				// boundary of is read correctly instead of ambiguously — a
				// fragment-only lexer can misread which side of a boundary a
				// line falls on when the fragment doesn't carry the opener or
				// closer that resolves it. Falls back to fragment-only masking
				// inside retargetReplacementIndentation when no unique span is
				// found (file unreadable, or the corrected text isn't unique in
				// the host's fuzzy-match space).
				const matchedRange =
					matchNormalizedContent !== undefined
						? findUniqueMatchLineRange(matchNormalizedContent, entry.corrected)
						: undefined;
				const correctedNewText = entry.newText
					? retargetReplacementIndentation(
							entry.newText,
							entry.value,
							entry.corrected,
							matchNormalizedContent !== undefined && matchedRange
								? {
										content: matchNormalizedContent,
										startLine: matchedRange.startLine,
									}
								: undefined,
						)
					: undefined;
				if (correctedNewText !== undefined) {
					entry.applyNewText(correctedNewText);
				}
				logToolReadGuardEvent({
					event: "oldtext_indent_autopatched",
					sessionId: callSessionId,
					filePath,
					metadata: {
						tool: "edit",
						label: entry.label,
						correctedMatchCount: entry.correctedMatchCount,
						newTextIndentationPatched: correctedNewText !== undefined,
					},
				});
				// Bridge: a unique-match autopatch proves the agent's oldText
				// reflects real content at this span. Register a synthetic read
				// for the matched range so a zero_read block downstream isn't
				// thrown after the autopatch already verified the content.
				if (matchNormalizedContent !== undefined) {
					const range = matchedRange;
					if (range) {
						runtime.readGuardFor(deps.sessionId).recordRead({
							filePath,
							requestedOffset: range.startLine,
							requestedLimit: range.endLine - range.startLine + 1,
							effectiveOffset: range.startLine,
							effectiveLimit: range.endLine - range.startLine + 1,
							expandedByLsp: false,
							turnIndex: runtime.turnIndex,
							writeIndex: 0,
							timestamp: Date.now(),
						});
					}
				}
			}
		}
	}
	// #5160: a provider's replay (`isProviderReplayCall`) is a card for work
	// that ran before it arrived, built-in `edit` replays included, so the
	// guard has nothing left to protect and its refusal only reddens the card.
	if (
		isEditOnly &&
		filePath &&
		!getFlag("no-read-guard") &&
		!isProviderReplayCall(event)
	) {
		const readGuard = runtime.readGuardFor(deps.sessionId);
		const isExistingFile =
			typeof readGuard?.isNewFile !== "function" ||
			!readGuard.isNewFile(filePath);
		if (readGuard && isExistingFile && !isExternalOrVendor) {
			const guardArgs = [
				filePath,
				callSessionId,
				readGuardCorrelationId,
				runtime.partialApplyRecords,
				readGuard.contentMatchesLastRead(filePath),
			] as const;
			let guardLines = getTouchedLinesForGuard(event, ...guardArgs);
			const {
				preflightError,
				preflightDetails,
				alreadyAppliedEdits,
				partiallyApplicable,
				editBatchSummary,
			} = guardLines;
			if (preflightError) {
				// #5120: a partial apply never writes from tool_call. It hands the
				// host edit the matched subset, at the exact span bytes, so every
				// later tool_call handler sees what will be written and can refuse
				// it; the tool_result, found by the call's own input, tells the
				// agent what applied. `partiallyApplicable` is never empty: the
				// preflight returns it only when an edit passed.
				if (!partiallyApplicable) {
					if (!editBatchSummary) logBlockedEditSummary("preflight");
					return { block: true, reason: preflightError };
				}
				const input = (event as { input?: unknown }).input as {
					edits?: unknown;
				};
				// Recorded before the rewrite: a throw after it reaches the outer
				// catch, which lets the call run, and its tool_result must still
				// report what the host edit did.
				runtime.markToolCallPartialApply(input, {
					applied: partiallyApplicable.map((edit) => ({
						oldText: edit.oldText,
						newText: edit.newText,
						originalIndex: edit.originalIndex,
					})),
					preflightError,
					...(preflightDetails && { preflightDetails }),
					...(alreadyAppliedEdits && { alreadyAppliedEdits }),
					...(editBatchSummary && { summary: editBatchSummary }),
				});
				input.edits = partiallyApplicable.map((edit) => ({
					oldText: edit.appliedSpanText,
					newText: edit.newText ?? "",
				}));
				// The subset is now an ordinary edit: the checks below judge it,
				// and the in-flight expectation names what it will write. Each
				// `oldText` is the exact bytes of a span that matched once, so it
				// re-resolves; were it not to, the host edit refuses the batch
				// whole and the tool_result reports "Batch not applied".
				guardLines = getTouchedLinesForGuard(event, ...guardArgs);
				noteAgentCallStart(
					toolCallId,
					filePath,
					expectationFromToolInput(input, "edit"),
				);
				logToolReadGuardEvent({
					event: "edit_partial_apply",
					sessionId: callSessionId,
					filePath,
					metadata: {
						appliedCount: partiallyApplicable.length,
						appliedIndices: formatBoundedEditIndexes(
							boundedEditIndexes(
								partiallyApplicable.map((edit) => edit.originalIndex),
							),
						),
						requestedTotal: requestedEditTotal,
						rewrittenForHostEdit: true,
					},
				});
			}
			const { touchedLines, editRanges, contentMatchValidated } = guardLines;
			logToolReadGuardEvent({
				event: "edit_check_started",
				sessionId: callSessionId,
				filePath,
				metadata: {
					tool: mutation?.kind ?? "edit",
					touchedLines: touchedLines ?? null,
					isExistingFile,
				},
			});
			// #3525: read before the verdict, whose session_authored path stamps.
			const fileTimeMoved = readGuard.fileTimeMoved?.(filePath) === true;
			const verdict =
				typeof readGuard.checkEdit === "function"
					? readGuard.checkEdit(filePath, touchedLines, editRanges, {
							skipSnapshotCheck: !!contentMatchValidated,
							oldTextResolved: !!contentMatchValidated,
						})
					: { action: "allow" as const };
			// #3525: an edit that passes a moved FileTime leaves it moved.
			if (fileTimeMoved && toolCallId !== undefined)
				runtime.markToolCallFileTimeStale(toolCallId);
			// Content-verified range-stale relocation: the lines the agent meant
			// to edit moved (read-time line hashes uniquely match the new spot),
			// so re-target the positional edit to where the content now lives
			// instead of dead-ending. Safe because the hashes prove the new span
			// IS the intended content — the same guarantee that lets
			// pi-hashline-readmap auto-apply. Single-range only (set by the guard).
			if (verdict.relocation) {
				const relocated = relocateEditRange(
					(event as { input?: unknown }).input,
					verdict.relocation.from,
					verdict.relocation.to,
				);
				if (relocated) {
					const [toStart, toEnd] = verdict.relocation.to;
					runtime.readGuardFor(deps.sessionId).recordRead({
						filePath,
						requestedOffset: toStart,
						requestedLimit: toEnd - toStart + 1,
						effectiveOffset: toStart,
						effectiveLimit: toEnd - toStart + 1,
						expandedByLsp: false,
						turnIndex: runtime.turnIndex,
						writeIndex: 0,
						timestamp: Date.now(),
					});
					logToolReadGuardEvent({
						event: "edit_range_relocated",
						sessionId: callSessionId,
						filePath,
						metadata: {
							tool: "edit",
							from: verdict.relocation.from,
							to: verdict.relocation.to,
						},
					});
					// Relocation applied — let the re-targeted edit proceed.
				} else if (verdict.action === "block") {
					logBlockedEditSummary("range_relocated_blocked");
					return { block: true, reason: verdict.reason };
				}
			} else if (verdict.action === "block") {
				logBlockedEditSummary("read_guard_blocked");
				return {
					block: true,
					reason: verdict.reason,
				};
			} else if (toolCallId !== undefined) {
				// #3523: the edit lands at the agent's own line numbers, so its
				// tool_result may record the written lines as read. A relocated
				// edit is not marked (#3760): its next edit, at the agent's own
				// numbering, would pass against the record on the wrong line of
				// the agent's text (formal/read-guard OwnEditRelocInsertRecorded).
				runtime.markToolCallEditInPlace(toolCallId);
			}
		}
	}

	// --- Pre-write duplicate detection ---
	// Check if new content redefines functions that already exist elsewhere.
	// Uses cachedExports (populated at session_start via ast-grep scan).
	// Test files are exempt on both sides: two test files that each define a
	// local helper of the same name are not a duplicate, and "import instead"
	// is wrong advice between them. A refused write there also tends to be
	// routed around through the shell, which skips every other check.
	if (
		isWriteOrEdit &&
		runtime.cachedExports.size > 0 &&
		!(filePath && isTestFileName(filePath))
	) {
		const newContent = getNewContentFromToolCall(event);
		if (newContent) {
			const dupeWarnings: string[] = [];
			const exportRe =
				/export\s+(?:async\s+)?(?:function|class|const|let|type|interface)\s+(\w+)/g;
			// Read current on-disk content once so we can check whether the file
			// being written already owns a given export (e.g. it IS the source and
			// another file merely re-exports from it). cachedExports only tracks one
			// file per name — whichever was scanned first — so a re-exporter can
			// win the slot and incorrectly shadow the original definition.
			let currentFileExports: Set<string> | undefined;
			if (filePath && nodeFs.existsSync(filePath)) {
				try {
					const currentContent = nodeFs.readFileSync(filePath, "utf-8");
					currentFileExports = new Set<string>();
					for (const m of currentContent.matchAll(exportRe)) {
						currentFileExports.add(m[1]);
					}
				} catch {
					// non-fatal — fall back to no current-export knowledge
				}
			}
			for (const match of newContent.matchAll(exportRe)) {
				const name = match[1];
				const existingFile = runtime.cachedExports.get(name);
				if (
					existingFile &&
					!isTestFileName(existingFile) &&
					!pathsEqual(existingFile, filePath) &&
					!currentFileExports?.has(name)
				) {
					dupeWarnings.push(
						`\`${name}\` already exists in ${showPath(toolBaseDir(runtime.projectRoot), existingFile)}`,
					);
				}
			}
			if (dupeWarnings.length > 0) {
				return {
					block: true,
					reason:
						"🔴 STOP - Redefining existing export(s). Import instead:\n" +
						dupeWarnings.map((w) => "  • " + w).join("\n"),
				};
			}
		}
	}

	// #4483: last, so only a call every pi-lens guard allowed pays for it. A
	// tool pi-lens learned from one observation names no span either (#5553).
	if (isWriteOrEdit && !isExternalOrVendor)
		await captureWriterSeeds(
			[filePath],
			writerSeedDeps(deps),
			mutation.provenance === "learned",
			"disk",
		);
}

/** The seed capture's view of a `tool_call`: its session, flags and signal. */
function writerSeedDeps(deps: ToolCallDeps): WriterSeedDeps {
	return {
		projectRoot: deps.runtime.projectRoot,
		session: deps.runtime.captureSessionGeneration(),
		getFlag: deps.getFlag,
		signal: deps.ctx.signal,
		hook: "tool_call",
	};
}

/**
 * #5553: the files a writer other than a classified host `write` or `edit`
 * names before it changes them, as absolute paths (they may not exist):
 * a bash command's written paths; an applied `ast_grep_replace`'s `paths`; the
 * file an applied LSP rename's symbol sits in (its importers are not named,
 * an accepted residual); and the one path an unclassified tool names, when
 * the observational net would arm for it (a tool not known to be read-only
 * and not yet seen clean: a `read` or `grep` names a path too).
 */
function namedWriterPaths(deps: ToolCallDeps, toolName: string): string[] {
	const { event, ctx, runtime } = deps;
	const input = ((event as { input?: unknown }).input ?? {}) as Record<
		string,
		unknown
	>;
	const resolve = (raw: unknown): string[] => {
		const resolved =
			typeof raw === "string"
				? resolveToolCallFilePath(raw, ctx.cwd, runtime.projectRoot)?.path
				: undefined;
		return resolved === undefined ? [] : [resolved];
	};
	if (toolName === "bash")
		return typeof input.command === "string"
			? extractWrittenPathsFromCommand(
					input.command,
					runtime.projectRoot || process.cwd(),
				)
			: [];
	if (toolName === "ast_grep_replace")
		return input.apply === true && Array.isArray(input.paths)
			? input.paths.flatMap(resolve)
			: [];
	if (toolName === "lsp_navigation")
		return input.operation === "rename" && input.apply === true
			? resolve(getToolCallRawFilePath(toolName, event))
			: [];
	return shouldRunOpaqueRecovery(
		toolName,
		opaquePrescanRoot(ctx.cwd, runtime.projectRoot),
	) && shouldArmObservationForTool(toolName)
		? resolve(readMutationPathField(event))
		: [];
}

/**
 * #5553: the named paths a capture is worth running for: existing regular
 * files, each once, without the ones dispatch never analyses (a gitignored
 * file, a vendor path, a file outside the project), as the host-edit site
 * skips them. A file the write creates has no bytes to seed, and a skipped
 * capture would log a row for every `echo > new.ts`.
 */
function namedWriterTargets(
	filePaths: readonly string[],
	projectRoot: string,
): string[] {
	return [...new Set(filePaths)].filter((candidate) => {
		try {
			return (
				nodeFs.statSync(candidate).isFile() &&
				!isExternalOrVendorFile(candidate, projectRoot) &&
				!isPathIgnoredByProject(candidate, projectRoot, false)
			);
		} catch {
			// none: a path that cannot be stat'd has no bytes to seed.
			return false;
		}
	});
}
