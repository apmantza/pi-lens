/**
 * lens_diagnostics tool — cached project diagnostic state (issue #159).
 *
 * Three modes:
 *   delta (default) — fixable warnings from the current agent turn, read from
 *                     the actionable-warnings and code-quality-warnings caches.
 *   all             — all known diagnostic counts across every file pi-lens has
 *                     seen this session, read from the widget state.
 *   full            — active project-wide LSP diagnostic scan merged with all.
 */

import { promises as fs } from "node:fs";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BoundedLruCache } from "../clients/bounded-cache.js";
import { forgetCascadePendingNeighbor } from "../clients/cascade-format.js";
import { Type } from "../clients/deps/typebox.js";
import {
	anchorsForDiagnostic,
	applyDispositions,
	applyWeakDispositions,
	applyWeakDispositionsMultiFile,
	cachedAnchorMarks,
	hasAnyDispositionMarks,
	hasStrictDispositionMarks,
	getDisposition,
	type CachedAnchorMarks,
	type DispositionCandidate,
} from "../clients/diagnostic-dispositions.js";
import {
	applyFindingPolicy,
	loadProjectRulePolicy,
} from "../clients/dispatch/finding-policy.js";
import { readFileContent } from "../clients/dispatch/runners/utils.js";
import {
	cleanVerdict,
	semanticFor,
	type Diagnostic,
} from "../clients/dispatch/types.js";
import {
	gateFindingsByPathFreshness,
	parseScannedAtMs,
} from "../clients/advisory-provenance.js";
import {
	admitSessionAllClear,
	DEPENDENCY_DRIFT_MAX_DELIVERIES,
	dispositionSuppressedLine,
	formatCacheAgeLabel,
	markUnreconciledFindings,
	type UnconfirmedBlockerRow,
	unconfirmedBlockerNote,
} from "../clients/finding-delivery-gate.js";
import {
	detectPythonTargetVersion,
	isJediCompileVerdict,
	partitionOutrankedPythonCompileVerdicts,
	PYTHON_DECLARATION_CONCURRENCY,
	type PythonCompileVerdictPartition,
	type PythonTargetVersion,
	type PythonVerdictRow,
	recordPythonCompileVerdictDrop,
} from "../clients/python-environment.js";
import {
	type AnswerEvidence,
	lookBeforeAnswer,
} from "../clients/out-of-band-changes.js";
import { mapWithConcurrency } from "../clients/map-with-concurrency.js";
import {
	crossLaneKey,
	foldSpace,
	standingFindings,
} from "../clients/finding-identity.js";
import {
	applyRulePolicy,
	type RulePolicy,
} from "../clients/dispatch/rule-policy.js";
import { compactRenderResult } from "./render-compact.js";
import {
	MAX_PATHS_ENTRIES,
	PATHS_GLOB_CLAUSE,
	readFilePath,
	readPathsArgument,
} from "./shared.js";
import { combineAbortSignals } from "../clients/deadline-utils.js";
import { getProjectIgnoreMatcher } from "../clients/file-utils.js";
import {
	isAtOrAboveHomeDir,
	isWithinForm,
	isWithinPathForm,
	normalizeEphemeralMapKey,
	normalizeFilePath,
	normalizeMapKey,
	realpathOrResolve,
	toDisplayPath,
	toProjectRelativePath,
} from "../clients/path-utils.js";
import { getLSPService } from "../clients/lsp/capabilities.js";
import {
	checkoutInScopeAt,
	resyncGitGuardAfterRetire,
	retireInlineBlockerAndResyncGuard,
} from "../clients/git-guard.js";
import {
	getServersForFileWithConfig,
	primaryServerId,
	resolveLspCwdForFile,
} from "../clients/lsp/config.js";
import { isAuxiliary } from "../clients/lsp/server-traits.js";
import type { LSPDiagnostic } from "../clients/lsp/client.js";
import type { LSPWorkspaceUnconfirmedReason } from "../clients/lsp/capabilities.js";
import { getFullScanWallClockMs } from "../clients/lsp/workspace-sweep-hold.js";
import { WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS } from "../clients/lsp/workspace-sweep.js";
import { unaskedServerIds } from "../clients/lsp/grouping.js";
import { demoteInferredProjectSweepResults } from "../clients/lsp/inferred-project.js";
import {
	hashDiagnosticContent,
	PRIMARY_UNAVAILABLE_CAUSE,
	type BoundToCurrentDisk,
} from "../clients/lsp/diagnostic-binding.js";
import type { CacheManager } from "../clients/cache-manager.js";
import {
	loadProjectDiagnosticsDeltaReport,
	hasOutdatedProjectDiagnosticsSnapshot,
	loadProjectDiagnosticsSnapshot,
	PROJECT_DIAGNOSTICS_CACHE_VERSION,
	reconcileProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/cache.js";
import {
	formatCacheAgeOld,
	formatNotRunEntry,
} from "../clients/project-diagnostics/extractors.js";
import type {
	FreshProjectDiagnosticsResult,
	ProjectRunnerCoverage,
} from "../clients/project-diagnostics/fresh-fetch.js";
import {
	ANALYZER_IDS,
	fetchFreshProjectDiagnostics,
} from "../clients/project-diagnostics/fresh-fetch.js";
import { loadBootstrapClients } from "../clients/bootstrap.js";
import {
	resolveLensToolName,
	type LensToolHost,
} from "../clients/tool-config.js";
import {
	generatedSkipNotice,
	scanTruncationNotice,
} from "../clients/lens-engine.js";
import { scanProjectDiagnostics } from "../clients/project-diagnostics/scanner.js";
import type {
	ProjectDiagnostic,
	ProjectDiagnosticsDeltaReport,
	ProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/types.js";
import type { ActionableWarningsReport } from "../clients/actionable-warnings.js";
import type { CodeQualityWarningsReport } from "../clients/code-quality-warnings.js";
import { applyInlineBlockerPolicy } from "../clients/inline-blocker-dispositions.js";
import {
	classifyDiagnosticTier,
	getFileDiagnosticSummaries,
	getSuppressedDiagnostics,
	type FileDiagnosticSummary,
	isBlocking,
	reconcileCorrelatedScanDiagnostics,
	reconcileScanDiagnostics,
	reconcileStaleWidgetDependencyBlockers,
	reconcileStaleWidgetFiles,
	type WidgetDiagnostic,
	widgetDiagnosticUri,
} from "../clients/widget-state.js";
import {
	claimPhaseOncePerSession,
	logLatency,
} from "../clients/latency-logger.js";
import { logExtension } from "../clients/extension-log.js";
import { recordDegradationOnce } from "../clients/degradation-ledger.js";
import { convertLspDiagnostics } from "../clients/dispatch/utils/lsp-diagnostics.js";
import { LSP_SEVERITY_NAMES } from "../clients/lsp/severity-names.js";
import {
	auxiliaryNotRunSentences,
	auxiliaryServersNotRun,
	findAuxiliaryProfileForSource,
	retagAuxiliaryDiagnostics,
} from "../clients/dispatch/auxiliary-lsp.js";
import {
	applyAuxiliaryRuleFilter,
	assembleAuxiliaryReport,
	AUXILIARY_TIER_BLOCK_KINDS,
	auxiliaryOmittedLine,
	auxiliarySeverityName,
	buildAuxiliarySummary,
	buildAuxiliarySummaryBlock,
	buildTieredListingBlocks,
	isAuxiliaryRow,
	MAX_OUTPUT_CHARS,
	parseAuxiliaryParams,
	partialRuleFilteredOutLine,
	partitionAuxiliaryRows,
	ruleFilteredOutLine,
	type AuxiliaryListingTier,
	type ParsedAuxiliaryParams,
} from "../clients/dispatch/auxiliary-summary.js";

function defaultAuxiliaryParams(): ParsedAuxiliaryParams {
	const parsed = parseAuxiliaryParams({});
	if (!parsed.ok) throw new Error("default auxiliary params must parse");
	return parsed.params;
}
import { detectFileRolesBatch } from "../clients/file-role.js";
import { STALE_LINE_MARKER } from "../clients/stale-marker.js";
import { makeProgressReporter, scanningSummaryLine } from "./scan-progress.js";
import {
	createLspDiagnosticsTool,
	LSP_SEVERITY_FILTERS,
	STALE_RISK_REASON,
	renderBatchOutcomeLines,
	unknownSeverityRefusal,
	mergeWithheld,
	withheldCompileNote,
	type BatchOutcomeDetail,
	type LspDiagnosticsFlagReader,
} from "./lsp-diagnostics.js";
import {
	demotePastEofDiagnostics,
	PAST_EOF_STALE_MARKER,
	resyncDocumentOnPastEof,
} from "../clients/diagnostic-line-freshness.js";

// The widget state exposes the full per-file diagnostic set; this is the tool's
// own generous display budget per file (independent of the TUI's 12 cap), to
// keep output bounded on a pathologically broken file.
const MAX_DIAGNOSTICS_PER_FILE = 50;

// `paths` (#461) is a wrapper-facing scope restrictor (e.g. "git-staged files
// only"), not a bulk-listing mechanism — a wrapper that hits this needs to
// narrow, not paginate. Erroring (rather than silently truncating) means a
// caller can never believe it checked files it didn't (issue's stated
// invariant). The cap itself is the shared one every tool applies (#5041).

// #1623: the reason rendered for every heavyweight-analyzer lane (gitleaks,
// trivy, govulncheck, dead-code, knip, jscpd, madge, opengrep, test-runner)
// when mode=full is called without refreshRunners=cheap/all/cached — the
// "quick mode" gate that skips the expensive fresh-fetch entirely (see
// `formatFullMode`'s `analyzersPromise`). One shared function so it renders
// identically everywhere it's used, naming the tool THIS host can call
// (#2535 F1 — the shared const named the pi tool on MCP too).
/** #6680: the summarized/filtered counts, in the words the render shows. */
function auxSessionSuffix(
	details:
		| { auxiliaryOmittedCount?: number; ruleFilteredOutCount?: number }
		| undefined,
): string {
	const omitted = details?.auxiliaryOmittedCount ?? 0;
	const filtered = details?.ruleFilteredOutCount ?? 0;
	if (omitted === 0 && filtered === 0) return "";
	return ` · ${omitted} auxiliary omitted${filtered > 0 ? ` · ${filtered} rule-filtered` : ""}`;
}

function notRequestedReason(host: LensToolHost): string {
	return (
		"refreshRunners not requested this call (quick mode) — pass " +
		`refreshRunners=cheap/all/cached to ${resolveLensToolName("lens_diagnostics", host) ?? "diagnostics"} mode=full to run it`
	);
}

type LSPServiceLike = ReturnType<typeof getLSPService> & {
	runWorkspaceDiagnostics?: (
		cwd: string,
		options?: {
			maxFiles?: number;
			signal?: AbortSignal;
			onProgress?: (completed: number, total: number) => void;
			onServerReady?: () => void;
			nextWriteIndex?: () => number;
			files?: string[];
			excludeServerIds?: ReadonlySet<string>;
			excludeServerIdsForFile?: (
				filePath: string,
			) => ReadonlySet<string> | undefined;
			diskStamp?: AnswerEvidence["diskStamp"];
			mayBeStale?: AnswerEvidence["mayBeStale"];
		},
	) => Promise<WorkspaceLspDiagnosticResult[]>;
};

type WorkspaceLspDiagnosticResult = {
	filePath: string;
	diagnostics: LSPDiagnostic[];
	count?: number;
	error?: string;
	// See LSPWorkspaceDiagnosticResult in clients/lsp/index.ts — true when this
	// file's per-file check didn't complete within budget (or threw), so
	// `diagnostics` is a default-empty placeholder, not a confirmed result.
	timedOut?: boolean;
	// #1618: WHY `timedOut` is true — see LSPWorkspaceUnconfirmedReason.
	unconfirmedReason?: LSPWorkspaceUnconfirmedReason;
	// #6175: every primary declares it reports no diagnostics (primary fact only).
	primaryNoDiagnostics?: true;
	// #6175: auxiliary servers whose answer stands beside a no-diagnostics primary.
	answeredServerIds?: string[];
	// Auxiliary lanes that did not answer. Other servers' diagnostics remain
	// usable, but this result must not replace fully-covered cached/widget state.
	unconfirmedServerIds?: string[];
	staleRisk?: true;
	// #1093: the wall-clock time the diagnostics were observed — a cache hit's
	// original scan, or (#3573) a fresh result's read. Threaded into the footer
	// reconcile so neither a cache-served nor a fresh mode=full row is stamped
	// after a write it never saw. See LSPWorkspaceDiagnosticResult.observedAt.
	observedAt?: number | undefined;
	contentHash?: string;
	boundToCurrentDisk?: BoundToCurrentDisk;
	writeIndex?: number;
};

// Wall-clock ceiling for the whole mode=full scan. Even with per-file budgets
// and abort-signal honoring, a pathological state (a language server hanging on
// spawn/initialize across many files) could otherwise stall the tool
// indefinitely — an unattended session was observed hung for ~8h. This hard cap
// aborts the scan so it always returns (partial) rather than never. Env-tunable.
// #1618: single source with `clients/runtime-turn.ts`'s idle-reset base delay
// (see `getBaseLspIdleResetMs`), which derives itself from this value so the
// two constants can no longer drift back into the idle-reset-fires-mid-sweep
// relationship that caused #1618 in the first place.
const FULL_SCAN_WALL_CLOCK_MS = getFullScanWallClockMs();

// Binding verification is a fallback for result producers that supplied a
// content hash without an already-computed disk verdict. Keep it one-file-at-a-
// time and yield periodically: a full scan can contain thousands of results,
// and a synchronous read loop here would freeze the host even though the LSP
// work itself was asynchronous (#1198 follow-up).
const FULL_SCAN_BINDING_YIELD_EVERY = 16;

async function findFullScanBindingMismatches(
	results: readonly WorkspaceLspDiagnosticResult[],
): Promise<WeakSet<WorkspaceLspDiagnosticResult>> {
	const mismatched = new WeakSet<WorkspaceLspDiagnosticResult>();
	let sinceYield = 0;
	for (const result of results) {
		if (result.boundToCurrentDisk === false) {
			mismatched.add(result);
		} else if (
			// A `true` verdict came from the LSP/cache binding seam and has already
			// compared its fingerprint with disk. Only legacy/partial producers need
			// this fallback read; `unknown` remains unknown when no hash exists.
			result.boundToCurrentDisk !== true &&
			result.contentHash !== undefined
		) {
			try {
				// Promise-based, sequential reads bound both event-loop occupancy and
				// outstanding file handles. A read failure deliberately leaves the
				// verdict unknown (the historical fail-open behavior).
				const content = await fs.readFile(result.filePath, "utf-8");
				if (hashDiagnosticContent(content) !== result.contentHash) {
					mismatched.add(result);
				}
			} catch {
				// Unreadable/deleted files cannot disprove the binding. Leave them
				// unknown for the existing caller policy, rather than manufacturing a
				// mismatch or a clean verdict here.
			}
		}
		sinceYield += 1;
		if (sinceYield >= FULL_SCAN_BINDING_YIELD_EVERY) {
			sinceYield = 0;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	return mismatched;
}

/**
 * #4638 review (F1/F10): resolve a file's declared level only when the file
 * carries one of jedi's `compile` rows, then apply the owner rule. The guard is
 * the rule's own pre-filter, so a file with no such row costs no I/O and no
 * await — the same check the full-sweep site makes before its walk.
 */
async function applyDeclarationRule<T extends PythonVerdictRow>(
	filePath: string,
	diagnostics: readonly T[],
): Promise<
	PythonCompileVerdictPartition<T> & { declared?: PythonTargetVersion }
> {
	if (!diagnostics.some(isJediCompileVerdict)) {
		return { kept: [...diagnostics], dropped: 0 };
	}
	const declared = await detectPythonTargetVersion(filePath);
	const partition = partitionOutrankedPythonCompileVerdicts(
		diagnostics,
		declared,
	);
	if (partition.dropped > 0 && declared) {
		recordPythonCompileVerdictDrop(filePath, declared, partition.dropped);
	}
	return declared ? { ...partition, declared } : partition;
}

export function createLensDiagnosticsTool(
	cacheManager: CacheManager,
	getCwd: () => string,
	getLspService: () => LSPServiceLike = getLSPService,
	// Flush any debounced per-edit dispatches before reading, so files the agent
	// fixed earlier in the turn are re-dispatched and the widget reflects the
	// CURRENT state — not the pre-fix diagnostics still pending in the debounce
	// window. Injected (index wires `flushDebouncedToolResults`); optional so the
	// tool stays decoupled and testable.
	flushPending: () => Promise<void> = async () => {},
	// #571: mode=full's own fresh LSP results are reconciled into the footer
	// (widget-state's `allDiagnostics`) for files this scan got a CONFIRMED
	// (non-timed-out) result for — otherwise an unedited file whose diagnostics
	// only changed because of a change to a file it depends on stays stale in
	// the footer forever. Each reconciled write draws a fresh token from the
	// SAME monotonic source `pipeline.ts`'s per-edit writes use
	// (`RuntimeCoordinator.nextWriteIndex()`, injected by index.ts) so the
	// existing `WriteOrderingGuard` (#555/#560) can tell this scan-originated
	// write apart from a concurrent, genuinely newer per-edit write for the
	// same file. Optional/undefined in tests — an omitted writeIndex always
	// proceeds (see `reconcileScanDiagnostics`'s doc comment).
	nextWriteIndex?: () => number,
	// #798/#338: capture host UI methods synchronously from the active tool event.
	// The returned closure is safe for the later async sweep to invoke because it
	// never dereferences the session-guarded ctx.ui getter.
	captureLspStatusRepaint?: (ctx: unknown) => (() => void) | undefined,
	getRuntime?: () =>
		| import("../clients/runtime-coordinator.js").RuntimeCoordinator
		| undefined,
	isLensGuardEnabled: () => boolean = () => true,
	// #4323: the host's flag resolver, so the `source=lsp` probe leaves the
	// auxiliaries the operator turned off unstarted (see
	// `createLspDiagnosticsTool`'s `getFlag`). index.ts and mcp/server.ts inject it.
	getFlag?: LspDiagnosticsFlagReader,
) {
	const lspProbe = createLspDiagnosticsTool(
		nextWriteIndex,
		(info) => {
			// #5790 r3: a confirmed clean read of a cascade neighbour is the fresh
			// observation that retires its pending cascade errors, when it is
			// newer than the one that recorded them. Without it the next turn end
			// re-served them on every later turn. Review F2: only the errors the
			// sources it covered raised.
			forgetCascadePendingNeighbor(
				info.filePath,
				info.observedAt,
				info.coveredSources,
			);
			const runtime = getRuntime?.();
			if (!runtime) return;
			const retired = retireInlineBlockerAndResyncGuard({
				runtime,
				cacheManager,
				cwd: info.cwd,
				filePath: info.filePath,
				...(info.writeIndex === undefined
					? {}
					: { writeIndex: info.writeIndex }),
				coveredSources: info.coveredSources,
				lensGuardEnabled: isLensGuardEnabled(),
			});
			if (retired) {
				logExtension({
					subsystem: "git-guard",
					level: "debug",
					message: `inline_blocker: retired or narrowed to its uncovered source rows for ${info.filePath}`,
				});
			}
		},
		getLspService,
		getFlag,
	);
	return {
		name: "lens_diagnostics" as const,
		label: "Project Diagnostics",
		description:
			'Query pi-lens diagnostics from the session cache or an active LSP probe, at paths or workspace scope. Empty cache is not proof of clean; probe changed paths when findings are absent or stale. Example: `{source: "lsp", scope: "paths", paths: ["src/app.ts"]}`.',
		promptSnippet:
			"lens_diagnostics source=session reads the session cache and an empty cache is not proof of a clean file; use source=lsp scope=paths for changed files when cached findings are absent or stale",
		renderResult: compactRenderResult<{
			mode?: string;
			phase?: string;
			completed?: number;
			total?: number;
			actionableWarnings?: number;
			qualityIssues?: number;
			projectDiagnostics?: number;
			filesWithIssues?: number;
			filesChecked?: number;
			filesScanned?: number;
			totalBlocking?: number;
			totalErrors?: number;
			totalWarnings?: number;
			totalAdvisories?: number;
			coldRunners?: string[];
			partialRunners?: string[];
			failedAnalyzers?: { id: string; summary: string }[];
			source?: string;
			totalDiagnostics?: number;
			cleanFiles?: number;
			uncheckedFileCount?: number;
			clean?: boolean;
			provenFiles?: number;
			unconfirmedFiles?: number;
			timedOutFiles?: number;
			outcomeCounts?: Record<string, number>;
			outcomes?: BatchOutcomeDetail[];
			incompleteFiles?: number;
			unconfirmed?: boolean;
			timedOut?: boolean;
			primaryUnavailable?: string;
			filePath?: string;
			validationStatus?:
				| "inconclusive"
				| "unverified"
				| "findings"
				| "no-matching-findings";
			auxiliaryMode?: string;
			auxiliaryShownCount?: number;
			auxiliaryOmittedCount?: number;
			truncatedByChars?: boolean;
			ruleFilteredOutCount?: number;
		}>(({ details, args, isError, text }) => {
			if (details?.source === "lsp") {
				const count = details.totalDiagnostics ?? 0;
				const files = details.filesChecked ?? details.filesScanned ?? 0;
				const noun = count === 1 ? "diagnostic" : "diagnostics";
				const filePath =
					typeof details?.filePath === "string"
						? details.filePath
						: Array.isArray(args?.paths) &&
							  args.paths.length === 1 &&
							  typeof args.paths[0] === "string"
							? args.paths[0]
							: undefined;
				const singleFile =
					(details?.mode === "file" || files === 1) &&
					typeof filePath === "string"
						? ` ${path.basename(filePath)}`
						: "";
				const scope = files > 1 ? ` across ${files} files` : singleFile;
				// #6680: summarized/filtered counts ride the one-line render too
				// (MCP strips details, so the text is the only carrier).
				const auxSuffix =
					(details.auxiliaryOmittedCount ?? 0) > 0 ||
					(details.ruleFilteredOutCount ?? 0) > 0
						? ` · ${details.auxiliaryOmittedCount ?? 0} auxiliary omitted${(details.ruleFilteredOutCount ?? 0) > 0 ? ` · ${details.ruleFilteredOutCount} rule-filtered` : ""}`
						: "";
				if (isError)
					return `lens_diagnostics lsp — ${text.split("\n")[0] ?? "error"}`;
				if ((details.unconfirmedFiles ?? 0) > 0)
					return `lens_diagnostics${scope} — ${count} ${noun} · ${details.cleanFiles ?? 0} clean · ${details.unconfirmedFiles} unconfirmed${details.timedOutFiles ? ` (${details.timedOutFiles} timed out)` : ""}`;
				const outcomeCounts = details.outcomeCounts;
				const tooLargeLines = renderBatchOutcomeLines(details.outcomes ?? []);
				if (tooLargeLines.length > 0)
					return `lens_diagnostics${scope} — too large: ${tooLargeLines.join("; ")}`;
				const notConfirmed = outcomeCounts
					? (outcomeCounts.inconclusive ?? 0) +
						(outcomeCounts.unavailable ?? 0) +
						(outcomeCounts.unsupported ?? 0) +
						(outcomeCounts.failed ?? 0) +
						(outcomeCounts.too_large ?? 0)
					: 0;
				if (notConfirmed > 0)
					return `lens_diagnostics${scope} — ${count} ${noun} · ${notConfirmed} checks not confirmed`;
				if ((details.incompleteFiles ?? 0) > 0)
					return `lens_diagnostics${scope} — incomplete (${details.incompleteFiles} files not confirmed)`;
				if (count === 0 && details.unconfirmed)
					return details.timedOut
						? `lens_diagnostics${scope} — timed out (result may be incomplete)`
						: // #4322: no language server answered; it is not a silent server.
							details.primaryUnavailable !== undefined
							? `lens_diagnostics${scope} — unconfirmed (no primary language server answered)`
							: `lens_diagnostics${scope} — unconfirmed (server cannot confirm clean)`;
				return `lens_diagnostics${scope} — ${count} ${noun}${auxSuffix}`;
			}
			// Streaming progress partials render the live bar (see scanningSummaryLine)
			// instead of the details-driven summary, which would show "0 diagnostics"
			// mid-scan.
			const scanning = scanningSummaryLine(details, text);
			if (scanning) return scanning;
			const mode =
				details?.mode ?? (typeof args.mode === "string" ? args.mode : "delta");
			if (isError) {
				return `lens_diagnostics ${mode} — ${text.split("\n")[0] ?? "error"}`;
			}
			// #533: a "clean"/zero render must say so when heavyweight analyzers never
			// ran this session — a bare "clean" would otherwise misrepresent a cold
			// cache as a confirmed answer from those analyzers.
			const coldSuffix =
				details?.coldRunners && details.coldRunners.length > 0
					? ` (${details.coldRunners.length} cold: ${details.coldRunners.join(", ")})`
					: "";
			const failedSuffix =
				details?.failedAnalyzers && details.failedAnalyzers.length > 0
					? ` (${details.failedAnalyzers.length} failed: ${details.failedAnalyzers.map((item) => item.id).join(", ")})`
					: "";
			if (mode === "delta") {
				const aw = details?.actionableWarnings ?? 0;
				const cq = details?.qualityIssues ?? 0;
				const pd = details?.projectDiagnostics ?? 0;
				if (aw + cq + pd === 0) {
					const uncheckedDelta = details?.uncheckedFileCount ?? 0;
					// #5258: a delta re-reads cached rows and checks no file, so it has
					// no proof to call anything clean; it says what it read.
					return `lens_diagnostics delta — no new findings${auxSessionSuffix(details)}${uncheckedDelta > 0 ? ` · ${uncheckedDelta} unchecked` : ""}${coldSuffix}${failedSuffix}`;
				}
				return `lens_diagnostics delta — ${aw} actionable · ${cq} quality · ${pd} project${auxSessionSuffix(details)}${coldSuffix}${failedSuffix}`;
			}
			// #1799: `semantic === "blocking"` iff `severity === "error"` holds for
			// RAW classification, but not for the rendered counts — a
			// dependency-drift demotion (#1631, widget-state.ts `isBlocking` vs
			// `countDiagnostics`) revokes an error's blocking authority (stale)
			// while the finding itself stays real evidence, so it lands in
			// `totalErrors` with `totalBlocking` unchanged. That is the one case
			// where the two totals genuinely disagree, and it must still render —
			// otherwise a file with drift-demoted errors reads as "clean". What
			// must NOT happen is printing both terms for the SAME findings (the
			// actual #1799 bug), so `errors` renders only when `blocking === 0`,
			// mirroring the per-file row's own guard below.
			const b = details?.totalBlocking ?? 0;
			const e = details?.totalErrors ?? 0;
			const w = details?.totalWarnings ?? 0;
			// #2414: hint/info tier never contributes to `b + e + w` — a session
			// with only style opinions is genuinely "clean" of code defects, but
			// the one-line summary still names the advisory count so it isn't
			// indistinguishable from a session with zero findings at all.
			const adv = details?.totalAdvisories ?? 0;
			const files = details?.filesWithIssues ?? details?.filesChecked ?? 0;
			// A final hint-only snapshot is `findings` but keeps #2414's "clean, N
			// hints" line: the cache verdict only replaces "clean" when it is not one.
			const cacheVerdict =
				details?.validationStatus === "no-matching-findings"
					? "no matching cached findings"
					: details?.validationStatus === "findings"
						? undefined
						: details?.validationStatus;
			// #5287: files no check completed on are not clean, so the word `clean`
			// is claimed only for the others.
			const unchecked = details?.uncheckedFileCount ?? 0;
			const uncheckedSuffix = unchecked > 0 ? ` · ${unchecked} unchecked` : "";
			if (b + e + w === 0) {
				const advisorySuffix =
					adv > 0 ? `, ${adv} hint${adv === 1 ? "" : "s"}` : "";
				// Every file unchecked: the word is `unchecked`, not `clean · N unchecked`.
				if (
					cacheVerdict === undefined &&
					unchecked > 0 &&
					unchecked >= (details?.filesChecked ?? files)
				)
					return `lens_diagnostics ${mode} — unchecked${advisorySuffix} (${files} files)${coldSuffix}${failedSuffix}`;
				// #5258: `clean` only where the report proved it (`details.clean`,
				// from `cleanVerdict`), counted over the files it proved; anything
				// else with no finding is unconfirmed, never clean by default.
				// #6680: a clean word never rides over omitted/filtered findings.
				const proven =
					details?.clean === true &&
					(details?.auxiliaryOmittedCount ?? 0) === 0 &&
					(details?.ruleFilteredOutCount ?? 0) === 0;
				return `lens_diagnostics ${mode} — ${cacheVerdict ?? (proven ? "clean" : "unconfirmed")}${advisorySuffix}${auxSessionSuffix(details)}${uncheckedSuffix} (${proven ? (details?.provenFiles ?? files) : files} files)${coldSuffix}${failedSuffix}`;
			}
			const parts = [`${b} blocking`];
			if (b === 0 && e > 0) parts.push(`${e} errors`);
			parts.push(`${w} warnings`);
			return `lens_diagnostics ${mode} — ${parts.join(" · ")}${cacheVerdict === "inconclusive" || cacheVerdict === "unverified" ? ` · ${cacheVerdict}` : ""}${auxSessionSuffix(details)}${uncheckedSuffix} (${files} files)${coldSuffix}${failedSuffix}`;
		}),
		parameters: Type.Object({
			source: Type.Optional(
				Type.String({
					enum: ["session", "lsp"],
					description:
						"Evidence source: session cache (empty cache is not proof of a " +
						"clean file — use source=lsp for changed files) or an active LSP probe.",
				}),
			),
			scope: Type.Optional(
				Type.String({
					enum: ["paths", "workspace"],
					description:
						// #2860: no schema value maps to "current turn's delta" — the
						// default (omitted scope) already gives that for
						// source=session, and for source=lsp `delta` was byte-identical
						// to `paths` (round-2 verify N/F4), so exposing it would only
						// invite a caller to believe it does something distinct.
						"Coverage scope: explicit paths, or workspace (default: current turn's delta for source=session).",
				}),
			),
			mode: Type.Optional(
				Type.String({
					enum: ["delta", "all", "full"],
					description:
						"delta = current turn; all = cache-only; full = active LSP scan of paths. Empty cache is not proof of clean.",
				}),
			),
			path: Type.Optional(
				Type.String({
					description: "One file or directory for source=lsp checks.",
				}),
			),
			file: Type.Optional(Type.String({ description: "Alias for `path`." })),
			filePath: Type.Optional(
				Type.String({ description: "Alias for `path`." }),
			),
			concurrency: Type.Optional(
				Type.Number({
					description: "Source=lsp batch concurrency (maximum 16).",
				}),
			),
			waitMs: Type.Optional(
				Type.Number({
					description: "Source=lsp per-file wait budget in milliseconds.",
				}),
			),
			serverScope: Type.Optional(
				Type.String({
					enum: ["primary", "all"],
					description: "Source=lsp server coverage: primary or all.",
				}),
			),
			refreshRunners: Type.Optional(
				Type.Union(
					[
						Type.Boolean(),
						Type.String({ enum: ["cached", "cheap", "all", "none"] }),
					],
					{
						description: "Analyzer refresh mode for full view.",
					},
				),
			),
			maxProjectFiles: Type.Optional(
				Type.Number({
					description: "Project-file limit for cheap runners.",
				}),
			),
			maxLspFiles: Type.Optional(
				Type.Number({
					description: "File limit for the LSP sweep.",
				}),
			),
			includeGenerated: Type.Optional(
				Type.Boolean({
					description: "Include generated-name paths in full scans.",
				}),
			),
			analysisRoot: Type.Optional(
				Type.String({
					description:
						"Explicit project directory for heavyweight analyzers; it must exist and resolve strictly below the home directory.",
				}),
			),
			severity: Type.Optional(
				Type.String({
					enum: [...LSP_SEVERITY_FILTERS],
					description:
						"Filter by severity threshold (default: all): error shows errors; warning includes errors and warnings; information includes errors, warnings, and information; hint and all show every known tier.",
				}),
			),
			auxiliary: Type.Optional(
				Type.String({
					enum: ["summary", "full", "none"],
					description:
						"Presentation of auxiliary findings (default summary): summary groups non-blocking auxiliary rows by rule, full renders them inline, none omits them with a counted disclosure. An explicit value always wins over includeRules auto-promotion.",
				}),
			),
			includeRules: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Keep only findings matching a tool:rule, bare rule, or tool:* entry (case-insensitive); applies to primary and auxiliary rows. Non-empty without an explicit auxiliary mode renders auxiliaries inline.",
				}),
			),
			excludeRules: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Omit findings matching a tool:rule, bare rule, or tool:* entry (case-insensitive); wins over includeRules.",
				}),
			),
			ruleOffset: Type.Optional(
				Type.Number({
					description:
						"Page offset into the auxiliary rule-type summary (integer >= 0, default 0); pair with the nextRuleOffset value the rendered text reports when the summary is char-capped.",
				}),
			),
			paths: Type.Optional(
				Type.Array(Type.String(), {
					maxItems: MAX_PATHS_ENTRIES,
					description: `Files or directories to filter. ${PATHS_GLOB_CLAUSE}`,
				}),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: {
				cwd?: string;
				signal?: AbortSignal;
				host?: LensToolHost;
				sessionManager?: { getSessionId?: () => string };
			},
		) {
			const requestedSource = params.source as string | undefined;
			const requestedScope = params.scope as string | undefined;
			const legacyMode = params.mode as string | undefined;
			const source = requestedSource ?? "session";
			const scope =
				requestedScope ??
				(legacyMode === "delta" || legacyMode === undefined
					? source === "lsp"
						? "paths"
						: "delta"
					: "workspace");
			const cwd = ctx.cwd ?? getCwd();
			// #5041: `path` is the canonical single-file parameter; `file` and
			// `filePath` stay accepted so a caller written against either keeps
			// working (#2418). A conflicting pair is refused rather than guessed at.
			const singlePath = readFilePath(params);
			if (singlePath.refusal) {
				return {
					content: [{ type: "text" as const, text: singlePath.refusal }],
					isError: true,
					details: {},
				};
			}
			// #5041: one reader owns the `paths` entry rules (non-string, blank,
			// empty list, cap) and the host-path spelling, on both routes below.
			const pathsSignal = ctx.signal ?? signal;
			const pathsRead = await readPathsArgument(params.paths, {
				cwd,
				signal: pathsSignal,
			});
			// The single `path` goes through the same reader and its refusal is
			// surfaced the same way: a refused read used to give `[]`, and an empty
			// scope is "no restriction", so a glob `path` answered for every cached
			// file (#5393 F3, the #5041 "accepted alias never widens" rule).
			const singleRead =
				!pathsRead.refusal && singlePath.path
					? await readPathsArgument([singlePath.path], {
							cwd,
							signal: pathsSignal,
						})
					: undefined;
			const pathsRefusal = pathsRead.refusal ?? singleRead?.refusal;
			if (pathsRefusal) {
				return {
					content: [{ type: "text" as const, text: pathsRefusal }],
					isError: true,
					details: { mode: legacyMode ?? "delta", pathsError: true },
				};
			}
			// #6680: fail closed on the auxiliary params before either route
			// renders a finding (the lsp probe re-validates its own copy).
			const auxParsed = parseAuxiliaryParams({
				auxiliary: params.auxiliary,
				includeRules: params.includeRules,
				excludeRules: params.excludeRules,
				ruleOffset: params.ruleOffset,
			});
			if (!auxParsed.ok) return auxParsed.refusal;
			const auxiliaryParams = auxParsed.params;
			// The `source=lsp` route below gets the READER's entries, not the caller's
			// own list: #5371 put glob expansion in the reader, so a forwarded raw
			// entry would still be a pattern there. The reader resolves each entry
			// exactly once, and `resolveHostToolPath` is not idempotent for an absolute
			// entry holding a host-unicode space, so the forwarding carries its own
			// provenance flag and the route skips its second pass (#5047 F2). The cache
			// routes below read `pathEntries`, resolved exactly once.
			params = {
				...params,
				...(singlePath.path ? { path: singlePath.path } : {}),
			};
			// #5041: a caller that named ONE file must not get the default scope's
			// answer. On the cache routes the scope is built from entries, so the
			// single `path` joins them as its own one-entry list; the `source=lsp`
			// route returns below and keeps its file route (a directory `path` under
			// `scope=workspace` still scans that directory, #2052).
			const pathEntries = singlePath.path
				? [...pathsRead.entries, ...(singleRead?.entries ?? [])]
				: pathsRead.entries;
			if (source === "lsp") {
				const lspParams = { ...params };
				delete lspParams.source;
				delete lspParams.scope;
				// #5371: a glob entry exists only in the reader, so this route receives
				// the expanded list and the provenance that says so. A single `path` is
				// NOT folded in here: it keeps the file/directory route below (#2052).
				if (pathsRead.entries.length > 0) {
					lspParams.paths = pathsRead.entries;
					lspParams.pathsAlreadyResolved = true;
				}
				// #2860: explicit `path`/`paths` always win. `scope=workspace`
				// only supplies a `cwd` default (a full workspace sweep) when the
				// caller gave NEITHER — it must never override an explicit
				// narrower request (the #2052 root-eviction hang and the
				// SKILL.md "check a folder" recipe both depend on this: a
				// directory `path` under scope=workspace scans that directory,
				// not the whole project).
				const hasExplicitPath =
					typeof lspParams.path === "string" && lspParams.path.length > 0;
				const hasExplicitPaths =
					Array.isArray(lspParams.paths) && lspParams.paths.length > 0;
				if (scope === "workspace" && !hasExplicitPath && !hasExplicitPaths) {
					lspParams.path = cwd;
					// #4577 R2-2: this path is pi-lens's own, not the model's. It comes
					// from `ctx.cwd` already absolute, so the probe must NOT put it
					// through the host-argument stages again: a cwd holding a
					// host-unicode space (a no-break space in a directory name) was
					// folded to its U+0020 sibling, and the whole workspace scan then
					// failed with `Path not found`. The flag states the provenance at
					// the injection point, exactly as `_pathAlreadyResolved` does for
					// a recovered write on the `tool_result` seam.
					lspParams.pathAlreadyResolved = true;
				}
				const lspStart = Date.now();
				const result = (await lspProbe.execute(
					_toolCallId,
					lspParams,
					signal,
					onUpdate,
					{
						cwd,
						...(ctx.signal && { signal: ctx.signal }),
						...(ctx.sessionManager && { sessionManager: ctx.sessionManager }),
						// #6680: the delivery host, so inspect hints name this host's tool.
						host: ctx.host ?? "pi",
					},
				)) as {
					content: Array<{ type: "text"; text: string }>;
					isError?: boolean;
					details?: Record<string, unknown>;
				};
				// #2860 F11: the folded route's own durable trace — without this,
				// F1's class of defect (a real LSP result rendering as "clean")
				// leaves no record in latency.log distinguishing source=lsp from
				// source=session. One record per tool call (not per file), same
				// convention as the mode=all `blocker_freshness_widget_gate`
				// phase above.
				logLatency({
					type: "phase",
					toolName: "lens_diagnostics",
					filePath: cwd,
					phase: "lens_diagnostics_lsp_route",
					durationMs: Date.now() - lspStart,
					metadata: {
						scope,
						isError: result.isError === true,
						totalDiagnostics: result.details?.totalDiagnostics ?? 0,
						cleanFiles: result.details?.cleanFiles ?? 0,
						unconfirmedFiles: result.details?.unconfirmedFiles ?? 0,
						timedOutFiles: result.details?.timedOutFiles ?? 0,
						// #6680: the presentation decision this call rendered.
						auxiliaryMode:
							(result.details?.auxiliaryMode as string | undefined) ??
							auxiliaryParams.effectiveMode,
						auxiliaryShownCount:
							(result.details?.auxiliaryShownCount as number | undefined) ?? 0,
						auxiliaryOmittedCount:
							(result.details?.auxiliaryOmittedCount as number | undefined) ??
							0,
						truncatedByChars:
							(result.details?.truncatedByChars as boolean | undefined) ??
							false,
						ruleFilteredOutCount:
							(result.details?.ruleFilteredOutCount as number | undefined) ?? 0,
					},
				});
				return {
					...result,
					isError: result.isError === true,
					details: { ...result.details, source, scope },
				};
			}
			if (requestedSource !== undefined) {
				const effectiveMode =
					legacyMode ??
					(scope === "workspace" ? "all" : scope === "paths" ? "all" : "delta");
				params = { ...params, mode: effectiveMode };
			}
			const repaintLspStatus = captureLspStatusRepaint?.(ctx);
			const mode = (params.mode as string | undefined) ?? "delta";
			const severity = (params.severity as string | undefined) ?? "all";
			// #5138 D9: `matchesRecordSeverity`'s trailing `return true` used to
			// answer EVERY unknown tier as a match. Refuse before any finding is
			// rendered. The `source=lsp` route returns above and is guarded by
			// `createLspDiagnosticsTool`'s own check.
			const refused = unknownSeverityRefusal(severity);
			if (refused) return refused;
			const refreshRunners = params.refreshRunners;
			const parsePositiveInt = (value: unknown): number | undefined =>
				typeof value === "number" && Number.isFinite(value) && value > 0
					? Math.floor(value)
					: undefined;
			const maxProjectFiles = parsePositiveInt(params.maxProjectFiles);
			const maxLspFiles = parsePositiveInt(params.maxLspFiles);
			const includeGenerated = params.includeGenerated === true;

			const pathsScope: PathsScope | undefined = resolvePathsScope(pathEntries);

			// Escape aborts the agent *turn*, which fires ctx.signal (the turn-wired
			// abort); the positional signal is the tool-call signal. A registered
			// extension tool only reliably sees the turn abort via ctx.signal, so honor
			// BOTH — else a long mode=full scan ignores Escape (the reported bug).
			const abortSignal = combineAbortSignals(signal, ctx.signal);

			// Reflect the agent's just-made fixes before reporting: flush pending
			// per-edit dispatches (re-records fixed files), then drop entries whose
			// file changed on disk afterwards / was deleted (stale, e.g. external
			// edits). Together these stop fixed-this-session findings from lingering.
			await flushPending();
			const stalePaths: string[] = [];
			await reconcileStaleWidgetFiles((file) => stalePaths.push(file), getFlag);
			// #5932: the inline-blocker records of this session, by the same rule:
			// a record whose own file changed on disk after its verdict read it
			// leaves the store and the commit gate before the all-clear reads it.
			const sessionRuntime = getRuntime?.();
			if (sessionRuntime) {
				for (const retired of sessionRuntime.blockers.retireInlineBlockersChangedOnDisk(
					{
						sessionId: ctx.sessionManager?.getSessionId?.(),
					},
				).retired) {
					// The write that recorded the blocker persisted it in the
					// project root's guard record (`turnStateCwd`), which this read's
					// cwd need not be (PR #5948 review CR3).
					resyncGitGuardAfterRetire({
						runtime: sessionRuntime,
						cacheManager,
						cwd: sessionRuntime.projectRoot || cwd,
						filePath: retired.filePath,
						owner: retired.owner,
						lensGuardEnabled: isLensGuardEnabled(),
						inCheckout: checkoutInScopeAt(sessionRuntime.projectRoot || cwd),
					});
				}
			}

			if (mode === "all") {
				// #1631 dependency-axis gate for the mode=all store. `reconcileStaleWidgetFiles`
				// (above) only sees the diagnosed file's OWN mtime; this demotes blocking
				// findings whose forward imports drifted out-of-band. Paired reconciles, one
				// read site — the same gate that covers the turn-end inline-blocker store.
				const dependencyGateStart = Date.now();
				const { demoted: dependencyDemoted, truncatedImports } =
					await reconcileStaleWidgetDependencyBlockers(
						cwd,
						getRuntime?.()?.turnIndex,
					);
				logLatency({
					type: "phase",
					toolName: "lens_diagnostics",
					filePath: cwd,
					phase: "blocker_freshness_widget_gate",
					durationMs: Date.now() - dependencyGateStart,
					metadata: {
						demoted: dependencyDemoted,
						truncatedImports,
						surface: "mode=all",
					},
				});
				const scopedStalePaths = stalePaths.filter(
					createScopedFileFilter(cwd, pathsScope),
				);
				return formatAllMode(
					cwd,
					severity,
					undefined,
					undefined,
					scopedStalePaths.length,
					pathsScope,
					undefined,
					{ stalePaths: scopedStalePaths, host: ctx.host ?? "pi" },
					undefined,
					blockerRecordsFor(getRuntime?.()?.blockers, {
						host: ctx.host ?? "pi",
						cwd,
						sessionId: ctx.sessionManager?.getSessionId?.(),
					}),
					{ params: auxiliaryParams },
				);
			}
			if (mode === "full") {
				// Fold a hard wall-clock ceiling into the abort signal so the scan
				// always terminates (partial) even if a hung server would otherwise
				// stall it forever. AbortSignal.timeout aborts with a TimeoutError.
				const ceiling = AbortSignal.timeout(FULL_SCAN_WALL_CLOCK_MS);
				const fullSignal = combineAbortSignals(abortSignal, ceiling);
				// Stream a throttled progress bar: the full scan is opaque for minutes
				// otherwise.
				const onProgress = makeProgressReporter(onUpdate);
				return formatFullMode(cwd, severity, getLspService(), cacheManager, {
					refreshRunners,
					maxProjectFiles,
					maxLspFiles,
					includeGenerated,
					signal: fullSignal,
					wallClockMs: FULL_SCAN_WALL_CLOCK_MS,
					onProgress,
					onServerReady: repaintLspStatus,
					pathsScope,
					nextWriteIndex,
					runtime: getRuntime?.(),
					analysisRoot:
						typeof params.analysisRoot === "string"
							? params.analysisRoot
							: undefined,
					host: ctx.host ?? "pi",
					sessionId: ctx.sessionManager?.getSessionId?.(),
					// #4944: the sweep leaves an auxiliary the operator turned off
					// (`--no-ast-grep`, `astGrep.enabled=false`) unstarted, as the
					// `source=lsp` probe does; #5287: and an opt-in one they turned on.
					// #6418: resolved per target file, so a nested project's switch
					// decides that file.
					...(getFlag && {
						excludeServerIdsForFile: (filePath: string) =>
							auxiliaryServersNotRun(
								(name, path) => getFlag(name, path, cwd),
								filePath,
							),
					}),
					auxiliaryParams,
				});
			}
			return formatDeltaMode(
				cacheManager,
				cwd,
				severity,
				pathsScope,
				ctx.host,
				auxiliaryParams,
			);
		},
	};
}

