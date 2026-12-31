/**
 * Post-write pipeline for pi-lens
 *
 * Extracted from index.ts tool_result handler.
 * Runs sequentially on every file write/edit:
 *   1. Secrets scan (blocking — early exit)
 *   2. Auto-format (Biome, Prettier, Ruff, gofmt, etc.)
 *   3. Auto-fix (Biome --write, Ruff --fix, ESLint --fix)
 *   4. LSP file sync (open/update in LSP servers)
 *   5. Dispatch lint (type errors, security rules)
 *   6. Test runner (run corresponding test file)
 *   7. Cascade diagnostics (other files with errors, LSP only)
 */

import { decideHeld, type HeldAnswer } from "./blocker-ledger.js";
import { owedRestaters } from "./owed-restatement.js";
import { resolveLensToolName, type LensToolHost } from "./tool-config.js";
import {
	admitBlockerReplay,
	type BlockerReplayCommit,
	unconfirmedBlockerNote,
} from "./finding-delivery-gate.js";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import type { PiLensFlagSource } from "./lens-config.js";
import { hashFileBytes, stampContentBytes } from "./content-stamp.js";
import { PathKeyedMap } from "./path-keyed-map.js";
import {
	normalizeEphemeralMapKey,
	normalizeMapKey,
	realpathOrResolve,
	toDisplayPath,
} from "./path-utils.js";
import { resolveProjectRoot } from "./tool-cwd.js";
import {
	inlineBlockerLines,
	formatBlockerPlaces,
	noteSuffix,
	stillUnfixedLine,
	inlineBlockerSources,
} from "./inline-blocker-fields.js";
import { applyInlineBlockerPolicy } from "./inline-blocker-dispositions.js";
import {
	recordFromDispatchDiagnostic,
	type ActionableWarningRecord,
} from "./actionable-warnings.js";
import {
	recordFromCodeQualityDiagnostic,
	type CodeQualityWarningRecord,
} from "./code-quality-warnings.js";
import type { BiomeClient } from "./biome-client.js";
import {
	admitWidgetDiagnosticsWrite,
	getFileDiagnostics,
	recordDiagnostics,
	toBusEntries,
} from "./widget-state.js";
import { writeOrderToken } from "./write-ordering-guard.js";
import { getDiagnosticLogger } from "./diagnostic-logger.js";
import { getDiagnosticTracker } from "./diagnostic-tracker.js";
import {
	crossLaneKey,
	ANY_POSITION,
	foldSpace,
	hashText,
	recordedFindingsStillReported,
	retainRecordedFindings,
} from "./finding-identity.js";
import { reportsSameProblem } from "./dispatch/rule-id-normalize.js";
import { type AnalysisAnchor, stampLineHashes } from "./line-alignment.js";
import { anchorToPriorAnalysis } from "./prior-analysis-anchor.js";
import { loadDispatchIntegration } from "./dispatch/lazy.js";
import { asksOldErrorFixes, inFileBeforeNote } from "./dispatch/late-delta.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import {
	openFindings,
	splitLateRows,
	unknownNewnessLine,
	splitTold,
	type toldBlocker,
	toldBlockerRows,
	sectionId,
	type ToldRow,
	type ToldTopic,
	type TranscriptView,
} from "./transcript-delivery.js";
import {
	type AvailabilityLatch,
	classifyProbeFailure,
	createAvailabilityLatch,
	describeProbeEvidence,
	logAvailabilityDecision,
	startHostStallSampler,
	resolveRubocopCommand,
	resolveBoundPathToolCommand,
	resolveToolCommand,
	resolveToolCommandWithInstallFallback,
} from "./dispatch/runners/utils/runner-helpers.js";
import {
	findMarkdownlintConfigFiles,
	markdownlintCli2DeclineReason,
	markdownlintConfigBase,
	findToolConfig,
	hasToolConfig,
} from "./tool-config-presence.js";
import {
	verdictRunnerIds,
	verdictSourceIds,
	checkedWholeFile,
	type Diagnostic,
	type PiAgentAPI,
	spanOverlapsModifiedRanges,
	recordedUnchecked,
} from "./dispatch/types.js";
import {
	crossFileRowLabel,
	formatDiagnostics,
	formatPromotionNotes,
	MAX_SHOWN_FINDINGS,
	type RenderedFor,
	WARNINGS_AS_ERRORS_PROMOTION_NOTE,
} from "./dispatch/utils/format-utils.js";
import { detectFileKind, getFileKindLabel } from "./file-kinds.js";
import {
	detectFileChangedAfterCommand,
	getProjectIgnoreMatcher,
	isExcludedDirName,
} from "./file-utils.js";
import type { FormatService } from "./format-service.js";
import type { GenerationHandle } from "./generation-guard.js";
import { resolveAnalysisRoot, type AnalysisRootMode } from "./analysis-root.js";
import { getProjectTrustState, PROJECT_CODE_REFUSED } from "./project-trust.js";
import { unadmittedSpawnRoot } from "./session-repository.js";
import { emitBounded } from "./bounded-telemetry.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "./env-utils.js";
import { logLatency } from "./latency-logger.js";
import { truncateForLedger } from "./ledger-bounds.js";
import { type PostAutofixNotice } from "./post-autofix-notice.js";
import { emitLensAnalysisComplete } from "./lens-events.js";
import { publishFilesTouched } from "./bus-publish.js";
import {
	publishDiagnostics,
	wasPreviouslyReportedDirty,
} from "./diagnostics-publish.js";
import { loadLspService } from "./lsp-lazy.js";
import { clearGraphCache } from "./review-graph/builder.js";
import { classifyTreeSitterWasmError } from "./tree-sitter-client.js";
import { BoundedLruCache } from "./bounded-cache.js";
import type { RuffClient } from "./ruff-client.js";
import { RUNTIME_CONFIG } from "./runtime-config.js";
import type { WordIndex } from "./word-index.js";
import { getAmbientAbortSignal, safeSpawnAsync } from "./safe-spawn.js";
import { probeToolAsync } from "./tool-probe.js";
import {
	type FixRunReport,
	renderFixRunLoss,
	runWithFixRestore,
} from "./fix-run-restore.js";
import { bounded } from "./deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "./hook-budgets.js";
import type { LedgerHookKey } from "./hook-budgets.js";
import { enabledAuxiliaryLspServerIds } from "./dispatch/auxiliary-lsp.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import {
	type FileMutationHold,
	holdFileMutationQueue,
} from "./file-mutation-queue.js";
import { establishToolAgreement } from "./tool-agreement.js";
import { dropFindingsForMissingPaths } from "./advisory-provenance.js";
import {
	getAutofixPolicyForFile,
	hasKtfmtConfig,
	hasKtlintConfig,
	getRubocopCommand,
	markdownlintConfigArgs,
	optionSafeTargetArg,
} from "./tool-policy.js";
import type { OwnWriteHold } from "./own-write-blockers.js";
import type { CascadeCapture, PathSetLike } from "./runtime-coordinator.js";
import { exceedsLspSyncLimits } from "./lsp/content-limits.js";
import { surfaceHandlerCrash } from "./session-event-guard.js";
import type { DriftDisposition } from "./lsp/document-drift.js";

const LSP_SPAWN_BUDGET_MS = RUNTIME_CONFIG.pipeline.lspSpawnBudgetMs;
const AUTOFIX_CHANGED_FILE_SCAN_LIMIT = 5000;

/**
 * Hard ceiling for the pre-dispatch LSP sync (`resyncLspFile`). The sync sends a
 * didChange/didOpen; that write can backpressure indefinitely when the language
 * server's stdin isn't being drained (a wedged/CPU-bound server), which would
 * hang the whole edit with no per-call bound — client acquisition is capped, but
 * the notify write is not. So the sync is abandoned after this budget (the edit
 * proceeds; the dispatch LSP runner, which has its own 30s cap, still tries).
 */
function lspSyncBudgetMs(): number {
	return positiveIntEnv("PI_LENS_LSP_SYNC_BUDGET_MS", 3000, MAX_TIMER_DELAY_MS);
}

type FileSnapshot = Map<string, { mtimeMs: number; size: number }>;

// Files stat'd between event-loop yields. The walk stays on the tool_result
// hot path; yielding every N keeps its longest synchronous stretch well under
// the <50ms hook-burst budget even at the AUTOFIX_CHANGED_FILE_SCAN_LIMIT cap.
const SNAPSHOT_YIELD_EVERY = 500;

// Scan one directory's entries into `snapshot`, pushing walkable subdirs onto
// `stack`. Yields to the event loop every SNAPSHOT_YIELD_EVERY files (shared
// `counter`) so a single huge directory can't hold the loop. Excluded/ignored
// dirs are not descended; ignored/vanished files are skipped.
async function snapshotDirInto(
	dir: string,
	ignoreMatcher: ReturnType<typeof getProjectIgnoreMatcher>,
	stack: string[],
	snapshot: FileSnapshot,
	counter: { n: number },
): Promise<void> {
	let entries: nodeFs.Dirent[];
	try {
		// Async (#1137): a synchronous per-directory read blocks the loop for the
		// whole stall on a slow cloud-backed (OneDrive) directory; fs.promises
		// keeps this tool_result-path walk off the event loop.
		entries = await nodeFs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (
				!isExcludedDirName(entry.name) &&
				!ignoreMatcher.isIgnored(fullPath, true)
			) {
				stack.push(fullPath);
			}
			continue;
		}
		if (!entry.isFile()) continue;
		if (ignoreMatcher.isIgnored(fullPath, false)) continue;
		try {
			const stat = await nodeFs.promises.stat(fullPath);
			snapshot.set(path.resolve(fullPath), {
				mtimeMs: stat.mtimeMs,
				size: stat.size,
			});
		} catch {
			// ignore vanished files
		}
		if (++counter.n % SNAPSHOT_YIELD_EVERY === 0) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
}

// Exported for the event-loop occupancy guard (#361/#368): an O(files) walk on
// the tool_result autofix path, bounded by AUTOFIX_CHANGED_FILE_SCAN_LIMIT and
// chunk-yielding every SNAPSHOT_YIELD_EVERY files so it never blocks the TUI.
export async function snapshotProjectFiles(
	root: string,
): Promise<FileSnapshot> {
	const snapshot: FileSnapshot = new Map();
	const projectRoot = path.resolve(root);
	const ignoreMatcher = getProjectIgnoreMatcher(projectRoot);
	// #703: prime the tracked-files set once before the walk so a tracked file
	// matching a `.gitignore`/global pattern still shows up in the autofix
	// snapshot. Fail-open on no-git/spawn failure.
	await ignoreMatcher.ensureTrackedIndex();
	const stack = [projectRoot];
	const counter = { n: 0 };
	while (stack.length > 0 && snapshot.size < AUTOFIX_CHANGED_FILE_SCAN_LIMIT) {
		await snapshotDirInto(
			stack.pop()!,
			ignoreMatcher,
			stack,
			snapshot,
			counter,
		);
	}
	return snapshot;
}

async function diffProjectSnapshot(
	root: string,
	before: FileSnapshot,
): Promise<string[]> {
	const after = await snapshotProjectFiles(root);
	const changed = new Set<string>();
	for (const [filePath, next] of after) {
		const prev = before.get(filePath);
		if (prev?.mtimeMs !== next.mtimeMs || prev?.size !== next.size) {
			changed.add(filePath);
		}
	}
	for (const filePath of before.keys()) {
		if (!after.has(filePath)) changed.add(filePath);
	}
	return [...changed].sort((a, b) => a.localeCompare(b));
}

// --- Types ---

export interface PipelineContext {
	/** Root classification is carried from the single analysis-root seam. */
	analysisRootMode?: AnalysisRootMode;
	/** #6599: what the session's transcript still shows. Absent: tell in full. */
	transcript?:
		| Pick<
				TranscriptView,
				| "showsSection"
				| "showsLast"
				| "shownFindings"
				| "showsRow"
				| "shownInFull"
				| "toldBefore"
		  >
		| undefined;
	/** Live tool_result signal for aggregate formatter and dispatch bounds. */
	signal?: AbortSignal;
	filePath: string;
	/** Language/tool root used for runner execution and config resolution. */
	cwd: string;
	/** Authoritative workspace root used for project-wide policy and state. */
	projectRoot?: string;
	toolName: string;
	/** Receipt-time decision; never infer it again here. */
	autofixMode?: "immediate" | "deferred";
	/**
	 * Whether this producer explicitly owns the bytes as an agent-authored
	 * mutation. Opaque observation is still analyzed, but it cannot authorize
	 * pi-lens writers or edit-directed finding delivery (#3226).
	 */
	allowAutonomousWriters?: boolean;
	/**
	 * #5616: whether the authorship covers the bytes and not only their
	 * blockers. pi-lens's own writers (format, autofix) run only then. A script
	 * write credited for its blockers sets it false: no pre-write check covered
	 * its bytes. Omitted: `allowAutonomousWriters`.
	 */
	bytesAuthored?: boolean;
	/**
	 * #5616: for a run without authorship, what pi-lens knows of the write,
	 * which the withheld line states. Omitted: `changed`.
	 */
	withheldEvidence?: WithheldEvidence;
	modifiedRanges?: { start: number; end: number }[];
	/**
	 * #4484 round 2: the file's recorded inline blockers before this run, read
	 * when the dispatch returns. A recorded blocker leaves the record only when
	 * a conclusive observation from its own source shows it gone.
	 */
	priorInlineBlockers?: () => readonly Diagnostic[] | undefined;
	/**
	 * #4484 round 3: the anchor of the file's last applied inline verdict,
	 * read before the dispatch. It places each recorded blocker's line in the
	 * current bytes (R2) and names the lines a run without a verdict still
	 * owes, which join this run's range (R4).
	 */
	priorAnalysisAnchor?: () => AnalysisAnchor | undefined;
	/**
	 * #5998: keeps the records of files this run's own writers rewrite without
	 * re-checking them: a package-wide fixer's siblings, and this file when a
	 * formatter outlives its bound and writes after the dispatch.
	 */
	ownWrite?: OwnWriteHold;
	telemetry?: {
		model: string;
		sessionId: string;
		turnIndex: number;
		writeIndex: number;
		/**
		 * #3540 r2: the order turn `writeIndex` was drawn in
		 * (`RuntimeCoordinator.writeOrderTurn`). Unlike `turnIndex` it never
		 * restarts at a session reset, so it, not `turnIndex`, orders writes
		 * into stores that outlive the session (the widget).
		 */
		orderTurn?: number;
		/** Raw model id / provider, separate from the combined `model` display
		 * string above — worklog attribution (#1448) wants the two apart. */
		modelId?: string;
		provider?: string;
	};
	/**
	 * #3830: receives the notice for agent edits a whole-package fixer
	 * overwrote and its restore could not put back. It fires after the pipeline
	 * has returned, because the restore waits for pi's queue entries; the host
	 * queues it as an advisory for the agent's next turn. Absent: the notice is
	 * dropped, the degradation record still lands.
	 */
	onFixRunLoss?: (notice: string) => void;
	/** pi.getFlag accessor */
	getFlag: (name: string, filePath?: string) => boolean | string | undefined;
	/**
	 * Optional: resolve which config tier (cli/project/global/default) decided
	 * a mutation flag's value, for provenance in dbg/skip logs (#792). Absent
	 * ⇒ logs omit the `source=` suffix (existing tests that don't wire this
	 * through keep passing unchanged).
	 */
	getFlagSource?: (name: string, filePath?: string) => PiLensFlagSource;
	/** #5165: live hook-delivery state, read when findings are logged. */
	inlineDeliveryAvailable?: () => boolean;
	/** Debug logger */
	dbg: (msg: string) => void;
	/**
	 * RuntimeCoordinator sequence state, threaded to the deferred cascade so the
	 * review-graph builder can skip its per-build O(project) walk+stat sweep when
	 * only pi-observed edits occurred since the last build (#451). `projectSeq` is
	 * a function (not a captured number) because the cascade runs AFTER this
	 * pipeline returns (#450) — it must read the CURRENT seq at build time.
	 * Absent ⇒ builder behaves exactly as before (full sweep).
	 */
	seqState?: {
		projectSeq: () => number;
		getFilesChangedSince: (seq: number) => string[];
	};
	/** Current turn_end cascade settle start, or undefined outside that wait. */
	turnEndCascadeSettleStart?: () => number | undefined;
	/**
	 * Live reference to `runtime.wordIndex` (#348 phase 2), threaded to the
	 * deferred cascade so it can update the warm in-memory word index at the
	 * same seam as the graph rebuild. `null`/absent ⇒ documented no-op (see
	 * `updateWordIndexForCascade` in dispatch/integration.ts) — never a
	 * synchronous build here.
	 */
	wordIndex?: WordIndex | null;
	/** Debounced-persist hook fired after a successful per-edit update. */
	onWordIndexUpdated?: (index: WordIndex) => void;
	/**
	 * #3512: the session current when this pipeline was dispatched, handed to
	 * the deferred cascade so a touch it records after a same-cwd replacement
	 * is dropped. Absent ⇒ the cascade records unguarded.
	 */
	sessionGeneration?: GenerationHandle;
	/** #6296: the session scope and cascade cell object captured at dispatch. */
	cascadeOwner?: CascadeCapture;
	/**
	 * #3506: draws a fresh `telemetry.writeIndex` when the bytes this pipeline
	 * analyses are not the bytes its handler's token was drawn for. #3559: with
	 * the turn it is drawn in, which is later than the handler's when the
	 * pipeline outlived its turn.
	 */
	nextWriteIndex?: () => {
		turnIndex: number;
		orderTurn: number;
		writeIndex: number;
	};
}