// ── delta mode ────────────────────────────────────────────────────────────────

function formatProjectDeltaDiagnostic(
	diagnostic: ProjectDiagnostic,
	stale: boolean,
): string {
	// #1944: a demoted row loses the authority marker along with its
	// coordinate. It kept the 🔴 while its line was replaced by the stale
	// marker, which is the same "changed the channel, not the body" defect the
	// turn-end advisory carried — `formatFullMode` (this file, the `d.stale`
	// arm of its marker) already drops the marker for exactly this reason.
	const marker = stale
		? "○"
		: diagnostic.semantic === "blocking" || diagnostic.severity === "error"
			? "🔴"
			: "ℹ";
	const rule = diagnostic.rule ?? diagnostic.code ?? diagnostic.runner;
	const where = stale ? STALE_LINE_MARKER : `L${diagnostic.line ?? "?"}`;
	return `  ${marker} ${where}  ${rule}  ${diagnostic.message}`;
}

/**
 * #1634 review round R3: `appendProjectDiagnosticsDeltaLines` re-serves the
 * persisted project-diagnostics DELTA report verbatim — the third of
 * `mode=delta`'s three arms (the other two, actionable/quality warnings, were
 * gated in the F3 pass above), and it carried the identical unfixed shape:
 * cited `file:line` findings from a report with its own `generatedAt`, no
 * freshness check. Same gate, same policy as `applyDeltaFreshnessGate`:
 * missing file -> DROP, edited-since -> DEMOTE (loses its line, keeps
 * rule/message), live -> unchanged. See `clients/finding-delivery-gate.ts`
 * surface `lens-diagnostics:mode-delta`.
 */
function appendProjectDiagnosticsDeltaLines(
	groups: Map<string, DeltaFileGroup>,
	cwd: string,
	report: ProjectDiagnosticsDeltaReport | undefined,
	severity: string,
	includeFile: (filePath: string) => boolean,
	// The caller's parsed auxiliary params, so the
	// rule filters govern this tier too instead of bypassing them.
	auxParams: ParsedAuxiliaryParams,
): {
	shownCount: number;
	filteredOutCount: number;
	/** Post-freshness-gate, pre-rule-filter population (the tier's verdict input). */
	gatedCount: number;
} {
	const scoped = (report?.diagnostics ?? []).filter(
		(diagnostic) =>
			includeFile(diagnostic.filePath) &&
			matchesSeverity(
				projectDiagnosticToWidget(diagnostic, diagnostic.filePath),
				severity,
			),
	);
	const { "lens-diagnostics-delta-project": gated } =
		gateFindingsByPathFreshness({
			cwd,
			sources: {
				"lens-diagnostics-delta-project": {
					findings: scoped,
					scannedAt: report?.generatedAt,
					citedPath: (d: (typeof scoped)[number]) => d.filePath,
					onMissing: "drop",
				},
			},
		});
	const staleSet = new Set(gated.stale);
	// Concatenating live-then-stale reorders a file's demoted rows to the end
	// of its bucket below (rather than each diagnostic's original report
	// order) — cosmetic only, findings are neither dropped nor duplicated.
	const gatedDiagnostics = [...gated.live, ...gated.stale];
	// Rule filters apply here too. The gated (but
	// unfiltered) population stays the count of record for verdicts/header
	// choice; only rendering and the shown count use the filtered set, and
	// the excluded rows join the caller's ruleFilteredOutCount.
	const { kept: diagnostics, filteredOutCount } = applyAuxiliaryRuleFilter(
		gatedDiagnostics.map((diagnostic) => ({
			diagnostic,
			file: diagnostic.filePath,
			severity: diagnostic.severity,
			tool: diagnostic.runner || diagnostic.tool,
			rule: diagnostic.rule ?? diagnostic.code,
			message: diagnostic.message,
		})),
		auxParams,
	);
	const byFile = new Map<string, ProjectDiagnostic[]>();
	for (const entry of diagnostics) {
		const diagnostic = entry.diagnostic;
		const filePath = path.resolve(diagnostic.filePath);
		const bucket = byFile.get(filePath) ?? [];
		bucket.push(diagnostic);
		byFile.set(filePath, bucket);
	}
	for (const [filePath, fileDiagnostics] of byFile) {
		const group = getDeltaFileGroup(groups, cwd, filePath);
		for (const diagnostic of fileDiagnostics) {
			group.projectLines.push(
				formatProjectDeltaDiagnostic(diagnostic, staleSet.has(diagnostic)),
			);
			group.projectOwners.push(diagnostic);
		}
	}
	return {
		shownCount: diagnostics.length,
		filteredOutCount,
		gatedCount: gatedDiagnostics.length,
	};
}

/**
 * Bounded content memo for {@link applyCachedDispositions}' strict-immediate
 * path: one read per (file revision), not per query. Keyed through
 * `normalizeEphemeralMapKey` (cheap slash-fold + win32-lowercase — these keys
 * are produced and consumed inside this process only) and validated against a
 * fresh stat's mtimeMs+size on every hit, so an edit invalidates without a
 * TTL. Insertion-ordered LRU cap bounds resident source bytes; repeated
 * queries and multi-file reports that cite the same file reuse one read.
 */
export const CACHED_CONTENT_MEMO_CAP = 64;
const cachedContentMemo = new BoundedLruCache<
	string,
	{ mtimeMs: number; size: number; content: string }
>(CACHED_CONTENT_MEMO_CAP);

function readContentForAnchors(
	filePath: string,
	stat: { mtimeMs: number; size: number },
): string | undefined {
	const key = normalizeEphemeralMapKey(filePath);
	const hit = cachedContentMemo.get(key);
	if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
		return hit.content;
	}
	let content: string;
	try {
		content = fsSync.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
	cachedContentMemo.set(key, {
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		content,
	});
	return content;
}

/** #2442 test-only: exercise the bounded content memo (LRU) directly,
 *  without a full lens_diagnostics dispatch. */
export function _readContentForAnchorsForTests(
	filePath: string,
	stat: { mtimeMs: number; size: number },
): string | undefined {
	return readContentForAnchors(filePath, stat as fsSync.Stats);
}

/**
 * ONE disposition seam for every cache-only lens_diagnostics surface —
 * mode=all summaries, mode=delta's actionable/quality warnings, the delta
 * project-diagnostics report, and the empty-delta carried-over note. Cached
 * findings predate any lens_diagnostic_mark, so each surface must re-apply
 * dispositions at query time; before this seam each site hand-picked its own
 * variant and three of them served stale STRICT false-positive marks via the
 * weak-only filter (a weak filter can never drop a strict-anchored mark, nor
 * any blocking finding — #1625 F1).
 *
 * Strict-immediate path: stat the file once, then compare its mtime against
 * the newest cached diagnostic's own observation stamp through the freshness
 * kernel (`freshnessFromMtime`). Fresh or stamp-less means the current bytes
 * still describe what these findings were observed against, so the content is
 * read (memoized per revision above) and the FULL applyDispositions filter
 * runs — a fresh false-positive mark converges immediately, including on
 * blocking findings.
 *
 * Weak fallback (zero further I/O): a file that is gone/unreadable, or whose
 * mtime moved AFTER these diagnostics were observed. Stale-content edge: the
 * cached findings describe a superseded revision, so their line numbers may no
 * longer align with the lines a mark hashed; deriving strict anchors from the
 * new content could match a DIFFERENT occurrence that merely shares the line
 * number and identical text, so the mark waits for the next real dispatch to
 * re-derive both sides against matching revisions. Weak suppress/defer marks
 * are intent-level and never look at content, so they keep applying here.
 *
 * #5044: a record can hold rows that cite ANOTHER file — helm-lint's chart
 * findings are recorded under the written template's key, and `pipeline.ts`
 * stamps them with `WidgetDiagnostic.citedFile` (#5020). Every anchor is
 * derived on the file the finding NAMES (`citedFile`, else the record key),
 * never on the store key: a mark on Chart.yaml hides the Chart.yaml row, and
 * a mark on the template cannot hide it. The stat/freshness/content decision
 * runs per anchor path through the ONE shared gate
 * (`cachedAnchorMarks`), so a stale or unreadable CHART.yaml degrades only the
 * Chart.yaml rows to the weak fallback; the store key's rows keep their own
 * freshness verdict. And a CITED anchor the project does not contain, or whose
 * bytes this process cannot read, is refused outright (#5044 round 2 F2, the
 * rule #5067 established for the dispatch stack): no mark of any kind is
 * consulted for those rows, because a full LSP sweep keeps the same finding
 * and a cache query that hid it was the disagreement the agent read as clean.
 * All-own-file inputs (every record without a cited row) take exactly the
 * pre-#5044 sequence.
 */
function applyCachedDispositions<
	T extends DispositionCandidate & {
		observedAt?: number;
		citedFile?: string;
	},
>(cachedDiagnostics: T[], cwd: string, filePath: string): T[] {
	// Zero-I/O fast paths (#1625 F2 precedent): with no marks at all there is
	// nothing to filter; with only weak suppress/defer marks a strict anchor
	// can never match, so the weak filter serves them without any stat/read.
	if (!hasAnyDispositionMarks(cwd)) return cachedDiagnostics;
	// A mark binds to the file the finding NAMES (`citedFile`, #5020), never
	// to the store key. Entries without a cited file — every pre-#5020
	// persisted row and every same-file row — anchor on the record key.
	const anchorOf = (d: T): string => d.citedFile ?? filePath;
	const strictAnchors = hasStrictDispositionMarks(cwd);
	if (!strictAnchors && !cachedDiagnostics.some((d) => d.citedFile)) {
		return applyWeakDispositionsMultiFile(cachedDiagnostics, cwd, anchorOf);
	}
	// The shared gate decides stat, freshness and content per anchor path
	// (#5044): a stale or unreadable Chart.yaml degrades only the Chart.yaml
	// rows to the weak fallback, and an untrusted one refuses every mark on its
	// rows, while the store key's rows keep their own verdict. All-own-file
	// inputs take exactly the pre-#5044 sequence.
	const groups = new Map<string, T[]>();
	for (const d of cachedDiagnostics) {
		const anchor = anchorOf(d);
		const group = groups.get(anchor);
		if (group) group.push(d);
		else groups.set(anchor, [d]);
	}
	if (groups.size <= 1) {
		const anchor = groups.keys().next().value ?? filePath;
		const group = groups.values().next().value ?? cachedDiagnostics;
		return applyCachedStrict(group, cwd, anchor, {
			cited: anchor !== filePath,
			strictAnchors,
		});
	}
	const kept = new Set<T>();
	for (const [anchor, group] of groups) {
		for (const d of applyCachedStrict(group, cwd, anchor, {
			cited: anchor !== filePath,
			strictAnchors,
		})) {
			kept.add(d);
		}
	}
	// Preserve the caller's original order, as applyDispositionsMultiFile does.
	return cachedDiagnostics.filter((d) => kept.has(d));
}