export interface PipelineDeps {
	biomeClient: BiomeClient;
	ruffClient: RuffClient;
	getFormatService: () => FormatService;
	fixedThisTurn: PathSetLike;
}

export interface PipelineResult {
	/** Text to append to tool_result content */
	output: string;
	/** True if blocking diagnostics/tests were found */
	hasBlockers: boolean;
	/**
	 * Cascade diagnostics (errors in OTHER files caused by this edit).
	 * Runs concurrently AFTER the edit returns — the pipeline no longer awaits it,
	 * so it is off the write hot path. Intentionally NOT included in output;
	 * settled (bounded) and surfaced at turn_end so mid-refactor intermediate
	 * errors don't derail the agent. Never rejects (see the `.catch` below).
	 */
	cascadePromise?: Promise<import("./cascade-types.js").CascadeRun>;
	/** True if secrets found — block the agent */
	isError: boolean;
	/** True if file was modified by format/autofix */
	fileModified: boolean;
	/**
	 * True only when this run's whole delivery is the `✓ <lang> clean` line, a
	 * language server answered for the file (`DispatchResult.verdict` holds `lsp`)
	 * and the run recorded no finding for it (#4734 r3 state table, row 14).
	 * False on every other path: a finding, a fix, a format notice, an error, a
	 * non-blocking finding behind the clean line, a run no language server
	 * answered (`--no-lsp`, a CLI primary, a fallback linter, a deferred or
	 * silent server). Required, so no producer can leave it to be read as
	 * clean. A consumer never re-derives it from `output` (#4734 review F1).
	 */
	checkedClean: boolean;
	/** Hash captured after this pipeline's own writes, before analysis awaits. */
	postWriteStateHash?: string;
	/** #3506: the write token the analysis was recorded under. */
	writeIndex?: number;
	/** #3559: the order turn `writeIndex` was drawn in (#3540 r2). */
	orderTurn?: number;
	/** #3503: `Date.now()` taken before the bytes the analysis ran on were read. */
	analysisReadAtMs?: number;
	/** Files modified by pi-lens format/autofix, including side-effect files. */
	changedFiles?: string[];
	/**
	 * #6599: what `output` tells, for the transcript's reader: the general texts
	 * given in full, and the file's open blockers by how the output names them.
	 * `findings` is absent when the file has none and had none.
	 */
	told?: {
		/** #6623: `output` is only the clean line. */
		allClear?: boolean;
		sections: string[];
		topics: ToldTopic[];
		/** #6625: the errors that do not block, as `output` tells them. */
		rows: ToldRow[];
		findings?: Omit<Parameters<typeof toldBlocker>[1], "file" | "cut">;
	};
	/** Blocking-only formatted output for turn_end re-surfacing if agent didn't fix */
	inlineBlockerSummary?: string;
	/**
	 * #1561 F1: the distinct `tool` ids that raised the blockers in
	 * `inlineBlockerSummary`. Blockers span every runner, not just the language
	 * server, so a later verdict has to prove it covers these before it may
	 * retire the record (see `retireInlineBlockerOnConfirmedClean`).
	 */
	inlineBlockerSources?: string[];
	/**
	 * #1641 remainder: the 1-based cited lines of the blockers behind
	 * `inlineBlockerSummary`, carried structurally instead of re-parsed from the
	 * rendered text later. Cheap here — `dispatchResult.blockers` already has
	 * `.line` on each diagnostic from this same dispatch; re-deriving it by
	 * regexing the summary string at turn end would be the re-derivation-vs-
	 * correlation screen's exact failure shape (a line embedded in prose is not
	 * reliably parseable, and dispatcher-side rendering changes would silently
	 * break it). Omits entries with no line (a blocker that doesn't cite one,
	 * e.g. a whole-file secret finding).
	 */
	inlineBlockerLines?: number[];
	/**
	 * #3246: the blocking diagnostics `inlineBlockerSummary` was rendered from,
	 * carried structurally so a LATER `lens_diagnostic_mark` can be applied to
	 * the record at turn end. Without them the turn-end replay had only the
	 * rendered string and no diagnostic identity to anchor a disposition
	 * against, so a marked finding re-surfaced on every subsequent turn
	 * (`clients/inline-blocker-dispositions.ts`). Deliberately the SAME array
	 * `blockerOutput` was rendered from — cross-file blockers included — so the
	 * re-render of an unmarked record is byte-identical to the stored summary.
	 */
	inlineBlockerDiagnostics?: Diagnostic[];
	/**
	 * G2 (PR #5909 verify): every row of `inlineBlockerDiagnostics` is a carried
	 * promoted warning the turn-end disposition policy suppresses. The record
	 * keeps the rows and is recorded already judged (`policySuppressed`), so it
	 * does not hold the commit gate shut until the turn ends.
	 */
	inlineBlockerPolicySuppressed?: true;
	/**
	 * Content baseline of the bytes the analysis read (#3574): the inline blocker
	 * record's `recordedHash` when the result carries blockers, and what a clean
	 * result without authorship is compared against before it may clear such a
	 * record (#4137 round 3). Absent when the file was unreadable or over the
	 * baseline cap.
	 */
	inlineBlockerFileContent?: { size: number; sha256: string };
	/**
	 * #5998: for a run without authorship (#3226), the blocking rows it still
	 * holds (its observation and the recorded rows it carried), stamped like
	 * `inlineBlockerDiagnostics`. It births no record; a refused clear re-arms
	 * the file's existing record at these rows (`rearmOnReobservation`).
	 */
	reobservedBlockerDiagnostics?: Diagnostic[];
	/**
	 * #4484: how many blockers this run's observation still holds after the
	 * deleted-path gate, new or held back by the delta, whether or not the run
	 * may deliver them. `clearInlineBlockers` refuses a clear while it is
	 * non-zero, so a run without authorship (#3226) cannot retire a record
	 * about a blocker that is still there.
	 */
	currentBlockerCount?: number;
	/**
	 * #5108: the one line a run without authorship (#3226) ends with when it
	 * holds blockers it withheld from the STOP block and the record: names the
	 * file, the count and (#5616) each blocker's line and rule, and asks for a
	 * fix only if the agent's call wrote the file. `output` carries the same line, so
	 * the all-clear never renders over a blocker; this copy is what a host that
	 * abandoned the handler (`index.ts`' tool_result bound) queues for the
	 * agent's next context. Absent when nothing was withheld.
	 */
	withheldBlockerLine?: string;
	/**
	 * #5788 review F4: the replay latch write this run's blocker line asks for
	 * (`admitBlockerReplay`). The tool result commits it only when it is
	 * delivered (`commitBlockerReplay`), so an abandoned delivery latches
	 * nothing.
	 */
	blockerReplayCommit?: BlockerReplayCommit;
	/**
	 * #4733 r5 G3: how many blocking findings the observation still holds that
	 * the #4483 seed called pre-existing (`DispatchResult.preExisting`). Absent
	 * when there are none. Not part of `currentBlockerCount`, which governs this
	 * session's own entry; only the verdict that clears another session's section
	 * reads it.
	 */
	preExistingBlockerCount?: number;
	/**
	 * #4733 r1 F2: true only when this dispatch checked the whole file as far
	 * as this checkout can (`checkedWholeFile`). Absent on every return that
	 * dispatched nothing. The commit gate's record lets a clean write of a file
	 * drop another session's section for it only on such a run.
	 */
	fileVerdictComplete?: true;
	/**
	 * #5020: the runners that reached a verdict on this run's bytes
	 * (`verdictRunnerIds`). A row of another file's record that names THIS file
	 * is retired only by a runner in this list, so a skipped, failed or
	 * inconclusive one cannot speak for it.
	 */
	verdictRunnerIds?: string[];
	/**
	 * #5812 r5: `verdictRunnerIds` plus the auxiliary servers that answered
	 * these bytes (`verdictSourceIds`): the sources whose pending
	 * cascade rows on this file the write speaks for.
	 */
	verdictSourceIds?: string[];
	/**
	 * #4484 round 3: the anchor the inline verdict this run hands on is about
	 * (the analysed bytes' line hashes and the lines still owed). The caller
	 * stores it only when that verdict applied. Absent when the bytes are over
	 * the hash cap and no line is owed.
	 */
	analysisAnchor?: AnalysisAnchor;
	/** Fixable warning diagnostics introduced by this pipeline run. */
	actionableWarnings?: ActionableWarningRecord[];
	/** Non-fixable code-quality warnings introduced/touched by this pipeline run. */
	codeQualityWarnings?: CodeQualityWarningRecord[];
	/**
	 * Raw dispatch diagnostics surfaced this run (blockers + warnings + fixed),
	 * for #484 turn-summary collection. Same list `recordDiagnostics`/the
	 * diagnostic logger already consume — not a new collection path.
	 */
	diagnostics?: Diagnostic[];
	/** Immediate-mode formatters that actually changed this file this run. */
	formattersUsed?: string[];
	/** Count of autofix violations resolved this run (dispatch --fix runners). */
	fixedCount?: number;
	/** `tool:count` labels for autofix tools that ran this run. */
	autofixTools?: string[];
	/** The target's bytes after an immediate autofix. */
	postMutation?: { filePath: string; content: string; source: "autofix" };
	/**
	 * Data for the post-autofix "the file on disk changed" notice (#1590).
	 *
	 * The pipeline renders no sentence of its own here: only `handleToolResult`
	 * knows the text the agent sent. Present when auto-format or autofix changed
	 * content.
	 */
	postAutofixNotice?: PostAutofixNotice;
}

// --- Phase timing helpers ---

interface PhaseTracker {
	start(name: string): void;
	end(name: string, metadata?: Record<string, unknown>): void;
}

function createPhaseTracker(toolName: string, filePath: string): PhaseTracker {
	const phases: Array<{
		name: string;
		startTime: number;
		ended: boolean;
	}> = [];

	return {
		start(name: string) {
			phases.push({ name, startTime: Date.now(), ended: false });
		},
		end(name: string, metadata?: Record<string, unknown>) {
			const p = phases.find((x) => x.name === name && !x.ended);
			if (p) {
				p.ended = true;
				logLatency({
					type: "phase",
					toolName,
					filePath,
					phase: name,
					durationMs: Date.now() - p.startTime,
					metadata,
				});
			}
		},
	};
}

// --- ESLint autofix helpers ---

/**
 * eslint autofix availability, per cwd + PATH. The verdict is owned by the
 * shared availability latch (#1494): a `missing` / `non-installable` outcome
 * sticks for the session, a timeout expires on a cooldown and is re-probed, so
 * one stalled probe cannot silently stop autofixing a project's JS/TS.
 */
const ESLINT_FIX_PROBE_BUDGET_MS = 5000;

const _eslintCache = new BoundedLruCache<
	string,
	{ latch: AvailabilityLatch; bin: string | null }
>(32);

/**
 * Run eslint --fix on a file. Runs a single spawn and diffs the file before/after,
 * same idiom as the other autofix helpers below. Exit code 1 (unfixable problems
 * remain) is allowed because fixes may still have been applied; only exit code 2
 * (config/fatal error) is treated as failure.
 * Returns 1 if the file changed, 0 if ESLint is not configured / not available /
 * made no changes.
 */
async function tryEslintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const userHasConfig = hasToolConfig("eslint", cwd);
	if (!userHasConfig) return 0;
	// PATH is part of command resolution; include it so an install or PATH
	// refresh cannot leave a negative eslint result live for the session.
	const cacheKey = `${path.resolve(cwd)}|${process.env.PATH ?? ""}`;
	let cached = _eslintCache.get(cacheKey);
	if (!cached) {
		cached = { latch: createAvailabilityLatch(), bin: null };
		_eslintCache.set(cacheKey, cached);
	}
	if (cached.latch.read() === null) {
		const candidate = resolveToolCommand(cwd, "eslint") ?? "eslint";
		// The budget is enforced by a HOST-side timer, so a stalled event loop
		// expires it while eslint is still healthy. Measure the overlapping stall
		// and hand it to the classifier, exactly like the runner path: without it a
		// host-stall timeout is re-caused as `probe-timeout` and gets the escalating
		// 30s→300s cooldown instead of the 5s host-stall one (#1467).
		const stallSampler = startHostStallSampler();
		const startedAt = Date.now();
		let check: Awaited<ReturnType<typeof safeSpawnAsync>>;
		let hostStallMs: number;
		try {
			check = await safeSpawnAsync(candidate, ["--version"], {
				timeout: ESLINT_FIX_PROBE_BUDGET_MS,
				cwd,
			});
		} finally {
			hostStallMs = stallSampler.stop();
		}
		const elapsedMs = Date.now() - startedAt;
		const decisionCwd = path.resolve(cwd);
		if (!check.error && check.status === 0) {
			cached.bin = candidate;
			cached.latch.noteAvailable();
			logAvailabilityDecision(
				{
					tool: "eslint",
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs,
					latched: true,
					hostStallMs,
					budgetMs: ESLINT_FIX_PROBE_BUDGET_MS,
					classifiedBy: "probe",
					evidence: describeProbeEvidence(check, "eslint"),
				},
				decisionCwd,
			);
		} else {
			cached.bin = null;
			const { outcome, cause, evidence } = classifyProbeFailure(check, {
				hostStallMs,
				command: "eslint",
			});
			const retryAfterMs = cached.latch.noteUnavailable(outcome, cause);
			logAvailabilityDecision(
				{
					tool: "eslint",
					verdict: "unavailable",
					outcome,
					cause,
					elapsedMs,
					latched: retryAfterMs === 0,
					hostStallMs,
					...(retryAfterMs > 0 && { retryAfterMs }),
					budgetMs: ESLINT_FIX_PROBE_BUDGET_MS,
					classifiedBy: "probe",
					evidence,
				},
				decisionCwd,
			);
		}
	}
	if (cached.latch.read() !== true || !cached.bin) return 0;
	const cmd = cached.bin;
	if (writeHold) await writeHold.acquire();

	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		["--fix", "--no-error-on-unmatched-pattern", filePath],
		cwd,
	);
}

/**
 * #5851: package-wide fixers run only in a trusted project that explicitly opts
 * in via `autofix.packageWide=true` (`--lens-package-wide-autofix`, default off).
 */
const PACKAGE_WIDE_AUTOFIX_TOOLS = new Set(["rust-clippy", "dart-analyze"]);

class AutofixTrustRefused extends Error {}

/**
 * #5851: one trust rule for every target writer. The writer takes the hold
 * after command resolution, so the check after `acquire` sees a trust change
 * that happened while the tool resolved. The pipeline still owns `release`.
 */
function trustGatedHold(
	toolName: string,
	inner: FileMutationHold | undefined,
): FileMutationHold {
	return {
		async acquire() {
			await inner?.acquire();
			if (refuseUntrustedAutofix(toolName)) throw new AutofixTrustRefused();
		},
		enter: (writer) => inner?.enter(writer) ?? Promise.resolve(),
		release: () => inner?.release(),
	};
}

function refuseUntrustedAutofix(toolName: string): boolean {
	if (getProjectTrustState() === "trusted") return false;
	recordDegradationOnce({
		kind: "autofix-agreement-unavailable",
		subject: `autofix:${toolName}`,
		reason: `the project is not trusted for ${toolName} config execution`,
	});
	const root = unadmittedSpawnRoot();
	recordDegradationOnce({
		kind: "trust-refusal",
		subject:
			root === undefined ? toolName : `${toolName}:${realpathOrResolve(root)}`,
		reason: PROJECT_CODE_REFUSED,
	});
	return true;
}

async function tryStylelintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "stylelint");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();

	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		["--fix", "--allow-empty-input", filePath],
		cwd,
	);
}

async function trySqlfluffFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "sqlfluff");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();

	const args = ["fix", "--force", filePath];
	if (!hasToolConfig("sqlfluff", cwd)) {
		args.splice(2, 0, "--dialect", "ansi");
	}
	return detectFileChangedAfterCommand(filePath, cmd, args, cwd);
}

async function tryRubocopFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const resolved = await resolveRubocopCommand(getRubocopCommand(cwd), cwd);
	if (!resolved) return 0;
	if (writeHold) await writeHold.acquire();

	return detectFileChangedAfterCommand(
		filePath,
		resolved.cmd,
		// --force-exclusion: a file named here is corrected past the config's
		// `AllCops.Exclude` without it (#6741).
		[...resolved.args, "-a", "--no-color", "--force-exclusion", filePath],
		cwd,
	);
}

async function tryKtlintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "ktlint");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();

	return detectFileChangedAfterCommand(filePath, cmd, ["-F", filePath], cwd);
}