/** The shared per-anchor decision for ONE anchor path of a cached set, mapped
 * onto the filter it admits ({@link cachedAnchorMarks}): full strict+weak on
 * the anchor's current bytes, weak-only when the anchor is unreadable (own
 * rows) or moved past the newest observation here, and no mark at all for the
 * rows of a cited file this process must not trust (#5044). */
function applyCachedStrict<
	T extends DispositionCandidate & { observedAt?: number },
>(
	group: T[],
	cwd: string,
	anchor: string,
	options: { cited: boolean; strictAnchors: boolean },
): T[] {
	const decision: CachedAnchorMarks = cachedAnchorMarks({
		cwd,
		anchor,
		rows: group,
		cited: options.cited,
		strictAnchors: options.strictAnchors,
		readContent: readContentForAnchors,
	});
	switch (decision.marks) {
		case "refused":
			// #5067's fail-closed owner rule on the cache side: the rows pass
			// exactly as the dispatch stack passes the same finding.
			return group;
		case "weak-only":
			return applyWeakDispositions(group, cwd, anchor);
		case "strict":
			return applyDispositions(group, cwd, anchor, decision.content);
	}
}

/**
 * #755: drop project-diagnostics-delta findings disposed suppress/defer before
 * delta mode re-serves them. Anchored via `projectDiagnosticToWidget` so the
 * (tool, rule) an agent's mark binds to matches mode=full's own project-runner
 * filter (`applyInlineSuppressionsToSummaries`), keeping the two paths in
 * agreement. Goes through the shared {@link applyCachedDispositions} seam so
 * strict false-positive anchors apply immediately, like every other cache-only
 * surface. Also applies the project's
 * `.pi-lens.json` `rules.<id>.disable`/`select` policy so a project's policy
 * overlays the same delta report cache; the cache is otherwise insensitive to
 * a project-config edit (the per-edit path picks it up immediately, but a
 * non-dispatch tool query would replay the pre-edit state).
 */
function filterDeltaReportDispositions(
	report: ProjectDiagnosticsDeltaReport | undefined,
	cwd: string,
	policyMap: RulePolicy | undefined,
): ProjectDiagnosticsDeltaReport | undefined {
	if (!report?.diagnostics.length) return report;
	const kept = report.diagnostics.filter(
		(d) =>
			applyCachedDispositions(
				[projectDiagnosticToWidget(d, d.filePath)],
				cwd,
				d.filePath,
			).length === 1,
	);
	const policyKept = applyRulePolicy(kept, policyMap, {
		root: cwd,
		filePath: cwd,
	});
	if (policyKept.length === report.diagnostics.length) return report;
	return { ...report, diagnostics: policyKept };
}

/**
 * #1634 review round: `formatDeltaMode` re-serves the `actionable-warnings`/
 * `code-quality-warnings` caches verbatim — each cited `file:line`, no
 * freshness check — the SAME shape #1622 fixed for gitleaks/trivy-secrets,
 * unfixed here because `mode=delta` is the tool's DEFAULT and easy to miss
 * in a per-store sweep. Both reports carry a report-level `generatedAt`; a
 * warning is gated against it exactly like a scanner finding against
 * `scannedAt`: missing file → DROP (nothing to fix in a file that's gone),
 * edited-since → DEMOTE (loses its line, keeps its rule/message, marked
 * `STALE_LINE_MARKER`), live → unchanged. See
 * `clients/finding-delivery-gate.ts` surface `lens-diagnostics:mode-delta`.
 */
function applyDeltaFreshnessGate<W extends DispositionCandidate>(
	files: Array<{ filePath: string; warnings: W[]; generatedAt?: string }>,
	cwd: string,
	generatedAt: string | undefined,
): Array<{
	filePath: string;
	warnings: Array<W & { stale?: boolean; staleAsOf?: string }>;
}> {
	// #2504 review round 4 (F1): an actionable-warnings report is no longer the
	// product of exactly ONE pass. A deferred off-hook LSP pull upserts its
	// per-file entries into whatever report is persisted when it lands, so one
	// report can carry entries observed minutes apart. Judging the older half
	// against the newer report-level stamp would pass an out-of-band edit made
	// in between off as live -- exactly the leak this gate exists to stop. Each
	// distinct stamp is gated on its own; the ordinary single-stamp report
	// takes one pass, as before, and the original file order is preserved.
	const stamps = new Set(
		files.map((file) => file.generatedAt ?? generatedAt ?? ""),
	);
	if (stamps.size > 1) {
		const gatedByPath = new Map<
			string,
			{ filePath: string; warnings: Array<W & { stale?: boolean }> }
		>();
		for (const stamp of stamps) {
			const group = files.filter(
				(file) => (file.generatedAt ?? generatedAt ?? "") === stamp,
			);
			for (const gated of applyDeltaFreshnessGate(
				group.map((file) => ({
					filePath: file.filePath,
					warnings: file.warnings,
				})),
				cwd,
				stamp === "" ? undefined : stamp,
			)) {
				gatedByPath.set(gated.filePath, gated);
			}
		}
		return files
			.map((file) => gatedByPath.get(file.filePath))
			.filter(
				(
					entry,
				): entry is {
					filePath: string;
					warnings: Array<W & { stale?: boolean }>;
				} => entry !== undefined,
			);
	}
	// Every entry shares one stamp here; prefer the per-entry one when it has
	// it, so a merged report's single surviving half is still aged by its own.
	const stampedAt = [...stamps][0];
	const effectiveAt =
		stampedAt !== undefined && stampedAt !== "" ? stampedAt : generatedAt;
	if (!effectiveAt) return files;
	const flat: Array<{ filePath: string; warning: W }> = [];
	for (const file of files) {
		for (const warning of file.warnings)
			flat.push({ filePath: file.filePath, warning });
	}
	if (flat.length === 0) return files;
	const { "lens-diagnostics-delta": gated } = gateFindingsByPathFreshness({
		cwd,
		sources: {
			"lens-diagnostics-delta": {
				findings: flat,
				scannedAt: effectiveAt,
				citedPath: (f: (typeof flat)[number]) => f.filePath,
				onMissing: "drop",
			},
		},
	});
	// Two passes (live, then stale) reorder a file's demoted rows to the end
	// of its warnings array rather than the original report order — cosmetic
	// only, nothing is dropped or duplicated.
	const byFile = new Map<
		string,
		Array<W & { stale?: boolean; staleAsOf?: string }>
	>();
	for (const f of gated.live) {
		const arr = byFile.get(f.filePath) ?? [];
		arr.push(f.warning);
		byFile.set(f.filePath, arr);
	}
	for (const f of gated.stale) {
		const arr = byFile.get(f.filePath) ?? [];
		// Fix B (#3167): carry the stamp the row was judged against so the render
		// can emit one age label per file group — the row's own observation stamp,
		// not the report-level one (the #2504 r4 multi-stamp case).
		arr.push({
			...f.warning,
			stale: true,
			line: undefined,
			staleAsOf: effectiveAt,
		});
		byFile.set(f.filePath, arr);
	}
	return files
		.map((file) => ({
			filePath: file.filePath,
			warnings: byFile.get(file.filePath) ?? [],
		}))
		.filter((file) => file.warnings.length > 0);
}

/**
 * #3196: one render pass grouped by file — every tier (actionable, quality,
 * project) appends its rows into the SAME group instead of pushing a header
 * onto a flat `lines` buffer and testing `lines.includes(rel)` to guess
 * whether that file's group is still open. That membership test only proves
 * the header was pushed somewhere in the buffer, not that the group being
 * appended to is the one it heads — a file present in more than one report
 * had its later tier's rows land under whichever OTHER file's header was
 * last pushed. Keying by file up front makes the question unaskable: a
 * tier's rows for a file always land in that file's own bucket, wherever in
 * the buffer its header ends up.
 *
 * One age label (Fix B, #3167) plus the `(re-verify incomplete)` gap label
 * (#3170) per group, in a single trailer AFTER every content row — actionable,
 * then quality, then project — so the labels never read as describing only
 * the tier rendered directly above them (round 2, #3196: project rows were
 * pushed after the trailer, so a file with both cache and project-diagnostics
 * rows rendered its labels ahead of the project rows instead of trailing all
 * of them). The actionable tier's stale row wins the label when present (it
 * is processed first), the quality tier's only when actionable had none —
 * matching the precedence #3168 F10 fixed, but as a fact recorded on the
 * group instead of a prediction about which loop renders first.
 */
interface DeltaFileGroup {
	readonly rel: string;
	readonly actionableLines: string[];
	readonly qualityLines: string[];
	readonly projectLines: string[];
	/** #6680: the cache entry each actionable/quality line renders, parallel to
	 * its lines array, so the final char-budget assembly can recount the
	 * auxiliary rows that actually survived. */
	readonly actionableOwners: unknown[];
	readonly qualityOwners: unknown[];
	/** Parallel to `projectLines`, so a priority-tiered
	 * rebuild can rank project rows (the line text alone carries no severity). */
	readonly projectOwners: unknown[];
	staleRow?: { staleAsOf: string | undefined };
	incomplete: boolean;
}

function getDeltaFileGroup(
	groups: Map<string, DeltaFileGroup>,
	cwd: string,
	filePath: string,
): DeltaFileGroup {
	// Producers arrive on either path axis (#4689 review r2 B): actionable
	// rows carry the dispatch identity, quality rows the session spelling.
	// Key by identity so one file is one group, and render on one axis.
	const key = normalizeMapKey(filePath);
	let group = groups.get(key);
	if (!group) {
		group = {
			rel: toDisplayPath(toProjectRelativePath(filePath, cwd)),
			actionableLines: [],
			qualityLines: [],
			projectLines: [],
			projectOwners: [],
			actionableOwners: [],
			qualityOwners: [],
			incomplete: false,
		};
		groups.set(key, group);
	}
	return group;
}

// @delivery-surface: lens-diagnostics:mode-delta
function formatDeltaMode(
	cacheManager: CacheManager,
	cwd: string,
	severity: string,
	pathsScope?: PathsScope,
	host?: LensToolHost,
	// #6680: the parsed auxiliary params, forwarded by the tool entry.
	auxiliaryParams?: ParsedAuxiliaryParams,
): { content: [{ type: "text"; text: string }]; details: object } {
	const actionableEntry = cacheManager.readCache<ActionableWarningsReport>(
		"actionable-warnings",
		cwd,
	);
	const qualityEntry = cacheManager.readCache<CodeQualityWarningsReport>(
		"code-quality-warnings",
		cwd,
	);
	// #3170: files whose re-verify pass could not complete inside its budget —
	// their rows render as carried, plus this explicit gap label (never a
	// false clean). Computed from the RAW actionable-warnings cache entries
	// because the freshness pipeline below rebuilds the file shape. The
	// re-verify only ever writes the actionable-warnings cache — the quality
	// report's file shape carries no such marker.
	const reverifyIncompletePaths = new Set(
		(actionableEntry?.data?.files ?? [])
			.filter((file) => file.reVerifyIncomplete)
			.map((file) => normalizeMapKey(file.filePath)),
	);
	const actionable = actionableEntry?.data;
	const quality = qualityEntry?.data;
	// Project rule policy (`.pi-lens.json` `rules.<id>.disable` /
	// `rules.<id>.select`) — output-only filtering applied consistently across
	// every mode. The cache-only delta/all paths would otherwise leak project-
	// policy oversight (the per-edit dispatch already filters, but the cache
	// snapshots predate the user's project config edit and would replay
	// filtered findings). Weak-anchored like weak disposition — zero I/O.
	const policyMap = loadProjectRulePolicy(cwd);
	const projectDelta = filterDeltaReportDispositions(
		loadProjectDiagnosticsDeltaReport(cwd),
		cwd,
		policyMap,
	);
	const includeFile = createScopedFileFilter(cwd, pathsScope);
	// #755: delta re-serves the actionable/quality caches verbatim, but those
	// were filtered at DISPATCH time — before any lens_diagnostic_mark. Re-apply
	// dispositions here so a mark converges immediately, not only on the next
	// edit — through the shared {@link applyCachedDispositions} seam, so strict
	// false-positive marks land as fast as suppress/defer.
	const visibleWarningFiles = <
		W extends DispositionCandidate & { observedAt?: number },
	>(
		files:
			| Array<{ filePath: string; warnings?: W[]; generatedAt?: string }>
			| undefined,
	) =>
		(files ?? [])
			.filter((file) => includeFile(file.filePath))
			.map((file) => ({
				filePath: file.filePath,
				// #2504 r4 (F1): carried through, so a merged report's older
				// entries keep their own age all the way to the freshness gate.
				generatedAt: file.generatedAt,
				warnings: applyRulePolicy(
					applyCachedDispositions(file.warnings ?? [], cwd, file.filePath),
					policyMap,
					{ root: cwd, filePath: file.filePath },
				),
			}))
			.filter((file) => file.warnings.length > 0);
	const actionableFiles = applyDeltaFreshnessGate(
		visibleWarningFiles(actionable?.files),
		cwd,
		actionable?.generatedAt,
	);
	const qualityFiles = applyDeltaFreshnessGate(
		visibleWarningFiles(quality?.files),
		cwd,
		quality?.generatedAt,
	);
	const matchingWarnings = <W extends { severity: string }>(warnings: W[]) =>
		warnings.filter((warning) =>
			matchesRecordSeverity(warning.severity, severity),
		);
	const filteredActionableFiles = actionableFiles
		.map((file) => ({
			...file,
			warnings: matchingWarnings(file.warnings),
		}))
		.filter((file) => file.warnings.length > 0);
	const filteredQualityFiles = qualityFiles
		.map((file) => ({
			...file,
			warnings: matchingWarnings(file.warnings),
		}))
		.filter((file) => file.warnings.length > 0);

	// #6680: the auxiliary plan over the post-severity actionable+quality
	// population (the project-delta tier below is primary-runner evidence and
	// keeps its own rendering). Counts `aw`/`cq` below stay PRE-plan, so a
	// summarized or filtered row never reads as no finding.
	const auxParams = auxiliaryParams ?? defaultAuxiliaryParams();
	const deltaAdapted = [
		...filteredActionableFiles.flatMap((file) =>
			file.warnings.map((item) => ({
				item,
				file: file.filePath,
				severity: item.severity,
				tool: (item as { tool?: string }).tool,
				source: (item as { source?: string }).source,
				rule: (item as { rule?: string }).rule,
				code: (item as { code?: string }).code,
				flagged: (item as { flagged?: boolean }).flagged,
				semantic: (item as { semantic?: string }).semantic,
				message: item.message,
			})),
		),
		...filteredQualityFiles.flatMap((file) =>
			file.warnings.map((item) => ({
				item,
				file: file.filePath,
				severity: item.severity,
				tool: (item as { tool?: string }).tool,
				source: (item as { source?: string }).source,
				rule: (item as { rule?: string }).rule,
				code: (item as { code?: string }).code,
				flagged: (item as { flagged?: boolean }).flagged,
				semantic: (item as { semantic?: string }).semantic,
				message: item.message,
			})),
		),
	];
	const deltaRuleFiltered = applyAuxiliaryRuleFilter(deltaAdapted, auxParams);
	const deltaPartition = partitionAuxiliaryRows(
		deltaRuleFiltered.kept,
		auxParams,
		cwd,
	);
	// Delta mode lists new auxiliary warnings with file and line: the delta
	// population is what this turn added, so a warning there renders inline
	// under its file group instead of only as a summary count. Other
	// severities stay summarized.
	const deltaListedWarningItems = new Set(
		(auxParams.effectiveMode === "summary"
			? deltaPartition.rest.filter(
					(entry) => auxiliarySeverityName(entry.severity) === "warning",
				)
			: []
		).map((entry) => entry.item),
	);
	const deltaKeptItems = new Set(
		auxParams.effectiveMode === "full"
			? deltaRuleFiltered.kept.map((entry) => entry.item)
			: [
					...deltaPartition.primary,
					...deltaPartition.promoted,
					...deltaPartition.rest.filter((entry) =>
						deltaListedWarningItems.has(entry.item),
					),
				].map((entry) => entry.item),
	);
	const deltaSummaryRows =
		auxParams.effectiveMode === "summary"
			? deltaPartition.rest.filter(
					(entry) => !deltaListedWarningItems.has(entry.item),
				)
			: [];
	const deltaAuxiliarySummary = buildAuxiliarySummary(deltaSummaryRows);
	const deltaSummaryBlock = buildAuxiliarySummaryBlock(
		deltaSummaryRows,
		deltaAuxiliarySummary,
		auxParams,
		resolveLensToolName("lens_diagnostics", host ?? "pi"),
	);
	const deltaAuxiliaryShownCount = deltaRuleFiltered.kept.filter(
		(entry) => isAuxiliaryRow(entry) && deltaKeptItems.has(entry.item),
	).length;
	const deltaAuxiliaryOmittedCount =
		deltaRuleFiltered.kept.filter((entry) => isAuxiliaryRow(entry)).length -
		deltaAuxiliaryShownCount;
	// `deltaAuxDetails` is built after the project tier
	// below appends, so its ruleFilteredOutCount spans both tiers.
	const deltaKeptActionableFiles = filteredActionableFiles
		.map((file) => ({
			...file,
			warnings: file.warnings.filter((item) => deltaKeptItems.has(item)),
		}))
		.filter((file) => file.warnings.length > 0);
	const deltaKeptQualityFiles = filteredQualityFiles
		.map((file) => ({
			...file,
			warnings: file.warnings.filter((item) => deltaKeptItems.has(item)),
		}))
		.filter((file) => file.warnings.length > 0);

	// #3196: one grouping pass keyed by file — every tier below appends into
	// the SAME per-file group (see `DeltaFileGroup`/`getDeltaFileGroup`), so a
	// file present in more than one report always renders its rows under its
	// own header, wherever that header ends up in the final buffer.
	const groups = new Map<string, DeltaFileGroup>();

	// Seed each pre-presentation file's group facts (age
	// label / re-verify gap) BEFORE the kept-only loops below, so a stale
	// file whose warnings are all summarized away still renders its header
	// and `(scanned ... ago)` label instead of vanishing from the report.
	for (const file of [...filteredActionableFiles, ...filteredQualityFiles]) {
		const staleWarning = file.warnings.find((w) => w.stale);
		const key = normalizeMapKey(file.filePath);
		const incomplete = reverifyIncompletePaths.has(key);
		if (staleWarning === undefined && !incomplete) continue;
		const group = getDeltaFileGroup(groups, cwd, file.filePath);
		if (incomplete) group.incomplete = true;
		if (!group.staleRow && staleWarning !== undefined) {
			group.staleRow = { staleAsOf: staleWarning.staleAsOf };
		}
	}

	// Fixable warnings from actionable-warnings and quality cache entries retain
	// their own severity tier. Apply the same threshold semantics as the LSP path.
	// F5/F10 (#3168): at most ONE label group (age and/or #3170's re-verify
	// gap) per file. The actionable tier is folded first, so its stale row (if
	// any) wins the group's age label; the quality tier only supplies one when
	// the actionable tier had none for that file (#3168 F10(c)'s quality-only
	// shape). The `(re-verify incomplete)` flag is a fact about the file (from
	// the raw actionable cache, independent of which tier's rows happen to
	// render it), so it is recorded on the group the first time either tier
	// touches that file and never predicted.
	for (const file of deltaKeptActionableFiles) {
		const group = getDeltaFileGroup(groups, cwd, file.filePath);
		for (const w of file.warnings) {
			const where = w.stale ? STALE_LINE_MARKER : `L${w.line ?? "?"}`;
			group.actionableLines.push(
				`  ⚠ ${where}  ${w.rule ?? w.code ?? w.tool}  ${w.message}`,
			);
			group.actionableOwners.push(w);
		}
		const key = normalizeMapKey(file.filePath);
		if (reverifyIncompletePaths.has(key)) group.incomplete = true;
		if (!group.staleRow) {
			const staleWarning = file.warnings.find((w) => w.stale);
			if (staleWarning) group.staleRow = { staleAsOf: staleWarning.staleAsOf };
		}
	}

	// Quality issues
	for (const file of deltaKeptQualityFiles) {
		const group = getDeltaFileGroup(groups, cwd, file.filePath);
		for (const w of file.warnings) {
			const where = w.stale ? STALE_LINE_MARKER : `L${w.line ?? "?"}`;
			group.qualityLines.push(
				`  ℹ ${where}  ${w.rule ?? w.code ?? w.tool}  ${w.message}`,
			);
			group.qualityOwners.push(w);
		}
		const key = normalizeMapKey(file.filePath);
		if (reverifyIncompletePaths.has(key)) group.incomplete = true;
		if (!group.staleRow) {
			const staleWarning = file.warnings.find((w) => w.stale);
			if (staleWarning) group.staleRow = { staleAsOf: staleWarning.staleAsOf };
		}
	}

	const {
		// `shownCount` is the post-rule-filter rendered
		// population; totals (`projectGatedCount`) stay pre-filter.
		shownCount: projectDeltaShownCount,
		filteredOutCount: projectFilteredOutCount,
		gatedCount: projectGatedCount,
	} = appendProjectDiagnosticsDeltaLines(
		groups,
		cwd,
		projectDelta,
		severity,
		includeFile,
		auxParams,
	);
	const deltaCombinedFilteredOutCount =
		deltaRuleFiltered.filteredOutCount + projectFilteredOutCount;
	const deltaAllRuleFiltered =
		deltaRuleFiltered.kept.length === 0 &&
		projectDeltaShownCount === 0 &&
		deltaCombinedFilteredOutCount > 0;
	const deltaPartialRuleFiltered =
		deltaCombinedFilteredOutCount > 0 && !deltaAllRuleFiltered;
	const deltaAuxDetails = {
		auxiliaryMode: auxParams.effectiveMode,
		auxiliaryShownCount: deltaAuxiliaryShownCount,
		auxiliaryOmittedCount: deltaAuxiliaryOmittedCount,
		auxiliarySummary: deltaAuxiliarySummary,
		...(deltaCombinedFilteredOutCount > 0 && {
			ruleFilteredOutCount: deltaCombinedFilteredOutCount,
		}),
	};

	const lines: string[] = [];
	// #6680: parallel to `lines`, the adapted entry each line renders, so
	// shown/omitted counts are recomputed from what survives the budget.
	const deltaAdaptedByItem = new Map(
		deltaAdapted.map((entry) => [entry.item, entry]),
	);
	const deltaLineEntries: Array<{
		line: string;
		aux?: (typeof deltaAdapted)[number];
		error: boolean;
	}> = [];
	const pushDeltaLine = (line: string, item?: unknown): void => {
		lines.push(line);
		const aux =
			item === undefined ? undefined : deltaAdaptedByItem.get(item as never);
		deltaLineEntries.push({
			line,
			...(aux !== undefined ? { aux } : {}),
			error:
				aux !== undefined &&
				(aux.severity === "error" || aux.semantic === "blocking"),
		});
	};
	for (const group of groups.values()) {
		pushDeltaLine(group.rel);
		group.actionableLines.forEach((line, index) =>
			pushDeltaLine(line, group.actionableOwners[index]),
		);
		group.qualityLines.forEach((line, index) =>
			pushDeltaLine(line, group.qualityOwners[index]),
		);
		for (const line of group.projectLines) pushDeltaLine(line);
		if (group.staleRow) {
			pushDeltaLine(`  (${formatCacheAgeLabel(group.staleRow.staleAsOf)})`);
		}
		if (group.incomplete) pushDeltaLine("  (re-verify incomplete)");
	}
	const deltaPlanOmittedErrors = deltaAdapted.filter(
		(entry) =>
			!deltaKeptItems.has(entry.item) &&
			(entry.severity === "error" || entry.semantic === "blocking"),
	).length;

	const selectedActionableFiles = filteredActionableFiles;
	const selectedQualityFiles = filteredQualityFiles;
	const aw = selectedActionableFiles.reduce(
		(count, file) => count + file.warnings.length,
		0,
	);
	const cq = selectedQualityFiles.reduce(
		(count, file) => count + file.warnings.length,
		0,
	);

	if (lines.length === 0) {
		// The empty-delta claim is chosen from the
		// PRE-presentation population (post-severity actionable/quality plus
		// the project tier's gated count), never from inline listing length —
		// a delta whose rows were all summarized or filtered is not empty.
		const deltaPopulation = aw + cq + projectGatedCount;
		let text =
			deltaPopulation > 0
				? `Current turn delta: ${deltaPopulation} finding${deltaPopulation === 1 ? "" : "s"} summarized or filtered out \u2014 see below.`
				: `No new ${severity === "all" ? "" : severity + " "}findings in the current turn delta.`;
		// Discoverability (#190): `delta` is current-turn-scoped, so it's empty
		// right after a resume even when prior findings were rehydrated into the
		// session-wide view. Point the agent at `mode=all` when that's the case.
		const carried = getFileDiagnosticSummaries()
			.filter((f) => includeFile(f.filePath))
			.map((f) => ({
				...f,
				diagnostics: applyRulePolicy(
					applyCachedDispositions(f.diagnostics, cwd, f.filePath),
					policyMap,
					{ root: cwd, filePath: f.filePath },
				),
			}))
			.filter((f) => f.diagnostics.length > 0);
		const carriedIssues = carried.reduce((n, f) => n + f.diagnostics.length, 0);
		if (carried.length > 0) {
			text += ` ${carriedIssues} finding${carriedIssues === 1 ? "" : "s"} across ${carried.length} file${carried.length === 1 ? "" : "s"} carried over from earlier this session — use mode=all to see them.`;
		}
		// #5287: an empty delta after a write no check completed on is a statement
		// about the delta only; the unchecked file is named beside it.
		const uncheckedSummaries = getFileDiagnosticSummaries().filter(
			(f) => includeFile(f.filePath) && f.uncheckedReason !== undefined,
		);
		const uncheckedDeltaLine = uncheckedFilesLine(
			uncheckedSummaries,
			cwd,
			host,
		);
		if (uncheckedDeltaLine) text += `\n${uncheckedDeltaLine}`;
		// #6680: an all-summarized/filtered delta still names its rows here,
		// assembled inside the same char budget as the listing branch.
		const emptyAfterLines: string[] = [];
		if (deltaSummaryBlock.outOfRangeLine) {
			emptyAfterLines.push(
				deltaSummaryBlock.outOfRangeLine,
				deltaSummaryBlock.inspectLine,
			);
		} else if (deltaSummaryBlock.rowLines.length > 0) {
			emptyAfterLines.push(deltaSummaryBlock.inspectLine);
		}
		if (auxParams.effectiveMode === "none" && deltaPartition.rest.length > 0) {
			emptyAfterLines.push(
				auxiliaryOmittedLine(deltaPartition.rest.length, deltaPartition.rest),
			);
		}
		if (deltaAllRuleFiltered) {
			emptyAfterLines.push(ruleFilteredOutLine(deltaCombinedFilteredOutCount));
		} else if (deltaPartialRuleFiltered) {
			// A partial exclusion beside summarized rows
			// is disclosed here too, not only in the listing branch.
			emptyAfterLines.push(
				partialRuleFilteredOutLine(
					deltaCombinedFilteredOutCount,
					deltaRuleFiltered.kept.length + projectDeltaShownCount,
				),
			);
		}
		const pathsNote = pathsScopeCacheOnlyNote(pathsScope);
		if (pathsNote) emptyAfterLines.push(...pathsNote.split("\n"));
		const emptyAssembled = assembleAuxiliaryReport({
			before: text.split("\n"),
			blocks: [
				{
					kind: "summary",
					lines: deltaSummaryBlock.outOfRangeLine
						? []
						: [...deltaSummaryBlock.headerLines, ...deltaSummaryBlock.rowLines],
					rows: deltaSummaryBlock.rowLines,
					preambleCount: deltaSummaryBlock.headerLines.length,
				},
			],
			after: emptyAfterLines,
			ruleOffset: auxParams.ruleOffset,
			summaryOutOfRange: deltaSummaryBlock.outOfRangeLine !== undefined,
			priorOmittedErrors: deltaPlanOmittedErrors,
		});
		return {
			content: [{ type: "text" as const, text: emptyAssembled.text }],
			details: {
				mode: "delta",
				// #6680: this branch also fires when every row was summarized
				// (not promoted inline), so the counts stay the PRE-plan
				// `aw`/`cq` the listing branch reports — a summarized row
				// never reads as no finding here either.
				actionableWarnings: aw,
				qualityIssues: cq,
				warnings: aw + cq,
				projectDiagnostics: projectGatedCount,
				...deltaAuxDetails,
				truncatedByChars: emptyAssembled.truncatedByChars,
				...(emptyAssembled.truncatedByChars
					? { outputCharCap: MAX_OUTPUT_CHARS }
					: {}),
				...(emptyAssembled.nextRuleOffset !== undefined
					? { nextRuleOffset: emptyAssembled.nextRuleOffset }
					: {}),
				carriedOverFiles: carried.length,
				...(uncheckedSummaries.length > 0 && {
					uncheckedFileCount: uncheckedSummaries.length,
				}),
			},
		};
	}

	const summary = `Summary (turn delta): ${aw} actionable warning${aw === 1 ? "" : "s"} · ${cq} quality issue${cq === 1 ? "" : "s"} · ${projectGatedCount} project diagnostic${projectGatedCount === 1 ? "" : "s"}`;
	// #6680: group lines first, the auxiliary summary block next, then the
	// summary line and disclosures — all inside the shared char budget.
	const deltaAfterLines: string[] = [summary];
	if (deltaSummaryBlock.outOfRangeLine) {
		deltaAfterLines.push(
			deltaSummaryBlock.outOfRangeLine,
			deltaSummaryBlock.inspectLine,
		);
	} else if (deltaSummaryBlock.rowLines.length > 0) {
		deltaAfterLines.push(deltaSummaryBlock.inspectLine);
	}
	if (auxParams.effectiveMode === "none" && deltaPartition.rest.length > 0) {
		deltaAfterLines.push(
			auxiliaryOmittedLine(deltaPartition.rest.length, deltaPartition.rest),
		);
	}
	if (deltaAllRuleFiltered) {
		deltaAfterLines.push(ruleFilteredOutLine(deltaCombinedFilteredOutCount));
	} else if (deltaPartialRuleFiltered) {
		// A partial exclusion is counted beside the
		// survivors, not hidden until every row is filtered out.
		deltaAfterLines.push(
			partialRuleFilteredOutLine(
				deltaCombinedFilteredOutCount,
				deltaRuleFiltered.kept.length + projectDeltaShownCount,
			),
		);
	}
	const deltaSummaryLines = deltaSummaryBlock.outOfRangeLine
		? []
		: [
				...(deltaSummaryBlock.rowLines.length > 0 ? [""] : []),
				...deltaSummaryBlock.headerLines,
				...deltaSummaryBlock.rowLines,
			];
	const deltaSummaryBlockSpec = {
		kind: "summary" as const,
		lines: deltaSummaryLines,
		rows: deltaSummaryBlock.rowLines,
		preambleCount:
			(deltaSummaryBlock.rowLines.length > 0 ? 1 : 0) +
			deltaSummaryBlock.headerLines.length,
	};
	// Only when the file-ordered listing would be cut
	// does it regroup into priority tiers (primary errors, other primary,
	// promoted auxiliary, other auxiliary), so an early file's auxiliary
	// rows cannot push a later file's primary row out of the budget. An
	// uncut report keeps the single-listing layout byte-identical.
	type DeltaLineEntry = (typeof deltaLineEntries)[number];
	const promotedDeltaItems = new Set(
		deltaPartition.promoted.map((entry) => entry.item),
	);
	const deltaTierGroups = [...groups.values()].map((group) => {
		const entries: Array<{
			line: string;
			tier: AuxiliaryListingTier;
			entry: DeltaLineEntry;
		}> = [];
		const addOwned = (line: string, owner: unknown): void => {
			const aux =
				owner === undefined
					? undefined
					: deltaAdaptedByItem.get(owner as never);
			const error =
				aux !== undefined &&
				(aux.severity === "error" || aux.semantic === "blocking");
			const tier: AuxiliaryListingTier =
				aux !== undefined && isAuxiliaryRow(aux)
					? promotedDeltaItems.has(aux.item)
						? 2
						: 3
					: error
						? 0
						: 1;
			entries.push({
				line,
				tier,
				entry: { line, ...(aux !== undefined ? { aux } : {}), error },
			});
		};
		group.actionableLines.forEach((line, index) =>
			addOwned(line, group.actionableOwners[index]),
		);
		group.qualityLines.forEach((line, index) =>
			addOwned(line, group.qualityOwners[index]),
		);
		group.projectLines.forEach((line, index) => {
			const owner = group.projectOwners[index] as ProjectDiagnostic | undefined;
			const error =
				owner?.severity === "error" || owner?.semantic === "blocking";
			entries.push({ line, tier: error ? 0 : 1, entry: { line, error } });
		});
		const trailerLines: string[] = [];
		if (group.staleRow) {
			trailerLines.push(`  (${formatCacheAgeLabel(group.staleRow.staleAsOf)})`);
		}
		if (group.incomplete) trailerLines.push("  (re-verify incomplete)");
		return { header: group.rel, trailerLines, entries };
	});
	const deltaTierBlocks = buildTieredListingBlocks(deltaTierGroups);
	const deltaSingleListingLength = [
		...lines,
		...deltaSummaryLines,
		...deltaAfterLines,
	].join("\n").length;
	const useDeltaPriorityBlocks = deltaSingleListingLength > MAX_OUTPUT_CHARS;
	const deltaAssembled = assembleAuxiliaryReport({
		before: [],
		blocks: useDeltaPriorityBlocks
			? [
					...deltaTierBlocks.map((block, tierIndex) => ({
						kind: AUXILIARY_TIER_BLOCK_KINDS[tierIndex]!,
						lines: block.lines,
						rows: block.lineEntries,
						isErrorRow: (entry: DeltaLineEntry | undefined) =>
							entry?.error ?? false,
					})),
					deltaSummaryBlockSpec,
				]
			: [
					{
						kind: "listing" as const,
						lines,
						rows: deltaLineEntries,
						isErrorRow: (entry: DeltaLineEntry) => entry.error,
					},
					deltaSummaryBlockSpec,
				],
		after: deltaAfterLines,
		ruleOffset: auxParams.ruleOffset,
		summaryOutOfRange: deltaSummaryBlock.outOfRangeLine !== undefined,
		priorOmittedErrors: deltaPlanOmittedErrors,
	});
	const deltaNextRuleOffset = deltaAssembled.nextRuleOffset;
	// Final counts from the surviving lines, not the pre-cut plan.
	const deltaSurvivingEntries: Array<DeltaLineEntry | undefined> =
		useDeltaPriorityBlocks
			? deltaTierBlocks.flatMap((block, tierIndex) =>
					// `keptRowCounts` counts real rows only;
					// `lineEntries` is line-aligned, so slice by surviving lines.
					block.lineEntries.slice(
						0,
						deltaAssembled.keptBlocks[tierIndex]?.length ?? 0,
					),
				)
			: deltaLineEntries.slice(0, deltaAssembled.keptRowCounts[0]);
	const deltaShownFinal = deltaSurvivingEntries.filter(
		(entry) =>
			entry !== undefined &&
			entry.aux !== undefined &&
			isAuxiliaryRow(entry.aux),
	).length;
	const deltaOmittedFinal =
		deltaRuleFiltered.kept.filter((entry) => isAuxiliaryRow(entry)).length -
		deltaShownFinal;
	const deltaFinalOmittedErrors =
		deltaPlanOmittedErrors + deltaAssembled.charOmittedErrors;
	return {
		content: [{ type: "text" as const, text: deltaAssembled.text }],
		details: {
			mode: "delta",
			actionableWarnings: aw,
			qualityIssues: cq,
			projectDiagnostics: projectGatedCount,
			...deltaAuxDetails,
			auxiliaryShownCount: deltaShownFinal,
			auxiliaryOmittedCount: deltaOmittedFinal,
			...(deltaFinalOmittedErrors > 0
				? { omittedErrors: deltaFinalOmittedErrors }
				: {}),
			truncatedByChars: deltaAssembled.truncatedByChars,
			...(deltaAssembled.truncatedByChars
				? { outputCharCap: MAX_OUTPUT_CHARS }
				: {}),
			...(deltaNextRuleOffset !== undefined
				? { nextRuleOffset: deltaNextRuleOffset }
				: {}),
		},
	};
}

// ── all mode ──────────────────────────────────────────────────────────────────

function createCurrentIgnoreFilter(cwd: string): (filePath: string) => boolean {
	try {
		const matcher = getProjectIgnoreMatcher(cwd);
		return (filePath: string) =>
			!matcher.isIgnored(path.resolve(filePath), false);
	} catch {
		// Diagnostics should remain available even if an ignore config/root probe is
		// temporarily unreadable. Walkers already treat config load failures as
		// non-fatal; match that behavior for cached diagnostic presentation.
		return () => true;
	}
}

// ── paths scope restrictor (#461) ─────────────────────────────────────────────
//
// `paths` narrows any mode to an explicit file/directory list — a wrapper tool
// (e.g. "check exactly the git-staged files") passes whatever a `git diff
// --name-only` gave it. Entries may be files or directories (directories match
// as prefixes — cheap via the same predicate, and "run on src/" is a natural
// wrapper call); relative entries resolve against cwd. Deliberately NOT run
// through the project ignore matcher for explicitly-listed files, matching
// `lsp_diagnostics`' `paths` param, which also takes explicit entries as-is
// (only its directory/auto-walk mode applies the ignore matcher) — an agent
// that names a file by hand is assumed to mean it regardless of `.gitignore`.

interface PathsScope {
	/** True when the file (or a directory prefix of it) was requested. */
	includeFile: (filePath: string) => boolean;
	/** True only when the exact file was explicitly named by the caller. */
	includeExplicitFile: (filePath: string) => boolean;
	/** Absolute paths of requested entries that don't exist on disk. */
	missing: string[];
	/**
	 * Resolved, on-disk-existing absolute FILE paths (directory entries are
	 * expanded lazily via `includeFile`'s prefix match, never eagerly listed).
	 * This is what mode=full feeds to the active LSP sweep / cheap scanner as an
	 * explicit file list — a nonexistent entry has nothing to scan.
	 */
	existingEntries: string[];
	/**
	 * True when any entry was a directory. mode=full then falls back to the
	 * normal project walk (narrowed by includeFile) — passing only
	 * `existingEntries` would silently skip every file under the requested
	 * directories, an under-scan the caller has no way to detect.
	 */
	hasDirectoryEntries: boolean;
}

/**
 * Resolves the `paths` entries into a scope predicate. Returns `undefined` when
 * the caller sent none (callers then fall back to no restriction). The entries
 * arrive from `readPathsArgument` (#5041): admitted, absolute and host-resolved
 * already, so this function owns the filesystem classification only.
 */
function resolvePathsScope(entries: string[]): PathsScope | undefined {
	if (entries.length === 0) return undefined;

	const missing: string[] = [];
	const fileEntries: string[] = [];
	const existingEntries: string[] = [];
	const dirEntries: string[] = [];
	for (const entry of entries) {
		let stat: fsSync.Stats;
		try {
			stat = fsSync.statSync(entry);
		} catch {
			// Nonexistent on disk right now — still treated as a file-key match
			// candidate for the delta/all cache filter (not just dropped): the
			// wrapper use case passes git output, where a deleted-but-staged path
			// legitimately has no on-disk file yet may still have cached findings
			// from before deletion. Excluded from `existingEntries` (nothing to
			// actively scan) and recorded in `missing` for mode=full's skipped-note.
			missing.push(entry);
			fileEntries.push(entry);
			continue;
		}
		if (stat.isDirectory()) {
			dirEntries.push(entry);
		} else {
			fileEntries.push(entry);
			existingEntries.push(entry);
		}
	}

	const fileKeys = new Set(fileEntries.map((f) => normalizeFilePath(f)));
	const dirPrefixes = dirEntries.map((d) => normalizeFilePath(d));

	const includeExplicitFile = (filePath: string): boolean =>
		fileKeys.has(normalizeFilePath(path.resolve(filePath)));
	const includeFile = (filePath: string): boolean => {
		const key = normalizeFilePath(path.resolve(filePath));
		if (fileKeys.has(key)) return true;
		return dirPrefixes.some((prefix) => isWithinForm(key, prefix));
	};

	return {
		includeFile,
		includeExplicitFile,
		missing,
		existingEntries,
		hasDirectoryEntries: dirEntries.length > 0,
	};
}

/** Short, honest note for delta/all when `paths` filtered everything out — these modes are cache-only, so an unseen file legitimately shows nothing. */
function pathsScopeCacheOnlyNote(scope: PathsScope | undefined): string {
	if (!scope) return "";
	return (
		"\n\nNote: paths restricts this to cached findings for files pi-lens has " +
		"already dispatched this session — mode=delta/all can't see files it " +
		"hasn't touched. Use mode=full to actively scan exactly these paths."
	);
}

/** Short note listing paths entries that don't exist on disk (mode=full only — the wrapper use case passes git output, where a deleted-but-staged file WILL appear). */
function pathsScopeMissingNote(scope: PathsScope | undefined): string {
	if (!scope || scope.missing.length === 0) return "";
	const shown = scope.missing.slice(0, 10).map((p) => path.basename(p));
	const more =
		scope.missing.length > shown.length
			? ` (+${scope.missing.length - shown.length} more)`
			: "";
	return `\n\n⚠ Skipped ${scope.missing.length} path(s) not found on disk: ${shown.join(", ")}${more}`;
}

function createScopedFileFilter(
	cwd: string,
	pathsScope?: PathsScope,
): (filePath: string) => boolean {
	const ignoreFile = createCurrentIgnoreFilter(cwd);
	return (filePath: string) => {
		if (!pathsScope) return ignoreFile(filePath);
		if (!pathsScope.includeFile(filePath)) return false;
		return pathsScope.includeExplicitFile(filePath) || ignoreFile(filePath);
	};
}