async function tryKtfmtFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	// Config-first: the autofix policy only reaches here when the project opted
	// into ktfmt, so the registry resolver honors that gate. ktfmt writes the
	// formatted file in place and exits 0; treat any byte change as the fix.
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "ktfmt");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();
	const absPath = path.resolve(cwd, filePath);
	return detectFileChangedAfterCommand(filePath, cmd, [absPath], cwd);
}

async function tryGolangciLintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	// Config-first: the autofix policy only reaches here when a .golangci.* config
	// exists. The registry resolver honors that gate (won't auto-install a
	// config-first tool). golangci-lint exits non-zero when issues remain after
	// --fix, so allow its issue-found codes.
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "golangci-lint");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();
	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		["run", "--fix", filePath],
		cwd,
	);
}

async function tryDetektFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const configPath = findToolConfig("detekt", cwd)?.file;
	if (!configPath) return 0;
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "detekt");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();
	const absPath = path.resolve(cwd, filePath);
	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		["--auto-correct", "--input", absPath, "--config", configPath],
		cwd,
	);
}

async function tryMarkdownlintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
	pathCommand?: string,
): Promise<number> {
	const cmd =
		pathCommand ??
		(await resolveToolCommandWithInstallFallback(cwd, "markdownlint"));
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();
	if (pathCommand) {
		const agreement = establishToolAgreement("markdownlint", cwd);
		if (agreement.decision !== "decline" || !agreement.pathFallback) {
			recordDegradationOnce({
				kind: "autofix-agreement-unavailable",
				subject: "node:markdownlint",
				reason: "the project evidence changed before markdownlint could run",
			});
			return 0;
		}
	}
	const discovery = findMarkdownlintConfigFiles(cwd);
	// An unusable config name is a decline on both routes, never "no config"
	// (#5891 r5); discovery recorded its reason.
	if (discovery && "unusable" in discovery) return 0;
	const selectedConfigs = discovery?.files;
	if (pathCommand && !selectedConfigs) {
		recordDegradationOnce({
			kind: "autofix-agreement-unavailable",
			subject: "node:markdownlint",
			reason: "the project config changed before markdownlint could run",
		});
		return 0;
	}
	// CLI2 loads both config families, so each effective file is admitted on
	// its own; one family never hides the other's checks (#5891 r4).
	for (const selectedConfig of selectedConfigs ?? []) {
		const decline = markdownlintCli2DeclineReason(selectedConfig);
		if (decline !== undefined) {
			// Each decline cause names itself (F13): size cap, executable
			// config, unparseable file, globs rule — not one shared reason.
			recordDegradationOnce({
				kind: "autofix-agreement-unavailable",
				subject: "node:markdownlint",
				reason: decline,
			});
			return 0;
		}
	}
	// The run uses the base discovery checked, with or without a config there:
	// CLI2's top-level options come from its cwd (#5891 r6).
	const fixCwd = markdownlintConfigBase(cwd);
	const targetArg = optionSafeTargetArg(fixCwd, filePath);
	if (
		// On POSIX a backslash is a filename character, which the target
		// builder would turn into a separator and so name another file.
		(path.sep === "/" && path.relative(fixCwd, filePath).includes("\\")) ||
		!/^[A-Za-z0-9_./-]+$/.test(targetArg) ||
		targetArg.split("/").includes("..")
	) {
		recordDegradationOnce({
			kind: "autofix-agreement-unavailable",
			subject: "node:markdownlint",
			reason: "the markdownlint target cannot be passed as a safe glob",
		});
		return 0;
	}
	// Shared config-args seam (#1247): the lint runner consumes the same
	// builder, so the bare --fix here can never fall back to markdownlint's
	// default all-rules-on config again (the whole-file CHANGELOG/AGENTS
	// reformat + `#946` → `# 946` corruption).
	// markdownlint-cli2 --fix exits non-zero when unfixable violations remain.
	// #5544 round 2: the target comes from the same builder as the lint runner, so
	// `--fix` names the file the way cli2's `ignores` can see it (an absolute
	// target in a `.claude/` lane selected nothing: `Linting: 0 files`, and the
	// fixable finding stayed fixable). Change detection keeps the absolute path.
	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		[
			"--no-globs",
			...(pathCommand ? [] : markdownlintConfigArgs(cwd)),
			"--fix",
			targetArg,
		],
		fixCwd,
	);
}

async function tryOxlintFix(
	filePath: string,
	cwd: string,
	writeHold?: FileMutationHold,
): Promise<number> {
	const cmd = await resolveToolCommandWithInstallFallback(cwd, "oxlint");
	if (!cmd) return 0;
	if (writeHold) await writeHold.acquire();
	return detectFileChangedAfterCommand(
		filePath,
		cmd,
		["--fix", optionSafeTargetArg(cwd, filePath)],
		cwd,
	);
}

/** What a whole-package fixer's restore could not put back, as display paths (#3598). */
interface FixRunLoss {
	lost: string[];
	possiblyLost: string[];
}

function displayLoss(
	cwd: string,
	restoring: Promise<FixRunReport>,
): Promise<FixRunLoss> {
	return restoring.then((report) => ({
		lost: report.lost.map((f) => toRunnerDisplayPath(cwd, f)),
		possiblyLost: report.possiblyLost.map((f) => toRunnerDisplayPath(cwd, f)),
	}));
}

/**
 * Hand a settled restore's loss to `ctx.onFixRunLoss`, detached from the
 * pipeline's result. Total: a callback that throws is a debug line, never an
 * unhandled rejection (AGENTS.md shape 53).
 */
function deliverFixRunLoss(
	restoring: Promise<FixRunLoss>,
	ctx: Pick<PipelineContext, "onFixRunLoss" | "dbg">,
): void {
	void restoring
		.then((loss) => {
			if (loss.lost.length > 0 || loss.possiblyLost.length > 0)
				ctx.onFixRunLoss?.(renderFixRunLoss(loss));
		})
		.catch((failure: unknown) =>
			ctx.dbg(
				`fix-run loss notice failed: ${failure instanceof Error ? failure.message : String(failure)}`,
			),
		);
}

interface WholePackageFixOutcome {
	changedFiles: string[];
	/**
	 * The restore of agent edits the fixer overwrote (#3598). It started after
	 * the project diff and takes pi's queue entry for each sibling (#3830), so
	 * the caller awaits it only after the target's hold is released.
	 */
	restoring?: Promise<FixRunReport>;
}

/**
 * What a whole-package fixer changed, minus the agent's own edits (#3598). An
 * agent-edited file is the agent's change, restored or not; counting it would
 * report a restored file as an autofix result.
 */
async function wholePackageChangedFiles(
	root: string,
	before: FileSnapshot,
	agentEdited: readonly string[],
): Promise<string[]> {
	// The diff is the answer whatever the tool's exit code: a fixer that
	// rewrites files and then exits nonzero changed them (#5417).
	const edited = new Set(agentEdited);
	const changed = await diffProjectSnapshot(root, before);
	return changed.flatMap((file) => (edited.has(file) ? [] : [file]));
}

async function tryRustClippyFix(
	filePath: string,
	sessionRoot: string,
	writeHold?: FileMutationHold,
): Promise<WholePackageFixOutcome> {
	const none = { changedFiles: [] };
	const check = await probeToolAsync("cargo", ["--version"], { timeout: 5000 });
	if (check.error || check.status !== 0) return none;

	// #4689 item 6: the crate the file lives in, from its identity; the
	// directory of a file link is the link's crate. #6086: the Rust language row.
	const cargoDir = resolveProjectRoot(filePath, "language:rust")?.root;
	if (!cargoDir) return none;
	if (writeHold) await writeHold.acquire();

	const before = await snapshotProjectFiles(cargoDir);
	const { result: changedFiles, restoring } = await runWithFixRestore(
		{
			tool: "rust-clippy",
			extension: ".rs",
			candidates: before.keys(),
			sessionRoot,
		},
		() =>
			safeSpawnAsync(
				"cargo",
				["clippy", "--fix", "--allow-dirty", "--allow-staged", "-q"],
				{ timeout: 30000, cwd: cargoDir },
			),
		(_result, agentEdited) =>
			wholePackageChangedFiles(cargoDir, before, agentEdited),
	);
	return { changedFiles, restoring };
}

async function tryDartFix(
	filePath: string,
	sessionRoot: string,
	writeHold?: FileMutationHold,
): Promise<WholePackageFixOutcome> {
	const none = { changedFiles: [] };
	const check = await probeToolAsync("dart", ["--version"], { timeout: 5000 });
	if (check.error || check.status !== 0) return none;

	const pubspecDir = resolveProjectRoot(filePath, "language:dart")?.root;
	if (!pubspecDir) return none;
	if (writeHold) await writeHold.acquire();

	const before = await snapshotProjectFiles(pubspecDir);
	const { result: changedFiles, restoring } = await runWithFixRestore(
		{
			tool: "dart-analyze",
			extension: ".dart",
			candidates: before.keys(),
			sessionRoot,
		},
		() =>
			safeSpawnAsync("dart", ["fix", "--apply"], {
				timeout: 30000,
				cwd: pubspecDir,
			}),
		(_result, agentEdited) =>
			wholePackageChangedFiles(pubspecDir, before, agentEdited),
	);
	return { changedFiles, restoring };
}

// --- Pipeline phase helpers ---