function filterProjectDiagnosticsSnapshot(
	snapshot: ProjectDiagnosticsSnapshot | undefined,
	includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsSnapshot | undefined {
	if (!snapshot) return undefined;
	return {
		...snapshot,
		diagnostics: snapshot.diagnostics.filter((d) => includeFile(d.filePath)),
	};
}

function filterProjectDiagnosticsDeltaReport(
	report: ProjectDiagnosticsDeltaReport | undefined,
	includeFile: (filePath: string) => boolean,
): ProjectDiagnosticsDeltaReport | undefined {
	if (!report) return undefined;
	return {
		...report,
		diagnostics: report.diagnostics.filter((d) => includeFile(d.filePath)),
	};
}

/**
 * Apply the project rule policy to a project-diagnostics snapshot/delta
 * report's `diagnostics` list, in place of the collection's shape. Used by
 * `formatFullMode` so `projectSnapshot.diagnostics.length` /
 * `projectDelta.diagnostics.length` — which feed both the merged summaries
 * and the `details.projectDiagnostics`/`details.projectDiagnosticsDelta`
 * counts — already reflect the policy instead of reporting a pre-policy
 * count that disagrees with the rendered text.
 */
function applyProjectRulePolicy<T extends { diagnostics: ProjectDiagnostic[] }>(
	value: T | undefined,
	policyMap: RulePolicy | undefined,
	root: string,
): T | undefined {
	if (!value) return undefined;
	return {
		...value,
		diagnostics: applyRulePolicy(value.diagnostics, policyMap, {
			root,
			filePath: value.diagnostics[0]?.filePath ?? root,
		}),
	};
}

/** A diagnostic counts as error-like when it blocks or has error severity.
 * A `stale` (#1641 past-EOF) entry is excluded — its cited line no longer
 * exists in the current file, so it can no longer count toward a hard stop. */
function isErrorLike(d: WidgetDiagnostic): boolean {
	if (d.stale) return false;
	return d.semantic === "blocking" || d.severity === "error";
}

function matchesSeverity(d: WidgetDiagnostic, severity: string): boolean {
	return matchesRecordSeverity(isErrorLike(d) ? "error" : d.severity, severity);
}

function matchesRecordSeverity(
	recordSeverity: string | undefined,
	requested: string,
): boolean {
	if (requested === "all") return true;
	if (requested === "error") return recordSeverity === "error";
	if (requested === "warning")
		return recordSeverity === "error" || recordSeverity === "warning";
	if (requested === "information")
		return (
			recordSeverity === "error" ||
			recordSeverity === "warning" ||
			recordSeverity === "info" ||
			recordSeverity === "note" ||
			recordSeverity === "help"
		);
	if (requested === "hint")
		return (
			recordSeverity === "error" ||
			recordSeverity === "warning" ||
			recordSeverity === "info" ||
			recordSeverity === "note" ||
			recordSeverity === "help" ||
			recordSeverity === "hint"
		);
	return true;
}

/** Most-important first: blocking → error → warning/other, then by line. */
function severityRank(d: WidgetDiagnostic): number {
	if (d.semantic === "blocking") return 0;
	if (d.severity === "error") return 1;
	if (d.severity === "warning") return 2;
	return 3;
}

function bySeverityThenLine(a: WidgetDiagnostic, b: WidgetDiagnostic): number {
	return severityRank(a) - severityRank(b) || (a.line ?? 0) - (b.line ?? 0);
}

function lspSeverityName(
	severity: LSPDiagnostic["severity"],
): Diagnostic["severity"] {
	const name = LSP_SEVERITY_NAMES[severity];
	if (name === "error" || name === "warning") return name;
	if (name === "information") return "info";
	return "hint";
}

function lspRuleId(diagnostic: LSPDiagnostic): string {
	const code =
		diagnostic.code === undefined ? undefined : String(diagnostic.code);
	if (diagnostic.source && code) return `${diagnostic.source}:${code}`;
	return diagnostic.source ?? code ?? "lsp";
}

function lspDiagnosticToWidget(diagnostic: LSPDiagnostic): WidgetDiagnostic {
	const severity = lspSeverityName(diagnostic.severity);
	const rule = lspRuleId(diagnostic);
	return {
		severity,
		semantic: semanticFor(severity),
		message: diagnostic.message,
		line: diagnostic.range.start.line + 1,
		col: diagnostic.range.start.character + 1,
		rule,
		// #3041: keep auxiliary provenance. The footer-reconcile loop above already
		// gives a swept aux finding its real tool id via `retagAuxiliaryDiagnostics`
		// (#692); this second conversion of the SAME raw diagnostics did not, and
		// dispositions are anchored by `tool` — so a `false-positive`/`suppress`
		// mark recorded against the per-edit `ast-grep` finding never matched the
		// `lsp`-labelled copy mode=full renders.
		tool: findAuxiliaryProfileForSource(diagnostic.source)?.tool ?? "lsp",
		// #6680: preserved so the session surface classifies through the #1488
		// role predicate instead of guessing from the generic "lsp" tool tag.
		...(diagnostic.serverId !== undefined && {
			serverId: diagnostic.serverId,
		}),
		// #6680: preserved so rule identity canonicalizes exactly as the raw
		// row does (`Semgrep:rule-x` -> `opengrep:rule-x`, `ts:2345` -> `ts:2345`)
		// instead of seating on the generic `"lsp"` tool tag.
		...(diagnostic.source !== undefined && { source: diagnostic.source }),
	};
}

function projectDiagnosticToWidget(
	diagnostic: ProjectDiagnostic,
	filePath: string,
): WidgetDiagnostic {
	return {
		severity: diagnostic.severity,
		semantic: diagnostic.semantic,
		message: diagnostic.message,
		line: diagnostic.line,
		col: diagnostic.column,
		rule: diagnostic.rule ?? diagnostic.code,
		tool: diagnostic.runner || diagnostic.tool,
		uri: widgetDiagnosticUri(filePath, diagnostic.line, diagnostic.column),
		// #3600: carry the analyzer's own read stamp through the #1888
		// correlated commit, which otherwise re-stamps the row with the project
		// scan's `scannedAt` or the fold's `Date.now()`. Absent for the cheap
		// scan's rows, whose freshness is settled by a content fingerprint.
		...(diagnostic.observedAt !== undefined && {
			observedAt: diagnostic.observedAt,
		}),
	};
}

// The ast-grep LSP keys its diagnostics `rule = "ast-grep:<id>"` (source:code,
// lsp-diagnostics.ts), while the napi runner — per-edit AND the project scan
// (#308) — emits the bare `<id>`. Both run the same shipped ruleset, so the same
// violation must collapse to one finding in mode=full's merge regardless of which
// engine produced it. `standingFindings` (clients/finding-identity.ts, #6085) is
// the one rule for that, the dispatcher's overlap dedupe reads it too: it keys
// the place and the rule through `crossLaneKey` (which strips the source prefix
// and the language suffix through `normalizeRuleId`), keeps one tool's second
// message there, and decides over the whole collected set, so the report does
// not depend on the order the sweep returned its rows. The path in the key is
// the file's identity (`normalizeMapKey`), never a spelling, so one file reached
// through a link dedups against its real path (#4689).

/**
 * Which project runner produced a retained row (#2154). ONE derivation, used by
 * both the retirement filter and the record that counts what it retired — v2's
 * N2 was two verbatim copies of this expression drifting apart.
 */
function runnerIdOf(diagnostic: WidgetDiagnostic): string {
	return diagnostic.tool ?? diagnostic.rule?.split(":", 1)[0] ?? "";
}

type RunnerRetirementDecision = "retire" | "keep";

/**
 * The one project-runner retirement decision. Coverage is authoritative when
 * present for the runner; the older id-only arm is used only when the runner
 * declared no coverage at all.
 *
 * #2962: an entry with an EMPTY file set is a declaration, not a missing one —
 * "this producer analysed the root and proved zero files". Selecting it out by
 * its own size (the pre-#2962 `entry.files.size > 0` filter) dropped it into the
 * whole-root id-only arm, so one complete opengrep report with
 * `paths.scanned: []` retired every retained opengrep finding in the tree even
 * though no file had been scanned. The id-only arm is unchanged for the eight
 * runners that declare no coverage.
 */
export function runnerRetirementDecision(
	diagnostic: WidgetDiagnostic,
	filePath: string,
	authoritativeRunnerIds: ReadonlySet<string> | undefined,
	authoritativeCoverage: readonly ProjectRunnerCoverage[] | undefined,
): RunnerRetirementDecision {
	const runnerId = runnerIdOf(diagnostic);
	const coverage = (authoritativeCoverage ?? []).filter(
		(entry) => entry.runnerId === runnerId,
	);
	if (coverage.length === 0) {
		return authoritativeRunnerIds?.has(runnerId) ? "retire" : "keep";
	}
	const realFilePath = realpathOrResolve(filePath);
	for (const entry of coverage) {
		// #4993 review: both operands are ALREADY kernel-real identities —
		// `record()` (fresh-fetch.ts) stores `realpathOrResolve(analysisRoot)` as
		// the root and `realpathOrResolve(file)` in `entry.files`, and
		// `realFilePath` above is that same call. Comparing one form here is
		// `isUnderDir`'s identity disjunct without its two `normalizeFilePath`
		// lookups (and its two spelling lookups) per finding x coverage-root
		// miss on the mode=full path: `isWithinPathForm` folds separators and
		// case exactly as the `path.relative` copy it replaced did, and touches
		// no filesystem.
		if (!isWithinPathForm(realFilePath, entry.root)) continue;
		if (entry.files.has(realFilePath)) {
			return "retire";
		}
	}
	return "keep";
}

function summarizeDiagnostics(
	filePath: string,
	diagnostics: WidgetDiagnostic[],
	hasFinalSnapshot: boolean,
	// #5287: a re-summary carries the unchecked state of the summary it rebuilds:
	// the reason no check completed and whether no check can ever cover the file.
	// Dropping the reason reads the file as "no findings"; dropping the flag
	// reads a generated file as coverable again (#5391 V1, a policy re-summary).
	carried?: Pick<
		FileDiagnosticSummary,
		"uncheckedReason" | "uncheckedInapplicable"
	>,
): FileDiagnosticSummary {
	let blocking = 0;
	let errors = 0;
	let warnings = 0;
	let advisories = 0;
	for (const diagnostic of diagnostics) {
		// #1641: a demoted past-EOF entry keeps its severity for display but
		// drops out of the tallies — same reasoning as widget-state's `isBlocking`.
		if (diagnostic.stale) continue;
		if (diagnostic.semantic === "blocking") blocking++;
		// #2414: severity → tier classification is shared with
		// `countDiagnostics`/`countAdvisories` in `clients/widget-state.ts` via
		// `classifyDiagnosticTier` — mode=all reads that store's tally and
		// mode=full reads this one, so the two must agree. `hint`/`info` no
		// longer inflate `warnings` (they used to, matching a pre-#2414
		// `countDiagnostics`, so a hint-only file scored 0/0/0 there too and the
		// `withIssues` filter below dropped it — that gap is now closed via
		// `advisories`, not by re-folding hints into `warnings`).
		const tier = classifyDiagnosticTier(diagnostic);
		if (tier === "error") errors++;
		else if (tier === "warning") warnings++;
		else if (tier === "advisory") advisories++;
	}
	return {
		filePath,
		blocking,
		errors,
		warnings,
		advisories,
		hasFinalSnapshot,
		...(carried?.uncheckedReason !== undefined && {
			uncheckedReason: carried.uncheckedReason,
		}),
		...(carried?.uncheckedInapplicable === true && {
			uncheckedInapplicable: true as const,
		}),
		diagnostics,
	};
}

// #1618: sentence form used when exactly one reason accounts for every
// unconfirmed file — mirrors the pre-#1618 two-case ternary's phrasing so
// existing single-reason callers see unchanged text.
type UnconfirmedDisplayReason =
	| LSPWorkspaceUnconfirmedReason
	| "no-diagnostics";

const UNCONFIRMED_REASON_SENTENCE: Record<UnconfirmedDisplayReason, string> = {
	budget: "check didn't complete within budget",
	inconclusive:
		"check was inconclusive (notify-write or diagnostics wait timed out)",
	coverage_gap: "an auxiliary scanner coverage gap",
	service_destroyed: "the LSP service was reset mid-sweep",
	error: "check errored",
	// #1618 review round 2: the LSP layer considered this touch CONFIRMED —
	// the file's content changed under it (stale binding), which is a
	// completely different failure from a timeout. Must never collapse into
	// "within budget", the exact string this PR exists to stop misrendering.
	binding_mismatch: "the file changed on disk since this result was computed",
	// #6637: same wording as lsp_diagnostics' own mayBeStale answer.
	stale_risk: STALE_RISK_REASON,
	// #2052: no server was asked. Say WHY and say it is permanent for this
	// path, so the reader does not read an empty result as "clean" or retry it.
	outside_project_root:
		"the file is outside every initialized session project root, so no language server was asked",
	// #4403: the per-file note's wording, one sentence per cause.
	primary_unavailable: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.unstarted})`,
	primary_trust_refused: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.trustRefused})`,
	primary_trust_mixed: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.eitherTrust})`,
	primary_disabled: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.disabled})`,
	primary_disabled_fallback: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.disabledFallback})`,
	// #6083: the touch completed, but the primary published no diagnostics
	// for this file — a custom server with no pull provider that has not
	// published yet. Not a timeout, and not a clean result.
	primary_no_diagnostics:
		"the primary language server has not published diagnostics for this file (a custom server with no pull provider publishes none yet, or it gives no diagnostics)",
	// #6175: the server declares it reports no diagnostics. Permanent for this
	// file, so the note must not advise a rerun.
	"no-diagnostics":
		"no server checks this file (the server reports no diagnostics)",
};

// Short per-reason label used only when MORE than one reason is present, so
// the note can still say "N timed out, M errored" instead of collapsing to
// one sentence that can't carry two counts.
const UNCONFIRMED_REASON_COUNT_LABEL: Record<UnconfirmedDisplayReason, string> =
	{
		budget: "timed out",
		inconclusive: "inconclusive",
		coverage_gap: "coverage gap",
		service_destroyed: "service reset mid-sweep",
		error: "errored",
		binding_mismatch: "stale binding",
		stale_risk: "incomplete look for another program's changes",
		outside_project_root: "outside project root",
		primary_unavailable: "no primary started",
		primary_trust_refused: "primary refused, project not trusted",
		primary_trust_mixed: "primary refused (project not trusted) or not started",
		primary_disabled: "primary disabled in config",
		primary_disabled_fallback: "primary disabled, fallback did not answer",
		primary_no_diagnostics: "primary published no diagnostics",
		"no-diagnostics": "no server checks the file",
	};

/**
 * #1618: a result predating the `unconfirmedReason` field (a legacy/test
 * double, or `LSPWorkspaceDiagnosticResult`'s own pre-#1618 shape) is
 * classified from its OTHER fields exactly the way the dead
 * `unconfirmedErrored = length - unconfirmedTimedOut` subtraction meant to,
 * before that subtraction was structurally always 0 (the sweep's catch
 * block sets both `error` and `timedOut`, so `unconfirmedErrored` never had
 * a way to become nonzero). An explicit `result.error` now wins even when
 * `unconfirmedReason` is absent, so an errored file is never rendered as
 * "within budget".
 *
 * #1618 review round 2: `mismatched` MUST be checked first. A binding
 * mismatch is discovered HERE, after the sweep already returned the result
 * as confirmed (`!timedOut`, no `.error`, no `.unconfirmedReason`) — the
 * `?? "budget"` fallback below would otherwise silently claim a
 * stale-binding file as "within budget", the exact string this PR exists to
 * stop misrendering.
 */
function classifyUnconfirmedReason(
	result: WorkspaceLspDiagnosticResult,
	mismatched: WeakSet<WorkspaceLspDiagnosticResult>,
): UnconfirmedDisplayReason {
	if (mismatched.has(result)) return "binding_mismatch";
	if (result.primaryNoDiagnostics === true) return "no-diagnostics";
	return result.unconfirmedReason ?? (result.error ? "error" : "budget");
}

/**
 * #1618: replaces the `unconfirmedTimedOut`/`unconfirmedErrored` dead
 * subtraction with a real per-reason tally read off each result's own
 * `unconfirmedReason` (falling back to `classifyUnconfirmedReason` for a
 * legacy result that predates the field). `mismatched` is threaded through
 * so a stale-binding file is never counted under a fallback reason it
 * doesn't have (review round 2).
 */
function tallyUnconfirmedReasons(
	results: readonly WorkspaceLspDiagnosticResult[],
	mismatched: WeakSet<WorkspaceLspDiagnosticResult>,
): Map<UnconfirmedDisplayReason, number> {
	const tally = new Map<UnconfirmedDisplayReason, number>();
	for (const result of results) {
		const reason = classifyUnconfirmedReason(result, mismatched);
		tally.set(reason, (tally.get(reason) ?? 0) + 1);
	}
	return tally;
}

/** Render `tallyUnconfirmedReasons`' output as the clause inside the
 *  "unconfirmed (...)" note — a single sentence when one reason accounts for
 *  everything, else a comma-joined "N label" breakdown. */
function formatUnconfirmedReasonClause(
	tally: Map<UnconfirmedDisplayReason, number>,
): string {
	const entries = [...tally.entries()].filter(([, count]) => count > 0);
	if (entries.length === 0) return "";
	if (entries.length === 1) {
		return UNCONFIRMED_REASON_SENTENCE[entries[0][0]];
	}
	return entries
		.map(
			([reason, count]) => `${count} ${UNCONFIRMED_REASON_COUNT_LABEL[reason]}`,
		)
		.join(", ");
}

/**
 * #646: break the confirmed/unconfirmed LSP-sweep tally down PER primary
 * server id (typescript, pyright, marksman, ...) instead of one flat
 * aggregate count. Mirrors `tools/lsp-diagnostics.ts`'s `primaryServerId`/
 * `tallyConfirmation` split — both tools now use the SAME
 * `primaryServerId` (clients/lsp/config.ts) so a file's classification as
 * "primary language server" vs "auxiliary scanner" agrees between them.
 *
 * Motivating case (#646): a real sweep came back 34/155 unconfirmed, and
 * diagnosing WHICH server was responsible required grepping
 * `~/.pi-lens/latency.log` by hand — it turned out to be 100% one push-only
 * server (marksman). This tally makes that visible directly: `{ marksman:
 * { confirmed: 0, total: 34 }, typescript: { confirmed: 121, total: 121 } }`.
 *
 * Purely an additional reporting dimension — does NOT change what counts as
 * confirmed/unconfirmed (the existing `confirmedLspResults`/
 * `unconfirmedLspResults` partition in `formatFullMode` is unchanged and
 * still the source of truth this reads from).
 */
function tallyLspByPrimaryServer(
	confirmed: WorkspaceLspDiagnosticResult[],
	unconfirmed: WorkspaceLspDiagnosticResult[],
): Map<string, { confirmed: number; total: number }> {
	const byServer = new Map<string, { confirmed: number; total: number }>();
	const bump = (filePath: string, wasConfirmed: boolean) => {
		const id = primaryServerId(filePath) ?? "unknown";
		const entry = byServer.get(id) ?? { confirmed: 0, total: 0 };
		entry.total += 1;
		if (wasConfirmed) entry.confirmed += 1;
		byServer.set(id, entry);
	};
	for (const result of confirmed) bump(result.filePath, true);
	for (const result of unconfirmed) bump(result.filePath, false);
	return byServer;
}

/**
 * Render the per-server tally from `tallyLspByPrimaryServer` as a short
 * clause, e.g. "typescript: 121/121, marksman: 0/34" — sorted so the
 * worst-confirmed server (the one most likely to be why a sweep looks
 * unconfirmed) is called out first.
 */
function formatLspServerBreakdown(
	byServer: Map<string, { confirmed: number; total: number }>,
): string {
	return [...byServer.entries()]
		.sort((a, b) => {
			const rateA = a[1].confirmed / a[1].total;
			const rateB = b[1].confirmed / b[1].total;
			return rateA - rateB;
		})
		.map(([id, { confirmed, total }]) => `${id}: ${confirmed}/${total}`)
		.join(", ");
}

/**
 * #646: split a raw LSP-sweep result set's diagnostics into "primary" (the
 * real language server, e.g. typescript/pyright) vs "auxiliary" (cross-
 * cutting scanners attached via clientScope "all" — ast-grep, opengrep,
 * zizmor, typos, marksman, ...), the same separation `lsp_diagnostics`
 * already applies to its own findings rendering (see
 * `tools/lsp-diagnostics.ts`'s `collectBatchDiagnostics`). Computed from the
 * raw per-file LSP results (not the merged widget-state summaries further
 * down `formatFullMode`) so it doesn't disturb the existing merge/dedup
 * logic those summaries feed into.
 */
function tallyLspPrimaryVsAuxiliary(results: WorkspaceLspDiagnosticResult[]): {
	primary: number;
	auxiliary: number;
} {
	let primary = 0;
	let auxiliary = 0;
	// #2776/#6680: the delivering server's role is read off the server
	// selection the sweep itself used (`getServersForFileWithConfig`), not
	// only off the static registry `isAuxiliaryRow` consults — a selected
	// server the static list does not carry (a config-defined server, a
	// test-injected one) keeps its declared role here instead of falling
	// through to the tool-id guess and counting as primary.
	const roleByServerId = new Map<string, Map<string, boolean>>();
	const auxiliaryByServerId = (
		filePath: string,
		serverId: string,
	): boolean | undefined => {
		let byId = roleByServerId.get(filePath);
		if (byId === undefined) {
			byId = new Map(
				getServersForFileWithConfig(filePath).map((server) => [
					server.id,
					isAuxiliary(server),
				]),
			);
			roleByServerId.set(filePath, byId);
		}
		return byId.get(serverId);
	};
	for (const result of results) {
		for (const diagnostic of result.diagnostics ?? []) {
			// #1488: role, not "is it the file's primary server" — a second
			// language-role server (deno beside typescript) is primary even
			// though it is not `primaryServerId(file)`.
			const selected =
				diagnostic.serverId !== undefined
					? auxiliaryByServerId(result.filePath, diagnostic.serverId)
					: undefined;
			if (selected ?? isAuxiliaryRow(diagnostic)) auxiliary += 1;
			else primary += 1;
		}
	}
	return { primary, auxiliary };
}

function mergeDiagnosticsWithWidgetSummaries(
	widgetSummaries: FileDiagnosticSummary[],
	lspResults: WorkspaceLspDiagnosticResult[],
	projectSnapshot?: ProjectDiagnosticsSnapshot,
	projectDelta?: ProjectDiagnosticsDeltaReport,
	/**
	 * #1993: resolved paths covered by a CONFIRMED, fully-covered LSP result
	 * in `lspResults`. The fresh sweep is AUTHORITATIVE for these files - any
	 * widget-store diagnostics seeded for them predate the sweep and must not
	 * survive it (an additive-only merge let mid-edit stale 🔴 entries render
	 * forever beside a clean sweep). Files absent from this set keep today's
	 * additive behavior (fail-open: unconfirmed/timed-out sweeps never retire
	 * widget state they did not actually re-check).
	 */
	authoritativeLspFiles?: ReadonlySet<string>,
	authoritativeRunnerIds?: ReadonlySet<string>,
	authoritativeRunnerCoverage?: readonly ProjectRunnerCoverage[],
	/** #6536: servers the sweep did not ask; it is not authoritative for them. */
	unaskedFor?: (filePath: string) => ReadonlySet<string>,
): FileDiagnosticSummary[] {
	const byFile = new Map<string, FileDiagnosticSummary>();
	// Every row the merge may list, in the order the sources come, collected
	// first: which of them stand is decided once over the whole set
	// (`standingFindings`, #6085), never as a row arrives. On a tie the
	// first lane stands, so an earlier source's does; the first stored summary's
	// rows are the report's base, listed as stored, and outrank every other row.
	interface Candidate {
		readonly filePath: string;
		readonly fileKey: string;
		readonly diagnostic: WidgetDiagnostic;
		readonly stored: boolean;
	}
	const candidates: Candidate[] = [];

	const addDiagnostic = (
		filePath: string,
		widgetDiagnostic: WidgetDiagnostic,
	) => {
		candidates.push({
			filePath,
			fileKey: normalizeMapKey(filePath),
			diagnostic: widgetDiagnostic,
			stored: false,
		});
	};
	const listDiagnostic = (candidate: Candidate) => {
		const { filePath, fileKey, diagnostic: widgetDiagnostic } = candidate;
		const existing = byFile.get(fileKey);
		const diagnostics = existing ? [...existing.diagnostics] : [];
		diagnostics.push(widgetDiagnostic);
		byFile.set(
			fileKey,
			summarizeDiagnostics(
				existing?.filePath ?? filePath,
				diagnostics,
				existing?.hasFinalSnapshot ?? true,
				existing,
			),
		);
	};

	for (const summary of widgetSummaries) {
		const filePath = path.resolve(summary.filePath);
		const fileKey = normalizeMapKey(summary.filePath);
		// NOTE (#1993 review): dispositions recorded against a CACHED copy's
		// message text may not match this file's fresh sweep copy (weak
		// anchors key on message). Both copies derive from the same LSP
		// diagnostic via convertLspDiagnostics, so identity is stable in
		// practice; inline pi-lens-ignore comments are the primary
		// suppression mechanism.
		let retained = summary.diagnostics ?? [];
		if (authoritativeLspFiles?.has(fileKey)) {
			const unasked = unaskedFor?.(filePath);
			retained = retained.filter(
				(d) => d.serverId !== undefined && unasked?.has(d.serverId),
			);
			if (retained.length === 0) continue;
		}
		const diagnostics = retained
			.filter(
				(diagnostic) =>
					runnerRetirementDecision(
						diagnostic,
						filePath,
						authoritativeRunnerIds,
						authoritativeRunnerCoverage,
					) !== "retire",
			)
			.map((d) => ({ ...d }));
		// Two stored summaries for one file (a writer that missed an entry point,
		// #4689) fold into the first by the same dedup the later producers use,
		// never overwrite it: an overwrite would drop the earlier rows.
		const prior = byFile.get(fileKey);
		if (prior) {
			// The merged group is final only when both summaries are.
			byFile.set(fileKey, {
				...prior,
				hasFinalSnapshot:
					(prior.hasFinalSnapshot ?? true) &&
					(summary.hasFinalSnapshot ?? true),
			});
			for (const diagnostic of diagnostics) addDiagnostic(filePath, diagnostic);
			continue;
		}
		byFile.set(
			fileKey,
			// #2154 v4: when the filter retires rows, the stored tallies describe
			// diagnostics that are no longer delivered — full mode rendered
			// `main.go 1W … 1 warning` with no row under it. Recompute from what
			// survived, and only then (an untouched file keeps its own counts).
			diagnostics.length === (summary.diagnostics ?? []).length
				? { ...summary, filePath, diagnostics }
				: summarizeDiagnostics(
						filePath,
						diagnostics,
						summary.hasFinalSnapshot ?? true,
						summary,
					),
		);
		for (const diagnostic of diagnostics)
			candidates.push({
				filePath,
				fileKey,
				diagnostic,
				stored: true,
			});
	}

	for (const result of lspResults) {
		const filePath = path.resolve(result.filePath);
		for (const diagnostic of result.diagnostics ?? []) {
			// #3573: the row keeps its sweep read stamp through the correlated
			// commit, which otherwise stamps it with the project scan's time or now.
			// Absent only for a service double that predates the field.
			addDiagnostic(filePath, {
				...lspDiagnosticToWidget(diagnostic),
				...(result.observedAt !== undefined && {
					observedAt: result.observedAt,
				}),
			});
		}
	}

	// #3600: the delta report's own `generatedAt`, never the fold's `now`. A row
	// that already carries its own `observedAt` keeps it; the report stamp is
	// only a fallback for rows the delta writer did not stamp. An unparseable
	// `generatedAt` is recorded rather than silently widened to `Date.now()`.
	const deltaDiagnostics = projectDelta?.diagnostics ?? [];
	const deltaObservedAt = parseScannedAtMs(projectDelta?.generatedAt);
	if (deltaDiagnostics.length > 0 && deltaObservedAt === undefined) {
		recordDegradationOnce({
			kind: "project-delta-generatedat-unparseable",
			subject: String(projectDelta?.generatedAt),
			reason:
				"projectDelta rows fell back to the fold time because generatedAt could not be parsed",
		});
	}
	for (const diagnostic of projectSnapshot?.diagnostics ?? []) {
		addDiagnostic(
			path.resolve(diagnostic.filePath),
			projectDiagnosticToWidget(diagnostic, diagnostic.filePath),
		);
	}
	for (const diagnostic of deltaDiagnostics) {
		const widget = projectDiagnosticToWidget(diagnostic, diagnostic.filePath);
		const observedAt = widget.observedAt ?? deltaObservedAt;
		addDiagnostic(path.resolve(diagnostic.filePath), {
			...widget,
			...(observedAt !== undefined && { observedAt }),
		});
	}

	const read = (c: Candidate) => ({
		filePath: c.fileKey,
		line: c.diagnostic.line,
		column: c.diagnostic.col,
		rule: c.diagnostic.rule,
		tool: c.diagnostic.tool,
		message: c.diagnostic.message,
	});
	const nameOf = (c: Candidate) =>
		JSON.stringify([crossLaneKey(read(c)), foldSpace(c.diagnostic.message)]);
	// Every stored row is in the report, also one of a lane that does not stand,
	// so a later copy of its message is never a second row.
	const listed = new Set<string>();
	for (const c of candidates) if (c.stored) listed.add(nameOf(c));
	for (const candidate of standingFindings(candidates, read, (c) =>
		c.stored ? 1 : 0,
	))
		if (!candidate.stored && !listed.has(nameOf(candidate)))
			listDiagnostic(candidate);

	return [...byFile.values()];
}

/**
 * Apply inline `pi-lens-ignore` suppression to the merged mode=full summaries so
 * the project-wide sweep honors the same comments as the per-edit path (#442) —
 * without it, a site cleanly suppressed in mode=all reappears as blocking here.
 * Reads each flagged file once (bounded to files that actually have diagnostics);
 * a read failure is fail-safe (keep the diagnostics rather than hide a finding on
 * an I/O error). Re-summarizes so the blocking/error/warning counts reflect the
 * suppression.
 *
 * Also applies the project's `.pi-lens.json` `rules.<id>.disable`/`select`
 * policy AFTER inline suppression / disposition so the same set of findings
 * the per-edit `dispatcher.ts` filters is what's rendered here. The policy
 * is passed in (built once per `formatFullMode` call, memoizing each config
 * owner) and reads each file's own owner — see `loadProjectRulePolicy(cwd)`.
 */
async function applyInlineSuppressionsToSummaries(
	summaries: FileDiagnosticSummary[],
	cwd: string,
	policyMap: RulePolicy | undefined,
	/**
	 * #1634: receives the rows a disposition mark hid, so the caller can state
	 * the count scoped to its severity. Inline `pi-lens-ignore` and rule-policy
	 * drops are not marks and are not added.
	 */
	dispositionDropped: WidgetDiagnostic[],
): Promise<FileDiagnosticSummary[]> {
	return Promise.all(
		summaries.map(async (summary) => {
			if (!summary.diagnostics.length) return summary;
			let content: string;
			try {
				content = await fs.readFile(summary.filePath, "utf8");
			} catch {
				// Inline suppression/disposition remains fail-open when the file cannot
				// be read, but project policy does not depend on content and must still
				// be applied so a fresh full-mode result cannot bypass `disable`/`select`.
				const policyKept = applyRulePolicy(summary.diagnostics, policyMap, {
					root: cwd,
					filePath: summary.filePath,
				});
				return policyKept.length === summary.diagnostics.length
					? summary
					: summarizeDiagnostics(
							summary.filePath,
							policyKept,
							summary.hasFinalSnapshot,
							summary,
						);
			}
			// #690/#3088: inline `pi-lens-ignore` → the same false-positive/
			// suppress/defer disposition filter the per-edit dispatch path applies
			// (dispatcher.ts) → the project's `.pi-lens.json` rule policy. mode=full
			// merges in diagnostics from a fresh LSP sweep/project scan that never
			// went through the dispatch path, so without this a disposed finding
			// reappears here. #3088 folded the three calls onto the shared
			// `applyFindingPolicy` seam, which the `source=lsp` probe lane now calls
			// too — one stack, one order, for every model-facing surface.
			const {
				kept: policyKept,
				inlineKept,
				disposed,
			} = applyFindingPolicy(summary.diagnostics, {
				cwd,
				filePath: summary.filePath,
				content,
				policyMap,
			});
			// #4638 review (F1/F10): the owner rule the post-write runner and the
			// probe already apply, asked only when the file carries jedi's row.
			const pythonKept = await applyDeclarationRule(
				summary.filePath,
				policyKept,
			);
			if (disposed.length < inlineKept.length) {
				const survivors = new Set(disposed);
				for (const d of inlineKept) {
					if (!survivors.has(d)) dispositionDropped.push(d);
				}
			}
			// Tag `flagged` diagnostics for the render loop (formatAllMode). Content
			// is already in hand here (unlike mode=all/delta's cache-only path), so
			// this is the one place the tag can be computed without adding I/O to
			// the "instant" modes.
			for (const d of pythonKept.kept) {
				// flagged is weak-anchored (module doc, diagnostic-dispositions.ts) so
				// the tag survives incidental edits to the flagged line itself.
				const { weak } = anchorsForDiagnostic(
					cwd,
					summary.filePath,
					d,
					content,
				);
				if (getDisposition(cwd, weak)?.disposition === "flagged") {
					(d as { flagged?: boolean }).flagged = true;
				}
			}
			if (pythonKept.kept.length === summary.diagnostics.length) {
				return summary;
			}
			return summarizeDiagnostics(
				summary.filePath,
				pythonKept.kept,
				summary.hasFinalSnapshot,
				summary,
			);
		}),
	);
}

function shouldUseCachedProjectDiagnostics(value: unknown): boolean {
	return value === "cached";
}

function shouldRefreshProjectDiagnostics(value: unknown): boolean {
	return value === "cheap" || value === "all";
}

/** True when full mode should include project-runner state at all (any non-none refreshRunners). */
function shouldIncludeProjectRunners(value: unknown): boolean {
	return shouldRefreshProjectDiagnostics(value) || value === "cached";
}

/**
 * Merge cache-derived diagnostics from the analyzer extractors (jscpd, madge,
 * gitleaks, knip …) into the scanned project snapshot: append to the existing
 * one (recording the runners), or synthesize a minimal snapshot when there was
 * no in-process scan. Returns the snapshot unchanged when there is nothing extra.
 */
function foldExtraDiagnosticsIntoSnapshot(
	snapshot: ProjectDiagnosticsSnapshot | undefined,
	extra: ProjectDiagnostic[],
	runners: string[],
	cwd: string,
): ProjectDiagnosticsSnapshot | undefined {
	if (extra.length === 0) return snapshot;
	if (snapshot) {
		const merged = new Set([...snapshot.runners, ...runners]);
		return {
			...snapshot,
			diagnostics: [...snapshot.diagnostics, ...extra],
			runners: [...merged],
		};
	}
	return {
		version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
		cwd,
		tier: "all",
		scannedAt: new Date().toISOString(),
		diagnostics: extra,
		filesScanned: 0,
		runners,
	};
}

async function getProjectDiagnosticsSnapshotForFullMode(
	cwd: string,
	options: {
		refreshRunners?: unknown;
		maxProjectFiles?: number;
		signal?: AbortSignal;
		files?: string[];
		includeGenerated?: boolean;
	},
): Promise<
	{ result: ProjectDiagnosticsSnapshot; scannedNow: boolean } | undefined
> {
	let loaded: ProjectDiagnosticsSnapshot | undefined;
	let rescan = shouldRefreshProjectDiagnostics(options.refreshRunners);
	if (!rescan && shouldUseCachedProjectDiagnostics(options.refreshRunners)) {
		// The cached snapshot is a cross-session cache; drop diagnostics for files
		// edited/deleted since the scan so a stale entry isn't replayed (#298).
		loaded = loadProjectDiagnosticsSnapshot(cwd);
		// #5258: a scan stored by an older version is scanned again, once: the
		// new scan is saved in the current version.
		rescan = !loaded && hasOutdatedProjectDiagnosticsSnapshot(cwd);
	}
	if (rescan) {
		loaded = await scanProjectDiagnostics({
			cwd,
			tier: "cheap",
			maxFiles: options.maxProjectFiles,
			signal: options.signal,
			files: options.files,
			includeGenerated: options.includeGenerated,
		});
	}
	if (!loaded) return undefined;
	// #3573: a fresh scan is reconciled too. Its `scannedAt` is taken after the
	// whole file loop, and it becomes the widget row's `observedAt`, so a file
	// rewritten while the scan was still running reads as older than its row and
	// no widget gate would ever drop it. The fingerprint of the bytes the rules
	// read settles it before the rows reach the widget.
	const reconciled = reconcileProjectDiagnosticsSnapshot(loaded);
	// #2154: what this gate DROPS was invisible — the count was computed and
	// thrown away, so a session that silently retired another session's rows
	// (the whole point of the content axis added this round) left no record
	// of having done so. Bounded by construction: at most one row per
	// mode=full call, and only when rows were actually retired — the shape
	// `lsp_authoritative_widget_retire` uses for the sibling arm.
	if (reconciled.staleDropped > 0) {
		logLatency({
			type: "phase",
			toolName: "lens_diagnostics",
			filePath: cwd,
			phase: "project_snapshot_rows_retired",
			durationMs: 0,
			metadata: {
				files: reconciled.staleDropped,
				rows:
					loaded.diagnostics.length - reconciled.snapshot.diagnostics.length,
				scannedAt: loaded.scannedAt,
				// #3573: which arm retired them, now that both are reconciled.
				arm: rescan ? "fresh" : "cached",
			},
		});
	}
	return { result: reconciled.snapshot, scannedNow: rescan };
}

// @delivery-surface: lens-diagnostics:mode-full
async function formatFullMode(
	cwd: string,
	severity: string,
	lspService: LSPServiceLike,
	cacheManager: CacheManager,
	options: {
		refreshRunners?: unknown;
		maxProjectFiles?: number;
		maxLspFiles?: number;
		signal?: AbortSignal;
		wallClockMs?: number;
		onProgress?: (completed: number, total: number) => void;
		onServerReady?: () => void;
		pathsScope?: PathsScope;
		nextWriteIndex?: () => number;
		/** Auxiliary servers the operator's configuration turns off (#4944). */
		excludeServerIds?: ReadonlySet<string>;
		/** #6418: per-target-file form of {@link excludeServerIds}. */
		excludeServerIdsForFile?: (
			filePath: string,
		) => ReadonlySet<string> | undefined;
		runtime?: import("../clients/runtime-coordinator.js").RuntimeCoordinator;
		/**
		 * #1107 phase 2 review: scan WITHOUT the generated/artifact NAME-
		 * heuristic filter — the actionable opt-out `generatedSkipNotice`
		 * points a user at. Default false.
		 */
		includeGenerated?: boolean;
		analysisRoot?: string;
		/** Delivery adapter whose callable tool names appear in advisories. */
		host?: LensToolHost;
		/** #5788 review N3: the calling session, whose blocker records it reads. */
		sessionId?: string;
		/** #6680: the parsed auxiliary params for the merged report. */
		auxiliaryParams?: ParsedAuxiliaryParams;
	} = {},
): Promise<{
	content: [{ type: "text"; text: string }];
	isError?: boolean;
	details: object;
}> {
	const runWorkspaceDiagnostics = lspService.runWorkspaceDiagnostics;
	if (typeof runWorkspaceDiagnostics !== "function") {
		return {
			content: [
				{
					type: "text" as const,
					text: "LSP service does not support project-wide workspace diagnostics.",
				},
			],
			details: { mode: "full", filesChecked: 0, lspUnavailable: true },
		};
	}
	const { signal, pathsScope, nextWriteIndex } = options;
	// #2535: advisories name the delivery host's callable tools; pi callers
	// omit host and keep the pi spelling.
	const host = options.host ?? "pi";
	const includeFile = createScopedFileFilter(cwd, pathsScope);
	// `paths` (#461): route the active scans at exactly the requested files
	// instead of walking the whole project. Three cases:
	// - files only → pass them as the explicit list (skips the walk). An EMPTY
	//   list (every requested file was missing) still passes through — both
	//   seams treat [] as "scan nothing", where undefined would trigger a full
	//   project walk that includeFile then filters to nothing (expensive no-op).
	// - any directory entry → fall back to the walk, narrowed by includeFile.
	//   Passing only the file entries would silently skip everything under the
	//   requested directories — an under-scan the caller can't detect.
	// - no paths → undefined, today's full walk.
	const explicitFiles =
		pathsScope && !pathsScope.hasDirectoryEntries
			? pathsScope.existingEntries
			: undefined;
	// #6547: bring the servers up to date with what other programs changed, and
	// learn whether the project is still the one the stored answers describe.
	// Before the scans below start: their CPU work would delay the sweep's first
	// request while this look waits for the disk.
	const { mayBeStale, diskStamp } = await lookBeforeAnswer(
		cwd,
		pathsScope?.existingEntries ?? [cwd],
		lspService,
		signal,
	);
	// #613: the heavyweight-analyzer fresh-fetch (below) used to be `await`ed
	// AFTER this Promise.all had already fully resolved — sequentially eating
	// into the SAME wall-clock ceiling (`FULL_SCAN_WALL_CLOCK_MS`) the LSP sweep
	// already spent, rather than sharing it concurrently as the old comment here
	// claimed. On a real project the LSP sweep alone can take 100+s, leaving the
	// analyzers almost no budget before the shared abort signal fires — killing
	// ALL of them (even unconditional ones like knip/jscpd/madge) before any
	// could complete. Building its promise here, alongside the sweep and cheap
	// scan, makes it genuinely concurrent — all three phases now race the SAME
	// signal from the same starting point instead of stacking.
	const projectRunnersRequested = shouldIncludeProjectRunners(
		options.refreshRunners,
	);
	const analyzersPromise = projectRunnersRequested
		? loadBootstrapClients().then((clients) =>
				fetchFreshProjectDiagnostics(cacheManager, cwd, clients, signal, {
					runtime: options.runtime,
					analysisRoot: options.analysisRoot,
				}),
			)
		: Promise.resolve<FreshProjectDiagnosticsResult>({
				diagnostics: [],
				runners: [],
				analyzed: [],
				authoritativeCoverage: [],
				// #1623: every heavyweight analyzer is ELIGIBLE for this project but
				// this call never asked for it (refreshRunners wasn't cheap/all/
				// cached) — the expensive fetch below deliberately never runs in
				// that case (see the comment above), but rendering total silence
				// here reads exactly as "ran clean", the false-empty #1623 exists to
				// close. `ANALYZER_IDS` (fresh-fetch.ts) is the single source of
				// truth for which lanes this covers — reuse it rather than
				// hand-listing ids here.
				cold: [...ANALYZER_IDS],
				coldReasons: Object.fromEntries(
					ANALYZER_IDS.map((id) => [id, notRequestedReason(host)]),
				),
				failed: [],
				timings: {},
			});
	// #6418: the sweep's exclusions are per target file; union the in-scope
	// sets so the summary names a scanner switched off for any file the sweep
	// checked, once.
	let sweptExcludedServerIds: Set<string> | undefined;
	const resolveExcludedForFile = options.excludeServerIdsForFile;
	const excludeServerIdsForFile = resolveExcludedForFile
		? (filePath: string): ReadonlySet<string> | undefined => {
				const ids = resolveExcludedForFile(filePath) ?? new Set<string>();
				// #6418: the sweep may visit files outside a requested directory
				// scope; only files inside the report scope extend its notice.
				if (includeFile(filePath)) {
					sweptExcludedServerIds ??= new Set<string>();
					for (const id of ids) sweptExcludedServerIds.add(id);
				}
				return ids;
			}
		: undefined;
	const [rawLspResults, projectScan, extracted] = await Promise.all([
		runWorkspaceDiagnostics.call(lspService, cwd, {
			maxFiles: options.maxLspFiles,
			signal,
			onProgress: options.onProgress,
			onServerReady: options.onServerReady,
			nextWriteIndex: options.nextWriteIndex,
			files: explicitFiles,
			diskStamp,
			mayBeStale,
			...(excludeServerIdsForFile
				? { excludeServerIdsForFile }
				: { excludeServerIds: options.excludeServerIds }),
		}),
		getProjectDiagnosticsSnapshotForFullMode(cwd, {
			...options,
			files: explicitFiles,
		}),
		analyzersPromise,
	]);
	const rawProjectSnapshot = projectScan?.result;
	if (extracted.analysisRootError) {
		return {
			content: [{ type: "text" as const, text: extracted.analysisRootError }],
			isError: true,
			details: {
				mode: "full",
				analysisRootError: extracted.analysisRootError,
				analysisRootValidation: extracted.analysisRootValidation,
			},
		};
	}
	const aborted = signal?.aborted ?? false;
	// #1640: before ANY consumer sees them — the footer reconcile, the widget
	// merge, the rendered counts — demote TypeScript errors on files tsserver
	// checked in its INFERRED project. Applied once, here, so a single seam
	// governs the whole sweep instead of each renderer learning the rule.
	//
	// #4532 (AGENTS.md defect shape 71): the sweep runs the environment-gap rule
	// too, inside `demoteInferredProjectSweepResults`, the sweep form of the one
	// pipeline the per-edit runner and `lsp_diagnostics` call (round 5, review
	// F3), so one file reads the same in all three.
	let lspResults = await demoteInferredProjectSweepResults(
		rawLspResults.filter((result) => includeFile(result.filePath)),
		cwd,
		lspService,
		// #1645 review F1: the sweep that produced these results is signal-bounded,
		// so the probe loop that post-processes them must be too.
		signal,
	);
	// #6637: the same `mayBeStale` value lsp_diagnostics uses. A result for a
	// file whose out-of-band look was incomplete is not covered, even when a live
	// server answered from its old dependency view. The real sweep marks these
	// itself; this keeps a service double's rows honest too.
	lspResults = lspResults.map((result) =>
		!result.timedOut && !result.error && mayBeStale(result.filePath)
			? {
					...result,
					timedOut: true,
					unconfirmedReason: "stale_risk" as const,
					staleRisk: true as const,
				}
			: result,
	);
	// #4638 review (F1): the sweep's answers still carry the server id here, so
	// the declaration's owner rule runs before the widget/store conversion that
	// drops it. `mode=full` and the `source=session` store it writes then see the
	// same filtered set the probe and post-write lanes already deliver.
	// The same pass counts what it withheld (#4638 r3 N2): the filtered report
	// names the rows instead of reading as "No issues" with only the ledger to
	// say otherwise. Collected per file in sweep order, so the aggregate's named
	// declaration does not depend on which walk finished first.
	const pythonSweep = await mapWithConcurrency(
		lspResults,
		PYTHON_DECLARATION_CONCURRENCY,
		async (result) => {
			const pythonKept = await applyDeclarationRule(
				result.filePath,
				result.diagnostics,
			);
			if (pythonKept.dropped === 0) return { result };
			return {
				result: { ...result, diagnostics: pythonKept.kept },
				withheld: pythonKept.declared && {
					count: pythonKept.dropped,
					declared: pythonKept.declared,
				},
			};
		},
	);
	lspResults = pythonSweep.map((entry) => entry.result);
	// Each project's rows are cited under that project's own declaration
	// (#4638 r4 F3).
	const withheldCompile = mergeWithheld(
		pythonSweep.map((entry) =>
			"withheld" in entry ? entry.withheld : undefined,
		),
	);
	// A result bound to a different document must not replace the current
	// widget state, even when it contains real diagnostics. Pull results may carry
	// a content hash without the push binding verdict, so verify that hash against
	// disk through the bounded async fallback above; unreadable files remain
	// unknown and retain the existing fail-open policy.
	const mismatchedLspResults = await findFullScanBindingMismatches(lspResults);
	// #630: `timedOut`/`error` means the per-file check never actually
	// completed or was inconclusive (#570's `touchFile().inconclusive`, or
	// this sweep's own outer per-file deadline/throw — see
	// `LSPWorkspaceDiagnosticResult`'s doc comment) — `diagnostics` is a
	// default-EMPTY placeholder in that case, not a confirmed clean. Partition
	// once here so BOTH the footer write (below, #571) and the merge into
	// `summaries` (further down) share the same confirmed/unconfirmed split.
	// Previously only the footer write excluded these; the merge still fed
	// the unfiltered `lspResults` in, so a timed-out file's placeholder `[]`
	// read as "0 diagnostics" — false-clean — in the rendered/`details`
	// output (#630).
	const confirmedLspResults = lspResults.filter(
		(result) =>
			!result.timedOut && !result.error && !mismatchedLspResults.has(result),
	);
	const fullyCoveredLspResults = confirmedLspResults.filter(
		(result) => (result.unconfirmedServerIds?.length ?? 0) === 0,
	);
	const partiallyCoveredLspResults = confirmedLspResults.filter(
		(result) => (result.unconfirmedServerIds?.length ?? 0) > 0,
	);
	const unconfirmedLspResults = lspResults.filter(
		(result) =>
			result.timedOut || result.error || mismatchedLspResults.has(result),
	);
	const authoritativeLspFiles = new Set<string>();
	const unreconciledFiles = new Set<string>();
	// Project rule policy (`.pi-lens.json` `rules.<id>.disable`/`select`) —
	// loaded once per mode=full call, BEFORE the footer write below and before
	// `projectSnapshot`/`projectDelta` are built, so `.diagnostics.length` on
	// both (which feeds `details.projectDiagnostics`/
	// `details.projectDiagnosticsDelta` as well as the merge into `summaries`)
	// is the POST-policy count. Threaded into
	// `applyInlineSuppressionsToSummaries` too (idempotent re-apply there) so
	// the merged summaries honor the same policy the per-edit dispatch path
	// applies. A project config read failure is treated as "no policy"
	// (defensive, matches the `applyInlineSuppressionsToSummaries` read-error
	// discipline).
	const policyMap = loadProjectRulePolicy(cwd);
	const unaskedFor = (filePath: string): ReadonlySet<string> =>
		unaskedServerIds(
			filePath,
			options.excludeServerIdsForFile?.(filePath) ?? options.excludeServerIds,
			WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
		);
	// #571: reconcile this scan's fresh, CONFIRMED per-file results into the
	// footer cache. A footer write is never allowed to fail the tool call, so
	// any unexpected throw is swallowed.
	// #6647: classify every result path in one pass; a loop of single-file
	// probes repeated the ancestor attribute reads and asked git once per file.
	const coveredRoles = detectFileRolesBatch(
		fullyCoveredLspResults.map((result) => result.filePath),
	);
	for (const [resultIndex, result] of fullyCoveredLspResults.entries()) {
		// The sweep names a file by its path identity and the widget store by the
		// writer's spelling, so both Sets and their readers key by identity
		// (#4689).
		const fileKey = normalizeMapKey(result.filePath);
		try {
			// #692: provenance label ONLY — must never affect `rule`/identity (see
			// `ConvertLspDiagnosticsOptions.scanOrigin`'s doc comment).
			const diagnostics = convertLspDiagnostics(
				result.diagnostics,
				result.filePath,
				{ scanOrigin: "lens_diagnostics_full" },
			);
			// #692: re-tag aux-sourced findings (ast-grep, opengrep, zizmor, typos)
			// with their real tool id + semantic policy — the same treatment the
			// per-edit dispatch runner gives them — so a scan-reconciled entry no
			// longer keeps tool "lsp". The retag is given no file content (it
			// runs on `result.diagnostics`/`result.filePath` from the sweep, not
			// the file body) — `detectFileRole` still classifies test files
			// correctly from the path alone (its content-based checks only refine
			// generated/stub detection), and native inline-suppression comments
			// were already applied upstream by `runWorkspaceDiagnostics`
			// (`applyAuxiliarySuppressions`), so an empty content string here is a
			// safe no-op re-check rather than a behavior gap.
			const retagged = retagAuxiliaryDiagnostics(
				diagnostics,
				result.diagnostics,
				"",
				{ cwd, fileRole: coveredRoles[resultIndex]! },
			);
			// #4459 review F2: the store is handed the POST-policy set, as every
			// other scan writer hands it (the per-edit dispatch, the correlated
			// write below). Handing it the raw sweep made a re-reported marked
			// finding read as "the mark no longer applies" (#3158 retention rule
			// 2): it replaced the disposition-tagged row, the correlated write then
			// dropped it, and the footer chip and mode=all lost the mark.
			const content = readFileContent(result.filePath);
			const { kept: policyKept } = applyFindingPolicy(retagged, {
				cwd,
				filePath: result.filePath,
				content: content ?? "",
				policyMap,
			});
			// #4638 review (F1/F10): the store is what `source=session` later serves,
			// so the owner rule runs before this write — and only for a file that
			// carries jedi's row.
			const pythonKept = await applyDeclarationRule(
				result.filePath,
				policyKept,
			);
			const retired = reconcileScanDiagnostics(
				result.filePath,
				pythonKept.kept,
				true,
				// The service reserves this token when the file enters the scan. The
				// fallback preserves compatibility with older test doubles/services.
				result.writeIndex ?? nextWriteIndex?.(),
				// #1093: for a result served from the workspace-diagnostics cache,
				// `observedAt` is when it was scanned, not now(), so a mode=full
				// that only re-serves the cache can't keep a resolved finding on
				// screen by re-arming the mtime gate. #3573: for a fresh result it
				// is the sweep's read of the file.
				result.observedAt,
				false,
				unaskedFor(result.filePath),
			);
			// A result rejected by the shared ordering guard is not authoritative
			// for delivery. Otherwise full mode hides the old widget row while
			// mode=all still serves it, creating a false clean/full disagreement.
			// Strict `=== true`: `undefined` (a double that predates the boolean
			// return) takes the unreconciled arm, never the retiring one.
			if (retired === true) {
				authoritativeLspFiles.add(fileKey);
			} else {
				unreconciledFiles.add(fileKey);
				recordDegradationOnce({
					kind: "diagnostic-retained-unreconciled",
					subject: `${path.resolve(result.filePath)}:lsp`,
					reason:
						"confirmed diagnostic result could not replace retained widget state",
				});
			}
		} catch {
			// Never let a footer-reconciliation hiccup fail the scan itself.
			unreconciledFiles.add(fileKey);
			recordDegradationOnce({
				kind: "diagnostic-retained-unreconciled",
				subject: `${path.resolve(result.filePath)}:lsp`,
				reason:
					"confirmed diagnostic result failed during widget reconciliation",
			});
		}
	}
	const scannedSnapshot = filterProjectDiagnosticsSnapshot(
		rawProjectSnapshot,
		includeFile,
	);
	// Heavyweight-analyzer findings (jscpd, madge, gitleaks, knip, govulncheck,
	// trivy, dead-code) — a FRESH run of each (#585), not a cache-only read:
	// mode=full is the "authoritative full picture" call, so a session_start-only
	// snapshot that can be hours stale in a long session is no longer good
	// enough. Safe to run concurrently with the LSP sweep: every one of these
	// analyzers has its own in-flight de-dupe guard (KnipClient/JscpdClient/
	// DeadCodeClient's `inFlight` map, SecurityScanClient.dedupeScan for
	// gitleaks/govulncheck/trivy — see fresh-fetch.ts's header), so a fresh
	// fetch here racing a concurrent session_start/turn_end pass over the same
	// tool JOINS that run instead of double-spawning it. `extracted` was already
	// computed above, in the SAME `Promise.all` as the LSP sweep (#613) — only
	// when the caller opted into project-runner state (otherwise it's the
	// `Promise.resolve({...})` stub from `analyzersPromise` above).
	// #2154: only ids whose client said it parsed a scan of this root this call
	// (`FreshProjectDiagnosticsResult.analyzed`). Every exclusion — a skipped
	// runner, a crash that still reported success, the cache-read test-runner
	// lane — is decided at the record site in fresh-fetch.ts, not re-derived
	// here; a second list of "which ids don't count" would be the mirror this
	// repo's single-source-of-truth rule forbids.
	const authoritativeRunnerIds = new Set(extracted.analyzed ?? []);
	const authoritativeRunnerCoverage = extracted.authoritativeCoverage ?? [];
	const foldedProjectSnapshot = foldExtraDiagnosticsIntoSnapshot(
		scannedSnapshot,
		extracted.diagnostics.filter((d) => includeFile(d.filePath)),
		extracted.runners,
		cwd,
	);
	const projectSnapshot = applyProjectRulePolicy(
		foldedProjectSnapshot,
		policyMap,
		cwd,
	);
	const projectDelta = applyProjectRulePolicy(
		filterProjectDiagnosticsDeltaReport(
			loadProjectDiagnosticsDeltaReport(cwd),
			includeFile,
		),
		policyMap,
		cwd,
	);
	// #630: only the CONFIRMED LSP results contribute diagnostics to the merge
	// — an unconfirmed (timed-out/errored) file's placeholder `[]` must not be
	// read as "0 issues, clean" via its LSP contribution. It can still
	// legitimately show diagnostics from widgetSummaries/project-runner state
	// below if those independently have entries for it.
	// #1993: files with a CONFIRMED, fully-covered LSP result are authoritative
	// - the fresh sweep replaces their widget-store state instead of merging
	// additively beside it.
	// #1993 review: retirement must be observable - if a future regression
	// makes the set falsely authoritative, findings would vanish silently.
	const authoritativeRetiredCount = getFileDiagnosticSummaries().filter(
		(summary) =>
			includeFile(summary.filePath) &&
			authoritativeLspFiles.has(normalizeMapKey(summary.filePath)) &&
			(summary.diagnostics?.length ?? 0) > 0,
	).length;
	if (authoritativeRetiredCount > 0) {
		logLatency({
			type: "phase",
			phase: "lsp_authoritative_widget_retire",
			filePath: "",
			durationMs: 0,
			metadata: { files: authoritativeRetiredCount },
		});
	}
	// #2154 v4 F2: the same rule for the runner arm, in the same shape as its
	// LSP sibling above — a retirement nobody can see is how a regression
	// deletes findings silently. Bounded by construction: at most one row per
	// mode=full call, and only when rows were actually retired.
	const retiredRunnerCounts = new Map<string, number>();
	const runnerRetiredRows = getFileDiagnosticSummaries()
		.filter((summary) => includeFile(summary.filePath))
		.reduce(
			(total, summary) =>
				total +
				(summary.diagnostics ?? []).filter((diagnostic) => {
					const retired =
						runnerRetirementDecision(
							diagnostic,
							summary.filePath,
							authoritativeRunnerIds,
							authoritativeRunnerCoverage,
						) === "retire";
					if (retired) {
						const runnerId = runnerIdOf(diagnostic);
						retiredRunnerCounts.set(
							runnerId,
							(retiredRunnerCounts.get(runnerId) ?? 0) + 1,
						);
					}
					return retired;
				}).length,
			0,
		);
	if (runnerRetiredRows > 0) {
		logLatency({
			type: "phase",
			phase: "runner_authoritative_widget_retire",
			filePath: "",
			durationMs: 0,
			metadata: {
				rows: runnerRetiredRows,
				runners: [...retiredRunnerCounts.keys()].join(","),
				coverage: authoritativeRunnerCoverage.map((entry) => ({
					runnerId: entry.runnerId,
					root: entry.root,
					files: entry.files.size,
				})),
			},
		});
	}
	for (const entry of authoritativeRunnerCoverage) {
		// #2962: a zero-file declaration retires nothing, so it must neither
		// write this row (a `runner_coverage_retired` row with count 0 would
		// report the opposite of what happened) nor BURN the once-per-session
		// claim — the session's first real coverage row would then be suppressed
		// by the call that proved no coverage. Its own observation is the
		// `runner-coverage-empty` ledger row raised at the fresh-fetch seam.
		if (entry.files.size === 0) continue;
		if (!claimPhaseOncePerSession("runner_coverage_retired", entry.runnerId)) {
			continue;
		}
		logLatency({
			type: "phase",
			phase: "runner_coverage_retired",
			filePath: "",
			durationMs: 0,
			metadata: {
				runnerId: entry.runnerId,
				count: retiredRunnerCounts.get(entry.runnerId) ?? 0,
			},
		});
	}
	const dispositionDropped: WidgetDiagnostic[] = [];
	let summaries = await applyInlineSuppressionsToSummaries(
		mergeDiagnosticsWithWidgetSummaries(
			getFileDiagnosticSummaries().filter((summary) =>
				includeFile(summary.filePath),
			),
			confirmedLspResults,
			projectSnapshot,
			projectDelta,
			authoritativeLspFiles,
			authoritativeRunnerIds,
			authoritativeRunnerCoverage,
			unaskedFor,
		),
		cwd,
		policyMap,
		dispositionDropped,
	);
	if (unreconciledFiles.size > 0) {
		summaries = summaries.map((summary) =>
			unreconciledFiles.has(normalizeMapKey(summary.filePath))
				? summarizeDiagnostics(
						summary.filePath,
						markUnreconciledFindings(summary.diagnostics),
						summary.hasFinalSnapshot,
						summary,
					)
				: summary,
		);
	}
	// #1888: the full-mode summary above is the first seam where every
	// producing lane is correlated. The earlier footer loop intentionally writes
	// only CONFIRMED LSP results, so an ast-grep backpressure failure left
	// project-scan (`ast-grep-napi`) findings visible to lens_diagnostics but
	// absent from the widget. Commit this same post-policy, post-suppression set
	// to the widget so its human-facing count cannot silently become single-lane.
	const parsedProjectScanObservedAt = projectSnapshot?.scannedAt
		? Date.parse(projectSnapshot.scannedAt)
		: undefined;
	const projectScanObservedAt =
		parsedProjectScanObservedAt !== undefined &&
		Number.isFinite(parsedProjectScanObservedAt)
			? parsedProjectScanObservedAt
			: undefined;
	for (const summary of summaries) {
		reconcileCorrelatedScanDiagnostics(
			summary.filePath,
			summary.diagnostics,
			nextWriteIndex?.(),
			projectScanObservedAt,
		);
	}
	const missingNote = pathsScopeMissingNote(pathsScope);
	// #630: mirrors `tools/lsp-diagnostics.ts`'s `unconfirmedReasonClause`/
	// `tallyConfirmation` semantic guarantee (never silently render
	// unconfirmed as clean), adapted to this tool's own aggregate-summary
	// shape rather than its per-file result shape. `confirmedLspResults` were
	// already excluded from the merge above, so an agent reading the summary
	// alone would otherwise see nothing for these files and could read that
	// as "0 diagnostics" — say explicitly which files the LSP sweep could not
	// confirm and why, distinguishing a hard error from a soft timeout the
	// same way #570 does upstream.
	const unconfirmedByReason = tallyUnconfirmedReasons(
		unconfirmedLspResults,
		mismatchedLspResults,
	);
	// #646: per-primary-server breakdown of the same confirmed/unconfirmed
	// tally — lets an agent see AT A GLANCE which server is responsible for
	// any unconfirmed files (e.g. "marksman: 0/34") instead of having to
	// cross-reference latency.log by hand. Computed unconditionally so it's
	// always available in `details` even on an all-confirmed sweep; only
	// rendered in the text note when more than one server is involved (with
	// a single server the breakdown is redundant with the totals already
	// stated).
	const lspServerBreakdown = tallyLspByPrimaryServer(
		confirmedLspResults,
		unconfirmedLspResults,
	);
	const serverBreakdownClause =
		lspServerBreakdown.size > 1
			? ` — by server: ${formatLspServerBreakdown(lspServerBreakdown)}.`
			: "";
	// #4403 round 4 (N3): a retry cannot change a denial, so a sweep whose
	// every unconfirmed file is a disabled primary does not suggest one.
	// #6098: nor can it change a project-trust refusal.
	// #6175: an unconfirmed auxiliary beside a no-diagnostics primary can still
	// answer on a retry, so its gap keeps the rerun advice.
	const needsAuxiliaryRerun = unconfirmedLspResults.some(
		(result) =>
			result.primaryNoDiagnostics === true &&
			(result.unconfirmedServerIds?.length ?? 0) > 0,
	);
	const retryClause =
		!needsAuxiliaryRerun &&
		[...unconfirmedByReason.keys()].every(
			(reason) =>
				reason === "primary_disabled" ||
				reason === "primary_trust_refused" ||
				reason === "no-diagnostics",
		)
			? ""
			: "; re-run mode=full to retry them";
	const noDiagnosticsResults = unconfirmedLspResults.filter(
		(result) => result.primaryNoDiagnostics === true,
	);
	const noDiagnosticsAnsweredServerIds = [
		...new Set(
			noDiagnosticsResults.flatMap((result) => result.answeredServerIds ?? []),
		),
	].sort((a, b) => Number(a > b) - Number(a < b));
	const noDiagnosticsDropped = noDiagnosticsResults.filter(
		(result) => (result.diagnostics?.length ?? 0) > 0,
	);
	const noDiagnosticsParts: string[] = [];
	if (noDiagnosticsAnsweredServerIds.length > 0) {
		noDiagnosticsParts.push(
			`${noDiagnosticsAnsweredServerIds.map((id) => `${id} answered`).join(", ")}`,
		);
	}
	if (noDiagnosticsDropped.length > 0) {
		const rows = noDiagnosticsDropped.reduce(
			(total, result) => total + (result.diagnostics?.length ?? 0),
			0,
		);
		const files = noDiagnosticsDropped
			.slice(0, 5)
			.map((result) => `${result.filePath} (${result.diagnostics?.length})`)
			.join(", ");
		const more =
			noDiagnosticsDropped.length > 5
				? ` and ${noDiagnosticsDropped.length - 5} more file(s)`
				: "";
		noDiagnosticsParts.push(
			`${rows} finding(s) from answering scanners left out of this merge, in ${files}${more}; to see them, run ${resolveLensToolName("lens_diagnostics", options.host ?? "pi") ?? "diagnostics"} source=lsp with the file as path`,
		);
	}
	const noDiagnosticsAnsweredNote =
		noDiagnosticsResults.length > 0
			? `\n\n⚠ No server checks this file (the server reports no diagnostics)${noDiagnosticsParts.length > 0 ? `; ${noDiagnosticsParts.join("; ")}` : ""}.`
			: "";
	const unconfirmedLspNote =
		unconfirmedLspResults.length > 0
			? `\n\n⚠ LSP sweep: ${confirmedLspResults.length} file(s) confirmed via LSP, ` +
				`${unconfirmedLspResults.length} unconfirmed (${formatUnconfirmedReasonClause(
					unconfirmedByReason,
				)})${serverBreakdownClause} — NOT the same as 0 diagnostics for: ${unconfirmedLspResults
					.slice(0, 20)
					.map((result) => result.filePath)
					.join(
						", ",
					)}${unconfirmedLspResults.length > 20 ? ", …" : ""}. These files' LSP contribution is excluded from this result${retryClause} (they may still show findings above from cached/project-runner state).${noDiagnosticsAnsweredNote}`
			: "";
	// Code-unit comparator (#1883): this list ships as the
	// `unconfirmedLspServerIds` structured field and as the lane names in the
	// agent-visible coverage note, so its order must be deterministic across
	// locales — localeCompare is deliberately avoided.
	const uncoveredScannerIds = [
		...new Set(
			partiallyCoveredLspResults.flatMap(
				(result) => result.unconfirmedServerIds ?? [],
			),
		),
	].sort((a, b) => Number(a > b) - Number(a < b));
	const auxiliaryCoverageNote =
		uncoveredScannerIds.length > 0
			? `\n\n⚠ Auxiliary coverage incomplete: ${uncoveredScannerIds.join(", ")} did not answer for ${partiallyCoveredLspResults.length} file(s). Findings from answering servers are included; this is not a clean verdict for the named scanner lane(s).`
			: "";
	const keptIds = new Set<string>();
	let keptRows = 0;
	const sweptKeys = new Set(
		lspResults.map((result) => normalizeMapKey(result.filePath)),
	);
	for (const summary of summaries) {
		if (!sweptKeys.has(normalizeMapKey(summary.filePath))) continue;
		const unasked = unaskedFor(path.resolve(summary.filePath));
		for (const d of summary.diagnostics) {
			if (d.serverId === undefined || !unasked.has(d.serverId)) continue;
			if (!matchesSeverity(d, severity)) continue;
			keptIds.add(d.serverId);
			keptRows++;
		}
	}
	const keptNote =
		keptRows > 0
			? `\n\n⚠ Not checked again by this run: ${keptRows} stored finding(s) from ${[...keptIds].sort((a, b) => Number(a > b) - Number(a < b)).join(", ")}, shown from an earlier check.`
			: "";
	// #4944: an auxiliary the operator turned off was never asked, so it is in
	// neither list above; say so, as `lsp_diagnostics` does ("Switched off, not
	// run"), so a sweep with no ast-grep rows is not read as an ast-grep result.
	// The switch names the auxiliary LSP server only: the project scan above
	// still reports `ast-grep-napi` rows under `--no-ast-grep`, so the note says
	// which ast-grep did not run. Code-unit order, for the same determinism as
	// the lane names above. #5287: an opt-in server the operator turned on is
	// named too ("Opt-in, not run by this check"), as `lsp_diagnostics` does.
	const summaryExcludedServerIds =
		sweptExcludedServerIds ??
		(options.excludeServerIdsForFile
			? options.excludeServerIdsForFile(explicitFiles?.[0] ?? cwd)
			: options.excludeServerIds);
	const notRunSentences = auxiliaryNotRunSentences(
		[...(summaryExcludedServerIds ?? [])].sort(
			(a, b) => Number(a > b) - Number(a < b),
		),
		"Switched off, not run (auxiliary LSP)",
	);
	const switchedOffNote =
		notRunSentences.length > 0 ? `\n\n${notRunSentences.join(" ")}` : "";
	// #646: primary-vs-auxiliary split of the raw LSP-sweep findings (before
	// they're merged into the widget-state summaries below), mirroring
	// `lsp_diagnostics`' "Primary findings"/"Auxiliary findings" separation —
	// so a page of ast-grep/opengrep/marksman noise never buries whether the
	// real language server itself found anything in this sweep.
	const lspPrimaryVsAuxiliary = tallyLspPrimaryVsAuxiliary(confirmedLspResults);
	logExtension({
		subsystem: "lsp-diagnostics",
		message: "lens_diagnostics verdict",
		metadata: {
			server: [
				...new Set(
					confirmedLspResults.map(
						(result) => primaryServerId(result.filePath) ?? "unknown",
					),
				),
			].join(","),
			primary: lspPrimaryVsAuxiliary.primary,
			auxiliary: lspPrimaryVsAuxiliary.auxiliary,
			total: lspPrimaryVsAuxiliary.primary + lspPrimaryVsAuxiliary.auxiliary,
			sources: [
				...new Set(
					confirmedLspResults.flatMap((result) =>
						(result.diagnostics ?? []).map(
							(diagnostic) => diagnostic.source ?? "unknown",
						),
					),
				),
			].slice(0, 5),
		},
	});
	const lspPrimaryVsAuxiliaryNote =
		lspPrimaryVsAuxiliary.primary + lspPrimaryVsAuxiliary.auxiliary > 0
			? `\n\nLSP sweep findings: ${lspPrimaryVsAuxiliary.primary} primary (language server), ` +
				`${lspPrimaryVsAuxiliary.auxiliary} auxiliary (ast-grep/opengrep/zizmor/typos/marksman/...).`
			: "";
	// #533/#585: a heavyweight analyzer (knip/jscpd/madge/gitleaks/govulncheck/
	// trivy/dead-code) that contributed nothing this run is either COLD (not
	// applicable to this project / tool unavailable — see fresh-fetch.ts's
	// per-analyzer gates) or genuinely clean; `cold` only ever lists the
	// former. Silently folding "not applicable" into "no issues found" would be
	// exactly the false-empty #533 is about. Named per #511/#514's
	// actionable-warning shape: say what's cold and what would warm it, only
	// when the caller actually asked for runner state (extracted.cold is
	// always [] otherwise).
	// #585: an aborted fresh-fetch (Escape / the mode=full wall-clock ceiling)
	// reports its still-in-flight analyzers separately from a genuine
	// not-applicable/unavailable skip — "stopped mid-scan, unknown" is a
	// different, more honest reason than "not applicable to this project", and
	// conflating them would suggest re-running mode=full is pointless when it
	// isn't (a re-run may well complete for that analyzer).
	const abortedIds = new Set(extracted.abortedIds ?? []);
	const genuinelyColdIds = extracted.cold.filter((id) => !abortedIds.has(id));
	const partialIds = extracted.partial ?? [];
	// #747: an unsafe analysis root (cwd at/above $HOME) skips ALL heavyweight
	// analyzers before anything spawns — rendering that as the per-analyzer
	// "not applicable / unavailable" list would send the caller chasing seven
	// wrong reasons. One note with the real one instead.
	// #1623: prefer the SPECIFIC reason captured at each gate
	// (`extracted.coldReasons`) over a generic guess — `formatNotRunEntry`
	// falls back to `warmTriggerFor` only for an id this call's `coldReasons`
	// doesn't cover (e.g. a caller-supplied `cold` list from an older cache
	// shape). Single formatter (extractors.ts) so this note's wording can't
	// drift from any other caller that renders the same `cold` list.
	// #1623 fix-round F5: the "not requested" (quick-mode) batch shares ONE
	// reason (`notRequestedReason`) across every id — `formatNotRunEntry`
	// repeating that same ~130-char sentence per id makes the note nearly
	// unreadable, and the "not applicable / unavailable this run" header
	// below is a dishonest label for it: these lanes ARE applicable and
	// available, this call just never asked for them. Render that batch as
	// its own compact note — bare ids, the shared reason stated once — and
	// keep the detailed per-id format for genuinely cold lanes, where each
	// id's reason really does differ (not a git repo vs binary unavailable
	// vs retry cooldown, ...).
	const coldNote = extracted.unsafeRoot
		? `\n\nheavyweight analyzers skipped: the analysis root resolves at or above the home directory, so a fresh knip/jscpd/madge/gitleaks/govulncheck/trivy/dead-code scan would walk every unrelated tree under it. Supply a project directory below the home ceiling. Absence of their findings is NOT a clean verdict.`
		: extracted.analysisRootError
			? `\n\nheavyweight analyzers skipped: ${extracted.analysisRootError}. Supply an existing project directory below the home ceiling. Absence of their findings is NOT a clean verdict.`
			: !projectRunnersRequested && genuinelyColdIds.length > 0
				? `\n\nnot run this call (quick mode): ${genuinelyColdIds.join(", ")}. ${notRequestedReason(host)}. Absence of their findings is NOT a clean verdict.`
				: genuinelyColdIds.length > 0
					? `\n\ncold (not applicable / unavailable this run): ${genuinelyColdIds
							.map((id) => formatNotRunEntry(id, extracted.coldReasons))
							.join(
								", ",
							)}. These analyzers have not contributed to this result — absence of their findings is NOT a clean verdict.`
					: "";
	const partialNote =
		partialIds.length > 0
			? `\n\n⚠ partial coverage (findings included): ${partialIds
					.map(
						(id) =>
							`${id} — ${extracted.partialReasons?.[id] ?? "coverage is incomplete"}`,
					)
					.join(
						", ",
					)}. Coverage is incomplete, so absence of findings is NOT a clean verdict.`
			: "";
	// #1004: unlike every other analyzer above (knip/jscpd/madge/gitleaks/
	// govulncheck/opengrep/trivy/dead-code all run a FRESH whole-project scan
	// per the fresh-fetch.ts header, so "clean" there really does mean "the
	// whole project was checked this call"), test-runner has no whole-project
	// run to trigger: its cache only ever reflects the (targeted,
	// cascade-aware) test file(s) touched by the MOST RECENT edit's turn_end
	// fire (`runtime-turn.ts`). Folding it into `runners`/`diagnostics` with no
	// distinguishing note — as opposed to when it's cold, which already gets
	// `coldNote` above — would let a caller mistake "test-runner ran
	// project-wide and is clean" for "it only ever saw the 2 files edited an
	// hour ago", exactly the false-empty/false-confidence #533 this whole
	// module exists to prevent. Fires whenever test-runner CONTRIBUTED
	// (`runners`), independent of whether it also has cold/failed entries this
	// call — a caller needs this caveat on every mode=full response where
	// test-runner findings are present, not only some.
	const testRunnerEditScopedNote = extracted.runners.includes("test-runner")
		? `\n\ntest-runner coverage is edit-scoped, NOT a full-project run: its findings only reflect the test file(s) touched by the most recent edit's turn_end fire, not a fresh whole-project test suite run (mode=full never re-runs the suite — see fresh-fetch.ts). Absence of test-runner findings elsewhere in the project is NOT a clean verdict, and presence here does not mean "just checked" — it may be from several turns ago.`
		: "";
	const failedAnalyzers = extracted.failed ?? [];
	const failedNote =
		failedAnalyzers.length > 0
			? `\n\nfailed (ran, but no trustworthy result): ${failedAnalyzers
					.map(({ id, summary }) => `${id} — ${summary}`)
					.join(
						", ",
					)}. These analyzers were not cached and will be retried; absence of their findings is NOT a clean verdict.`
			: "";
	// #747/#250: the cheap project-diagnostics scan (scanProjectDiagnostics) and
	// the LSP workspace sweep (collectWorkspaceDiagnosticFiles) both refuse to
	// WALK from a cwd at/above $HOME — from there, walking would enumerate every
	// unrelated tree under home. An explicit `paths` file list (explicitFiles)
	// bypasses both walks, so it is never unsafe. Their empty results in that
	// case are "walked nothing", not "clean" — say so, matching the fresh-fetch
	// unsafeRoot note above.
	// By real path on both sides, the same verdict the two walks reach (#4911).
	const walkUnsafeRoot =
		explicitFiles === undefined &&
		isAtOrAboveHomeDir(realpathOrResolve(cwd), realpathOrResolve(os.homedir()));
	const walkUnsafeRootNote = walkUnsafeRoot
		? `\n\nproject file walk skipped: the working directory resolves at or above the home directory, so the cheap project scan and the LSP workspace sweep would each enumerate every unrelated tree under it. Re-run from inside a project directory. Absence of their findings is NOT a clean verdict.`
		: "";
	// #784: the cheap project scan's `scanTruncated` flag (#760) reached this
	// seam already but nothing rendered it, so a capped scan read as a
	// complete clean sweep. Say so explicitly, same wording the MCP
	// `pilens_project_scan` tool uses.
	const scanTruncatedNoticeText = projectSnapshot
		? scanTruncationNotice(projectSnapshot)
		: undefined;
	const scanTruncatedNote = scanTruncatedNoticeText
		? `\n\n${scanTruncatedNoticeText}`
		: "";
	// #1107 phase 2: same "reached the seam, nothing rendered it" gap as #784
	// above, for the generated-name/dir skip counters.
	const generatedSkipNoticeText = projectSnapshot
		? generatedSkipNotice(projectSnapshot, host)
		: undefined;
	const generatedSkipNote = generatedSkipNoticeText
		? `\n\n${generatedSkipNoticeText}`
		: "";
	// #1623: the cheap in-process project scan (tree-sitter/fact-rules/
	// ast-grep) is a THIRD lane `coldNote` never covers (it isn't one of
	// `ANALYZER_IDS` — that list is fetch-fetch.ts's heavyweight analyzers
	// only). It has three distinct states, all of which must render — the
	// fix-round F2 finding: with `refreshRunners=cached` and no snapshot ever
	// written yet, BOTH of the two notes below used to stay empty (one gated
	// on `scannedAt` being present, the other on the "not requested" branch
	// this call isn't in), so the original #1623 silence survived in exactly
	// this mode. `cheapScanScannedAtMs` centralizes the one bit every branch
	// needs: whether the stored snapshot has a usable timestamp (#1623
	// fix-round F4 — a corrupt/missing `scannedAt` must not compute a NaN
	// age, mirroring `./cache.ts`'s `Number.isFinite` guard).
	const cheapScanScannedAtMs = rawProjectSnapshot?.scannedAt
		? Date.parse(rawProjectSnapshot.scannedAt)
		: undefined;
	const cheapScanStatusNote = !projectRunnersRequested
		? `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): not run this call (${notRequestedReason(host)}).`
		: options.refreshRunners === "cached"
			? projectScan?.scannedNow
				? "\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): run this call — the stored scan came from another pi-lens version."
				: cheapScanScannedAtMs !== undefined &&
					  Number.isFinite(cheapScanScannedAtMs)
					? `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): served from cache, ${formatCacheAgeOld(
							Date.now() - cheapScanScannedAtMs,
						)} — not re-run this call.`
					: `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): not run (no cached scan; refresh with refreshRunners=cheap/all to populate).`
			: "";
	const abortedNote =
		abortedIds.size > 0
			? `\n\nstopped mid-scan (still running in the background, not reflected in this result): ${[
					...abortedIds,
				].join(
					", ",
				)}. Not a clean verdict for these — re-run mode=full to pick up their result once it's cached.`
			: "";
	// #585: mode=full now fetches these analyzers fresh rather than reading a
	// possibly-stale session_start cache — say so honestly, with per-analyzer
	// elapsed time, since this can legitimately take a while (trivy's own
	// ~180s ceiling).
	// #1623: `extracted.cachedAgeMs` marks ids that are a cache-read BY DESIGN
	// (today, only test-runner — see fresh-fetch.ts) rather than a fresh
	// execution this call. Exclude those from "fetched fresh" below — folding
	// a cache replay into the same list as a genuine run is exactly the
	// misread the second #1623 dogfood pass reported (a cached result read as
	// "just ran"). They get their own note with an actual age instead.
	const cachedAgeMs = extracted.cachedAgeMs ?? {};
	const timingEntries = Object.entries(extracted.timings ?? {}).filter(
		([id]) => !(id in cachedAgeMs),
	);
	const freshNote =
		timingEntries.length > 0
			? `\n\nfetched fresh this call: ${timingEntries
					.map(([id, ms]) => `${id} (${Math.round(ms)}ms)`)
					.join(", ")}.`
			: "";
	const cachedAgeEntries = Object.entries(cachedAgeMs);
	const cachedAgeNote =
		cachedAgeEntries.length > 0
			? `\n\nserved from cache this call (not re-run): ${cachedAgeEntries
					.map(([id, ms]) => `${id} (${formatCacheAgeOld(ms)})`)
					.join(", ")}.`
			: "";
	// coldRunners always lands in details (even when empty) so a caller can
	// reliably check "were any extractors cold" without a presence check.
	// analyzerTimingsMs surfaces the #585 fresh-fetch elapsed time per
	// analyzer that actually ran this call (empty when refreshRunners opted
	// out of runner state entirely).
	// #6680: every trailing disclosure is computed BEFORE the body renders
	// and rides inside formatAllMode's budget assembly as reserved lines —
	// the old post-hoc fit shed body lines after the body had already
	// budgeted (and counted) itself, silently.
	const timedOut =
		(signal as (AbortSignal & { reason?: { name?: string } }) | undefined)
			?.reason?.name === "TimeoutError";
	const abortedPrefix = aborted
		? timedOut
			? `\n\n⚠ Scan exceeded its ${Math.round((options.wallClockMs ?? 0) / 1000)}s time budget and was stopped — results are partial. ` +
				"Narrow it with maxLspFiles, or raise PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS."
			: "\n\n⚠ Scan cancelled before completion — results are partial. " +
				"Re-run with a smaller maxLspFiles to finish within budget."
		: "";
	const trailingNotesText =
		unconfirmedLspNote +
		auxiliaryCoverageNote +
		keptNote +
		switchedOffNote +
		lspPrimaryVsAuxiliaryNote +
		partialNote +
		coldNote +
		testRunnerEditScopedNote +
		failedNote +
		walkUnsafeRootNote +
		scanTruncatedNote +
		generatedSkipNote +
		abortedNote +
		freshNote +
		cachedAgeNote +
		cheapScanStatusNote +
		missingNote;
	const withheldText = withheldCompileNote(withheldCompile);
	const formatted = await formatAllMode(
		cwd,
		severity,
		summaries,
		{
			mode: "full",
			lspFilesChecked: rawLspResults.length,
			partial: aborted,
			projectDiagnostics:
				projectSnapshot === undefined
					? undefined
					: {
							tier: projectSnapshot.tier,
							filesScanned: projectSnapshot.filesScanned,
							diagnostics: projectSnapshot.diagnostics.length,
							runners: projectSnapshot.runners,
						},
			projectDiagnosticsDelta:
				projectDelta === undefined
					? undefined
					: {
							diagnostics: projectDelta.diagnostics.length,
							sources: projectDelta.sources,
							turnIndex: projectDelta.turnIndex,
						},
		},
		0,
		pathsScope,
		{
			dropped: dispositionDropped,
			// #1617: the #1616 suppressed-bucket rule applied to the analyzers —
			// a finding marked false-positive/won't-fix drops out of
			// `diagnostics` (fresh-fetch.ts's `record()`), and the drop stays
			// visible as a count. Review-round F4 (#1625): per-lane attribution
			// ("gitleaks 2, knip 1") says WHICH analyzer's marks are doing the
			// suppressing. A lane that's 100% suppressed still won't appear in
			// `runners`/`cold` as distinct from "ran clean" — #1623's territory.
			analyzers: extracted.dispositionSuppressed ?? 0,
			analyzersByLane: extracted.dispositionSuppressedByLane ?? {},
		},
		// #5788 review U09A: the unchecked note names the caller's settle tool,
		// as mode=all does. Every stalePaths read sits behind `!isFullMode`, so
		// only the host changes.
		{ stalePaths: [], host },
		// #5258: the sweep's part of the report's clean claim. A swept file is
		// proven only by a fully covered row; any other row, and the whole sweep
		// when the abort or the time budget cut it short, proves nothing.
		{
			proven: fullyCoveredLspResults.map((result) => result.filePath),
			swept: lspResults.map((result) => result.filePath),
			stopped: aborted,
			incompleteLanes: [
				...(extracted.failed ?? []).map((item) => item.id),
				...(extracted.partial ?? []),
				...Object.keys(projectSnapshot?.partialRunners ?? {}),
				...(extracted.abortedIds ?? []),
				...(extracted.aborted ? ["aborted"] : []),
				// #6536: a capped project scan never looked at the rest.
				...(projectSnapshot?.scanTruncated ? ["scan-truncated"] : []),
			],
		},
		blockerRecordsFor(options.runtime?.blockers, {
			host: options.host ?? "pi",
			cwd,
			sessionId: options.sessionId,
		}),
		{
			params: options.auxiliaryParams ?? defaultAuxiliaryParams(),
			// #6680: the trailing disclosures ride inside the body's own
			// budget assembly (reserved lines), so the final counts are exact.
			trailingText:
				(withheldText ? `\n\n${withheldText}` : "") +
				abortedPrefix +
				trailingNotesText,
		},
	);
	// #4638 r3 (N2): every return below builds on `result`, so the disclosure of
	// rows the declaration withheld is added once, here, to details (its text
	// rides in `trailingText` above, inside the budget assembly).
	const result = withheldText
		? {
				...formatted,
				details: { ...formatted.details, withheldCompile },
			}
		: formatted;
	const resultWithCold = {
		...result,
		details: {
			...result.details,
			coldRunners: extracted.cold,
			partialRunners: [
				...new Set([
					...partialIds,
					...Object.keys(projectSnapshot?.partialRunners ?? {}),
				]),
			],
			// #1623: the specific reason each cold id was skipped (single source
			// of truth: extractors.ts's `formatNotRunEntry` renders the same map
			// into the text note above) — lets a caller check WHY without parsing
			// text.
			coldReasons: extracted.coldReasons ?? {},
			failedAnalyzers,
			analyzerTimingsMs: extracted.timings,
			// #1634: every lane the call filtered — the sweep's and the
			// analyzers' — in one count, the one the text states.
			dispositionSuppressed:
				(result.details as { dispositionSuppressed?: number })
					.dispositionSuppressed ?? 0,
			dispositionSuppressedByLane: extracted.dispositionSuppressedByLane ?? {},
			// #1623: ms-old each cache-read-by-design lane's data was (today, only
			// test-runner) — lets a caller distinguish "just ran" from "served
			// from cache" without parsing the text note.
			analyzersCachedAgeMs: cachedAgeMs,
			analyzersAborted: extracted.aborted ?? false,
			analyzersAbortedIds: extracted.abortedIds ?? [],
			// #747: true when the fresh fetch refused an at-or-above-$HOME root —
			// lets a caller distinguish "skipped for safety" from per-analyzer
			// cold reasons without parsing the text note.
			// This is the fetch seam's explicit-root policy. The cwd walk below is
			// intentionally separate: it answers a different root question.
			analyzersUnsafeRoot:
				extracted.analysisRootValidation?.state === "unsafe" ||
				extracted.unsafeRoot === true,
			analysisRootValidation: extracted.analysisRootValidation,
			// #747: true when the cwd resolved at/above $HOME so the cheap project
			// scan and the LSP workspace sweep both refused to walk — lets a caller
			// distinguish "walked nothing for safety" from a genuinely clean sweep.
			projectWalkUnsafeRoot: walkUnsafeRoot,
			// #630: confirmed/unconfirmed LSP-sweep tally, mirroring
			// `lsp_diagnostics`' confirmation state — lets a caller check "were
			// any files unconfirmed" without re-deriving it from the text.
			lspFilesConfirmed: confirmedLspResults.length,
			lspFilesUnconfirmed: unconfirmedLspResults.length,
			lspFilesPartiallyCovered: partiallyCoveredLspResults.length,
			unconfirmedLspServerIds: uncoveredScannerIds,
			unconfirmedLspFiles: unconfirmedLspResults.map(
				(result) => result.filePath,
			),
			// #646: per-primary-server breakdown of the same tally, plus the
			// primary/auxiliary findings split — mirrors `lsp_diagnostics`'
			// per-server reporting granularity (always present, even when every
			// server confirmed cleanly, so a caller can check it unconditionally).
			lspServerBreakdown: Object.fromEntries(lspServerBreakdown),
			lspPrimaryDiagnosticsCount: lspPrimaryVsAuxiliary.primary,
			lspAuxiliaryDiagnosticsCount: lspPrimaryVsAuxiliary.auxiliary,
			// #784: lets a caller check "was the cheap project scan truncated"
			// without parsing the text note.
			projectScanTruncated: projectSnapshot?.scanTruncated ?? false,
			// #1107 phase 2: same machine-readable convention, for the
			// generated-name/dir skip counters.
			...(projectSnapshot?.generatedFileSkips
				? { projectGeneratedFileSkips: projectSnapshot.generatedFileSkips }
				: {}),
			...(projectSnapshot?.generatedNameOnlySkips
				? {
						projectGeneratedNameOnlySkips:
							projectSnapshot.generatedNameOnlySkips,
					}
				: {}),
			...(projectSnapshot?.generatedDirSkips
				? { projectGeneratedDirSkips: projectSnapshot.generatedDirSkips }
				: {}),
		},
	};
	// Stopped mid-scan: the results above are whatever completed before the abort.
	// Tell the agent so it doesn't read a partial sweep as "clean" (#341). The
	// abort is either a user/turn cancel (Escape) or the wall-clock ceiling firing
	// (AbortSignal.timeout → TimeoutError), which guarantees the scan can't hang
	// indefinitely — distinguish them so the agent knows whether to just re-run.
	if (aborted) {
		return {
			content: [
				{
					type: "text" as const,
					text: resultWithCold.content[0].text,
				},
			],
			details: { ...resultWithCold.details, timedOut },
		};
	}
	return resultWithCold;
}

async function projectResolvedCwd(
	summary: FileDiagnosticSummary,
	cwd: string,
): Promise<FileDiagnosticSummary> {
	// #2777 O1: the whole three-way lookup lives on the LSP seam now. A file
	// with no primary LSP server is `undefined` here by construction, and
	// formatAllMode renders that row without a cwd term (N1) — the literal
	// `cwd=undefined` cannot be produced.
	const resolvedCwd = await resolveLspCwdForFile(summary.filePath, cwd);
	return {
		...summary,
		...(resolvedCwd === undefined ? {} : { resolvedCwd }),
		diagnostics: summary.diagnostics ?? [],
	};
}

/** Files a report names as not checked before it says `+N more`. */
const MAX_UNCHECKED_NAMED = 5;

/**
 * #5287: the line a file-diagnostics report ends with for files whose check
 * never completed (`FileDiagnosticSummary.uncheckedReason`): a kind nothing
 * can check, a generated file, `--no-lsp` TypeScript, a primary still running.
 * "No issues" is a statement about checked files only, so these are named, with
 * their reasons, instead of being counted into it. Empty when every file was
 * checked. Bounded: at most {@link MAX_UNCHECKED_NAMED} files are named.
 */
function uncheckedFilesLine(
	summaries: readonly FileDiagnosticSummary[],
	cwd: string,
	host: LensToolHost = "pi",
): string {
	const unchecked = summaries.filter((s) => s.uncheckedReason !== undefined);
	if (unchecked.length === 0) return "";
	const shown = unchecked.slice(0, MAX_UNCHECKED_NAMED);
	const named = shown.map(
		(s) =>
			`${toDisplayPath(toProjectRelativePath(s.filePath, cwd))}: ${s.uncheckedReason}`,
	);
	const more = unchecked.length - named.length;
	// #5784, #5788 review F1: the delivery gate's sentence for the file's
	// blocking rows a carry marked as from an earlier check, read off each
	// row's marker: a row a check found fresh on the latest write gets none,
	// and each marked row names its own settle path.
	const notes = shown.flatMap((s) => {
		const display = toDisplayPath(toProjectRelativePath(s.filePath, cwd));
		const note = unconfirmedBlockerNote(
			s.diagnostics.filter(isBlocking),
			display,
			{ on: "its latest write", host },
		);
		return note === undefined ? [] : [`\n  ${display}: ${note}`];
	});
	return `⚠ ${unchecked.length} file${unchecked.length === 1 ? "" : "s"} not checked, so no findings is not a clean result: ${named.join("; ")}${more > 0 ? `; +${more} more` : ""}.${notes.join("")}`;
}