export async function runAutofix(
	filePath: string,
	cwd: string,
	getFlag: PipelineContext["getFlag"],
	dbg: PipelineContext["dbg"],
	deps: Pick<PipelineDeps, "biomeClient" | "ruffClient" | "fixedThisTurn">,
	getFlagSource?: PipelineContext["getFlagSource"],
	writeHold?: FileMutationHold,
	sessionRoot = cwd,
	ownWrite?: OwnWriteHold,
): Promise<{
	fixedCount: number;
	autofixTools: string[];
	attemptedTools: string[];
	changedFiles: string[];
	needsContentRefresh: boolean;
	/**
	 * Display paths of files a whole-package fixer overwrote an agent edit of
	 * (unrestorable), or where one may not have survived (#3598). The restore
	 * takes pi's queue entry for each sibling (#3830): await this only after
	 * `writeHold` is released.
	 */
	restoring?: Promise<FixRunLoss> | undefined;
	skipReason?: string;
}> {
	if (resolveAnalysisRoot(filePath, sessionRoot) === "adopted") {
		emitBounded(
			"adopted_root_writer_skipped",
			`${filePath}:autofix`,
			{
				filePath,
				durationMs: 0,
				metadata: { writer: "autofix" },
			},
			{ ledgerKind: "adopted-root-writer-skipped", risingEdgePer: "identity" },
		);
		return {
			fixedCount: 0,
			autofixTools: [],
			attemptedTools: [],
			changedFiles: [],
			needsContentRefresh: false,
			skipReason: "adopted_root",
		};
	}
	const { biomeClient, ruffClient, fixedThisTurn } = deps;
	const noAutofix = getFlag("no-autofix", filePath);
	let fixedCount = 0;
	const autofixTools: string[] = [];
	const attemptedTools: string[] = [];
	const changedFiles = new Set<string>();
	const restorings: Promise<FixRunLoss>[] = [];
	// #5851 r2: a writer refused by a mid-hold trust loss is an attempt, not a
	// skip; the phase record carries a reason only when nothing was fixed.
	let trustRefused = false;
	const markTargetChanged = () => changedFiles.add(path.resolve(filePath));
	let needsContentRefresh = false;

	if (fixedThisTurn.has(filePath)) {
		dbg(`autofix: skipped for ${filePath} (already fixed this turn)`);
		return {
			fixedCount,
			autofixTools,
			attemptedTools,
			changedFiles: [],
			needsContentRefresh,
			skipReason: "already_fixed_this_turn",
		};
	}

	if (noAutofix) {
		const source = getFlagSource?.("no-autofix", filePath);
		dbg(
			`autofix: skipped for ${filePath} (--no-autofix${source ? `, source=${source}` : ""})`,
		);
		return {
			fixedCount,
			autofixTools,
			attemptedTools,
			changedFiles: [],
			needsContentRefresh,
			skipReason: "disabled_by_flag",
		};
	}

	const autofixContext = {
		hasEslintConfig: hasToolConfig("eslint", cwd),
		hasStylelintConfig: hasToolConfig("stylelint", cwd),
		hasSqlfluffConfig: hasToolConfig("sqlfluff", cwd),
		hasRubocopConfig: hasToolConfig("rubocop", cwd),
		hasBiomeConfig: hasToolConfig("biome", cwd),
		hasGolangciConfig: hasToolConfig("golangci-lint", cwd),
		hasDetektConfig: hasToolConfig("detekt", cwd),
		hasKtfmtConfig: hasKtfmtConfig(cwd),
		hasKtlintConfig: hasKtlintConfig(cwd),
		hasOxlintConfig: hasToolConfig("oxlint", cwd),
	};
	const autofixPolicy = getAutofixPolicyForFile(filePath, autofixContext);
	// The policy already carries its preference; asking the owner again would
	// resolve the same policy twice per write.
	const preferredAutofixTools = autofixPolicy?.safe
		? autofixPolicy.preferredTools
		: [];

	dbg(
		`autofix: policy for ${filePath} -> ${autofixPolicy?.defaultTool ?? "none"} ` +
			`(preferred: ${preferredAutofixTools.join(",") || "none"}, gate: ${autofixPolicy?.gate ?? "none"}, safe: ${autofixPolicy?.safe ? "yes" : "no"})`,
	);

	if (!autofixPolicy) {
		dbg(`autofix: no policy for ${filePath}`);
		return {
			fixedCount,
			autofixTools,
			attemptedTools,
			changedFiles: [],
			needsContentRefresh,
			skipReason: "no_policy",
		};
	}

	if (!autofixPolicy.safe || preferredAutofixTools.length === 0) {
		dbg(`autofix: no safe preferred tools for ${filePath}`);
		return {
			fixedCount,
			autofixTools,
			attemptedTools,
			changedFiles: [],
			needsContentRefresh,
			skipReason: "no_safe_tools",
		};
	}

	// #3506: a fixer rewrites the file in place, so it runs inside pi's
	// per-file mutation queue. Each branch enters the queue only once its tool
	// is resolved, so an availability probe or an install never holds pi's
	// edits back.
	for (const toolName of preferredAutofixTools) {
		attemptedTools.push(toolName);
		if (refuseUntrustedAutofix(toolName)) continue;
		if (
			PACKAGE_WIDE_AUTOFIX_TOOLS.has(toolName) &&
			!getFlag("lens-package-wide-autofix", filePath)
		) {
			dbg(
				`autofix: ${toolName} skipped (requires autofix.packageWide=true in .pi-lens.json)`,
			);
			continue;
		}
		const gated = trustGatedHold(toolName, writeHold);
		let settleOwnWrite: (() => void) | undefined;
		const hold: FileMutationHold = {
			...gated,
			// #5998: every fixer below acquires right before it writes.
			async acquire() {
				await gated.acquire();
				settleOwnWrite = ownWrite?.(
					filePath,
					PACKAGE_WIDE_AUTOFIX_TOOLS.has(toolName),
				);
			},
		};
		try {
			const agreement = establishToolAgreement(toolName, cwd, {
				named: autofixPolicy.named === true,
			});
			if (
				agreement.decision === "decline" &&
				agreement.pathFallback &&
				!/^[A-Za-z0-9_./-]+$/.test(optionSafeTargetArg(cwd, filePath))
			) {
				const refusal =
					"the markdownlint target cannot be passed as a safe glob";
				dbg(`autofix: ${toolName} declined (${refusal})`);
				recordDegradationOnce({
					kind: "autofix-agreement-unavailable",
					subject: agreement.subject,
					reason: refusal,
				});
				continue;
			}
			const pathCommand =
				agreement.decision === "decline" && agreement.pathFallback
					? await resolveBoundPathToolCommand(toolName, cwd)
					: null;
			if (agreement.decision === "decline" && !pathCommand) {
				const reason = agreement.pathFallback
					? "the project config exists but no usable markdownlint command was found on PATH"
					: agreement.reason;
				dbg(`autofix: ${toolName} declined (${reason})`);
				recordDegradationOnce({
					kind: "autofix-agreement-unavailable",
					subject: agreement.subject,
					reason,
				});
				continue;
			}

			if (toolName === "ruff") {
				const ruffResolution = ruffClient.isPythonFile(filePath)
					? await ruffClient.resolveCommandForFile(filePath, cwd)
					: undefined;
				if (!ruffResolution || ruffResolution.command === null) {
					dbg(`autofix: ruff unavailable for ${filePath}`);
					continue;
				}
				if (hold) await hold.acquire();
				const result = await ruffClient.fixFileAsync(
					filePath,
					cwd,
					ruffResolution.command,
				);
				if (result.success && result.fixed > 0) {
					fixedCount += result.fixed;
					autofixTools.push(`ruff:${result.fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: ruff fixed ${result.fixed} issue(s) in ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "biome") {
				const biomeReady = biomeClient.isSupportedFile(filePath)
					? await biomeClient.ensureAvailable()
					: false;
				if (!biomeReady) {
					dbg(`autofix: biome unavailable or unsupported for ${filePath}`);
					continue;
				}
				if (hold) await hold.acquire();
				const result = await biomeClient.fixFileAsync(filePath, cwd);
				if (result.success && result.fixed > 0) {
					fixedCount += result.fixed;
					autofixTools.push(`biome:${result.fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: biome fixed ${result.fixed} issue(s) in ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "eslint") {
				const eslintFixed = await tryEslintFix(filePath, cwd, hold);
				if (eslintFixed > 0) {
					fixedCount += eslintFixed;
					autofixTools.push(`eslint:${eslintFixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: eslint fixed ${eslintFixed} issue(s) in ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "stylelint") {
				const stylelintFixed = await tryStylelintFix(filePath, cwd, hold);
				if (stylelintFixed > 0) {
					fixedCount += stylelintFixed;
					autofixTools.push(`stylelint:${stylelintFixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(
						`autofix: stylelint fixed ${stylelintFixed} issue(s) in ${filePath}`,
					);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "sqlfluff") {
				const sqlfluffFixed = await trySqlfluffFix(filePath, cwd, hold);
				if (sqlfluffFixed > 0) {
					fixedCount += sqlfluffFixed;
					autofixTools.push(`sqlfluff:${sqlfluffFixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(
						`autofix: sqlfluff fixed ${sqlfluffFixed} issue(s) in ${filePath}`,
					);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "rubocop") {
				const rubocopFixed = await tryRubocopFix(filePath, cwd, hold);
				if (rubocopFixed > 0) {
					fixedCount += rubocopFixed;
					autofixTools.push(`rubocop:${rubocopFixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: rubocop fixed ${rubocopFixed} issue(s) in ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "ktlint") {
				const ktlintFixed = await tryKtlintFix(filePath, cwd, hold);
				if (ktlintFixed > 0) {
					fixedCount += ktlintFixed;
					autofixTools.push(`ktlint:${ktlintFixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: ktlint fixed ${ktlintFixed} issue(s) in ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "rust-clippy") {
				const clippy = await tryRustClippyFix(filePath, sessionRoot, hold);
				const clippyChangedFiles = clippy.changedFiles;
				if (clippy.restoring)
					restorings.push(displayLoss(cwd, clippy.restoring));
				if (clippyChangedFiles.length > 0) {
					fixedCount += clippyChangedFiles.length;
					autofixTools.push(`rust-clippy:${clippyChangedFiles.length}`);
					fixedThisTurn.add(filePath);
					for (const changedFile of clippyChangedFiles)
						changedFiles.add(changedFile);
					dbg(
						`autofix: rust-clippy changed ${clippyChangedFiles.length} file(s) from ${filePath}`,
					);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "dart-analyze") {
				const dart = await tryDartFix(filePath, sessionRoot, hold);
				const dartChangedFiles = dart.changedFiles;
				if (dart.restoring) restorings.push(displayLoss(cwd, dart.restoring));
				if (dartChangedFiles.length > 0) {
					fixedCount += dartChangedFiles.length;
					autofixTools.push(`dart-analyze:${dartChangedFiles.length}`);
					fixedThisTurn.add(filePath);
					for (const changedFile of dartChangedFiles)
						changedFiles.add(changedFile);
					dbg(
						`autofix: dart fix changed ${dartChangedFiles.length} file(s) from ${filePath}`,
					);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "golangci-lint") {
				const fixed = await tryGolangciLintFix(filePath, cwd, hold);
				if (fixed > 0) {
					fixedCount += fixed;
					autofixTools.push(`golangci-lint:${fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: golangci-lint fixed ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "detekt") {
				const fixed = await tryDetektFix(filePath, cwd, hold);
				if (fixed > 0) {
					fixedCount += fixed;
					autofixTools.push(`detekt:${fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: detekt --auto-correct fixed ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "ktfmt") {
				const fixed = await tryKtfmtFix(filePath, cwd, hold);
				if (fixed > 0) {
					fixedCount += fixed;
					autofixTools.push(`ktfmt:${fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: ktfmt formatted ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "markdownlint") {
				const fixed = await tryMarkdownlintFix(
					filePath,
					cwd,
					hold,
					pathCommand ?? undefined,
				);
				if (fixed > 0) {
					fixedCount += fixed;
					autofixTools.push(`markdownlint:${fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: markdownlint --fix fixed ${filePath}`);
					needsContentRefresh = true;
				}
				continue;
			}

			if (toolName === "oxlint") {
				const fixed = await tryOxlintFix(filePath, cwd, hold);
				if (fixed > 0) {
					fixedCount += fixed;
					autofixTools.push(`oxlint:${fixed}`);
					fixedThisTurn.add(filePath);
					markTargetChanged();
					dbg(`autofix: oxlint --fix fixed ${filePath}`);
					needsContentRefresh = true;
				}
			}
		} catch (err) {
			// none: refuseUntrustedAutofix already recorded autofix-agreement-unavailable before throwing AutofixTrustRefused
			if (!(err instanceof AutofixTrustRefused)) throw err;
			trustRefused = true;
			dbg(`autofix: ${toolName} declined (project trust changed)`);
		} finally {
			settleOwnWrite?.();
		}
	}

	if (attemptedTools.length > 0 && autofixTools.length === 0) {
		dbg(
			`autofix: attempted ${attemptedTools.join(",")} for ${filePath}, but no fixes were applied`,
		);
	}

	return {
		fixedCount,
		autofixTools,
		attemptedTools,
		changedFiles: [...changedFiles],
		needsContentRefresh,
		...(trustRefused && fixedCount === 0
			? { skipReason: "trust_refused" as const }
			: {}),
		restoring:
			restorings.length > 0
				? Promise.all(restorings).then((losses) => ({
						lost: losses.flatMap((loss) => loss.lost),
						possiblyLost: losses.flatMap((loss) => loss.possiblyLost),
					}))
				: undefined,
	};
}

/**
 * #3528 r1 F1: what `resyncLspFile` did; every early return names its own
 * reason. `synced`: `touchFile` reached a client and every server's notify
 * queue took this content (a write still in flight past its own timeout is
 * named in that touch's `lsp_touch_file` row). `not-sent` (#3528 r2): it
 * reached no client (none could start). `superseded` (#3528 r2): a server's
 * queue did not send it, because a newer read was already sent, the path was
 * closing, or the client was dead.
 */
export type LspResyncOutcome =
	| "synced"
	| "not-sent"
	| "superseded"
	| "failed"
	| "abandoned"
	| "no-lsp"
	| "up-to-date"
	| "too-large"
	| "unsupported"
	| "aborted";

/**
 * #3576 R1: resync `filePath` only where a live client of the current service
 * already holds it open, from a fresh read of the disk; never build a service,
 * never spawn. For a drain whose session or LSP service was replaced: the next
 * session may already hold the file (a read-warm touch), and the drain's write
 * would otherwise leave that document behind the disk until the next drift
 * sweep. `resyncGitChangedFiles` owns the held-only filter and the drift read.
 *
 * #3828 r3: the drain wrote these bytes, so the push is a save, as in
 * `resyncLspFile` (#3405: a save-triggered server recompiles on didSave and on
 * nothing else). The answer is the drift pass's disposition of F, or
 * `no-service` when no current service exists to hold it.
 */
export async function resyncHeldLspDocument(
	filePath: string,
): Promise<DriftDisposition | "no-service"> {
	const service = (await loadLspService()).peekLSPService();
	if (!service) return "no-service";
	const dispositions = await service.resyncGitChangedFiles([filePath], {
		saved: true,
	});
	// Empty only from a destroyed service, which `resetLSPService` unpublishes
	// before it shuts it down.
	return dispositions.get(filePath) ?? "no-service";
}

/**
 * #3828, #3858: a formatter its bound gave up on writes F when its child
 * settles, after the caller synced the bytes from before. Chain one
 * `resyncHeldLspDocument` onto `settled` (the run's `FormatSummary.abandoned`):
 * a reaction on a promise the formatter already owns, so it parks no awaiting
 * task and holds no queue entry or timer, and a run that never settles leaves
 * it inert. Held-only in every case, current session or not: it opens no file
 * and spawns no server, and it reads no ambient abort signal (another turn's
 * Escape must not stop it). It never stamps the read guard or a `FileTime`,
 * so the formatter's bytes stay unseen by the agent. The row names what
 * happened to F; a throw is one bounded `hook-handler-crash` and no rethrow:
 * nothing awaits this. A `format_late_resync_chained` row (#3873) marks the
 * give-up at chain time, for both callers, so a never-settling formatter is
 * countable by file.
 */
export function chainLateFormatResync(
	settled: Promise<unknown>,
	which: "deferred" | "inband",
	row: { toolName: string; filePath: string; startedAt: number },
	dbg: PipelineContext["dbg"],
): Promise<void> {
	const inband = which === "inband";
	const logLate = (outcome: string) => {
		const common = {
			type: "phase" as const,
			toolName: row.toolName,
			filePath: row.filePath,
			// Time since the original write row began: it overlaps the formatter
			// phase already recorded and is not the resync's own work (#5379).
			ageMs: Date.now() - row.startedAt,
			metadata: { outcome },
		};
		// One row per caller (#3828 the deferred drain, #3858 the in-band
		// pipeline): they share one stated meaning, what became of F.
		if (inband) logLatency({ ...common, phase: "inband_format_late_resync" });
		else logLatency({ ...common, phase: "deferred_format_late_resync" });
	};
	// #3873 F1: the give-up itself, one row per file at chain time. The late
	// rows below come only when the formatter settles; a formatter that never
	// does, or an Escape, left no per-file record of the give-up at all.
	// Bound: one per abandoned formatter run.
	logLatency({
		type: "phase",
		phase: "format_late_resync_chained",
		toolName: row.toolName,
		filePath: row.filePath,
		// The formatter's age at the give-up; it has not finished (#5379).
		ageMs: Date.now() - row.startedAt,
		metadata: { which },
	});
	return settled
		.then(async () => {
			logLate(await resyncHeldLspDocument(row.filePath));
		})
		.catch((err) => {
			surfaceHandlerCrash(
				inband ? "inband-format-late-resync" : "deferred-format-late-resync",
				err,
				{ dbg, rethrow: false },
			);
			logLate("failed");
		});
}

export async function resyncLspFile(
	filePath: string,
	fileContent: string,
	needsContentRefresh: boolean,
	lspSyncCompleted: boolean,
	getFlag: PipelineContext["getFlag"],
	dbg: PipelineContext["dbg"],
	/** #3481: `performance.now()` taken before `fileContent` was read. */
	readStamp?: number,
): Promise<LspResyncOutcome> {
	if (getFlag("no-lsp")) return "no-lsp";
	if (!needsContentRefresh && lspSyncCompleted) return "up-to-date";

	// #3405 r2: the bound is `clients/lsp/content-limits.ts` now, shared with the
	// dispatch runner and the didSave payload. THIS call stays: a file past the
	// bound is not synced to the server AT ALL, which is a stricter policy than
	// the save seam's (drop the redundant text, still send the save) and the one
	// a post-write sync owes — removing it would start writing whole-file
	// didOpen frames for files this pipeline has always refused.
	const limitCheck = exceedsLspSyncLimits(fileContent);
	if (limitCheck.tooLarge) return "too-large";

	try {
		const lspService = (await loadLspService()).getLSPService();
		if (lspService.supportsLSP(filePath)) {
			// Push the final post-format/post-fix content through touchFile (not the
			// bare openFile) so it registers in the touch-debounce map via
			// markTouched. The dispatch-lsp-runner's touchFile fires ~80ms later with
			// identical content; registering this push makes its shouldSkipNotify
			// return true, so it reuses the diagnostics THIS push triggers instead of
			// re-clearing the cache and forcing the server to recompute from scratch —
			// the dominant per-edit LSP latency (#203). diagnostics:"none" keeps this
			// call non-blocking; the dispatch runner owns the diagnostics wait. We let
			// the cache clear (no preserveDiagnostics) so the wait resolves on fresh,
			// correctly-positioned diagnostics rather than stale pre-edit ones — the
			// didChange triggers a server recompute regardless of cache preservation.
			//
			// The touch is client-wait-capped, but its didChange/didOpen *write* can
			// backpressure forever on a wedged server (stdin not drained), which would
			// hang the whole edit with no bound and — until this — no log. Race it
			// against a hard budget + the turn's abort signal (Escape): whichever wins,
			// the edit proceeds. A wedged server no longer parks the pipeline.
			const budgetMs = lspSyncBudgetMs();
			const abort = getAmbientAbortSignal();
			if (abort?.aborted) return "aborted";

			const startedAt = Date.now();
			const touch = lspService
				.touchFile(filePath, fileContent, {
					diagnostics: "none",
					source: "lsp_sync",
					clientScope: "primary",
					maxClientWaitMs: LSP_SPAWN_BUDGET_MS,
					// #3405: pi-lens just wrote these bytes to disk, so this is the one
					// touch that is a save. A save-triggered server (Expert recompiles
					// the project on didSave and on nothing else) publishes for the edit
					// only because of this flag.
					saved: true,
					readStamp,
				})
				.then((result): LspResyncOutcome => {
					if (result === undefined) return "not-sent";
					return result.supersededServerIds?.length ? "superseded" : "synced";
				})
				.catch((err) => {
					dbg(`LSP resync after autofix error: ${err}`);
					return "failed" as const;
				});

			// #2540: Kick off auxiliary server acquisition concurrently and unawaited
			// with the ambient turn signal so auxiliary warmup overlaps with the primary
			// server during resync. Leaves the single-occupancy deferred slot (#2509)
			// free for actionable-warnings while Escape mid-turn abandons the wait.
			//
			// #2582 F3 — the #1766 F3 invariant re-opened for a different method.
			// #2540 placed this kick-off BEFORE the primary touch, inside
			// resyncLspFile's swallow-all catch, so anything that threw out of
			// auxiliary acquisition abandoned the PRIMARY sync before it started:
			// no touchFile, and no lsp_sync_abandoned record for the stall.
			// Auxiliary warmup is a best-effort OVERLAP, never a precondition:
			// the primary touch is already in flight above, and the async IIFE
			// turns a synchronous throw out of the call into a rejection so
			// `.catch` covers both failure directions. Order and containment are
			// the invariant; do not hoist this back above the touch.
			const auxServerIds = enabledAuxiliaryLspServerIds(getFlag, filePath);
			if (auxServerIds.length > 0) {
				void (async () =>
					lspService.getAuxiliaryClientsForFile(
						filePath,
						new Set(auxServerIds),
						undefined,
						LSP_SPAWN_BUDGET_MS,
						abort,
						"tool_result_edit",
					))().catch(() => {});
			}
			// #2523 slice 2: this was `combineAbortSignals(abort,
			// AbortSignal.timeout(budgetMs))` fed into a hand-rolled
			// `Promise.race` — a private fifth copy of "deadline AND signal".
			// `bounded()` is the same thing with the abandonment recorded, and
			// without the composite signal that #2530 review F4 measured
			// accumulating on the SOURCE.
			//
			// `touch` never rejects (it catches above) and never resolves
			// `undefined`, so `undefined` here means exactly "a bound fired".
			const outcome = await bounded(touch, {
				ms: budgetMs,
				// The ambient turn signal: set for the whole tool_result path and
				// absent only in a bare unit harness, where the wall budget is
				// still live (`bounded()` reads a missing signal as one that
				// never aborts).
				signal: abort,
				hook: "tool_result_edit",
				label: "resyncLspFile",
			});
			if (outcome === undefined) {
				// Abandon the still-pending write; the edit continues. Log it so this
				// stall — previously an invisible hang — is queryable in latency.log.
				//
				// #1766: a resync deadline can expire while the target server's FIRST
				// spawn is still in flight (cold spawn > budget). That is not the same
				// state as a running server that stalled on a write — the server the
				// old wording blamed as "slow/wedged" did not exist yet. Distinguish
				// the two via a fresh, synchronous inFlight lookup so the record keeps
				// the discriminating identity (which server, which lifecycle state).
				// #2592: the `typeof lspService.isSpawnInFlight === "function"`
				// hedge that used to wrap this call is GONE. It existed for one
				// reason — 19 hand-rolled `getLSPService` doubles that lacked the
				// method, whose TypeError would have landed in the catch below and
				// suppressed this record entirely (#1766 F3) — and that population
				// is now zero: every double is seeded from
				// `makeLspServiceDouble`, `tests/support/lsp-double-baseline.json`
				// is `{}`, and `tests/config/lsp-service-double-sweep.test.ts` reds
				// on a fresh hand-rolled one. The real `LSPService` has always had
				// the method (clients/lsp/index.ts), so the fallback was a test
				// shape leaking into production — AGENTS.md shape 7.
				const spawnInFlight =
					!abort?.aborted && lspService.isSpawnInFlight(filePath);
				const reason = abort?.aborted
					? "aborted"
					: spawnInFlight
						? "spawn-in-flight"
						: "timeout";
				logLatency({
					type: "phase",
					phase: "lsp_sync_abandoned",
					filePath,
					durationMs: Date.now() - startedAt,
					metadata: {
						source: "lsp_sync",
						reason,
						budgetMs,
					},
				});
				const cause = abort?.aborted
					? "aborted (Escape)"
					: spawnInFlight
						? `timed out after ${budgetMs}ms; reason: spawn-in-flight (server still cold-spawning)`
						: `timed out after ${budgetMs}ms; server slow/wedged`;
				dbg(`LSP resync ${cause} for ${filePath}`);
				return "abandoned";
			}
			return outcome;
		}
		return "unsupported";
	} catch (err) {
		dbg(`LSP resync after autofix error: ${err}`);
		return "failed";
	}
}

type DispatchResult = Awaited<
	ReturnType<
		(typeof import("./dispatch/integration.js"))["dispatchLintWithResult"]
	>
>;
/**
 * `text`, or `short` while the transcript still shows `text` (#6599). A `short`
 * that points back at `text` names its topic, and `facts` that `text` leaves out.
 */
type OnceText = (
	text: string,
	short: string,
	about?: { topic: string; facts?: string },
) => string;

/**
 * The status a write with nothing else to say ends with. #4403: "clean" only
 * when the file's primary group checked it; otherwise one line naming why not
 * (`DispatchResult.verdict`), so a write after the once-only coverage notice
 * does not read as a clean result. #5258: `checked` is the only way to the
 * clean line; a file with no kind is unchecked too, so the label falls back to
 * the extension (or the name) instead of dropping out of the line.
 */
function buildAllClearOutput(
	dispatchResult: DispatchResult,
	warnings: readonly Diagnostic[],
	elapsed: number,
	filePath: string,
	tellOnce: OnceText,
	besideErrors: boolean,
): string {
	const kind = detectFileKind(filePath);
	const langLabel = kind
		? getFileKindLabel(kind)
		: path.extname(filePath) || path.basename(filePath);
	const { verdict } = dispatchResult;
	// #5258 r2: a slow primary's line already printed for this file; stay quiet.
	if (!verdict.checked && verdict.repeat) return "";
	const [first] = warnings;
	// #6636: a held warning nobody can call new or old is not a clean file.
	// "more" needs a listed warning above it; the all-clear line has none.
	const unknown = unknownNewnessLine(
		dispatchResult.unknownWarnings ?? 0,
		warnings.length > 0,
	);
	if (verdict.checked && first) {
		const count = warnings.length;
		const label = crossFileRowLabel(first, filePath);
		const line = first.line ? `L${first.line}: ` : "";
		const message = truncateForLedger(foldSpace(first.message));
		const more = count > 1 ? ` (+${count - 1} more)` : "";
		return `\u26a0 ${langLabel}: ${count} new warning${count === 1 ? "" : "s"}, no blockers · ${elapsed}ms\n  ${label}${line}${message}${more}${unknown && `\n  ${unknown}`}`;
	}
	if (verdict.checked && unknown)
		return `\u26a0 ${langLabel}: no blockers · ${elapsed}ms\n  ${unknown}`;
	if (verdict.checked && besideErrors) return "";
	return verdict.checked
		? `\u2713 ${langLabel} clean · ${elapsed}ms`
		: tellOnce(
				`\u26a0 ${langLabel} unconfirmed — ${verdict.reason}`,
				`\u26a0 ${langLabel} unconfirmed, for the same reason as before.`,
				{ topic: `unconfirmed ${langLabel}` },
			);
}

/**
 * #5616: what pi-lens knows of a write it does not credit to the agent.
 * `changed`: recovery saw the file change while the agent's call ran.
 * `named`: the call names the file, and no observation confirmed a change.
 */
export type WithheldEvidence = "changed" | "named";

/**
 * #5108: the line a run without authorship (#3226) gets for blockers it
 * withheld. The STOP block and the commit gate stay off for bytes pi-lens
 * cannot prove the agent wrote, but the agent is told the blockers exist, so a
 * withheld verdict never reads as the all-clear (defect shape 10).
 *
 * #5616: it names each blocker's line and rule, bounded as the still-unfixed
 * line is (#5008), states the one fact pi-lens holds (`evidence`), and asks for
 * a fix only if the agent's call wrote the file. An agent that read "not your
 * edit" left its own script's blockers in place.
 */
export function formatWithheldBlockerLine(
	blockers: readonly Diagnostic[],
	filePath: string,
	display: string,
	evidence: WithheldEvidence = "changed",
	host: LensToolHost = "pi",
): string {
	const count = blockers.length;
	const them = count === 1 ? "it" : "them";
	// #2535 F3: a host with no such tool gets no pointer, never a dead name.
	const diagnosticsTool = resolveLensToolName("lens_diagnostics", host);
	const pointer = diagnosticsTool
		? ` ${diagnosticsTool} mode=all lists ${them}.`
		: "";
	const known =
		evidence === "changed"
			? "the file changed while this call ran, but pi-lens cannot confirm this call wrote it"
			: "this call names the file, but pi-lens could not confirm the call changed it";
	// #5784: a blocker no source re-checked on this write says so, and what
	// settles it, in the delivery gate's one sentence.
	return `\u26a0 ${count} blocking finding${count === 1 ? "" : "s"} in ${display}${formatBlockerPlaces(blockers, filePath)} withheld: ${known}.${noteSuffix(unconfirmedBlockerNote(blockers, display, { host }))} If this call wrote it, fix ${them}.${pointer}`;
}

/** One row per error with its rule; the sentence above the rows is the header. */
function errorRows(findings: readonly Diagnostic[], owner: RenderedFor) {
	return formatDiagnostics(
		findings.map((d) =>
			d.rule && !d.message.includes(d.rule)
				? { ...d, message: `[${d.rule}] ${d.message}` }
				: d,
		),
		"none",
		undefined,
		owner,
	).trimEnd();
}

/**
 * #4483, #6625: what a write says of the file's errors that do not block and
 * that no other block names. `before`: the linter errors the file already held
 * before its first edit this session (`DispatchResult.preExisting`). `open`:
 * the others (`DispatchResult.openErrors`). Errors always show, so each is told
 * in full once (line, rule, message, bounded as the blocker block is). They do
 * not stop the agent or shut the commit gate.
 */
function openErrorsBlock(
	before: readonly Diagnostic[],
	open: readonly Diagnostic[],
	about: Parameters<typeof splitLateRows>[1],
	owner: RenderedFor,
): { text: string; rows: ToldRow[] } {
	const held = new Set(
		before.map((d): Diagnostic => ({
			...d,
			reportedSeverity: "error",
			lateDelta: "old",
		})),
	);
	const split = splitLateRows([...held, ...open], {
		...about,
	});
	const listedBefore = split.listed.filter((d) => held.has(d));
	const listedOpen = split.listed.filter((d) => !held.has(d));
	const texts: string[] = [];
	if (listedBefore.length > 0) {
		const one = listedBefore.length === 1;
		const does = one ? "it does" : "they do";
		const request = asksOldErrorFixes()
			? `Fix ${one ? "it" : "them"} too; ${does}`
			: one
				? "It does"
				: "They do";
		texts.push(
			`ℹ ${listedBefore.length} error${one ? " was" : "s were"} already in ${about.file} before this session's first edit. ${request} not block.\n${errorRows(listedBefore, owner)}`,
		);
	}
	if (listedOpen.length > 0) {
		const one = listedOpen.length === 1;
		const rows = listedOpen.map((d) => ({
			...d,
			message: d.message + inFileBeforeNote(d),
		}));
		texts.push(
			`ℹ ${listedOpen.length} error${one ? "" : "s"} in ${about.file} ${one ? "does" : "do"} not block:\n${errorRows(rows, owner)}`,
		);
	}
	if (split.repeatedLine) texts.push(`ℹ ${split.repeatedLine}`);
	return {
		text: texts.join("\n\n"),
		// A block prints this many rows and counts the rest.
		rows: [
			...listedBefore.slice(0, MAX_SHOWN_FINDINGS),
			...listedOpen.slice(0, MAX_SHOWN_FINDINGS),
			...split.repeated,
		].flatMap((d) => split.rowOf.get(d) ?? []),
	};
}

export interface FormatPhaseResult {
	formatChanged: boolean;
	formattersUsed: string[];
	formatFailures: string[];
	/**
	 * Formatters whose executable was proven absent this run (#2413). Kept apart
	 * from `formatFailures` so the deferred drain never requeues durable
	 * unavailability as a transient `format-failed`, and so the user is never
	 * shown unavailable infrastructure as a code error.
	 */
	formatUnavailable: Array<{ formatter: string; reason: string }>;
	fileContent: string | undefined;
	/** #3574: the bytes `fileContent` was decoded from. */
	fileBytes: Buffer | undefined;
	/** #3481: `performance.now()` taken before `fileContent` was read. */
	fileReadStamp: number;
	/**
	 * #3529: settles once every formatter the service's bound gave up on has
	 * settled, so a caller can sync what that child wrote after `fileContent`.
	 */
	abandoned?: Promise<void>;
	/** #3503: `Date.now()` taken before `fileContent` was read. */
	fileReadAtMs: number;
}

export async function runFormatPhase(
	filePath: string,
	getFormatService: () => FormatService,
	dbg: PipelineContext["dbg"],
	signal: AbortSignal | undefined,
	budgetMs = HOOK_WALL_BUDGET_MS.tool_result_edit,
	hook: LedgerHookKey = "tool_result_edit",
	writeHold: FileMutationHold | undefined,
	sessionRoot: string,
	ownWrite?: OwnWriteHold,
): Promise<FormatPhaseResult> {
	let formatChanged = false;
	let formattersUsed: string[] = [];
	const formatFailures: string[] = [];
	const formatUnavailable: Array<{ formatter: string; reason: string }> = [];
	let fileContent: string | undefined;
	let abandoned: Promise<void> | undefined;

	const adopted = resolveAnalysisRoot(filePath, sessionRoot) === "adopted";
	if (adopted)
		emitBounded(
			"adopted_root_writer_skipped",
			`${filePath}:format`,
			{
				filePath,
				durationMs: 0,
				metadata: { writer: "format" },
			},
			{ ledgerKind: "adopted-root-writer-skipped", risingEdgePer: "identity" },
		);
	if (!adopted) {
		const formatService = getFormatService();
		try {
			formatService.recordRead(filePath);
			// #3506: the formatter rewrites the file in place (see runAutofix). It
			// enters the hold once its command is resolved (#3558), and one the
			// budget gave up on keeps its entry until its child settles.
			const result = await formatService.formatFile(filePath, {
				signal,
				budgetMs,
				hook,
				sessionRoot,
				...(writeHold ? { writeHold } : {}),
				...(ownWrite ? { ownWrite } : {}),
			});
			abandoned = result.abandoned;
			// An unavailable tool is NOT a formatter that ran (#2413): keep it out of
			// `formattersUsed` (which drives change bookkeeping / turn summaries) and
			// out of `formatFailures` (which requeues). Record it once, distinctly.
			for (const f of result.formatters) {
				if (f.outcome !== "unavailable") continue;
				if (
					f.error?.includes("project tool agreement could not be established")
				)
					continue;
				const reason = f.error ?? "formatter executable not found";
				formatUnavailable.push({ formatter: f.name, reason });
				// The spawn seam recorded it, once per formatter and session.
				if (reason === PROJECT_CODE_REFUSED) continue;
				recordDegradationOnce({
					kind: "formatter-unavailable",
					subject: `${f.name}:${path.basename(filePath)}`,
					reason,
				});
			}
			formattersUsed = result.formatters
				.filter((f) => f.outcome !== "unavailable" && f.outcome !== "skipped")
				.map((f) => f.name);
			if (result.anyChanged) {
				formatChanged = true;
				dbg(
					"autoformat: " +
						result.formatters
							.map(
								(f) =>
									f.name + "(" + (f.changed ? "changed" : "unchanged") + ")",
							)
							.join(", "),
				);
			}
			if (!result.allSucceeded) {
				const failures = result.formatters.filter((f) => !f.success);
				for (const failure of failures) {
					recordDegradationOnce({
						kind: "formatter-failure",
						subject: `${failure.name}:${path.basename(filePath)}`,
						reason: failure.error ?? "unknown error",
					});
				}
				formatFailures.push(
					...failures.map((f) => `${f.name}: ${f.error ?? "unknown error"}`),
				);
				dbg(
					"autoformat: " +
						failures
							.map((f) => f.name + " failed: " + (f.error ?? "unknown error"))
							.join("; "),
				);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			recordDegradationOnce({
				kind: "formatter-failure",
				subject: `format-service:${path.basename(filePath)}`,
				reason: message,
			});
			formatFailures.push(message);
			dbg(`autoformat error: ${err}`);
		}
	}
	const fileReadStamp = performance.now();
	const fileReadAtMs = Date.now();
	let fileBytes: Buffer | undefined;
	try {
		fileBytes = nodeFs.readFileSync(filePath);
		fileContent = fileBytes.toString("utf-8");
	} catch {
		fileContent = undefined;
	}

	return {
		formatChanged,
		formattersUsed,
		formatFailures,
		formatUnavailable,
		fileContent,
		fileBytes,
		fileReadStamp,
		...(abandoned === undefined ? {} : { abandoned }),
		fileReadAtMs,
	};
}

/**
 * Build the 🔴 STOP blocker output with an inline code snippet for each
 * diagnostic so the agent can see the exact line it wrote without re-reading
 * the file.
 *
 * Example:
 *   L4: 'randomInt' is declared but its value is never read.
 *       → const randomInt = Math.floor(result);
 */
function buildEnrichedBlockerOutput(
	blockers: Diagnostic[],
	fileContent: string,
	renderedFor: RenderedFor,
	tellOnce: OnceText,
): string {
	// #3188: no blockers, no banner. The delivery gate above can retract every
	// blocker (all cited files deleted), and the header interpolates the count,
	// so without this the agent reads "🔴 STOP — 0 issue(s) must be fixed:" with
	// nothing under it. Same guard, same reason, as `formatDiagnostics` in
	// dispatch/utils/format-utils.ts — it belongs to the renderer, not to each
	// call site, because the #2028 branch below cannot gate on the count without
	// falling through to the UNGATED raw output.
	if (blockers.length === 0) return "";
	// Empty fileContent (readback failed, e.g. deleted-file race) still
	// renders the gated blocker list - just without per-line snippets.
	const fileLines = fileContent ? fileContent.split("\n") : [];
	const MAX_SNIPPET = 120; // chars — keep it tight in context

	let out = `\n\n🔴 STOP — ${blockers.length} issue(s) must be fixed:\n`;
	const shown = blockers.slice(0, MAX_SHOWN_FINDINGS);

	for (const d of shown) {
		const lineNo = d.line ?? 1;
		const nodeCtx = d.astNodeType ? ` (${d.astNodeType})` : "";
		// A row citing another file names it (`crossFileRowLabel`), and its
		// line is that file's, so the edited file's line N is not its snippet.
		const label = crossFileRowLabel(
			d,
			renderedFor.editedFile,
			renderedFor.root,
		);
		out += `  ${label}L${lineNo}: ${d.message}${nodeCtx}\n`;
		// Prefer the exact matched node text (tree-sitter); fall back to the
		// full source line (LSP / other runners).
		const snippet = d.matchedText
			? d.matchedText.trim().split("\n")[0]?.slice(0, MAX_SNIPPET)
			: label
				? undefined
				: fileLines[lineNo - 1]?.trim().slice(0, MAX_SNIPPET);
		if (snippet) out += `      → ${snippet}\n`;
		// The promotion's hint is general, so it is told once like its note.
		const fix =
			d.fixSuggestion && d.promotionNote
				? tellOnce(d.fixSuggestion, "")
				: d.fixSuggestion;
		if (fix) out += `      💡 ${fix}\n`;
	}

	if (blockers.length > shown.length) {
		out += `  ... and ${blockers.length - shown.length} more\n`;
	}

	const notes = formatPromotionNotes(blockers);
	if (notes) out += tellOnce(notes, "");

	return out;
}

// --- Main Pipeline ---

/**
 * #4484: the recorded blockers this run leaves standing beyond what it
 * observed as blocking (R3 in PR #4491's round-3 table). A recorded blocker
 * matched by a blocker this run delivers or holds back, of the same identity
 * at the blocker's position (`positionOf`), is already in `observed`; the
 * observed copies matched this way are returned as `matched`. One matched only
 * by `stillObserved` or `heldBackPromoted` stays as its observed copy. One no
 * finding matches stays, at its position when it has one, only when its
 * runner or server reached no verdict; that carry is counted per file.
 * #5727: a blocker whose own server
 * answered these bytes, although its runner reached no verdict
 * (`answeredServerIds`), is judged by that answer. Round 6: a runner whose verdict
 * covers only the edit (`editScopedRunnerIds`) answers only for a blocker
 * inside it: its line was edited or deleted, or its line now lies in
 * `editRanges`. One outside, or unplaced, stays as for no verdict.
 * #4509 (N3): a kept recorded blocker this write could not place is marked
 * `positionStale`.
 * #5910 review (AU5wz): a recorded warning `--lens-warnings-as-errors`
 * promoted stays while this run still reports it (`reportedWarnings`). This
 * run's scope may leave it advisory: `--no-delta` and an edit to another line,
 * or a line inserted above it. The recorded row stays, at the warning's line
 * now, and `reported` maps each carried promoted row to the advisory copy it
 * stands for. G1 (PR #5909 verify): the copy must sit at the row's own
 * position, so an identical warning on another line never keeps it.
 * #6603: silence from one tool clears nothing another still says. A row this
 * would retire stays while any row of the whole run, held-back ones included,
 * states its problem (`reportsSameProblem`). When that row is itself an
 * observed blocker it takes the record; else the recorded row stays, at that
 * row's place, held by that tool. A tool that can report the problem and still
 * owes its answer holds it too. `decideHeld` decides both.
 */
function carryRecordedBlockers(
	recordedBefore: readonly Diagnostic[],
	observed: readonly Diagnostic[],
	dispatchResult: Pick<
		DispatchResult,
		| "diagnostics"
		| "stillObserved"
		| "heldBackPromoted"
		| "heldBackNotes"
		| "inconclusiveSources"
		| "editScopedRunnerIds"
	>,
	filePath: string,
	positionOf: (d: Diagnostic) => number | undefined | typeof ANY_POSITION,
	matchesAnywhere: (prior: Diagnostic, observed: Diagnostic) => boolean,
	editRanges: readonly { start: number; end: number }[] | undefined,
	reportedWarnings: readonly Diagnostic[],
	root: string,
): {
	carried: Diagnostic[];
	matched: ReadonlySet<Diagnostic>;
	reported: ReadonlyMap<Diagnostic, Diagnostic>;
} {
	if (recordedBefore.length === 0)
		return { carried: [], matched: new Set(), reported: new Map() };
	// Who owes an answer is this write's to say.
	const prior: readonly Diagnostic[] = recordedBefore.map(
		({ heldBy, ...d }) => {
			const repeated = heldBy?.filter((h) => !h.owes);
			return repeated?.length ? { ...d, heldBy: repeated } : d;
		},
	);
	const wholeRun: readonly Diagnostic[] = [
		...observed,
		...(dispatchResult.stillObserved ?? []),
		...(dispatchResult.heldBackPromoted ?? []),
		...dispatchResult.diagnostics,
		...(dispatchResult.heldBackNotes ?? []),
	];
	const stillPromoted = recordedFindingsStillReported(
		prior.flatMap((d) =>
			d.promotionNote === WARNINGS_AS_ERRORS_PROMOTION_NOTE ? [d] : [],
		),
		reportedWarnings,
		{ positionOf, matchesAnywhere },
	);
	const copyOf = new Map(
		stillPromoted.map(({ recorded: row, observed: copy }) => [row, copy]),
	);
	const reported = new Map<Diagnostic, Diagnostic>();
	const runnerIds = new Set(dispatchResult.inconclusiveSources?.runnerIds);
	const rechecking = new Set(
		dispatchResult.inconclusiveSources?.collectLaterRunnerIds,
	);
	const serverIds = new Set(dispatchResult.inconclusiveSources?.serverIds);
	const answered = dispatchResult.inconclusiveSources?.answeredServerIds;
	// #5727: a runner with no verdict keeps its recorded blockers, except one
	// whose own server answered these bytes all the same: that answer judges it.
	const runnerKeeps = (d: { runnerId?: string; serverId?: string }) =>
		d.runnerId !== undefined &&
		runnerIds.has(d.runnerId) &&
		(d.serverId === undefined ||
			!answered?.get(d.runnerId)?.includes(d.serverId));
	const editScoped = new Set(dispatchResult.editScopedRunnerIds);
	const insideEdit = (d: Diagnostic) => {
		const at = d.line === undefined ? ANY_POSITION : positionOf(d);
		return (
			at === undefined ||
			(typeof at === "number" && spanOverlapsModifiedRanges(at, at, editRanges))
		);
	};
	const observedNow = new Set(observed);
	const recorded = new Set(prior);
	const stillHeld = [
		...(dispatchResult.stillObserved ?? []),
		...(dispatchResult.heldBackPromoted ?? []),
	];
	const noVerdict = (source: { runnerId?: string; serverId?: string }) =>
		runnerKeeps(source) ||
		(source.serverId !== undefined && serverIds.has(source.serverId));
	// #6603: this write as a held blocker reads it.
	const thisWrite: HeldAnswer = {
		reported: wholeRun,
		answered: (holder) => !holder.owes && !noVerdict(holder),
	};
	const { kept, retired } = retainRecordedFindings(
		prior,
		[...observed, ...stillHeld],
		{
			positionOf,
			matchesAnywhere,
			keepUnobserved: (d) =>
				noVerdict(d) ||
				d.heldBy?.some(noVerdict) ||
				(d.runnerId !== undefined &&
					editScoped.has(d.runnerId) &&
					!insideEdit(d)),
		},
	);
	const matched = new Set(kept.flatMap((d) => (observedNow.has(d) ? [d] : [])));
	const carried = kept.flatMap((d) => {
		if (observedNow.has(d)) return [];
		if (!recorded.has(d)) return [d];
		// #5784: a recorded blocker still here was kept by `keepUnobserved`, so
		// its source gave no verdict for it on this write. Its own server names
		// that source when it has one, else its runner.
		// #5788 review F2: a collect-later re-check still in flight answers for
		// it on its own, so it is marked as running, not as needing a probe.
		// A marker from an earlier carry is this write's to restate, not keep.
		const { recheckRunning: _earlier, ...row } = d;
		const source = noVerdict(d) ? d : (d.heldBy?.find(noVerdict) ?? d);
		const marker = {
			unconfirmedBy: source.serverId ?? source.runnerId ?? "unknown",
			...(d.runnerId !== undefined &&
				rechecking.has(d.runnerId) && { recheckRunning: true as const }),
		};
		const at = positionOf(d);
		// #4509 (N3): kept without a place in these bytes, its line number is
		// from older bytes; say so instead of leaving a later write to infer it
		// from one line's hash.
		const carriedRow =
			typeof at !== "number"
				? { ...row, positionStale: true as const, ...marker }
				: { ...row, line: at, ...marker };
		// #6603: a holder that did answer this write is heard. The row's marked
		// source gave no verdict, so it stays.
		const stands =
			typeof at === "number"
				? (decideHeld(carriedRow, thisWrite, [], root) ?? carriedRow)
				: carriedRow;
		const copy = copyOf.get(d);
		if (copy !== undefined) reported.set(stands, copy);
		return [stands];
	});
	if (carried.some((d) => !stillHeld.includes(d))) {
		incrementDegradationCount({
			kind: "blocker-carried-unobserved",
			subject: normalizeMapKey(filePath),
			reason:
				"a recorded blocker's source reached no verdict on this write, so the blocker stays pending (#4484)",
		});
	}
	// The recorded rows that stand or were taken over.
	const keptRecorded = new Set(kept);
	for (const d of retired) {
		const at = positionOf(d);
		const {
			recheckRunning: _recheck,
			unconfirmedBy: _unconfirmed,
			positionStale: _stale,
			lineHash: _hash,
			heldBy = [],
			...row
		} = d;
		// An edited line has no position; the delta compares line numbers too.
		const here = { ...row, ...(typeof at === "number" && { line: at }) };
		// #6603: silence clears it only once nobody repeats it and nobody still
		// owes this write an answer that may.
		const owed = owedRestaters(here, filePath, [...rechecking]);
		const held = decideHeld(
			{ ...here, heldBy: [...heldBy, ...owed] },
			thisWrite,
			observed,
			root,
		);
		const taker = observed.find((other) => reportsSameProblem(here, other));
		if (held !== undefined) carried.push(held);
		else if (taker !== undefined) matched.add(taker);
		else continue;
		keptRecorded.add(d);
	}
	// V1 (PR #5909 verify): a recorded row the keepUnobserved path kept is this
	// same warning, so its stillPromoted push would count it twice. `reported`
	// below still drops the advisory copy.
	for (const { recorded: row, observed: copy } of stillPromoted) {
		if (keptRecorded.has(row)) continue;
		const {
			recheckRunning: _recheck,
			unconfirmedBy: _unconfirmed,
			positionStale: _stale,
			lineHash: _hash,
			line: _line,
			column: _column,
			...kept
		} = row;
		const carriedRow = {
			...kept,
			...(copy.line !== undefined && { line: copy.line }),
			...(copy.column !== undefined && { column: copy.column }),
		};
		reported.set(carriedRow, copy);
		carried.push(carriedRow);
	}
	return { carried, matched, reported };
}

/**
 * G2 (PR #5909 verify): the carried promoted warnings the turn-end
 * disposition policy suppresses (`applyInlineBlockerPolicy`, the pass the
 * turn end runs over the record). A warning the dispatch left advisory took
 * no STOP-row mark in its filter, so the carry judges the row it keeps. The
 * row stays in the record (silencing is not fixing); it only stops blocking.
 */
function quietCarriedWarnings(
	carried: readonly Diagnostic[],
	filePath: string,
	root: string,
): ReadonlySet<Diagnostic> {
	const promoted = carried.flatMap((d) =>
		d.promotionNote === WARNINGS_AS_ERRORS_PROMOTION_NOTE ? [d] : [],
	);
	if (promoted.length === 0) return new Set();
	const { keptDiagnostics } = applyInlineBlockerPolicy(
		{ filePath, summary: "", diagnostics: promoted },
		root,
	);
	const kept = new Set(keptDiagnostics);
	return new Set(promoted.flatMap((d) => (kept.has(d) ? [] : [d])));
}

export async function runPipeline(
	ctx: PipelineContext,
	deps: PipelineDeps,
): Promise<PipelineResult> {
	// #3506: taken at the first format/autofix write, released once the
	// pipeline has read back and hashed its own write; the finally is the
	// backstop for a throw in between.
	const writeHold = holdFileMutationQueue(ctx.filePath);
	try {
		return await analysePipeline(ctx, deps, writeHold);
	} finally {
		writeHold?.release();
	}
}

async function analysePipeline(
	ctx: PipelineContext,
	deps: PipelineDeps,
	writeHold: FileMutationHold | undefined,
): Promise<PipelineResult> {
	const { filePath, cwd, toolName, getFlag, getFlagSource, dbg } = ctx;
	const { getFormatService } = deps;
	const allowAutonomousWriters = ctx.allowAutonomousWriters !== false;
	if (!allowAutonomousWriters) {
		incrementDegradationCount({
			kind: "opaque-mutation-ownership-boundary",
			subject: "pipeline",
			reason: `observed mutation is not evidence of agent authorship (${filePath})`,
		});
	}
	// #3540: the widget's order spans turns; read at each use, since the
	// re-token below replaces the pair.
	const widgetOrder = () =>
		writeOrderToken(ctx.telemetry?.orderTurn, ctx.telemetry?.writeIndex);
	// The widget store keys syntactically (#1020), so every writer of one file
	// must hand it one form. Dispatch records this file's runners under
	// `ctx.filePath`, its key (`createDispatchContext`), and so do
	// `clients/mcp/analyze.ts` and the LSP reconciles; the final snapshot
	// takes the same key, or a file spelled through a link (a file link, a
	// session rooted at a link) kept a pending record nothing finished (#4689
	// review r1 F4).
	const widgetKey = normalizeMapKey(filePath);
	admitWidgetDiagnosticsWrite(widgetKey, widgetOrder());

	const phase = createPhaseTracker(toolName, filePath);
	const pipelineStart = Date.now();
	clearGraphCache();
	phase.start("total");

	// --- 1. Read file content ---
	phase.start("read_file");
	let fileContent: string | undefined;
	// #3481: when `fileContent` was read, so the LSP sync below cannot land
	// these bytes after a newer read of the same file (a same-turn pipeline).
	let fileReadStamp = performance.now();
	// #3503: the wall-clock twin, the reference every freshness gate compares
	// mtimes against. A write that lands after this read is newer than the
	// verdict, even when it lands while the dispatch below is still awaited.
	let analysisReadAtMs = Date.now();
	// #3574: the bytes `fileContent` was decoded from, kept in step with it. The
	// inline blocker's size and hash baseline is taken from these: a decoded
	// string re-encodes a non-UTF-8 byte as three, so a baseline built from it
	// never matches the file and the blocker self-drifts every turn.
	let fileBytes: Buffer | undefined;
	try {
		fileBytes = nodeFs.readFileSync(filePath);
		fileContent = fileBytes.toString("utf-8");
	} catch {
		// File may not exist (e.g., deleted)
	}
	const readContent = fileContent;
	phase.end("read_file");

	// --- 2. Auto-format ---
	phase.start("format");
	let formatChanged = false;
	let formattersUsed: string[] = [];
	let formatFailures: string[] = [];
	let formattersRefused: string[] = [];
	// #4689: keyed by the path identity. The target arrives in the agent's
	// spelling, while a whole-package fixer reports from a walk that starts at
	// the crate's identity directory; the ownership probe below must see both
	// as one file. `keys()` yields the display path last written.
	const piChangedFiles = new PathKeyedMap<true>(normalizeMapKey);
	const autoformatDisabled =
		resolveAnalysisRoot(filePath, ctx.projectRoot ?? cwd) === "adopted" ||
		!!getFlag("no-autoformat", filePath);
	const immediateFormat = !!getFlag("immediate-format");
	// #5616: the writers need the bytes authored, not only their blockers.
	const writersAllowed = allowAutonomousWriters && ctx.bytesAuthored !== false;
	const formatDeferred =
		writersAllowed && !autoformatDisabled && !immediateFormat && !!fileContent;
	if (writersAllowed && !autoformatDisabled && immediateFormat && fileContent) {
		const formatResult = await runFormatPhase(
			filePath,
			getFormatService,
			dbg,
			ctx.signal,
			undefined,
			undefined,
			writeHold,
			ctx.projectRoot ?? cwd,
			ctx.ownWrite,
		);
		// #3858: a formatter the budget (or Escape) gave up on writes F later,
		// after the sync below pushed the bytes from before. Sync that write too.
		if (formatResult.abandoned)
			// The chain owns rejection handling; this continuation is intentionally detached.
			void chainLateFormatResync(
				formatResult.abandoned,
				"inband",
				{ toolName, filePath, startedAt: pipelineStart },
				dbg,
			);
		formatChanged = formatResult.formatChanged;
		formattersUsed = formatResult.formattersUsed;
		formatFailures = formatResult.formatFailures;
		// Named in this reply; the deferred drain counts them at agent end.
		formattersRefused = formatResult.formatUnavailable
			.filter(({ reason }) => reason === PROJECT_CODE_REFUSED)
			.map(({ formatter }) => formatter);
		fileContent = formatResult.fileContent;
		fileBytes = formatResult.fileBytes;
		fileReadStamp = formatResult.fileReadStamp;
		analysisReadAtMs = formatResult.fileReadAtMs;
		if (formatChanged) {
			const absPath = path.resolve(filePath);
			piChangedFiles.set(filePath, true);
			publishFilesTouched({
				reason: "format",
				paths: [absPath],
				cwd,
				dbg,
				fixes: formattersUsed.map((tool) => ({
					path: absPath,
					tool,
					kind: "format",
				})),
			});
		}
	} else if (formatDeferred) {
		dbg(`autoformat: deferred until agent_end for ${filePath}`);
	} else if (!writersAllowed) {
		dbg(`autoformat: skipped for ${filePath} (mutation ownership is unproven)`);
	} else if (autoformatDisabled) {
		const source = getFlagSource?.("no-autoformat", filePath);
		dbg(
			`autoformat: skipped for ${filePath} (--no-autoformat${source ? `, source=${source}` : ""})`,
		);
	}
	phase.end("format", {
		formattersUsed,
		formatChanged,
		deferred: formatDeferred,
	});

	// --- 3. Auto-fix ---
	phase.start("autofix");
	let fixedCount = 0;
	let autofixTools: string[] = [];
	let attemptedTools: string[] = [];
	let autofixChangedFiles: string[] = [];
	let autofixRestoring: Promise<FixRunLoss> | undefined;
	let fixRefresh = false;
	let autofixSkipReason: string | undefined;
	if (!writersAllowed) {
		autofixSkipReason = "mutation_ownership_unproven";
		dbg(`autofix: skipped for ${filePath} (mutation ownership is unproven)`);
	} else if (ctx.autofixMode === "deferred") {
		autofixSkipReason = "deferred_to_agent_end";
		dbg(`autofix: deferred until agent_end for ${filePath}`);
	} else
		({
			fixedCount,
			autofixTools,
			attemptedTools,
			changedFiles: autofixChangedFiles,
			needsContentRefresh: fixRefresh,
			restoring: autofixRestoring,
			skipReason: autofixSkipReason,
		} = await runAutofix(
			filePath,
			cwd,
			getFlag,
			dbg,
			deps,
			getFlagSource,
			writeHold,
			ctx.projectRoot ?? cwd,
			ctx.ownWrite,
		));
	// The restore waits for pi's queue entries (#3830), so this result never
	// waits for it: F's diagnostics and blockers must not wait on whoever holds a
	// sibling. Attach its loss notice here, immediately after the fix run, so a
	// later dispatch throw cannot drop it. It ends on its own, and a loss it
	// finds goes to the agent through the advisory queue, like the `agent_end`
	// drain's.
	if (autofixRestoring) deliverFixRunLoss(autofixRestoring, ctx);
	for (const changedFile of autofixChangedFiles) {
		piChangedFiles.set(changedFile, true);
	}
	if (autofixChangedFiles.length > 0) {
		// autofixTools entries are "tool:count" (e.g. "ruff:3"); runAutofix runs
		// against ONE target filePath per call, so every tool that fired in this
		// batch applies to every file the batch changed — best-effort attribution
		// (not per-file precision) since the underlying tool runners don't report
		// per-changed-file breakdown. Good enough for the "was this hunk
		// mechanical" use case the fix-provenance field exists for.
		const absChangedFiles = autofixChangedFiles.map((f) => path.resolve(f));
		const toolNames = autofixTools.map((t) => t.split(":")[0]);
		publishFilesTouched({
			reason: "autofix",
			paths: absChangedFiles,
			cwd,
			dbg,
			fixes: absChangedFiles.flatMap((p) =>
				toolNames.map((tool) => ({ path: p, tool, kind: "autofix" as const })),
			),
		});
	}
	if (fixRefresh) {
		fileReadStamp = performance.now();
		analysisReadAtMs = Date.now();
		try {
			fileBytes = nodeFs.readFileSync(filePath);
			fileContent = fileBytes.toString("utf-8");
		} catch {
			fileBytes = undefined;
			fileContent = undefined;
		}
	}
	phase.end("autofix", {
		fixedCount,
		tools: autofixTools,
		attemptedTools,
		skipReason: autofixSkipReason,
	});

	// Capture the target's bytes immediately after pi-lens writes and before any
	// awaitable LSP or dispatch work. `fileModified` also covers side-effect
	// files, so target membership is the discriminator for pipeline ownership
	// (#2499).
	const fileModified = formatChanged || fixedCount > 0;
	const targetFileModified = piChangedFiles.has(filePath);
	const postWriteStateHash =
		fileModified && targetFileModified
			? (() => {
					try {
						return hashFileBytes(filePath);
					} catch (error) {
						recordDegradationOnce({
							kind: "pipeline-post-write-hash-unavailable",
							subject: filePath,
							reason: error instanceof Error ? error.message : String(error),
						});
						return undefined;
					}
				})()
			: undefined;
	// #3506: the token belongs to the read. When the analysed bytes are not the
	// ones first read (this pipeline's own write, or an edit queued ahead of
	// it), draw a fresh one while the queue still holds the file.
	if (fileContent !== readContent && ctx.telemetry && ctx.nextWriteIndex) {
		ctx.telemetry = { ...ctx.telemetry, ...ctx.nextWriteIndex() };
	}
	writeHold?.release();

	// --- 4. LSP file sync ---
	// Sync once with final post-format/post-fix content so dispatch and cascade
	// diagnostics do not observe stale pre-format text.
	phase.start("lsp_sync");
	let lspSyncCompleted = false;
	if (fileContent) {
		await resyncLspFile(
			filePath,
			fileContent,
			true,
			false,
			getFlag,
			dbg,
			fileReadStamp,
		);
		lspSyncCompleted = true;
	}
	phase.end("lsp_sync", { completed: lspSyncCompleted, finalContent: true });

	// --- 5. Dispatch lint ---
	phase.start("dispatch_lint");
	dbg(`dispatch: running lint tools for ${filePath}`);

	const piApi: PiAgentAPI = {
		getFlag: getFlag as (flag: string) => boolean | string | undefined,
	};
	const { dispatchLintWithResult, computeCascadeForFile, isPromotableWarning } =
		await loadDispatchIntegration();
	// Capture the bytes the pipeline presents to analysis before the dispatch
	// promise can yield to another writer. The blocker evidence below belongs to
	// this analysis input, not to whatever happens to be on disk when the whole
	// pipeline returns.
	const inlineBlockerFileContent =
		fileBytes?.byteLength && fileBytes.byteLength <= 2 * 1024 * 1024
			? (() => {
					const content = fileBytes;
					const stamp = stampContentBytes(content, 0);
					return stamp.sha256
						? { size: stamp.size, sha256: stamp.sha256 }
						: undefined;
				})()
			: undefined;
	// #4484 round 3 (R2, R4): place the last verdict's lines in these bytes,
	// and hand each runner the lines an earlier write owes it.
	const anchoring = anchorToPriorAnalysis(
		ctx.priorAnalysisAnchor?.(),
		fileContent,
		fileBytes,
		filePath,
	);
	// #4509: the runners that hold a recorded blocker here judge it themselves.
	const recordedRunnerIds = new Set(
		(ctx.priorInlineBlockers?.() ?? []).flatMap((d) =>
			d.runnerId === undefined ? [] : [d.runnerId],
		),
	);
	const dispatchResult = await dispatchLintWithResult(
		filePath,
		cwd,
		piApi,
		ctx.modifiedRanges,
		{
			model: ctx.telemetry?.model ?? "unknown",
			sessionId: ctx.telemetry?.sessionId ?? "unknown",
			turnIndex: ctx.telemetry?.turnIndex ?? 0,
			writeIndex: ctx.telemetry?.writeIndex ?? 0,
		},
		{
			projectRoot: ctx.projectRoot,
			analysisRootMode: ctx.analysisRootMode,
			// The runners' widget order (#3540).
			writeIndex: widgetOrder(),
			// #3568: a collect-later runner defers its result to a turn end.
			sessionGeneration: ctx.sessionGeneration,
			sessionId: ctx.telemetry?.sessionId,
			telemetryModel: ctx.telemetry?.modelId,
			telemetryProvider: ctx.telemetry?.provider,
			// #4484 round 3 (R4): lines owed to runners that had no verdict.
			owedRanges: anchoring.owed.size > 0 ? anchoring.owed : undefined,
			recordedRunnerIds:
				recordedRunnerIds.size > 0 ? recordedRunnerIds : undefined,
		},
	);
	// #4484: the store, the widget and the published set hold the file's
	// blockers, not only the ones the delta called new; a blocker held back as
	// already seen is still on the file.
	// #4484 r2: so does a recorded blocker this run did not retire: one an
	// edit-range gate withheld or the delta held back as an old unused value
	// (its observed copy), or one whose source reached no verdict (its recorded
	// copy).
	// #4484 round 3: a recorded blocker is matched only at its own position.
	const heldBackBlockers = dispatchResult.heldBackBlockers ?? [];
	// #4483: linter errors the file held before its first edit this session.
	const seededFindings = dispatchResult.preExisting ?? [];
	const ownFile = normalizeEphemeralMapKey(filePath);
	const {
		carried: carriedBlockers,
		matched: matchedBlockers,
		reported: reportedAsBlockers,
	} = carryRecordedBlockers(
		ctx.priorInlineBlockers?.() ?? [],
		[...dispatchResult.blockers, ...heldBackBlockers, ...seededFindings],
		dispatchResult,
		filePath,
		(d) =>
			d.line === undefined ||
			(d.filePath && normalizeEphemeralMapKey(d.filePath) !== ownFile)
				? d.line
				: anchoring.positionOf({
						line: d.line,
						lineHash: d.lineHash,
						positionStale: d.positionStale,
					}),
		anchoring.matchesAnywhere,
		ctx.modifiedRanges,
		// #5910 review (AU5wz): the warnings this run reports.
		getFlag("lens-warnings-as-errors") === true ? dispatchResult.warnings : [],
		ctx.projectRoot ?? cwd,
	);
	// #4484 round 3 (F4): a held-back blocker no recorded blocker matched was
	// never delivered (a new error that took a fixed one's line-bound id), so
	// it renders in the STOP block, not as still unfixed.
	const promotedBlockers = heldBackBlockers.flatMap((d) =>
		matchedBlockers.has(d) ? [] : [d],
	);
	// #4483: the record wins over the seed. A pre-existing copy that a recorded
	// blocker matched is still that blocker (recorded on another write, or
	// carried over a session boundary), so it stays recorded and unfixed.
	const preExisting = seededFindings.filter((d) => !matchedBlockers.has(d));
	const recordedSeeded = seededFindings.filter((d) => matchedBlockers.has(d));
	// G2 (PR #5909 verify): a carried warning the agent marked stays in the
	// record and blocks nothing; every surface below reads its advisory copy.
	const quietBlockers = quietCarriedWarnings(
		carriedBlockers,
		filePath,
		ctx.projectRoot ?? cwd,
	);
	const keptBlockers =
		carriedBlockers.length > 0 || recordedSeeded.length > 0
			? [
					...heldBackBlockers,
					...recordedSeeded,
					...carriedBlockers.flatMap((d) => (quietBlockers.has(d) ? [] : [d])),
				]
			: heldBackBlockers;
	// #5910 review (AU5wz): a warning the record still holds as a blocker is
	// stored once, as that blocker.
	const storedAsBlockers = new Set(
		[...reportedAsBlockers].flatMap(([row, copy]) =>
			quietBlockers.has(row) ? [] : [copy],
		),
	);
	// #6636: with the warnings no text tells, or a file's panel record would
	// lose them. One a kept blocker stands for is that blocker: another tool's
	// copy at its place, or its own tool's same message. A different message of
	// the blocker's own tool stays.
	const keptByKey = new Map<string, Diagnostic[]>();
	for (const d of keptBlockers) {
		const key = crossLaneKey(d);
		const rows = keptByKey.get(key);
		if (rows) rows.push(d);
		else keptByKey.set(key, [d]);
	}
	const storedDiagnostics = [
		...dispatchResult.diagnostics.flatMap((d) =>
			storedAsBlockers.has(d) ? [] : [d],
		),
		...(dispatchResult.heldBackNotes ?? []).flatMap((d) => {
			const kept = keptByKey.get(crossLaneKey(d));
			return kept?.some(
				(b) =>
					b.tool !== d.tool || foldSpace(b.message) === foldSpace(d.message),
			) || keptBlockers.some((b) => reportsSameProblem(b, d))
				? []
				: [d];
		}),
		...keptBlockers,
	];
	recordDiagnostics(
		widgetKey,
		storedDiagnostics,
		widgetOrder(),
		analysisReadAtMs,
		// #5258: the footer reads the same verdict as the write's line.
		recordedUnchecked(
			dispatchResult.verdict,
			dispatchResult.inconclusiveSources,
		),
		// #6626: a server that gave no answer keeps the rows it left.
		new Set(dispatchResult.inconclusiveSources?.serverIds),
	);
	// #502: emit the write batch's FINAL diagnostic state immediately after
	// recordDiagnostics commits it — this call site runs after format,
	// autofix, and dispatch have all completed for this batch (see the phase
	// order above). Full-replace semantics: we always pass the complete
	// current set for this file, which is what the record now holds (#6626:
	// the rows of a server that gave no answer too), including an explicit
	// `[]` on the transition from a previously-reported-dirty state to clean
	// (see clients/diagnostics-publish.ts for the contract).
	{
		const absPath = path.resolve(filePath);
		const wasDirty = wasPreviouslyReportedDirty(absPath);
		const diagnostics = toBusEntries(getFileDiagnostics(widgetKey) ?? []);
		if (diagnostics.length > 0 || wasDirty) {
			publishDiagnostics({
				cwd,
				files: [{ path: absPath, diagnostics }],
				dbg,
			});
		}
	}
	// Opaque recovery is a valid analysis input, but its bytes are not an agent
	// authored surface. Keep diagnostics and advisory output visible while
	// withholding the edit-directed channels that would tell the agent to mutate
	// the observed artifact (#3226).
	const hasBlockers = allowAutonomousWriters && dispatchResult.hasBlockers;
	const actionableWarnings = allowAutonomousWriters
		? dispatchResult.warnings
				.map((diagnostic) => recordFromDispatchDiagnostic(diagnostic, cwd))
				.filter((warning): warning is ActionableWarningRecord =>
					Boolean(warning),
				)
		: [];
	const codeQualityWarnings = dispatchResult.warnings
		.map((diagnostic) => recordFromCodeQualityDiagnostic(diagnostic, cwd))
		.filter((warning): warning is CodeQualityWarningRecord => Boolean(warning));

	if (dispatchResult.diagnostics.length > 0) {
		const tracker = getDiagnosticTracker();
		tracker.trackShown(dispatchResult.diagnostics);
	}

	if (fixedCount > 0) getDiagnosticTracker().trackAutoFixed(fixedCount);
	if (dispatchResult.resolvedCount > 0)
		getDiagnosticTracker().trackAgentFixed(dispatchResult.resolvedCount);

	let output = "";
	// #2028: the 🔴 STOP block is an agent-facing delivery surface
	// (finding-delivery-gate.ts's `tool-call:stop-blocker`), so it routes through
	// the shared deleted-path gate before rendering: a blocker whose cited file
	// no longer exists has no remediation the agent can perform (the finding IS
	// the deleted file's content), so it is dropped here rather than re-asserted.
	// One bounded stat per unique cited path, only when blockers exist — zero
	// cost on the clean/fast paths.
	//
	// #4484: the gate runs over the file's current blocking set, the delta's
	// blockers plus the ones it held back. The new ones render as the STOP
	// block; the held-back ones get one line and stay in the record, so an
	// empty delta no longer reads as a fix.
	const currentBlockers =
		keptBlockers.length > 0
			? [...dispatchResult.blockers, ...keptBlockers]
			: dispatchResult.blockers;
	const liveBlockers =
		currentBlockers.length > 0
			? dropFindingsForMissingPaths({
					store: "stop-blocker",
					findings: currentBlockers,
					cwd,
					citedPath: (b) => b.filePath || undefined,
				})
			: [];
	const newBlockers = new Set([
		...(hasBlockers ? dispatchResult.blockers : []),
		...(allowAutonomousWriters ? promotedBlockers : []),
	]);
	// #6599: "reported earlier" is said of what the transcript shows. One this
	// run saw again that no text printed (it was past the ten rows of its block,
	// or its text is compacted away) is told in full. One this run did not look
	// at is only counted: its line can be old, and the turn end tells it.
	const owner = { editedFile: filePath, root: ctx.projectRoot ?? cwd };
	// The record's key: every writer and reader names a file from the workspace
	// root. `cwd` is the package root, which the texts name the file from.
	const toldFile = toRunnerDisplayPath(owner.root, filePath);
	const splitHeld = (rows: readonly Diagnostic[]) =>
		splitTold(
			openFindings(rows, owner),
			ctx.transcript?.shownFindings(toldFile) ?? [],
		);
	if (ctx.transcript && allowAutonomousWriters) {
		const seen = new Set([...heldBackBlockers, ...recordedSeeded]);
		for (const { row } of splitHeld(
			liveBlockers.filter((b) => seen.has(b) && !newBlockers.has(b)),
		).fresh)
			newBlockers.add(row);
	}
	const deliverableBlockers =
		newBlockers.size > 0 ? liveBlockers.filter((b) => newBlockers.has(b)) : [];
	// The record's blockers: every live one, withheld like the STOP block from
	// a run without authorship (#3226). G2: and the quiet ones, which the
	// record keeps but no surface reports.
	const heldBlockers =
		quietBlockers.size > 0 ? [...liveBlockers, ...quietBlockers] : liveBlockers;
	const recordBlockers = allowAutonomousWriters ? heldBlockers : [];
	const held = splitHeld(
		recordBlockers.filter((b) => !newBlockers.has(b) && !quietBlockers.has(b)),
	);
	// One no text shows yet can be in the result of a call beside this one: the
	// reader of the transcript keeps it only if an earlier text printed it.
	const heldFindings = [
		...held.still,
		...held.fresh.map((one) => ({ ...one, was: undefined })),
	];
	const stillUnfixed = heldFindings.map(({ row }) => row);
	let stillLine: string | undefined;
	// #3190: ONE gate, applied once here, for EVERY surface. The durable record
	// this function hands `runtime.blockers.recordInlineBlockers` (and through it the
	// turn-end `Unresolved from this turn` re-serve) used to be built from the
	// UNGATED `dispatchResult.blockerOutput`/`blockers`, so a blocker retracted
	// from the tool result above was re-delivered at turn end — and the ungated
	// verdict still latched the commit gate through `updateGitGuardStatus`. It is
	// exactly `hasBlockers && nothing-survived-the-gate` inverted: the gate
	// returns `[]` whenever `hasBlockers` is false, so this one expression is the
	// whole condition.
	const hasDeliverableBlockers = deliverableBlockers.length > 0;
	if (dispatchResult.diagnostics.length > 0) {
		const logger = getDiagnosticLogger();
		const toKey = (d: (typeof dispatchResult.diagnostics)[number]) =>
			[
				d.tool || "",
				d.id || "",
				d.rule || "",
				d.filePath || "",
				d.line || 0,
				d.column || 0,
			].join("|");
		const inlineKeys = new Set(
			[...deliverableBlockers, ...dispatchResult.fixed].map(toKey),
		);
		for (const d of dispatchResult.diagnostics) {
			logger.logCaught(
				d,
				{
					model: ctx.telemetry?.model ?? "unknown",
					sessionId: ctx.telemetry?.sessionId ?? "unknown",
					turnIndex: ctx.telemetry?.turnIndex ?? 0,
					writeIndex: ctx.telemetry?.writeIndex ?? 0,
				},
				(ctx.inlineDeliveryAvailable?.() ?? true) && inlineKeys.has(toKey(d)),
			);
		}
	}
	const deliveredOutput =
		!allowAutonomousWriters && dispatchResult.hasBlockers
			? dispatchResult.output.slice(dispatchResult.blockerOutput.length)
			: dispatchResult.output;
	// #4484 round 3 (F4): a promoted held-back blocker opens the STOP block too.
	const rendersStop = newBlockers.size > 0;
	const sections: string[] = [];
	const topics: ToldTopic[] = [];
	const tellOnce: OnceText = (text, short, about) => {
		if (about) {
			const told = {
				topic: about.topic,
				id: hashText(`${text}\0${about.facts ?? ""}`),
			};
			if (ctx.transcript?.showsLast(told)) return short;
			topics.push(told);
			return text;
		}
		const id = sectionId(text);
		if (sections.includes(id) || ctx.transcript?.showsSection(id)) return short;
		sections.push(id);
		return text;
	};
	if (rendersStop && fileContent) {
		// Enrich blocker output with a code snippet so the agent can see the
		// exact line it wrote that caused each violation — no re-read needed.
		if (deliverableBlockers.length > 0) {
			output += buildEnrichedBlockerOutput(
				deliverableBlockers,
				fileContent,
				{ editedFile: filePath, root: ctx.projectRoot ?? cwd },
				tellOnce,
			);
		}
		// Append fixed/coverage parts from the original output (slice off the
		// blocker section we're replacing).
		const rest = dispatchResult.output.slice(
			dispatchResult.blockerOutput.length,
		);
		if (rest) output += rest;
	} else if (deliveredOutput) {
		// #2028 review P3: this path fires when readback FAILED - raw output
		// still cites possibly-deleted files. Re-render from the gated set
		// (no snippets without fileContent) and keep the post-blocker slice.
		if (
			rendersStop &&
			deliverableBlockers.length !== dispatchResult.blockers.length
		) {
			let gatedOut = buildEnrichedBlockerOutput(
				deliverableBlockers,
				"",
				{ editedFile: filePath, root: ctx.projectRoot ?? cwd },
				tellOnce,
			);
			const rest = dispatchResult.output.slice(
				dispatchResult.blockerOutput.length,
			);
			if (rest) gatedOut += rest;
			// #3188: every blocker retracted and nothing after the blocker
			// section leaves nothing to say — appending the separator alone would
			// still deliver a (whitespace-only) tool-result block, because
			// `handleToolResult` decides delivery on `output` truthiness.
			if (gatedOut) output += `\n\n${gatedOut}`;
		} else {
			output += `\n\n${deliveredOutput}`;
		}
	}
	// #5784: the delivery gate decides whether this write's blocker line is a
	// delivery or an identical replay of blockers no source has re-checked. It
	// judges the file's whole live set, so any verdict on this write delivers.
	const replay = admitBlockerReplay({
		surface: allowAutonomousWriters ? "still-unfixed-line" : "withheld-line",
		filePath,
		blockers: liveBlockers,
	});
	const replaySuppressed =
		replay.shown === "suppress" &&
		(allowAutonomousWriters
			? stillUnfixed.length > 0
			: liveBlockers.length > 0);
	if (stillUnfixed.length > 0 && !replaySuppressed) {
		stillLine = stillUnfixedLine(
			stillUnfixed,
			filePath,
			unconfirmedBlockerNote(stillUnfixed, toRunnerDisplayPath(cwd, filePath)),
			undefined,
			ctx.transcript ? held.fresh.length : 0,
		);
		output += `\n\n${stillLine}`;
	}
	// #6625: a promoted copy of an error is told as the blocker it is.
	const named = new Set([...heldBlockers, ...preExisting].map(crossLaneKey));
	const open = (dispatchResult.openErrors ?? []).filter(
		(d) => !named.has(crossLaneKey(d)),
	);
	const openErrors = openErrorsBlock(
		preExisting,
		open,
		{
			file: toDisplayPath(toRunnerDisplayPath(cwd, filePath)),
			filePath,
			transcript: ctx.transcript,
		},
		owner,
	);
	if (openErrors.text) output += `\n\n${openErrors.text}`;
	// #5108: a run without authorship records and delivers no blocker, but the
	// ones it withheld are still on the file. Say so before the all-clear below
	// can render over them.
	const withheldBlockerLine =
		!allowAutonomousWriters && liveBlockers.length > 0 && !replaySuppressed
			? formatWithheldBlockerLine(
					liveBlockers,
					filePath,
					toRunnerDisplayPath(cwd, filePath),
					ctx.withheldEvidence,
				)
			: undefined;
	if (withheldBlockerLine) {
		output = output
			? `${output}\n\n${withheldBlockerLine}`
			: withheldBlockerLine;
	}
	if (fixedCount > 0) {
		const detail =
			autofixTools.length > 0 ? ` (${autofixTools.join(", ")})` : "";
		output += `\n\n✅ Auto-fixed ${fixedCount} issue(s)${detail}`;
	}
	if (formatFailures.length > 0) {
		const details = formatFailures.slice(0, 3).join("; ");
		const suffix =
			formatFailures.length > 3
				? `; ... and ${formatFailures.length - 3} more`
				: "";
		output += `\n\n⚠️ Auto-format failed: ${details}${suffix}`;
	}
	// #1590: the notice itself is NOT rendered here. This layer does not know the
	// text the agent sent, so it hands the display paths to `handleToolResult`,
	// which renders the one notice with `renderPostAutofixNotice`.
	const postAutofixNotice: PostAutofixNotice | undefined =
		formatChanged || fixedCount > 0
			? {
					targetPath: toRunnerDisplayPath(cwd, filePath),
					changedFiles: [...piChangedFiles.keys()].map((changedFile) =>
						toRunnerDisplayPath(cwd, changedFile),
					),
				}
			: undefined;
	phase.end("dispatch_lint", {
		hasOutput: !!dispatchResult.output,
		diagnosticCount: dispatchResult.diagnostics.length,
	});

	// --- 6. Cascade diagnostics (LSP only) ---
	// Kicked off UNAWAITED so the graph rebuild + neighbor LSP pulls run
	// concurrently after the edit returns rather than blocking it (#450). The
	// result is never shown inline — settled (bounded) and surfaced at turn_end.
	// The stored promise must never reject: an unhandled rejection is fatal, so a
	// failing compute resolves to an "error" skip-run instead.
	const cascadeOrigin = {
		turnSeq: ctx.telemetry?.turnIndex,
		writeSeq: ctx.telemetry?.writeIndex,
		projectSeq: ctx.seqState?.projectSeq(),
	};
	const cascadePromise = getFlag("no-lsp")
		? undefined
		: computeCascadeForFile(filePath, cwd, {
				hasBlockers,
				dbg,
				turnSeq: ctx.telemetry?.turnIndex,
				orderTurn: ctx.telemetry?.orderTurn,
				writeSeq: ctx.telemetry?.writeIndex,
				// #3157: `cwd` here is the LANGUAGE root. The cascade's display
				// filter reads the disposition store and the `.pi-lens.json` rule
				// policy, both written under the PROJECT root (#1030) — the same
				// pair the dispatcher is handed above.
				projectRoot: ctx.projectRoot,
				seqState: ctx.seqState,
				turnEndCascadeSettleStart: ctx.turnEndCascadeSettleStart,
				fileContent,
				wordIndex: ctx.wordIndex,
				onWordIndexUpdated: ctx.onWordIndexUpdated,
				...(ctx.cascadeOwner ? { sessionOwner: ctx.cascadeOwner } : {}),
				sessionId: ctx.telemetry?.sessionId,
			})
				.then((run) => ({ ...run, origin: cascadeOrigin }))
				.catch((err): import("./cascade-types.js").CascadeRun => {
					dbg(`cascade compute failed for ${filePath}: ${err}`);
					return {
						filePath,
						origin: cascadeOrigin,
						result: undefined,
						neighborCount: 0,
						diagnosticCount: 0,
						skipReason: "error",
						// #1023: a thrown compute is ALSO "couldn't compute downstream
						// impact" — carry an indeterminate marker so turn_end surfaces an
						// honest advisory instead of the error skip being logs-only.
						// #3605: a tree-sitter wasm failure degraded the graph; it is
						// not a compute error.
						indeterminate: classifyTreeSitterWasmError(err)
							? {
									reason: "graph_degraded",
									detail:
										"review graph degraded — tree-sitter wasm runtime failure",
								}
							: {
									reason: "error",
									detail: "cascade computation failed",
								},
					};
				});

	// --- Final timing + all-clear ---
	const elapsed = Date.now() - pipelineStart;
	// #1590: `postAutofixNotice` is output this run produces, just rendered a
	// layer up. Treat it as output here, or a format-only change would newly
	// gain an "all clear" line it never had while the sentence lived inline.
	let checkedClean = false;
	// #6623: the clean line alone is no news to show.
	let allClear = false;
	// #5784: a held-back replay still has blockers on the file, so no all-clear
	// (not even an unconfirmed one) may stand in for the line it replaced.
	// #6776: listed errors say nothing of new warnings or of a check that did not
	// finish, so the file's status stays beside them. Only the clean line goes.
	const besideErrors = output === "\n\n" + openErrors.text;
	if ((!output || besideErrors) && !postAutofixNotice && !replaySuppressed) {
		// `warnings` holds the errors that do not block too: those are told above.
		for (const d of open) named.add(crossLaneKey(d));
		const warnings = dispatchResult.warnings.filter(
			(d) => isPromotableWarning(d) && !named.has(crossLaneKey(d)),
		);
		const status = buildAllClearOutput(
			dispatchResult,
			warnings,
			elapsed,
			filePath,
			tellOnce,
			besideErrors,
		);
		// A status already printed is empty.
		output = [output, status].filter(Boolean).join("\n\n");
		allClear =
			!besideErrors &&
			dispatchResult.verdict.checked &&
			warnings.length === 0 &&
			!dispatchResult.unknownWarnings &&
			formattersRefused.length === 0;
		// #4734 r3: the all-clear line is not the verdict. A language server
		// answered, and the run recorded nothing for the file: no delta finding
		// (a hint renders no text) and no blocker it keeps.
		// A refused formatter leaves the run incomplete.
		checkedClean =
			!besideErrors &&
			formattersRefused.length === 0 &&
			dispatchResult.verdict.checked &&
			dispatchResult.verdict.runnerIds.includes("lsp") &&
			storedDiagnostics.length === 0;
	}
	// #6550: beside the file's own status, never in its place.
	if (formattersRefused.length > 0)
		output += `\n\n⚠️ Auto-format not run: ${formattersRefused.join(", ")} (${PROJECT_CODE_REFUSED})`;

	phase.end("total", { hasOutput: !!output });

	const changedFiles = [...piChangedFiles.keys()];
	emitLensAnalysisComplete({
		cwd,
		filePath,
		toolName,
		model: ctx.telemetry?.model ?? "unknown",
		sessionId: ctx.telemetry?.sessionId ?? "unknown",
		turnIndex: ctx.telemetry?.turnIndex ?? 0,
		writeIndex: ctx.telemetry?.writeIndex ?? 0,
		diagnostics: dispatchResult.diagnostics,
		blockers: hasBlockers ? dispatchResult.blockers : [],
		warnings: dispatchResult.warnings,
		fixed: dispatchResult.fixed,
		resolvedCount: dispatchResult.resolvedCount,
		hasBlockers,
		fileModified,
		changedFiles,
		durationMs: elapsed,
	});

	const blockerRows = allowAutonomousWriters
		? toldBlockerRows(output, {
				file: toldFile,
				fresh: openFindings(deliverableBlockers, owner),
			})
		: [];
	return {
		output,
		told: {
			sections,
			topics,
			rows: [...openErrors.rows, ...blockerRows],
			allClear,
			...(allowAutonomousWriters &&
				(recordBlockers.length > 0 ||
					(ctx.priorInlineBlockers?.() ?? []).length > 0) && {
					findings: {
						fresh: openFindings(deliverableBlockers, owner),
						still: heldFindings,
						stillLine,
					},
				}),
		},
		// #3190: the verdict every consumer reads — `updateGitGuardStatus`'s commit
		// latch above all — is what was DELIVERED, not what the dispatch found. The
		// two disagreed whenever the deleted-path gate retracted every blocker: the
		// tool result said `✓ clean` while the commit gate stayed latched, its
		// summary falling back to that very all-clear line. `emitLensAnalysisComplete`
		// above deliberately keeps the raw dispatch counts — it records what was
		// observed, not what was served.
		hasBlockers: hasDeliverableBlockers,
		cascadePromise,
		isError: false,
		fileModified,
		checkedClean,
		postWriteStateHash,
		writeIndex: ctx.telemetry?.writeIndex,
		orderTurn: ctx.telemetry?.orderTurn,
		analysisReadAtMs,
		changedFiles,
		// #3190: re-rendered from the GATED set with `formatDiagnostics(...,
		// "blocking")` — the very expression `dispatcher.ts:1409` builds
		// `blockerOutput` with, over a subset of the very array it rendered. When
		// the gate drops nothing the two are byte-identical (same renderer, same
		// array, same display cap), so an unretracted record is unchanged; when it
		// drops something the stored text can no longer disagree with the tool
		// result, and `inline-blocker-dispositions.ts`' re-render at turn end still
		// matches this string exactly.
		// #4484: over the file's whole live blocking set (`recordBlockers`), so a
		// write that adds nothing new refreshes the record instead of clearing it.
		inlineBlockerSummary:
			recordBlockers.length > 0
				? formatDiagnostics(recordBlockers, "blocking", undefined, {
						editedFile: filePath,
						root: ctx.projectRoot ?? cwd,
					}).trim() || undefined
				: undefined,
		// #1561 F1: taken from the very diagnostics `blockerOutput` was rendered
		// from, so the provenance can never disagree with the text it guards. An
		// untagged diagnostic contributes the literal "unknown", which no verdict
		// claims coverage for — it pins the entry rather than silently widening
		// what an LSP check is allowed to clear.
		inlineBlockerSources:
			recordBlockers.length > 0
				? inlineBlockerSources(recordBlockers)
				: undefined,
		inlineBlockerLines:
			recordBlockers.length > 0
				? inlineBlockerLines(recordBlockers, filePath)
				: undefined,
		actionableWarnings,
		codeQualityWarnings,
		diagnostics: dispatchResult.diagnostics,
		formattersUsed,
		fixedCount,
		autofixTools,
		postAutofixNotice,
		postMutation:
			ctx.autofixMode !== "deferred" &&
			autofixChangedFiles.some(
				(f) => normalizeMapKey(f) === normalizeMapKey(filePath),
			) &&
			fileContent !== undefined
				? {
						filePath: path.resolve(filePath),
						content: fileContent,
						source: "autofix",
					}
				: undefined,
		inlineBlockerFileContent,
		analysisAnchor: anchoring.next(
			dispatchResult.inconclusiveSources,
			ctx.modifiedRanges,
			allowAutonomousWriters,
			dispatchResult.editScopedRunnerIds,
		),
		// #3246: the very array `blockerOutput` above was rendered from, so the
		// turn-end policy filter and its re-render can never disagree with the
		// text they guard — the same provenance argument `inlineBlockerSources`
		// makes one field up.
		// #4484 round 5: each entry carries its own line's text, so a later write
		// with no position for it matches only a line with that text.
		...(recordBlockers.length > 0 &&
			recordBlockers.every((d) => quietBlockers.has(d)) && {
				inlineBlockerPolicySuppressed: true as const,
			}),
		inlineBlockerDiagnostics:
			recordBlockers.length > 0
				? stampLineHashes(
						recordBlockers,
						fileContent,
						(d) =>
							!d.filePath || normalizeEphemeralMapKey(d.filePath) === ownFile,
					)
				: undefined,
		// #5998: a run without authorship records nothing, but what it still
		// holds re-arms a record the file already has (`rearmOnReobservation`).
		...(!allowAutonomousWriters &&
			heldBlockers.length > 0 && {
				reobservedBlockerDiagnostics: stampLineHashes(
					heldBlockers,
					fileContent,
					(d) =>
						!d.filePath || normalizeEphemeralMapKey(d.filePath) === ownFile,
				),
			}),
		// #4484: what a clear must find empty, whatever the authorship.
		currentBlockerCount: liveBlockers.length,
		...(withheldBlockerLine !== undefined && { withheldBlockerLine }),
		// #5788 review F4: committed only once the tool result reached the agent
		// (`clients/runtime-tool-result.ts`).
		...(replay.commit !== undefined && { blockerReplayCommit: replay.commit }),
		...(preExisting.length > 0 && {
			preExistingBlockerCount: preExisting.length,
		}),
		...(checkedWholeFile(dispatchResult) && {
			fileVerdictComplete: true as const,
		}),
		verdictRunnerIds: verdictRunnerIds(dispatchResult),
		verdictSourceIds: verdictSourceIds(dispatchResult),
	};
}