/**
 * #5788 review F6: the blocker records behind the session read's all-clear
 * (`admitSessionAllClear`); none without a runtime (the MCP route before a
 * session, a harness). Review N3: only this session's records, as every
 * turn-end read of the map (#4921). Review N1: only the rows that survive the
 * agent's dispositions, through the turn end's own policy
 * (`applyInlineBlockerPolicy`), so a blocker marked false-positive does not
 * hold back the all-clear; an unstructured record has no rows to mark and
 * stays held.
 */
function blockerRecordsFor(
	blockers:
		| Pick<
				import("../clients/blocker-ledger.js").BlockerLedger,
				"getInlineBlockersSnapshot"
		  >
		| undefined,
	args: { host: LensToolHost; cwd: string; sessionId: string | undefined },
): NonNullable<Parameters<typeof formatAllMode>[9]> {
	const records = (
		blockers?.getInlineBlockersSnapshot({ sessionId: args.sessionId }) ?? []
	).flatMap((held) => {
		const policy = applyInlineBlockerPolicy(held, args.cwd);
		if (policy.body === undefined) return [];
		return [
			{
				filePath: held.filePath,
				...(!policy.unstructured && { diagnostics: policy.keptDiagnostics }),
			},
		];
	});
	return { records, host: args.host };
}

// @delivery-surface: lens-diagnostics:mode-all
async function formatAllMode(
	cwd: string,
	severity: string,
	summaries: FileDiagnosticSummary[] = getFileDiagnosticSummaries(),
	detailOverrides: Record<string, unknown> = { mode: "all" },
	staleDropped = 0,
	pathsScope?: PathsScope,
	/**
	 * mode=full only: the rows its policy pass dropped for a mark, and what the
	 * fresh analyzers dropped for one, per lane.
	 */
	fullModeDisposition: {
		dropped: readonly WidgetDiagnostic[];
		analyzers: number;
		analyzersByLane: Record<string, number>;
	} = { dropped: [], analyzers: 0, analyzersByLane: {} },
	sessionEvidence?: { stalePaths: readonly string[]; host: LensToolHost },
	/**
	 * mode=full only (#5258): the files this call's sweep fully confirmed, every
	 * file it swept, and whether it was cut short. The report's clean claim
	 * speaks for the swept files too, so one the sweep did not prove withholds
	 * it even when the session cache held the file as checked.
	 */
	fullModeSweep?: {
		proven: readonly string[];
		swept: readonly string[];
		stopped: boolean;
		/** Analyzer lanes that failed, ran partially or were aborted. */
		incompleteLanes: readonly string[];
	},
	/**
	 * #5788 review F6: the commit gate's blocker records
	 * (`BlockerLedger.getInlineBlockersSnapshot`) and the host that words
	 * them. A scan can clear the session cache while a record still holds a
	 * blocker, so the delivery gate withholds the all-clear over one.
	 */
	blockerRecords?: {
		records: readonly {
			filePath: string;
			diagnostics?: readonly UnconfirmedBlockerRow[];
		}[];
		host: LensToolHost;
	},
	/**
	 * #6680: the parsed auxiliary params and the body char budget (mode=full
	 * reserves its trailing disclosures inside {@link MAX_OUTPUT_CHARS}).
	 */
	auxiliary?: {
		params: ParsedAuxiliaryParams;
		maxChars?: number;
		/** Reserved trailing disclosures (mode=full): rendered inside the budget, never dropped, and counted by the final assembly. */
		trailingText?: string;
	},
): Promise<{ content: [{ type: "text"; text: string }]; details: object }> {
	// mode=full already actively scanned exactly the requested paths, so a zero
	// result there IS a legitimate clean read — the cache-only note only applies
	// to delta/all, which is why this is gated on detailOverrides.mode !== "full".
	const isFullMode = (detailOverrides as { mode?: string }).mode === "full";

	const includeFile = createScopedFileFilter(cwd, pathsScope);
	// Cached summaries predate marks. Every cache-only surface re-applies
	// dispositions through the shared applyCachedDispositions seam — strict
	// false-positive anchors against current content when the file is
	// unchanged since observation, weak-only fallback otherwise.
	const policyMap = loadProjectRulePolicy(cwd);
	// #1634 criterion 4: what marks hide is counted and said, scoped to the
	// requested paths and severity like the rows themselves. Without it a file
	// whose findings the agent marked after a mode=full read "No issues ✓" a
	// minute after that sweep listed them. mode=full counts its own policy
	// pass's drops (its summaries arrive filtered to the requested paths) plus
	// the fresh analyzers'; mode=all counts the rows a mark tagged in the store
	// (the footer's `suppressed: N`) plus what its cache-only disposition pass
	// drops now.
	const inScope = (rows: readonly WidgetDiagnostic[]) =>
		rows.reduce((n, d) => n + (matchesSeverity(d, severity) ? 1 : 0), 0);
	const sweepSuppressed = isFullMode ? inScope(fullModeDisposition.dropped) : 0;
	const lanes: string[] = [];
	for (const [id, count] of Object.entries(
		fullModeDisposition.analyzersByLane,
	)) {
		if (count > 0) lanes.push(`${id} ${count}`);
	}
	const suppressedBreakdown =
		lanes.length > 0 ? `analyzer lanes: ${lanes.join(", ")}` : undefined;
	let dispositionSuppressed = sweepSuppressed + fullModeDisposition.analyzers;
	const dispositioned = isFullMode
		? summaries
		: summaries.map((s) => {
				const diagnostics = s.diagnostics ?? [];
				const kept = applyCachedDispositions(diagnostics, cwd, s.filePath);
				const policyKept = applyRulePolicy(kept, policyMap, {
					root: cwd,
					filePath: s.filePath,
				});
				if (includeFile(s.filePath)) {
					dispositionSuppressed +=
						inScope(getSuppressedDiagnostics(s.filePath)) +
						inScope(diagnostics) -
						inScope(kept);
				}
				if (
					policyKept.length === kept.length &&
					kept.length === diagnostics.length
				)
					return s;
				return summarizeDiagnostics(
					s.filePath,
					policyKept,
					s.hasFinalSnapshot,
					s,
				);
			});
	// #1641: the single chokepoint both mode=all (cache-only `summaries`) and
	// mode=full (widget cache merged with a FRESH LSP sweep, above) converge
	// through — a fresh sweep's server can still be citing its own stale
	// in-memory document, so gating only the cached half would miss exactly
	// the live incident this issue reports. Runs AFTER dispositions/rule
	// policy (not before): a finding a mark or a `.pi-lens.json` rule policy
	// already dropped is not being served, so it must never trigger a resync
	// or a `diagnostic_past_eof` telemetry record on this call.
	const eofGated = dispositioned.map((s) => {
		const { diagnostics, demotedCount } = demotePastEofDiagnostics({
			store: "lens_diagnostics",
			cwd,
			filePath: s.filePath,
			diagnostics: s.diagnostics ?? [],
			resync: resyncDocumentOnPastEof,
		});
		if (demotedCount === 0) return s;
		return summarizeDiagnostics(s.filePath, diagnostics, s.hasFinalSnapshot, s);
	});
	const visibleSummaries = eofGated.filter((s) => includeFile(s.filePath));
	// Scope and policy govern evidence notes too: a suppressed or unrelated
	// demotion must not contaminate a requested-path result.
	const visibleDiagnostics = visibleSummaries.flatMap(
		(s) => s.diagnostics ?? [],
	);
	const dependencyDemoted = visibleDiagnostics.filter(
		(d) => d.stale && d.staleReason === "dependency-drift",
	).length;
	// #2275: footer-capped rows remain evidence here, after policy and scope.
	const footerCapped = visibleDiagnostics.filter(
		(d) => d.footerRetired === true,
	).length;
	// The omitted-as-stale count is part of the session verdict line below, which
	// states the reasons once; `mode=full` passes no stale count.
	const staleNote =
		(dependencyDemoted > 0
			? ` (${dependencyDemoted} blocking finding${dependencyDemoted === 1 ? "" : "s"} demoted to [stale] — an imported file changed since; re-run to confirm)`
			: "") +
		(footerCapped > 0
			? ` (${footerCapped} demoted finding${footerCapped === 1 ? "" : "s"} capped after ${DEPENDENCY_DRIFT_MAX_DELIVERIES} unconfirmed deliveries — no longer shown in the pi-lens footer, still listed here; re-run to confirm)`
			: "");

	// #6680: the auxiliary plan over the post-severity population. The
	// tallies below (`s.blocking`/`errors`/`warnings`) stay PRE-plan, so
	// `cleanVerdict` and the summary counts never read a summarized or
	// filtered row as gone; only the per-row listing drops them.
	const auxParams = auxiliary?.params ?? defaultAuxiliaryParams();
	const auxMaxChars = auxiliary?.maxChars ?? MAX_OUTPUT_CHARS;
	const auxAdapted = visibleSummaries.flatMap((s) =>
		(s.diagnostics ?? [])
			.filter((d) => matchesSeverity(d, severity))
			.map((d) => ({
				row: d,
				file: s.filePath,
				severity: d.severity,
				tool: d.tool,
				source: d.source,
				serverId: d.serverId,
				rule: d.rule,
				flagged: d.flagged,
				semantic: d.semantic,
				message: d.message,
			})),
	);
	const auxRuleFiltered = applyAuxiliaryRuleFilter(auxAdapted, auxParams);
	const auxPartition = partitionAuxiliaryRows(
		auxRuleFiltered.kept,
		auxParams,
		cwd,
	);
	const auxKeptRows = new Set(
		auxParams.effectiveMode === "full"
			? auxRuleFiltered.kept.map((entry) => entry.row)
			: [...auxPartition.primary, ...auxPartition.promoted].map(
					(entry) => entry.row,
				),
	);
	const auxSummaryRows =
		auxParams.effectiveMode === "summary" ? auxPartition.rest : [];
	const auxSummary = buildAuxiliarySummary(auxSummaryRows);
	const auxSummaryBlock = buildAuxiliarySummaryBlock(
		auxSummaryRows,
		auxSummary,
		auxParams,
		resolveLensToolName("lens_diagnostics", sessionEvidence?.host ?? "pi"),
	);
	const auxFilteredCount = auxRuleFiltered.kept.filter((entry) =>
		isAuxiliaryRow(entry),
	).length;
	const auxInlineKeptCount = auxRuleFiltered.kept.filter(
		(entry) => isAuxiliaryRow(entry) && auxKeptRows.has(entry.row),
	).length;
	const auxPlanOmittedErrors = auxAdapted.filter(
		(entry) =>
			!auxKeptRows.has(entry.row) &&
			(entry.row.severity === "error" || entry.row.semantic === "blocking"),
	).length;
	const auxDetailsBase = {
		auxiliaryMode: auxParams.effectiveMode,
		auxiliarySummary: auxSummary,
		...(auxRuleFiltered.filteredOutCount > 0 && {
			ruleFilteredOutCount: auxRuleFiltered.filteredOutCount,
		}),
	};
	const auxDisclosureLines: string[] = [];
	if (auxSummaryBlock.outOfRangeLine) {
		auxDisclosureLines.push(
			auxSummaryBlock.outOfRangeLine,
			auxSummaryBlock.inspectLine,
		);
	} else if (auxSummaryBlock.rowLines.length > 0) {
		auxDisclosureLines.push(auxSummaryBlock.inspectLine);
	}
	if (auxParams.effectiveMode === "none" && auxPartition.rest.length > 0) {
		auxDisclosureLines.push(
			auxiliaryOmittedLine(auxPartition.rest.length, auxPartition.rest),
		);
	}
	if (
		auxRuleFiltered.kept.length === 0 &&
		auxRuleFiltered.filteredOutCount > 0
	) {
		auxDisclosureLines.push(
			ruleFilteredOutLine(auxRuleFiltered.filteredOutCount),
		);
	} else if (auxRuleFiltered.filteredOutCount > 0) {
		// Partial exclusions are counted beside the
		// survivors on this surface too (mode=all/full share it).
		auxDisclosureLines.push(
			partialRuleFilteredOutLine(
				auxRuleFiltered.filteredOutCount,
				auxRuleFiltered.kept.length,
			),
		);
	}
	const auxBlockLines = auxSummaryBlock.outOfRangeLine
		? []
		: [...auxSummaryBlock.headerLines, ...auxSummaryBlock.rowLines];

	// Filter to files with actual issues. A file whose only findings were
	// demoted by the #1641 past-EOF gate, or left by a changed file (#6536), has
	// blocking/errors/warnings at 0 — counting it as "issue-free" would tell the
	// agent the file is CLEAN when it actually has an unconfirmed finding waiting
	// on a rescan. It is listed under the severities its own row matches, which
	// is what the "not checked again … shown" line counts.
	const withIssues = visibleSummaries.filter((s) => {
		if (
			(s.diagnostics ?? []).some((d) => d.stale && matchesSeverity(d, severity))
		)
			return true;
		if (severity === "error") return s.blocking > 0 || s.errors > 0;
		// #2414: a "warning" filter must not admit hint/info — that is exactly
		// the "present hints as warnings" defect this issue exists to close.
		if (severity === "warning")
			return s.blocking > 0 || s.errors > 0 || s.warnings > 0;
		// severity: "all" — a hint/info-only file (`advisories > 0`,
		// warnings === 0) must still surface here, or the #2414 fix that stops
		// hints inflating `warnings` would silently drop that file from the
		// detailed listing instead of just from the compact warning tally.
		return s.blocking > 0 || s.errors > 0 || s.warnings > 0 || s.advisories > 0;
	});

	// #5287: the files no check completed on are not part of "No issues".
	const uncheckedLine = uncheckedFilesLine(
		visibleSummaries,
		cwd,
		sessionEvidence?.host,
	);
	const uncheckedNote = uncheckedLine ? `\n${uncheckedLine}` : "";
	const uncheckedCount = visibleSummaries.filter(
		(s) => s.uncheckedReason !== undefined,
	).length;
	// A file no check can ever cover is named in the line above, once, and is
	// not a state a re-check can change: only the coverable ones hold the
	// session unverified or earn a next check (the #5285 footer policy).
	const coverableUnchecked = visibleSummaries.filter(
		(s) => s.uncheckedReason !== undefined && s.uncheckedInapplicable !== true,
	);
	const checkedCount = visibleSummaries.length - uncheckedCount;
	const uncheckedDetails =
		uncheckedCount > 0 ? { uncheckedFileCount: uncheckedCount } : {};
	// #5788 review F6: a blocker record no check retired is a finding this read
	// speaks for, so it withholds the all-clear. Admitted before the branch
	// (round 3 R3-4): a hint-only file sends the read to the listing below,
	// which must name the record and count it as well.
	const heldRecords = (blockerRecords?.records ?? []).flatMap((held) =>
		includeFile(held.filePath)
			? [
					{
						displayPath: toDisplayPath(
							toProjectRelativePath(held.filePath, cwd),
						),
						blockers: held.diagnostics ?? [],
					},
				]
			: [],
	);
	let validationStatus: string | undefined;
	let validationNote = "";
	let evidenceDetails: Record<string, unknown> = {};
	if (!isFullMode) {
		// Evidence is scoped and post-policy, but intentionally PRE-severity:
		// filtering out a past-EOF error cannot make an incomplete cache clean.
		const pending = visibleSummaries.filter((s) => !s.hasFinalSnapshot);
		const stale = visibleSummaries.filter((s) =>
			(s.diagnostics ?? []).some((d) => d.stale),
		);
		const staleDiagnosticCount = visibleDiagnostics.filter(
			(d) => d.stale,
		).length;
		const requestedFiles = [
			...(pathsScope?.existingEntries ?? []),
			...(pathsScope?.missing ?? []),
		];
		// Canonicalization stats disk; only explicit file requests need this
		// membership check, not an unscoped session replay or directory scope.
		const observed =
			requestedFiles.length > 0
				? new Set(
						[
							...visibleSummaries.map((s) => s.filePath),
							...(sessionEvidence?.stalePaths ?? []),
						].map(normalizeFilePath),
					)
				: new Set<string>();
		const unverified = requestedFiles.filter(
			(file) => !observed.has(normalizeFilePath(file)),
		);
		const rescanPaths = [
			...new Set([
				...(sessionEvidence?.stalePaths ?? []),
				...pending.map((s) => s.filePath),
				...stale.map((s) => s.filePath),
				...unverified,
				...coverableUnchecked.map((s) => s.filePath),
			]),
		];
		// #4522's rule at the session layer: only a clean read reads clean. A final
		// snapshot with nothing matching is the one `no-matching-findings` (the ✓).
		// No final snapshot yet, or evidence that changed since it was read, is
		// `inconclusive` (#4522's `unanswered`); a requested file with nothing cached
		// is `unverified` (its `unchecked`); matching findings are `findings` (its
		// `dirty`).
		validationStatus =
			staleDropped > 0 || staleDiagnosticCount > 0 || pending.length > 0
				? "inconclusive"
				: visibleSummaries.length === 0 || unverified.length > 0
					? "unverified"
					: withIssues.length > 0 || heldRecords.length > 0
						? "findings"
						: // #5287: no finding in a file a check can cover but did not is not
							// the ✓ status, nor is a session in which nothing was checked. A
							// file no check can ever cover is named by the report's line and
							// does not hold the others back (the #5285 footer policy).
							coverableUnchecked.length > 0 || checkedCount === 0
							? "unverified"
							: "no-matching-findings";
		const nextTool = resolveLensToolName(
			"lens_diagnostics",
			sessionEvidence?.host ?? "pi",
		);
		const nextPaths = rescanPaths.slice(0, MAX_PATHS_ENTRIES);
		const remainingRescanPathCount = rescanPaths.length - nextPaths.length;
		evidenceDetails = {
			validationStatus,
			pendingFileCount: pending.length,
			staleDiagnosticCount,
			unverifiedFileCount: unverified.length,
			remainingRescanPathCount,
			...(nextPaths.length > 0
				? {
						nextCheck: {
							tool: nextTool,
							source: "lsp",
							scope: "paths",
							paths: nextPaths,
						},
					}
				: {}),
		};
		// Name the files this call's sweep changed. A deleted one leaves no record to
		// count in another reason; a kept one also reads pending, here and later.
		const omittedClause =
			staleDropped > 0
				? `, ${staleDropped} changed file${staleDropped === 1 ? "" : "s"} omitted as stale`
				: "";
		validationNote =
			validationStatus === "inconclusive" || validationStatus === "unverified"
				? `Session cache ${validationStatus} — not a clean verdict: ${pending.length} pending file(s), ${staleDiagnosticCount} stale finding(s), ${unverified.length} requested file(s) without cached evidence, ${coverableUnchecked.length} file(s) no check completed on${omittedClause}. Not active validation.\n` +
					`Next check: ${nextTool ?? "diagnostics"} source=lsp scope=paths${nextPaths.length > 0 ? ` paths=${JSON.stringify(nextPaths)}` : " with the changed paths"}.` +
					(remainingRescanPathCount > 0
						? ` ${remainingRescanPathCount} more path(s) need a check; narrow or batch the remaining paths.`
						: "") +
					" LSP may not cover these files; use a file-appropriate validator for unsupported or missing files.\n"
				: "Session cache only; not active validation.\n";
		// One bounded decision row per call; no diagnostic content or path list.
		logLatency({
			type: "phase",
			phase: "lens_diagnostics_session_evidence",
			toolName: "lens_diagnostics",
			filePath: cwd,
			durationMs: 0,
			metadata: {
				validationStatus,
				pendingFileCount: pending.length,
				staleDiagnosticCount,
				staleDropped,
				unverifiedFileCount: unverified.length,
				remainingRescanPathCount,
				// #6680: the presentation decision this read rendered.
				auxiliaryMode: auxParams.effectiveMode,
				auxiliaryShownCount: auxInlineKeptCount,
				auxiliaryOmittedCount: auxFilteredCount - auxInlineKeptCount,
				truncatedByChars: false,
				ruleFilteredOutCount: auxRuleFiltered.filteredOutCount,
			},
		});
	}
	// The verdict's next check already names the one targeted step; the older
	// `mode=full` advice beside it would be a second, different instruction.
	const pathsNote =
		isFullMode || evidenceDetails.nextCheck !== undefined
			? ""
			: pathsScopeCacheOnlyNote(pathsScope);
	const suppressedLine = dispositionSuppressedLine(
		dispositionSuppressed,
		suppressedBreakdown,
	);
	const suppressedNote = suppressedLine ? `\n${suppressedLine}` : "";
	const suppressedDetails =
		dispositionSuppressed > 0 ? { dispositionSuppressed } : {};
	// #5258: what the report's clean claim speaks for, and what proved it. The
	// session's checked files are proven by validated cache evidence (mode=all)
	// and, in mode=full, every file the sweep reached is proven only by a fully
	// covered row of a sweep that was not cut short. A file nobody counted here
	// withholds the claim (`cleanVerdict`), whatever note it did or did not get.
	const sweptKeys = new Set((fullModeSweep?.swept ?? []).map(normalizeMapKey));
	const sweepProvenKeys = new Set(
		(fullModeSweep?.proven ?? []).map(normalizeMapKey),
	);
	const claimKeys = new Set([
		...visibleSummaries
			.filter((s) => s.uncheckedReason === undefined)
			.map((s) => normalizeMapKey(s.filePath)),
		...sweptKeys,
	]);
	// mode=full (#5554 r2): a file the sweep reached is proven by its fully
	// covered row; one it did not reach only by a final snapshot, the mode=all
	// rule (`reconcileStaleWidgetFiles` clears it for a file edited since). A
	// stale finding on either withholds it, and a lane that failed, ran
	// partially or was aborted withholds the whole claim.
	const summaryByKey = new Map(
		visibleSummaries.map((s) => [normalizeMapKey(s.filePath), s]),
	);
	const fullModeProven = (key: string): boolean => {
		const summary = summaryByKey.get(key);
		if ((summary?.diagnostics ?? []).some((d) => d.stale)) return false;
		if (sweptKeys.has(key)) return sweepProvenKeys.has(key);
		return summary?.hasFinalSnapshot === true;
	};
	const provenCount = isFullMode
		? fullModeSweep?.stopped ||
			(fullModeSweep?.incompleteLanes ?? []).length > 0
			? 0
			: [...claimKeys].filter(fullModeProven).length
		: validationStatus === "findings" ||
			  validationStatus === "no-matching-findings"
			? claimKeys.size
			: 0;
	const cleanEvidence = { scope: claimKeys.size, proven: provenCount };
	const proofDetails = isFullMode ? { provenFiles: provenCount } : {};

	const recordsHeld = admitSessionAllClear(heldRecords, blockerRecords?.host);
	const recordsHeldNote = recordsHeld.clean ? "" : `\n${recordsHeld.line}`;

	if (withIssues.length === 0) {
		const clean = cleanVerdict({
			...cleanEvidence,
			findings: heldRecords.length,
		});
		const text =
			(visibleSummaries.length === 0
				? recordsHeld.clean
					? "No files diagnosed yet this session.\n"
					: ""
				: !clean
					? ""
					: `No ${severity === "all" ? "" : severity + " "}issues across ${provenCount} file${provenCount === 1 ? "" : "s"} diagnosed this session. ✓\n`) +
			(recordsHeld.clean ? "" : `${recordsHeld.line}\n`) +
			(uncheckedLine ? `${uncheckedLine}\n` : "") +
			validationNote +
			(auxBlockLines.length > 0 ? `${auxBlockLines.join("\n")}\n` : "") +
			(auxDisclosureLines.length > 0
				? `${auxDisclosureLines.join("\n")}\n`
				: "") +
			staleNote +
			suppressedNote +
			pathsNote +
			(auxiliary?.trailingText ?? "");
		return {
			content: [{ type: "text" as const, text }],
			details: {
				...detailOverrides,
				...evidenceDetails,
				filesChecked: visibleSummaries.length,
				staleDropped,
				...suppressedDetails,
				...uncheckedDetails,
				...auxDetailsBase,
				auxiliaryShownCount: 0,
				auxiliaryOmittedCount: auxFilteredCount,
				truncatedByChars: false,
				clean,
				...proofDetails,
			},
		};
	}

	// Sort: blocking first, then errors, then warnings
	const sorted = withIssues.sort(
		(a, b) =>
			b.blocking - a.blocking || b.errors - a.errors || b.warnings - a.warnings,
	);
	// #2777 O2: only rendered rows resolve their root. The projection sits
	// below the withIssues filter, so a 500-file session pays the cwd
	// resolution for the handful of rows listed here, not for every summary
	// the cache holds.
	const rendered = await Promise.all(
		sorted.map((summary) => projectResolvedCwd(summary, cwd)),
	);

	const lines: string[] = [];
	// #6680: every listing line carries the adapted entry it renders (when
	// it renders one), so the final assembly recomputes the shown/omitted
	// auxiliary counts from the lines that SURVIVED the char budget.
	const auxAdaptedByRow = new Map(
		auxAdapted.map((entry) => [entry.row, entry]),
	);
	type ListingEntry = {
		line: string;
		aux?: (typeof auxAdapted)[number];
		error: boolean;
	};
	const listingEntries: ListingEntry[] = [];
	// The same per-file listing, collected by group so a
	// char-cut report can regroup into priority tiers (see the assembly).
	const promotedAuxRows = new Set(
		auxPartition.promoted.map((entry) => entry.row),
	);
	const listingGroups: Array<{
		header: string;
		trailerLines?: string[];
		entries: Array<{
			line: string;
			tier: AuxiliaryListingTier;
			entry: ListingEntry;
		}>;
	}> = [];
	const pushLine = (
		line: string,
		aux?: (typeof auxAdapted)[number],
		error = false,
	): void => {
		lines.push(line);
		listingEntries.push({
			line,
			...(aux !== undefined ? { aux } : {}),
			error,
		});
	};
	let totalBlocking = 0;
	let totalErrors = 0;
	let totalWarnings = 0;
	let totalAdvisories = 0;

	for (const s of rendered) {
		// Widget rows are keyed by path identity, the root is the session's
		// spelling: the owner renders `src/x.ts` under a root reached through a
		// link, where a lexical relative path read `../repo/src/x.ts` (#4689 r2).
		const rel = toDisplayPath(toProjectRelativePath(s.filePath, cwd));
		const parts: string[] = [];
		if (s.blocking > 0) parts.push(`🔴 ${s.blocking} blocking`);
		if (s.errors > 0 && s.blocking === 0) parts.push(`${s.errors}E`);
		if (s.warnings > 0) parts.push(`${s.warnings}W`);
		// #2414: hint/info never inflate `warnings`, but a hint-only row still
		// needs a reason to be listed — otherwise it shows a bare filename with
		// no count at all.
		if (s.advisories > 0)
			parts.push(`${s.advisories} hint${s.advisories === 1 ? "" : "s"}`);
		if (!s.hasFinalSnapshot) parts.push(`(pending)`);
		const staleCount = (s.diagnostics ?? []).filter((d) => d.stale).length;
		if (staleCount > 0) {
			parts.push(`${staleCount} stale — re-run to confirm`);
		}
		// #2777 N1: files with no primary LSP server have no resolvedCwd —
		// omit the term rather than rendering the literal `cwd=undefined`.
		if (s.resolvedCwd !== undefined)
			parts.push(`cwd=${toDisplayPath(s.resolvedCwd)}`);
		const groupHeader = `${rel}  ${parts.join("  ")}`;
		pushLine(groupHeader);
		const groupEntries: Array<{
			line: string;
			tier: AuxiliaryListingTier;
			entry: ListingEntry;
		}> = [];
		let groupTrailer: string | undefined;

		// List the actual diagnostics (not just counts) so the agent can act on
		// them without re-running anything — same "L<line>: <message>" shape as the
		// inline blocker output. The widget state now exposes the FULL set (not the
		// TUI's 12-cap); the tool applies its own generous per-file budget purely to
		// avoid flooding context on a pathologically broken file.
		const matching = (s.diagnostics ?? [])
			.filter((d) => matchesSeverity(d, severity) && auxKeptRows.has(d))
			.sort(bySeverityThenLine);
		const shown = matching.slice(0, MAX_DIAGNOSTICS_PER_FILE);
		for (const d of shown) {
			const marker = d.stale
				? ""
				: isErrorLike(d)
					? d.semantic === "blocking"
						? "🔴 "
						: ""
					: "";
			const label = d.rule ?? d.tool;
			const tag = label ? ` [${label}]` : "";
			const flaggedTag = d.flagged ? " 📌 flagged-to-fix" : "";
			const msg = d.message.replace(/\s+/g, " ").trim();
			// #1641: a demoted past-EOF entry no longer has a trustworthy line —
			// show the marker instead of a coordinate that doesn't exist in the
			// current file, matching the #1622/#1627 stale-line render convention.
			// Past-EOF demotions replace the untrustworthy coordinate; other
			// demotions (#1631 drift) keep their in-bounds line and append the
			// shared stale marker instead.
			const pastEof = d.stale && (d.staleReason ?? "past-eof") === "past-eof";
			const loc = pastEof ? PAST_EOF_STALE_MARKER : `L${d.line ?? "?"}`;
			const staleTag = d.stale && !pastEof ? ` ${STALE_LINE_MARKER}` : "";
			const auxEntry = auxAdaptedByRow.get(d);
			const diagLine = `  ${marker}${loc}: ${msg}${tag}${flaggedTag}${staleTag}`;
			const diagError =
				auxEntry !== undefined &&
				(d.severity === "error" || d.semantic === "blocking");
			pushLine(diagLine, auxEntry, diagError);
			groupEntries.push({
				line: diagLine,
				tier:
					auxEntry !== undefined && isAuxiliaryRow(auxEntry)
						? promotedAuxRows.has(d)
							? 2
							: 3
						: diagError
							? 0
							: 1,
				entry: {
					line: diagLine,
					...(auxEntry !== undefined ? { aux: auxEntry } : {}),
					error: diagError,
				},
			});
		}
		if (matching.length > shown.length) {
			groupTrailer = `  … ${matching.length - shown.length} more in this file (showing ${shown.length} of ${matching.length})`;
			pushLine(groupTrailer);
		}
		listingGroups.push({
			header: groupHeader,
			...(groupTrailer !== undefined ? { trailerLines: [groupTrailer] } : {}),
			entries: groupEntries,
		});

		totalBlocking += s.blocking;
		totalErrors += s.errors;
		totalWarnings += s.warnings;
		totalAdvisories += s.advisories;
	}

	// #1799: `totalBlocking` and `totalErrors` count the same findings UNLESS a
	// dependency-drift demotion (#1631) has revoked blocking authority from an
	// error while leaving it in the error tally (widget-state.ts `isBlocking`
	// vs `countDiagnostics`) — that's a real, live disagreement between the two
	// totals, not double-counting. So `errors` renders only when
	// `blocking === 0`, same guard as the per-file row above: it shows the
	// drift-demoted findings the blocking line can't, without ever printing the
	// same findings twice under two labels when blocking > 0.
	const summary = [
		`\nSummary (${visibleSummaries.length} files diagnosed this session):`,
		totalBlocking > 0
			? `  🔴 ${totalBlocking} blocking error${totalBlocking === 1 ? "" : "s"}`
			: null,
		totalBlocking === 0 && totalErrors > 0
			? `  ${totalErrors} error${totalErrors === 1 ? "" : "s"}`
			: null,
		totalWarnings > 0
			? `  ${totalWarnings} warning${totalWarnings === 1 ? "" : "s"}`
			: null,
		// #2414: reported separately from `warnings` — hint/info are style
		// opinions, not defects, and must not read as unresolved code issues.
		totalAdvisories > 0
			? `  ${totalAdvisories} hint/info (style — not counted as warnings)`
			: null,
	]
		.filter(Boolean)
		.join("\n");

	// #6680: assemble inside the char budget — per-file listing first, the
	// auxiliary summary block next, reserved disclosures last (never cut).
	// Splitting each existing piece and rejoining reproduces the previous
	// concatenation byte-for-byte when nothing is cut.
	const splitPiece = (piece: string): string[] =>
		piece === "" ? [] : piece.split("\n");
	const afterLines: string[] = [
		...auxDisclosureLines,
		...splitPiece(summary),
		...splitPiece(recordsHeldNote),
		...splitPiece(uncheckedNote),
	];
	if (staleNote && afterLines.length > 0) {
		afterLines[afterLines.length - 1] += staleNote;
	} else if (staleNote) {
		afterLines.push(staleNote);
	}
	afterLines.push(...splitPiece(suppressedNote));
	afterLines.push(...splitPiece(auxiliary?.trailingText ?? ""));
	// Only when the file-ordered listing would be cut
	// does it regroup into priority tiers, so an early file's auxiliary rows
	// cannot push a later file's primary row out of the budget (the files
	// already sort blocking-first, but within a tier file order still let
	// auxiliary warnings crowd out a later primary warning). An uncut
	// report keeps the single-listing layout byte-identical.
	const beforeLines = splitPiece(validationNote);
	const singleListingLength = [
		...beforeLines,
		...lines,
		...auxBlockLines,
		...afterLines,
	].join("\n").length;
	const usePriorityBlocks = singleListingLength > auxMaxChars;
	const tierBlocks = buildTieredListingBlocks(listingGroups);
	const allSummaryBlockSpec = {
		kind: "summary" as const,
		lines: auxBlockLines,
		rows: auxSummaryBlock.rowLines,
		preambleCount: auxSummaryBlock.headerLines.length,
	};
	const assembled = assembleAuxiliaryReport(
		{
			before: beforeLines,
			blocks: usePriorityBlocks
				? [
						...tierBlocks.map((block, tierIndex) => ({
							kind: AUXILIARY_TIER_BLOCK_KINDS[tierIndex]!,
							lines: block.lines,
							rows: block.lineEntries,
							isErrorRow: (entry: ListingEntry | undefined) =>
								entry?.error ?? false,
						})),
						allSummaryBlockSpec,
					]
				: [
						{
							kind: "listing" as const,
							lines,
							rows: listingEntries,
							isErrorRow: (entry: ListingEntry) => entry.error,
						},
						allSummaryBlockSpec,
					],
			after: afterLines,
			ruleOffset: auxParams.ruleOffset,
			summaryOutOfRange: auxSummaryBlock.outOfRangeLine !== undefined,
			priorOmittedErrors: auxPlanOmittedErrors,
		},
		auxMaxChars,
	);
	const auxNextRuleOffset = assembled.nextRuleOffset;
	// Final counts from the lines that survived: shown is what rendered,
	// omitted is every filtered auxiliary row that did not.
	const survivingEntries: Array<ListingEntry | undefined> = usePriorityBlocks
		? tierBlocks.flatMap((block, tierIndex) =>
				// Slice line-aligned entries by surviving
				// lines; `keptRowCounts` counts real rows only.
				block.lineEntries.slice(
					0,
					assembled.keptBlocks[tierIndex]?.length ?? 0,
				),
			)
		: listingEntries.slice(0, assembled.keptRowCounts[0]);
	const auxShownFinal = survivingEntries.filter(
		(entry) =>
			entry !== undefined &&
			entry.aux !== undefined &&
			isAuxiliaryRow(entry.aux),
	).length;
	const auxOmittedFinal = auxFilteredCount - auxShownFinal;
	const finalOmittedErrors = auxPlanOmittedErrors + assembled.charOmittedErrors;
	return {
		content: [
			{
				type: "text" as const,
				text: assembled.text,
			},
		],
		details: {
			...detailOverrides,
			...evidenceDetails,
			...auxDetailsBase,
			auxiliaryShownCount: auxShownFinal,
			auxiliaryOmittedCount: auxOmittedFinal,
			...(finalOmittedErrors > 0 ? { omittedErrors: finalOmittedErrors } : {}),
			truncatedByChars: assembled.truncatedByChars,
			...(assembled.truncatedByChars ? { outputCharCap: auxMaxChars } : {}),
			...(auxNextRuleOffset !== undefined
				? { nextRuleOffset: auxNextRuleOffset }
				: {}),
			filesWithIssues: withIssues.length,
			filesChecked: visibleSummaries.length,
			totalBlocking,
			totalErrors,
			totalWarnings,
			totalAdvisories,
			staleDropped,
			...suppressedDetails,
			...uncheckedDetails,
			// #2414: hints alone keep the summary's `clean, N hints`, and only
			// with the same proof as the line above.
			clean: cleanVerdict({
				...cleanEvidence,
				findings:
					totalBlocking + totalErrors + totalWarnings + heldRecords.length,
			}),
			...proofDetails,
		},
	};
}
