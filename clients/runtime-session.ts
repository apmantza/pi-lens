import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AstGrepClient } from "./ast-grep-client.js";
import { readBoundedFile, readBoundedFileAsync } from "./bounded-file-read.js";
import { resetBoundedTelemetry } from "./bounded-telemetry.js";
import { rotateMessageEndAttribution } from "./message-end-attribution.js";
import type { CacheManager } from "./cache-manager.js";
import { createDeadline, yieldIfOverBudget } from "./cooperative-budget.js";
import { bounded, withBudget } from "./deadline-utils.js";
import {
	MAX_TIMER_DELAY_MS,
	nonNegativeIntEnv,
	positiveIntEnv,
} from "./env-utils.js";
import type { DeadCodeResult } from "./dead-code-client.js";
import { deadCodeIssueCount } from "./dead-code-client.js";
import { readProjectJsonAsync } from "./json-cache-read.js";
import { logDeadCodeScan } from "./dead-code-logger.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
	resetDegradationLedger,
} from "./degradation-ledger.js";
import { resetDeferredDispositions } from "./diagnostic-dispositions.js";
import { resetBlockerReplayState } from "./finding-delivery-gate.js";
import { getDiagnosticTracker } from "./diagnostic-tracker.js";
import { setRequirePreExistingFixes } from "./dispatch/late-delta.js";
import { resetPsScriptAnalyzerAvailability } from "./dispatch/runners/psscriptanalyzer.js";
import { resetInstallRetryLatches } from "./dispatch/runners/utils/availability-policy.js";
import { resetDispatchAvailabilityState } from "./dispatch/runners/utils/runner-helpers.js";
import { resetObservedRunnerLatency } from "./dispatch/collect-later-tier.js";
import { resetPendingRunnerFindings } from "./dispatch/pending-runner-findings.js";
import type { FileKind } from "./file-kinds.js";
import { clearAllSessions as clearFileTimeSessions } from "./file-time.js";
import {
	drainProjectDataDirMigrations,
	sweepDeadEphemeralDataDirs,
	getGlobalPiLensDir,
	getKnipIgnorePatterns,
	claimLegacyDataNotice,
	displayProjectDataPath,
	getProjectDataDir,
	resetProjectDataDirSessionState,
} from "./file-utils.js";
import { GitleaksClient, type GitleaksResult } from "./gitleaks-client.js";
import { resetGoAvailability } from "./go-client.js";
import {
	GovulncheckClient,
	type GovulncheckResult,
} from "./govulncheck-client.js";
import { HOOK_WALL_BUDGET_MS } from "./hook-budgets.js";
import { realIsPidAlive, sweepAtomicWriteStages } from "./instance-reaper.js";
import type { JscpdClient } from "./jscpd-client.js";
import type { KnipResult } from "./knip-client.js";
import { canRunStartupHeavyScans } from "./language-policy.js";
import {
	detectProjectLanguageProfile,
	getDefaultStartupTools,
} from "./language-profile.js";
import { logLatency } from "./latency-logger.js";
import { runLogCleanup } from "./log-cleanup.js";
import type { LSPShutdownOptions } from "./lsp/client.js";
import { initLSPConfig, loadLSPConfig } from "./lsp/config.js";
import { resetWorkspaceDiagnosticsCacheSession } from "./lsp/workspace-diagnostics-session.js";
import { resetDirectLspCommandAvailability } from "./lsp/server-launch.js";
import { resetLSPCaseSensitivityState } from "./lsp/server-roots.js";
import { loadLspService } from "./lsp-lazy.js";
import type { OpengrepResult } from "./opengrep-client.js";
import { resetManagedToolRefreshSession } from "./installer/managed-tool-refresh-session.js";
import { resetResolvedPathCache } from "./installer/index.js";
import { _resetPackageManagerCache } from "./package-manager.js";
import { clearFormatterCache } from "./formatters.js";
import { resetLanguagePolicyCache } from "./language-policy-for-file.js";
import { isAtOrAboveHomeDir, realpathOrResolve } from "./path-utils.js";
import { isPrintMode } from "./print-mode.js";
import {
	type ProjectSequenceBase,
	type ProjectSequenceIndex,
	projectChangeLogReplayExceedsSyncBudget,
	readLatestProjectSequenceAsync,
} from "./project-changes.js";
import {
	getProjectSnapshotPath,
	getProjectSnapshotLegacyPath,
	hydrateRuntimeFromProjectSnapshot,
	hydrateRuntimeFromProjectSnapshotIfIdle,
	isProjectSnapshotFresh,
	isProjectSnapshotMetaStale,
	loadProjectSnapshot,
	loadProjectSnapshotExportsAndRules,
	persistProjectSequenceSnapshotMeta,
	PROJECT_SNAPSHOT_VERSION,
	type ProjectSnapshot,
	type ProjectSnapshotExportsAndRules,
	readProjectSnapshotMeta,
	saveRuntimeProjectSnapshot,
} from "./project-snapshot.js";
import { scanProjectRules } from "./rules-scanner.js";
import { projectCodeAdmission } from "./project-code-admission.js";
import type { SessionStartGuidanceRecord } from "./runtime-context.js";
import type {
	RuntimeCoordinator,
	StartupTaskName,
} from "./runtime-coordinator.js";
import { resetRustAvailability } from "./rust-client.js";
import { resetSafeSpawnWindowsCommandCache } from "./safe-spawn.js";
import {
	type BootstrapClients,
	resetAnalyzerBootstrapSessionState,
	type SessionBootstrapAccess,
} from "./bootstrap.js";
import {
	getSlowFsVerdict,
	isSlowFs,
	slowFsDegradationNotice,
} from "./slow-fs.js";
import {
	countRecentSmells,
	formatSmellsSessionStartLine,
	resetSmellsSessionState,
} from "./smells-rollup.js";
import { resetSituationalToolTelemetry } from "./situational-tool-telemetry.js";
import {
	findNearestProjectRoot,
	isStartupScanVerdictFresh,
	resolveStartupScanContext,
	type StartupScanContext,
} from "./startup-scan.js";
import {
	getSubagentIdentity,
	isSubagentSession,
	subagentLightModeNotice,
} from "./subagent-mode.js";
import { TrivyClient, type TrivyResult } from "./trivy-client.js";
import { TOOL_REGISTRY } from "./tool-config.js";
import { shouldAutoInstallTool } from "./tool-policy.js";
import { isWarmAttached } from "./warm-attach.js";
import { setSessionLanguages } from "./widget-state.js";
import { logWordIndex } from "./word-index-logger.js";
// Subscribes to the publish seam before a session publishes (#6776).
import "./word-index-live.js";
import { notifyWordIndexPublished as publishHydratedIndex } from "./word-index.js";
import { resetOpaqueMutationState } from "./opaque-mutation-scan.js";
import {
	primePersistedMutationAttribution,
	resetMutationAttribution,
} from "./mutation-attribution.js";
import { resetObservedMutationNet } from "./observed-mutation.js";
import { resetPendingAuxiliaryCoverage } from "./lsp/pending-aux-coverage.js";
import { resetServerLacksNodeState } from "./lsp/diagnostic-binding.js";
import { resetRunnerTimeoutFloorCache } from "./runtime-config.js";
import { resetWorkspaceTopology } from "./workspace-topology.js";
import { resetZizmorTokenAvailability } from "./zizmor-config.js";
import { resetSpawnTimeoutCooldowns } from "./spawn-timeout-cooldown.js";
import { resetTestRunnerDelivery } from "./test-runner-delivery.js";
import { resetLspMutationNoBridgeDbgLatch } from "./lsp-mutation.js";
import { isStaleExtensionCtxError } from "./session-event-guard.js";
import type {
	ClassificationBasis,
	SessionStartClassification,
	SessionStartGuardDecision,
} from "./session-lifecycle.js";
import type { PiLensGlobalConfig } from "./lens-config.js";
import type { PiLensProjectConfig } from "./project-lens-config.js";

/** Durable root-identity value on `session_start_total` records. */
export type SessionStartRootTelemetry = boolean | "unknown";

interface SessionStartDeps {
	ctxCwd?: string;
	/** Host hook timestamp, so total includes work before this handler is entered. */
	sessionStartFiredAt?: number;
	/** Monotonic host hook timestamp for the extension-loaded → session_start span. */
	sessionStartMonotonicAt?: number;
	/** Monotonic instant when the extension finished loading. */
	extensionLoadedAt?: number;
	/** True only for the process's first session_start with a load anchor. */
	emitHostReadyDelay?: boolean;
	sessionReason?: string;
	handlerEnteredAt?: number;
	getFlag: (name: string) => boolean | string | undefined;
	globalConfig?: PiLensGlobalConfig;
	projectConfig?: PiLensProjectConfig;
	notify: (msg: string, level: "info" | "warning" | "error") => void;
	/**
	 * Where a notice told once per project goes (#6568): `notify` when absent.
	 * `null` leaves the notice unclaimed: this host shows its user nothing, or
	 * claims it itself where it builds its reply (MCP).
	 */
	tellOnce?: ((msg: string) => void) | null;
	projectTrustNotice?: string;
	dbg: (msg: string) => void;
	log: (msg: string) => void;
	/**
	 * #2967: the registration predicate's complement — every registry tool the
	 * loaded, enabled pi tool set omits. The session-start orientation renders
	 * from it instead of a constant. Absent (MCP and unit callers) means the
	 * full all-enabled default, unchanged from before.
	 */
	disabledToolNames?: readonly string[];
	/** #6443: see {@link SessionStartGuidanceOptions.codemodeExposure}. */
	codemodeExposure?: boolean;
	/**
	 * Host-provided startup-mode override. When set, the first-call-quick
	 * heuristic (TUI cold-start latency mitigation) is skipped and this value
	 * wins — but only when `PI_LENS_STARTUP_MODE` names no valid mode (an
	 * explicit env mode still takes highest precedence).
	 *
	 * Use case: the MCP server has no TUI keystroke latency to protect and
	 * should always get "full" mode on its first (and only) session_start so
	 * the dominant-language LSP pre-warm, scans, and error-debt baseline all
	 * run. Pass `"full"` from `clients/mcp/session.ts`.
	 */
	startupModeOverride?: StartupMode;
	/**
	 * #2129 observability: the classification `decideSessionStart` already made
	 * for this start, before this handler ever runs (a declined start never
	 * reaches here). Logged alongside `session_start_total`'s `mode` field so a
	 * log reader can tell "sequential-replacement" from "primary" without
	 * cross-referencing `concurrent_session_bind`, which only fires for the
	 * declined side.
	 */
	sessionStartClassification?: SessionStartClassification;
	/** The root-identity input that classification consulted (mirrors
	 *  `ClassifySessionStartInput.sameRoot`). */
	sessionStartSameRoot?: boolean;
	/** #3873 O6: which classifier branch decided, the age of a replacement
	 *  gap's marker and the start's match against the successor it named. */
	sessionStartBasis?: ClassificationBasis;
	sessionStartGapMs?: number;
	/**
	 * #4704: another live session in the process still drives the shared LSP
	 * fleet (an in-process subagent outliving the primary this start
	 * replaces), so the start keeps the fleet instead of resetting it.
	 */
	keepSharedLsp?: boolean;
	sessionStartLineageMatch?: SessionStartGuardDecision["lineageMatch"];
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	astGrepClient: AstGrepClient;
	/**
	 * #2467: the ONE way this handler reaches the analyzer clients.
	 *
	 * It used to take fifteen already-constructed clients — i.e. an awaited
	 * seventeen-module load on the interactive path. The first attempt at
	 * lazifying it made those fifteen fields optional and added this seam
	 * beside them, with "exactly one of the two shapes is supplied" stated in
	 * prose; that admitted a third shape the compiler was happy with and the
	 * handler was not — drop one client field and every startup scan silently
	 * stopped running. One required field, one shape. A caller that already
	 * holds concrete clients (`clients/mcp/session.ts`) wraps them with
	 * `residentBootstrapAccess`.
	 */
	bootstrap: SessionBootstrapAccess;
	ensureTool: (name: string) => Promise<string | null | undefined>;
	cleanStaleTsBuildInfo: (cwd: string) => string[];
	resetDispatchBaselines: (cwd?: string) => void;
	resetLSPService: (options?: LSPShutdownOptions) => void;
}

/**
 * Surface every project-size warm skip through the same bounded seam (#4126):
 * one visible line and one `startup-warm-skipped` record per session start,
 * delivered by the session generation that observed the skip.
 */
function notifyStartupWarmSkip(args: {
	scan: StartupScanContext;
	analysisRoot: string;
	notify: SessionStartDeps["notify"];
	runtime: RuntimeCoordinator;
	sessionGeneration: number;
}): void {
	// The quick-mode warmup reaches here after an await, so its session may
	// have been superseded by a later start (`resetForSession` moved the
	// scope) or retired by a shutdown with no replacement; both are stale and
	// deliver nothing (catalog shape 22). The same guard every other post-await
	// publish in this file uses.
	if (!args.runtime.isCurrentSession(args.sessionGeneration)) return;
	const reason = args.scan.reason;
	if (reason !== "too-many-source-files" && reason !== "too-many-entries") {
		return;
	}
	// The bound named is the one stored on the verdict, the one that produced
	// it (shape 58): a computed verdict carries both bounds, and a reused one is
	// fresh only while they equal the bounds now in effect.
	const bound =
		reason === "too-many-entries"
			? {
					name: "maxScanEntries",
					value: args.scan.maxScanEntries,
					hint: `set PI_LENS_STARTUP_SCAN_MAX_ENTRIES=<n> to override the ${args.scan.maxScanEntries}-entry cap`,
				}
			: {
					name: "maxProjectFiles",
					value: args.scan.maxProjectFiles,
					hint: `set maxProjectFiles in .pi-lens.json to override the ${args.scan.maxProjectFiles}-source-file cap`,
				};
	recordDegradationOnce({
		kind: "startup-warm-skipped",
		subject: args.analysisRoot,
		reason: `${reason}; ${bound.name}=${bound.value}`,
		metadata: { reason, [bound.name]: bound.value },
	});
	args.notify(
		`📦 Project-size limits disabled background warm scans (heavy scans, TODO scan, LSP pre-warm) (${bound.hint}).`,
		"warning",
	);
}

/** `SessionStartDeps` with the analyzer clients merged in. */
type BootstrapResolvedDeps = SessionStartDeps & BootstrapClients;

/**
 * `deps` with resolved analyzer clients merged in, or `null` when the
 * bootstrap could not be served and the caller must proceed without them.
 *
 * No cast and no "is one representative field present?" probe: the seam
 * answers with all seventeen clients or with `null`, so the two outcomes are
 * the two branches. A skipped consumer is already counted in the ledger under
 * `analyzer-bootstrap-unavailable`, so it is never mistaken for a clean one.
 */
async function demandBootstrapDeps(
	deps: SessionStartDeps,
	reason: string,
): Promise<BootstrapResolvedDeps | null> {
	const clients = await deps.bootstrap.request(reason);
	if (!clients) return null;
	return { ...deps, ...clients };
}

type StartupMode = "full" | "minimal" | "quick";

/** One parser for `PI_LENS_STARTUP_MODE`: only a literal mode applies (#5419). */
export function startupModeFromEnvValue(
	raw: string | undefined,
): StartupMode | undefined {
	const mode = (raw ?? "").trim().toLowerCase();
	if (mode === "full" || mode === "minimal" || mode === "quick") return mode;
	return undefined;
}

/**
 * Cold-start quick-mode precondition: the explicit env mode, config modes and
 * `PI_LENS_COLD_START_QUICK=0` each suppress the heuristic. Kept as one seam so
 * the mode literal rule is not re-derived beside `resolveStartupMode`.
 */
export function shouldForceFirstSessionQuick(input: {
	env: NodeJS.ProcessEnv;
	projectConfig?: PiLensProjectConfig | undefined;
	globalConfig?: PiLensGlobalConfig | undefined;
}): boolean {
	return (
		input.env.PI_LENS_COLD_START_QUICK !== "0" &&
		!startupModeFromEnvValue(input.env.PI_LENS_STARTUP_MODE) &&
		!input.projectConfig?.startup?.mode &&
		!input.globalConfig?.startup?.mode
	);
}

const HOST_STALL_THRESHOLD_MS = 30_000;

function logHostReadyDelay(deps: SessionStartDeps, cwd: string): void {
	if (
		!deps.emitHostReadyDelay ||
		deps.sessionStartMonotonicAt === undefined ||
		deps.extensionLoadedAt === undefined
	) {
		return;
	}
	const durationMs = Math.max(
		0,
		deps.sessionStartMonotonicAt - deps.extensionLoadedAt,
	);
	logLatency({
		type: "phase",
		filePath: cwd,
		phase: "host_ready_delay",
		durationMs,
		metadata: {
			hostStallSuspected: durationMs > HOST_STALL_THRESHOLD_MS,
			sessionStart: "first-process-session",
			reason: deps.sessionReason,
		},
	});
}

function resolveSnapshotRoot(cwd: string): string {
	const resolvedCwd = path.resolve(cwd);
	const nearest = findNearestProjectRoot(resolvedCwd);
	// Reject a root at — or above — $HOME (the #250/#253 escape); fall back to
	// the cwd so the snapshot stays scoped to the actual workspace. By real path
	// on both sides (#4911): a root or a HOME spelled through a link names the
	// same folder.
	if (
		!nearest ||
		isAtOrAboveHomeDir(
			realpathOrResolve(nearest),
			realpathOrResolve(os.homedir()),
		)
	) {
		return resolvedCwd;
	}
	return nearest;
}

/**
 * #947: meta-first staleness gate. Both interactive paths used to sync-parse
 * the whole `project-snapshot.json` body (110-130ms at 40MB, ~0.5s at the
 * observed 112MB) BEFORE checking freshness — wasted work in the 71% of
 * sessions where the snapshot turns out stale. Read the tiny meta sidecar
 * (`project-snapshot.meta.json`, written on every save) first; when it says
 * stale (seq or version mismatch — the exact fields `isProjectSnapshotFresh`
 * checks), skip the body parse entirely. Callers already tolerate a missing
 * snapshot (fail-open contract). A missing meta file (legacy install, or a
 * snapshot written before the sidecar existed) falls through to parsing the
 * body exactly as before.
 */
/**
 * #1019: build the bounded-replay base from the snapshot's tiny meta sidecar.
 * The sequence index is mirrored into the meta (not just the body) precisely so
 * this read is cheap — reading it does NOT parse the 40-112MB body, preserving
 * the #947 skip-stale optimization. Returns `undefined` (→ full replay) for a
 * legacy meta with no embedded index, a version-mismatched meta (a foreign
 * snapshot generation), or a missing meta. A seq-stale meta is NOT rejected
 * here — folding the newer entries onto it is the whole point; the base's
 * trustworthiness against a truncated/ahead log is guarded inside
 * `readLatestProjectSequence` itself.
 */
function snapshotSequenceBase(root: string): ProjectSequenceBase | undefined {
	const meta = readProjectSnapshotMeta(root);
	if (!meta || meta.version !== PROJECT_SNAPSHOT_VERSION) return undefined;
	const index = meta.sequenceIndex;
	if (!index) return undefined;
	return {
		projectSeq: index.projectSeq,
		fileSeqByPath: index.fileSeqByPath,
		sinceSeq: meta.seq,
		logEntries: meta.logEntries ?? 0,
	};
}
/**
 * #5984: after a seed/merge lands a folded sequence, mirror it into the tiny
 * snapshot meta so the next session's #1019 replay starts at the folded seq
 * (the #1019 base used to persist seq 0 whenever the only save predated the
 * sequence read). The folded map is already normalized and live-pruned; a
 * large map's copy/write is scheduled off the interactive path, and an
 * incomplete view or a newer session never overwrites the meta.
 */
function persistFoldedSequenceMeta(args: {
	snapshotRoot: string;
	runtime: RuntimeCoordinator;
	sessionGeneration: number;
	dbg: (msg: string) => void;
	defer: boolean;
}): void {
	const { snapshotRoot, runtime, sessionGeneration, dbg, defer } = args;
	if (typeof runtime.getFileSeqEntries !== "function") return;
	const persist = () => {
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (runtime.viewMissesLoggedEntries) return;
		try {
			const result = persistProjectSequenceSnapshotMeta({
				cwd: snapshotRoot,
				projectSeq: runtime.projectSeq,
				fileSeqByPath: {
					[Symbol.iterator]: function* () {
						yield* runtime.getFileSeqEntries();
					},
				},
				fileSeqCount: runtime.fileSeqCount,
				logEntries: runtime.viewLogEntries,
			});
			if (result.persisted) {
				dbg(
					`project_snapshot: sequence meta persisted seq=${runtime.projectSeq} entries=${runtime.fileSeqCount}`,
				);
			} else if (
				result.reason !== undefined &&
				result.reason !== "unchanged" &&
				result.reason !== "no-sequence"
			) {
				dbg(`project_snapshot: sequence meta not persisted (${result.reason})`);
			}
		} catch (err) {
			dbg(`project_snapshot: sequence meta persist failed: ${err}`);
			recordDegradationOnce({
				kind: "snapshot-sequence-meta-write-failed",
				subject: snapshotRoot,
				reason: `sequence meta persist failed: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	};
	if (!defer) {
		persist();
		return;
	}
	const immediate = setImmediate(persist);
	immediate.unref?.();
}

/**
 * #1785: one bounded ledger record per timed-out sequence read, so a real
 * occurrence is diagnosable from the ledger alone rather than only from a
 * `dbg` line that most hosts never surface. Carries the project root and the
 * on-disk snapshot's age/size (when one exists) — the identity AC1 asks for:
 * which project, how stale/large the snapshot that got skipped was.
 */
function recordSnapshotSequenceTimeout(args: {
	snapshotRoot: string;
	snapshotPath: string;
}): void {
	let reason = "sequence read timed out; no snapshot on disk";
	try {
		const stat = nodeFs.statSync(args.snapshotPath);
		reason = `sequence read timed out; snapshot age=${Math.round(Date.now() - stat.mtimeMs)}ms size=${stat.size}b`;
	} catch {
		// No snapshot on disk yet — the reason above already covers it.
	}
	incrementDegradationCount({
		kind: "snapshot-sequence-read-timeout",
		subject: args.snapshotRoot,
		reason,
	});
}

/**
 * #1785: the synchronous freshness check made a conservative call with the
 * `UNKNOWN_PROJECT_SEQ` sentinel (never hydrate when the real sequence is
 * unknown). Once the deferred read resolves — a deterministic completion
 * signal, not a sleep — this re-checks freshness against the now-known
 * sequence and hydrates late when the snapshot really was current, instead of
 * leaving the runtime without `cachedExports`/`projectRulesScan` for the rest
 * of the session.
 *
 * #1785 review round F5 (design (a), replacing rounds 1-3's synchronous
 * capture entirely): quick mode's own cold-start warmup ALREADY loads the
 * on-disk snapshot for its own purposes — `cachedSnapshot` at the top of the
 * warmup body, used to reuse a still-fresh `startupScan` verdict — strictly
 * BEFORE the warmup's own possible save (`saveRuntimeProjectSnapshot`, only
 * reached when that verdict was NOT fresh). Reusing THAT already-loaded
 * value costs nothing new: the read was always going to happen regardless of
 * this fix, and it is guaranteed to predate any overwrite the SAME warmup
 * invocation might go on to make — a read-before-write invariant of the
 * warmup's own code, not something this function has to defend against with
 * a race window of its own. `getWarmupOwnSnapshotRead` is a closure over a
 * per-`handleSessionStart`-call LOCAL variable (never module-scope — #1785
 * F6 is exactly the class of bug a module-scope holder here would
 * reintroduce) that the warmup publishes into once its own read completes.
 *
 * When the getter still returns `undefined` — the deferred read resolved
 * before the warmup got that far (or no warmup was ever armed by this call:
 * a later quick-mode call in the same process, print mode, full mode) —
 * there is nothing published yet, so this falls back to a live re-load via
 * `loadProjectSnapshotExportsAndRules`. That fallback is exactly as safe as
 * the primary path: if the warmup hasn't reached its own read yet, it
 * certainly hasn't saved yet either (same invariant), so disk still holds
 * whatever was there before any warmup activity.
 *
 * Both the published value and the fallback re-load are the narrow,
 * postings-free `ProjectSnapshotExportsAndRules` shape — never the full
 * `loadProjectSnapshot`. This path only ever hydrates
 * `cachedExports`/`projectRulesScan`; it can NOT hydrate `wordIndex` even
 * when the underlying snapshot would otherwise have one, because the narrow
 * type never carries it. That is intentional, not a regression: F2's hazard
 * was this exact path nulling a `wordIndex` that quick mode's warmup had, in
 * the meantime, built for real — the warmup remains the sole source of a
 * late-arriving `wordIndex` for the interactive path.
 */
function retroactivelyHydrateAfterDeferredSequence(args: {
	getWarmupOwnSnapshotRead: () =>
		| ProjectSnapshotExportsAndRules
		| null
		| undefined;
	snapshotRoot: string;
	runtime: RuntimeCoordinator;
	dbg: (msg: string) => void;
}): (latestSeq: ProjectSequenceIndex) => void {
	return (latestSeq) => {
		const published = args.getWarmupOwnSnapshotRead();
		const snapshot =
			published !== undefined
				? published
				: loadProjectSnapshotExportsAndRules(args.snapshotRoot);
		if (
			!snapshot ||
			snapshot.version !== PROJECT_SNAPSHOT_VERSION ||
			snapshot.incomplete ||
			(snapshot.logEntries ?? 0) < (latestSeq.unlockedThrough ?? 0) ||
			snapshot.seq !== latestSeq.projectSeq
		) {
			return;
		}
		const hydrated = hydrateRuntimeFromProjectSnapshotIfIdle(
			args.runtime,
			snapshot,
		);
		if (hydrated) {
			args.dbg(
				`session_start: deferred sequence read confirmed snapshot freshness — hydrating cachedExports/projectRulesScan late (seq=${snapshot.seq})`,
			);
		} else {
			args.dbg(
				`session_start: deferred sequence read confirmed snapshot freshness (seq=${snapshot.seq}), but the runtime already has live state (warmup or another task got there first) — skipping late hydration to avoid clobbering it`,
			);
		}
	};
}

function loadSnapshotBodyUnlessStale(args: {
	root: string;
	currentProjectSeq: number;
	unlockedThrough: number;
	dbg: (msg: string) => void;
}): { snapshot: ProjectSnapshot | null; skippedStale: boolean } {
	const meta = readProjectSnapshotMeta(args.root);
	if (
		meta &&
		isProjectSnapshotMetaStale(
			meta,
			args.currentProjectSeq,
			args.unlockedThrough,
		)
	) {
		args.dbg(
			`project_snapshot: meta gate stale (metaSeq=${meta.seq} metaVersion=${meta.version} current=${args.currentProjectSeq}) — skipping body parse`,
		);
		return { snapshot: null, skippedStale: true };
	}
	return {
		snapshot: loadProjectSnapshot(args.root),
		skippedStale: false,
	};
}

function describeSnapshotMiss(
	snapshot: ProjectSnapshot | null,
	currentProjectSeq: number,
	args: {
		skippedStale: boolean;
		bodyPresent: boolean;
		unlockedThrough: number;
	},
): string {
	if (args.skippedStale) return "stale-meta-gate";
	if (!snapshot) return args.bodyPresent ? "invalid-body" : "missing";
	if (snapshot.seq !== currentProjectSeq) {
		return `stale(seq=${snapshot.seq}, current=${currentProjectSeq})`;
	}
	// #3511 review round 2: an unlocked change-log entry the snapshot's
	// runtime never folded may share its seq.
	if ((snapshot.logEntries ?? 0) < args.unlockedThrough) {
		return `unlocked-entry-after-fold(folded=${snapshot.logEntries ?? 0}, unlocked=${args.unlockedThrough})`;
	}
	// Defensive-only arm: parseSnapshot rejects incompatible versions, and a
	// same-sequence parsed snapshot is fresh. Keep this classification explicit
	// so a future loader change cannot collapse it into a generic miss.
	return "incompatible";
}

function logProjectSnapshotProbe(args: {
	dbg: (msg: string) => void;
	root: string;
	currentProjectSeq: number;
	unlockedThrough: number;
	snapshot: ProjectSnapshot | null;
	missReason: string;
}): void {
	args.dbg(
		`project_snapshot: probe root=${args.root} path=${getProjectSnapshotPath(args.root)} currentSeq=${args.currentProjectSeq}`,
	);
	if (
		isProjectSnapshotFresh(
			args.snapshot,
			args.currentProjectSeq,
			args.unlockedThrough,
		)
	) {
		args.dbg(
			`project_snapshot: loaded seq=${args.snapshot.seq} exports=${args.snapshot.cachedExports.length} files=${Object.keys(args.snapshot.files ?? {}).length} reverseDeps=${Object.keys(args.snapshot.reverseDeps ?? {}).length} startupScan=${Boolean(args.snapshot.startupScan)} languageProfile=${Boolean(args.snapshot.languageProfile)}`,
		);
	} else {
		args.dbg(`project_snapshot: miss reason=${args.missReason}`);
	}
}

/**
 * The sequence-then-snapshot step both session_start modes run (quick and
 * full): read the project sequence under its budget, decide whether the
 * on-disk snapshot is fresh against it, emit the `session_start_sequence_read`
 * and `session_start_snapshot_load` records and the snapshot probe, and
 * hydrate the runtime from a fresh snapshot. Returns that fresh snapshot, or
 * `null` when it was missing, stale or untrusted (full mode reads its startup
 * scan and language profile from it).
 *
 * `onDeferredSequenceResolved` is the one place the modes differ on purpose:
 * quick mode passes the retroactive hydration (#1785); full mode passes none
 * (its call site says why).
 */
async function readSequenceAndHydrateFreshSnapshot(args: {
	snapshotRoot: string;
	cwd: string;
	runtime: RuntimeCoordinator;
	sessionGeneration: number;
	dbg: (msg: string) => void;
	onDeferredSequenceResolved?: (latestSeq: ProjectSequenceIndex) => void;
}): Promise<ProjectSnapshot | null> {
	const {
		snapshotRoot,
		cwd,
		runtime,
		sessionGeneration,
		dbg,
		onDeferredSequenceResolved,
	} = args;
	const sequenceReadStartedAt = Date.now();
	// `readSequenceWithBudget` races its read against `sequenceReadBudgetMs()`,
	// which is capped at the hook's wall budget, so its own timeout arm (the
	// one that keeps the deferred reseed and the #1785 late hydration attached
	// to the read) is what ends a stalled wait. `bounded()` at the same budget
	// is the census backstop for this await: it is created after the inner
	// timer, so the inner arm fires first and a read that lands later still
	// recovers; an abandonment here would drop that recovery, so it must not be
	// the arm that fires. `signal` is `undefined`: `SessionStartDeps` carries
	// none, and `index.ts` awaits this whole handler under `bounded()` with the
	// hook's `ctx.signal`.
	const { latestSeq, timedOut } =
		(await bounded(
			readSequenceWithBudget({
				snapshotRoot,
				base: snapshotSequenceBase(snapshotRoot),
				cwd,
				runtime,
				sessionGeneration,
				dbg,
				onDeferredSequenceResolved,
			}),
			{
				ms: HOOK_WALL_BUDGET_MS.session_start,
				signal: undefined,
				hook: "session_start",
				label: "readSequenceWithBudget",
			},
		)) ?? coldSequenceRead();
	logLatency({
		type: "phase",
		phase: "session_start_sequence_read",
		filePath: cwd,
		startedAt: new Date(sequenceReadStartedAt).toISOString(),
		durationMs: Date.now() - sequenceReadStartedAt,
		metadata: { entries: latestSeq.fileSeqByPath.size, timedOut },
	});
	if (timedOut) {
		recordSnapshotSequenceTimeout({
			snapshotRoot,
			snapshotPath: getProjectSnapshotPath(snapshotRoot),
		});
	}
	runtime.seedProjectSequence?.(
		latestSeq.projectSeq,
		latestSeq.fileSeqByPath,
		latestSeq.logEntries,
	);
	if (runtime.isCurrentSession(sessionGeneration)) {
		persistFoldedSequenceMeta({
			snapshotRoot,
			runtime,
			sessionGeneration,
			dbg,
			defer: !timedOut && runtime.fileSeqCount > 1000,
		});
	}
	const effectiveSeq = runtime.projectSeq ?? latestSeq.projectSeq;
	dbg(
		`session_start sequence: projectSeq=${effectiveSeq} fileSeqEntries=${latestSeq.fileSeqByPath.size}`,
	);
	// #1162 review follow-up (P3): a timed-out read's cold sentinel
	// (`projectSeq: 0`) must never satisfy the freshness check, or a project's
	// real first-ever snapshot (persisted at `seq === 0`) would hydrate as
	// fresh despite the on-disk log having moved past it. `runtime.projectSeq`
	// itself is left at 0, which Fix 1's advancement guard in
	// `readSequenceWithBudget` depends on.
	const freshnessSeq = timedOut ? UNKNOWN_PROJECT_SEQ : effectiveSeq;

	const snapshotLoadStartedAt = Date.now();
	const snapshotPath = getProjectSnapshotPath(snapshotRoot);
	let snapshotBytes = 0;
	try {
		snapshotBytes = nodeFs.statSync(snapshotPath).size;
	} catch {
		// Missing snapshots are the normal cold-start case.
	}
	const snapshotBodyPresent =
		nodeFs.existsSync(snapshotPath) ||
		nodeFs.existsSync(getProjectSnapshotLegacyPath(snapshotRoot));
	const snapshotGate = loadSnapshotBodyUnlessStale({
		root: snapshotRoot,
		currentProjectSeq: freshnessSeq,
		unlockedThrough: latestSeq.unlockedThrough ?? 0,
		dbg,
	});
	const snapshot = snapshotGate.snapshot;
	const snapshotFresh = isProjectSnapshotFresh(
		snapshot,
		freshnessSeq,
		latestSeq.unlockedThrough,
	);
	const snapshotMissReason = describeSnapshotMiss(snapshot, freshnessSeq, {
		skippedStale: snapshotGate.skippedStale,
		bodyPresent: snapshotBodyPresent,
		unlockedThrough: latestSeq.unlockedThrough ?? 0,
	});
	logLatency({
		type: "phase",
		phase: "session_start_snapshot_load",
		filePath: cwd,
		startedAt: new Date(snapshotLoadStartedAt).toISOString(),
		durationMs: Date.now() - snapshotLoadStartedAt,
		metadata: {
			bytes: snapshotBytes,
			fresh: snapshotFresh,
			seq: snapshot?.seq ?? null,
			reason: snapshotFresh ? undefined : snapshotMissReason,
			...(snapshotGate.skippedStale ? { skippedStale: true } : {}),
			...(timedOut ? { sequenceUnknown: true } : {}),
		},
	});
	logProjectSnapshotProbe({
		dbg,
		root: snapshotRoot,
		currentProjectSeq: freshnessSeq,
		unlockedThrough: latestSeq.unlockedThrough ?? 0,
		snapshot,
		missReason: snapshotMissReason,
	});
	const freshSnapshot = snapshotFresh ? snapshot : null;
	if (freshSnapshot) {
		hydrateRuntimeFromProjectSnapshot(runtime, freshSnapshot);
		if (runtime.wordIndex)
			publishHydratedIndex(snapshotRoot, runtime.wordIndex, "session_start");
	}
	return freshSnapshot;
}

function resolveStartupMode(
	projectConfig?: PiLensProjectConfig,
	globalConfig?: PiLensGlobalConfig,
): StartupMode {
	const envMode = startupModeFromEnvValue(process.env.PI_LENS_STARTUP_MODE);
	if (envMode) return envMode;
	const configMode =
		projectConfig?.startup?.mode ?? globalConfig?.startup?.mode;
	if (configMode) return configMode;

	if (isPrintMode()) {
		return "quick";
	}

	return "full";
}

// --- Session-start helpers ---

// #1162: bound the session_start sequence read to this budget. The default
// mirrors the issue's ~250ms figure; overridable for tests (mirrors the
// `PI_LENS_WARMUP_DELAY_MS` precedent above) so a regression can use a tiny
// budget instead of racing a real 250ms wall-clock wait.
//
// Capped at the hook's wall budget (#4977 review F1): a widened override must
// not hold `session_start` past the wall, and the cap sits INSIDE the race, so
// the arm that attaches the deferred reseed and the #1785 late hydration is
// the one that fires. An outer `bounded()` alone abandons the whole call and
// drops that recovery.
function sequenceReadBudgetMs(): number {
	return positiveIntEnv(
		"PI_LENS_SEQUENCE_READ_BUDGET_MS",
		250,
		HOOK_WALL_BUDGET_MS.session_start,
	);
}

// #1162 review follow-up (P3): the sentinel used ONLY for the snapshot
// freshness check (`isProjectSnapshotFresh`/`isProjectSnapshotMetaStale`,
// both `=== currentProjectSeq` equality) when a sequence read timed out.
// Every real `projectSeq`/`snapshot.seq` is >= 0 (both derive from
// `Math.max(0, ...)`/a monotonic fold starting at 0), so this value can
// never collide with a legitimate seq — including a project's real
// first-ever snapshot persisted at `seq === 0`, which the cold-seed's OWN
// `projectSeq: 0` would otherwise alias. Deliberately kept separate from
// `runtime.projectSeq` (which a timed-out read still seeds to plain `0`):
// the reseed-advancement guard on the deferred continuation below needs
// `runtime.projectSeq` to read exactly 0 immediately after a cold seed so
// `> 0` reliably means "a bump happened in the stall window", which this
// sentinel is never fed into.
const UNKNOWN_PROJECT_SEQ = -1;

/**
 * Bound the sequence read that gates snapshot freshness (#1162). Normally
 * ~2ms, but the underlying read is a blocking `fs.readFileSync` that can
 * balloon under host I/O pressure (2125ms observed) with NO escape hatch —
 * and a `setTimeout`/`Promise.race` timeout can never preempt a *synchronous*
 * read (the thread only returns to the event loop once the OS call
 * returns). The fix is to read asynchronously (`readLatestProjectSequenceAsync`,
 * which uses `fs.promises.readFile` and genuinely yields) so a timeout CAN
 * win the race.
 *
 * On the healthy path (the overwhelming common case) the async read settles
 * first and this adds ~zero overhead beyond one microtask hop. On a stalled
 * read, the timeout wins: the caller proceeds immediately with a cold
 * sequence (`{ projectSeq: 0, fileSeqByPath: empty }` — byte-identical to
 * what a full replay of a missing/empty log already produces, so this is
 * exactly the existing cold-start case, not a new code path) while the real
 * read keeps running in the background. When it resolves, it re-seeds the
 * runtime so the warm-start optimization is recovered for the NEXT
 * session_start/turn instead of lost for the rest of the process — unless
 * the session has since moved on (`runtime.isCurrentSession`) or this is a
 * one-shot `pi --print` process (`isPrintMode()`), which has no future
 * session in-process to benefit and where letting background work outlive
 * settle is exactly the referenced-handle retention class #1154/#1153 just
 * closed. The timeout timer itself is `.unref()`'d and always cleared on
 * both race outcomes, so it never holds the process open either.
 *
 * Never silent (shape 10): the caller's `session_start_sequence_read`
 * latency line always carries `timedOut`, and a successful deferred reseed
 * logs its own `session_start_sequence_read_deferred_reseed` phase.
 */
async function readSequenceWithBudget(args: {
	snapshotRoot: string;
	base?: ProjectSequenceBase;
	cwd: string;
	runtime: RuntimeCoordinator;
	sessionGeneration: number;
	dbg: (msg: string) => void;
	/**
	 * #1785: the sequence read that timed out is still running in the
	 * background (see below) and, once it lands, is the FIRST point this
	 * session ever learns the real project sequence. Without this hook the
	 * only thing the deferred completion did was reseed `runtime.projectSeq`
	 * — the snapshot hydration decision made synchronously (with the
	 * `UNKNOWN_PROJECT_SEQ` sentinel, which can never match) stood for the
	 * rest of the session even once the real sequence proved the snapshot
	 * WAS fresh. Called with the resolved sequence so the caller can
	 * retroactively hydrate; skipped whenever the reseed itself is skipped
	 * (cross-session move-on or an in-window edit already advanced
	 * `runtime.projectSeq` — hydrating from the pre-edit snapshot over that
	 * would silently regress the edit).
	 */
	onDeferredSequenceResolved?: (latestSeq: ProjectSequenceIndex) => void;
}): Promise<{ latestSeq: ProjectSequenceIndex; timedOut: boolean }> {
	const {
		snapshotRoot,
		base,
		cwd,
		runtime,
		sessionGeneration,
		dbg,
		onDeferredSequenceResolved,
	} = args;
	const skipWait = projectChangeLogReplayExceedsSyncBudget(snapshotRoot, base);
	if (skipWait && isPrintMode()) {
		dbg(
			"session_start: change log exceeds the synchronous replay budget — one-shot print keeps the cold sequence",
		);
		return coldSequenceRead();
	}
	const readPromise = readLatestProjectSequenceAsync(snapshotRoot, base);

	const raced = skipWait
		? undefined
		: await withBudget(
				readPromise.then((latestSeq) => ({ latestSeq })),
				sequenceReadBudgetMs(),
			);

	if (raced !== undefined) {
		return { latestSeq: raced.latestSeq, timedOut: false };
	}

	dbg(
		skipWait
			? `session_start: change log exceeds the synchronous replay budget — replaying in the background and falling back to cold-start sequence`
			: `session_start: sequence read exceeded ${sequenceReadBudgetMs()}ms budget — falling back to cold-start sequence`,
	);

	if (!isPrintMode()) {
		readPromise
			.then((latestSeq) => {
				if (!runtime.isCurrentSession(sessionGeneration)) return;
				// #1162 review follow-up (P3): `isCurrentSession` alone catches a
				// CROSS-session move-on but not a SAME-session advancement in the
				// stall window. Interleaving: timeout -> cold seed sets
				// projectSeq=0 -> handler returns -> agent edits file X ->
				// `bumpFileSeq(X)` advances `_projectSeq`/`_fileSeq[X]` -> this
				// deferred read completes. Reseeding here would blindly `.clear()`
				// and repopulate `_fileSeq`/`_fileLastProjectSeq` from the STALE
				// pre-edit snapshot, erasing the in-window bump for file X (a
				// transient inconsistency that self-heals into a full sweep per
				// `seedProjectSequence`'s empty-changed-map invariant — safe, but
				// worth not doing). The cold seed always sets `projectSeq` to
				// exactly 0, so `runtime.projectSeq > 0` here can ONLY be true if a
				// `bumpFileSeq` ran since — i.e. an in-window edit — never a false
				// positive from a legitimately-empty log (which leaves it at 0, and
				// the reseed below is then still wanted: it recovers the real,
				// possibly non-empty, result that arrived too late for the budget).
				//
				// #3511 review B2: the late read is folded in, not dropped. Since
				// logged edits allocate from the log, an in-window edit also marks
				// this runtime's view incomplete (the cold seed folded nothing), and
				// only this merge can clear that mark within the session.
				if (runtime.projectSeq > 0) {
					const mergeStartedAt = Date.now();
					runtime.mergeProjectSequence?.(
						latestSeq.projectSeq,
						latestSeq.fileSeqByPath,
						latestSeq.logEntries,
					);
					logLatency({
						type: "phase",
						phase: "session_start_sequence_read_deferred_reseed",
						filePath: cwd,
						startedAt: new Date(mergeStartedAt).toISOString(),
						durationMs: Date.now() - mergeStartedAt,
						metadata: {
							entries: latestSeq.fileSeqByPath.size,
							deferred: true,
							merged: true,
						},
					});
					dbg(
						`session_start: deferred sequence read completed after an in-window edit — merged projectSeq=${latestSeq.projectSeq} into the advanced session (now ${runtime.projectSeq})`,
					);
					persistFoldedSequenceMeta({
						snapshotRoot,
						runtime,
						sessionGeneration,
						dbg,
						defer: runtime.fileSeqCount > 1000,
					});
					return;
				}
				const reseedStartedAt = Date.now();
				runtime.seedProjectSequence?.(
					latestSeq.projectSeq,
					latestSeq.fileSeqByPath,
					latestSeq.logEntries,
				);
				logLatency({
					type: "phase",
					phase: "session_start_sequence_read_deferred_reseed",
					filePath: cwd,
					startedAt: new Date(reseedStartedAt).toISOString(),
					durationMs: Date.now() - reseedStartedAt,
					metadata: { entries: latestSeq.fileSeqByPath.size, deferred: true },
				});
				dbg(
					`session_start: deferred sequence read completed — reseeded projectSeq=${latestSeq.projectSeq} fileSeqEntries=${latestSeq.fileSeqByPath.size}`,
				);
				persistFoldedSequenceMeta({
					snapshotRoot,
					runtime,
					sessionGeneration,
					dbg,
					defer: runtime.fileSeqCount > 1000,
				});
				onDeferredSequenceResolved?.(latestSeq);
			})
			.catch((err) => {
				dbg(`session_start: deferred sequence read failed: ${err}`);
			});
	}

	return coldSequenceRead();
}

/** The cold-start answer for a sequence read that did not land in its bound. */
function coldSequenceRead(): {
	latestSeq: ProjectSequenceIndex;
	timedOut: true;
} {
	return {
		latestSeq: { projectSeq: 0, fileSeqByPath: new Map<string, number>() },
		timedOut: true,
	};
}

async function igniteWarmFiles(
	cwd: string,
	warmFiles: string[],
	runtime: RuntimeCoordinator,
	sessionGeneration: number,
	dbg: (msg: string) => void,
): Promise<void> {
	try {
		dbg(`session_start lsp-warm: ${warmFiles.length} warm file(s) configured`);

		await initLSPConfig(cwd);
		if (!runtime.isCurrentSession(sessionGeneration)) return;

		const lspService = (await loadLspService()).getLSPService();
		const total = warmFiles.length;
		let loaded = 0;
		let errors = 0;

		for (const relPath of warmFiles) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			const filePath = path.isAbsolute(relPath)
				? relPath
				: path.resolve(cwd, relPath);
			if (!nodeFs.existsSync(filePath)) {
				dbg(`session_start lsp-warm: not found: ${relPath}`);
				errors++;
				continue;
			}
			try {
				const read = readBoundedFile(filePath);
				if (read.kind !== "ok") throw read.error;
				const content = read.text;
				await lspService.touchFile(filePath, content, {
					diagnostics: "none",
					source: "startup-warm",
					clientScope: "primary",
					maxClientWaitMs: 2000,
				});
				loaded++;
			} catch (err) {
				dbg(`session_start lsp-warm: error ${relPath}: ${err}`);
				errors++;
			}
		}

		dbg(`session_start lsp-warm: ${loaded}/${total} opened (${errors} err)`);
	} catch (err) {
		dbg(`session_start lsp-warm: config/init error: ${err}`);
	}
}

/**
 * Fallback warm when a project has no explicit `warmFiles`: pre-spawn the LSP
 * for the project's *dominant* language (highest source-file count) by opening
 * one representative file. This eliminates the cold-spawn stall the first edit
 * would otherwise pay (`lsp_client_wait_timeout`, observed up to 5s on
 * TypeScript/Deno). Only a single server is warmed — launching every detected
 * language's server at once (rust-analyzer + gopls + tsserver …) would spike CPU
 * and the event loop at startup, working against the very latency we protect.
 * Projects that want more pre-warming can list explicit `warmFiles` (#203).
 */
async function igniteDominantLanguageWarm(
	cwd: string,
	runtime: RuntimeCoordinator,
	sessionGeneration: number,
	dbg: (msg: string) => void,
): Promise<void> {
	try {
		await initLSPConfig(cwd);
		if (!runtime.isCurrentSession(sessionGeneration)) return;

		const lspService = (await loadLspService()).getLSPService();
		const { collectSourceFilesAsync } = await import("./source-filter.js");
		const { CODE_KINDS, detectFileKind } = await import("./file-kinds.js");
		// Async, event-loop-yielding walk (deferred off the interactive path).
		// inspectGeneratedHeaders:false keeps the walk to directory reads only — no
		// per-file content opens — so we never hold a file handle (cheaper, and it
		// can't collide with concurrent fs teardown). Picking a representative file
		// doesn't need generated-banner filtering.
		const files = await collectSourceFilesAsync(cwd, {
			inspectGeneratedHeaders: false,
		});
		if (!runtime.isCurrentSession(sessionGeneration)) return;

		// Rank languages by source-file count. Computed here from the scan rather
		// than reused from languageProfile.counts, which is left empty on the
		// no-warm-caches startup path (detectProjectLanguageProfile is called with
		// an empty file list there).
		const counts = new Map<FileKind, number>();
		for (const f of files) {
			const kind = detectFileKind(f);
			if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
		}
		if (counts.size === 0) {
			dbg("session_start lsp-warm: no detected languages to auto-warm");
			return;
		}
		const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);

		// #894 review: data/doc kinds (json/yaml/markdown/…) have builtin LSP
		// servers too, and broadened enumeration makes them countable — so a TS
		// repo with more .json/.yml than .ts files would otherwise warm the
		// json/yaml server while tsserver still pays the ~5s cold-spawn stall
		// this warm exists to prevent (#203). Rank CODE_KINDS first; non-code
		// kinds stay as a fallback so a pure-config/docs repo still warms its
		// dominant server.
		const warmOrder = [
			...ranked.filter(([kind]) => CODE_KINDS.has(kind)),
			...ranked.filter(([kind]) => !CODE_KINDS.has(kind)),
		];

		// Walk languages by descending count; warm the first that has both an LSP
		// server and a representative on-disk file.
		for (const [kind] of warmOrder) {
			const sample = files.find(
				(f) => detectFileKind(f) === kind && lspService.supportsLSP(f),
			);
			if (!sample) continue;
			const read = await readBoundedFileAsync(sample);
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			if (read.kind !== "ok") throw read.error;
			const content = read.text;
			await lspService.touchFile(sample, content, {
				diagnostics: "none",
				source: "startup-warm-dominant",
				clientScope: "primary",
				maxClientWaitMs: 2000,
			});
			dbg(
				`session_start lsp-warm: dominant=${kind} via ${path.basename(sample)}`,
			);
			return;
		}
		dbg("session_start lsp-warm: no dominant-language LSP file found to warm");
	} catch (err) {
		dbg(`session_start lsp-warm: dominant warm error: ${err}`);
	}
}

function firePreinstallDefaults(
	ensureTool: SessionStartDeps["ensureTool"],
	dbg: SessionStartDeps["dbg"],
	startupDefaults: string[],
): void {
	for (const tool of startupDefaults) {
		// Only a tool whose installer entry opts in is installed unasked (#5410 D9);
		// a runner or formatter reports any other one "not installed".
		if (!shouldAutoInstallTool(tool)) {
			dbg(
				`session_start preinstall ${tool}: skipped (installer entry does not opt in)`,
			);
			continue;
		}
		const startedAt = Date.now();
		dbg(`session_start preinstall ${tool}: start`);
		ensureTool(tool)
			.then((toolPath) => {
				if (toolPath) {
					dbg(`session_start: ${tool} ready at ${toolPath}`);
					dbg(
						`session_start preinstall ${tool}: success (${Date.now() - startedAt}ms)`,
					);
				} else {
					dbg(`session_start: ${tool} installation unavailable`);
					dbg(
						`session_start preinstall ${tool}: unavailable (${Date.now() - startedAt}ms)`,
					);
				}
			})
			.catch((err) => {
				dbg(`session_start: ${tool} pre-install error: ${err}`);
				dbg(
					`session_start preinstall ${tool}: error (${Date.now() - startedAt}ms)`,
				);
			});
	}
}

/**
 * Default delay before the managed-tool version refresh runs (#1730). Long
 * enough that `session_start`, the startup scans, and the tool preinstalls have
 * all settled — the refresh may spawn one `npm update`, and that must never
 * compete with the work the user is waiting on.
 */
const MANAGED_TOOL_REFRESH_DELAY_MS = 30_000;

/**
 * The pending managed-tool refresh timer of the CURRENT activation, so a
 * `/reload` cannot leave the previous activation's timer holding its own
 * `rulePack` decision (#4780 review). Module scope is where a session latch
 * lives (AGENTS.md shape 17); `resetSessionScopedState` is its reset.
 */
let managedToolRefreshTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Cancel a refresh timer armed by a previous activation.
 *
 * Reload stays in one process, so without this an activation that armed the
 * timer with `rulePack: true` and was then reloaded with Opengrep disabled still
 * downloads the 2.5 MB registry pack and spends up to 180 s validating it for a
 * scanner nobody runs. The cadence is persisted, so a cancelled timer costs no
 * work: the next full-mode session arms a fresh one from its own flag.
 */
function cancelScheduledManagedToolRefresh(): void {
	if (managedToolRefreshTimer === undefined) return;
	clearTimeout(managedToolRefreshTimer);
	managedToolRefreshTimer = undefined;
}

/**
 * Schedule the periodic managed-tool refresh (#1730) on an unref'd background
 * timer.
 *
 * `session_start`'s own cost here is a single `setTimeout` registration: the
 * refresh module is not even imported until the timer fires. The timer is
 * unref'd so a one-shot process exits without waiting for it, matching the
 * warmup timer above. Whether a refresh actually runs is decided inside
 * `runManagedToolRefresh` against a PERSISTED per-tool stamp, so a launch loop
 * cannot escalate the weekly cadence.
 */
export function scheduleManagedToolRefresh(
	dbg: SessionStartDeps["dbg"],
	rulePack: boolean,
): void {
	const delayMs = Math.min(
		nonNegativeIntEnv(
			"PI_LENS_TOOL_REFRESH_DELAY_MS",
			MANAGED_TOOL_REFRESH_DELAY_MS,
		),
		MAX_TIMER_DELAY_MS,
	);
	const timer = setTimeout(
		() => {
			managedToolRefreshTimer = undefined;
			void (async () => {
				try {
					const refresh = await import("./installer/managed-tool-refresh.js");
					const outcome = await refresh.runManagedToolRefresh(undefined, {
						rulePack,
					});
					if (outcome.skipped) {
						dbg(`session_start tool-refresh: skipped (${outcome.skipped})`);
						return;
					}
					for (const result of outcome.refreshed) {
						dbg(
							`session_start tool-refresh: ${result.toolId} ${result.ok ? "ok" : "failed"}` +
								`${result.changed ? ` ${result.previousVersion ?? "unknown"} → ${result.currentVersion}` : " (unchanged)"}`,
						);
					}
				} catch (err) {
					dbg(`session_start tool-refresh: error ${err}`);
				}
			})();
		},
		Number.isFinite(delayMs) ? delayMs : MANAGED_TOOL_REFRESH_DELAY_MS,
	);
	timer.unref?.();
	managedToolRefreshTimer = timer;
}

async function probePrettierInstall(
	ensureTool: SessionStartDeps["ensureTool"],
	dbg: SessionStartDeps["dbg"],
	analysisRoot: string,
): Promise<void> {
	const pkgPath = path.join(analysisRoot, "package.json");
	try {
		const read = await readProjectJsonAsync<{
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			prettier?: unknown;
		} | null>(pkgPath);
		// No readable package.json at the cwd root: nothing declares prettier.
		if (read.kind !== "ok") return;
		const pkg = read.value;
		const usesPrettier =
			!!pkg?.devDependencies?.prettier ||
			!!pkg?.dependencies?.prettier ||
			pkg?.prettier !== undefined;
		if (usesPrettier) {
			dbg("session_start: project uses prettier, ensuring install...");
			ensureTool("prettier")
				.then((p) => {
					if (p) dbg(`session_start: prettier ready at ${p}`);
					else dbg("session_start: prettier install failed silently");
				})
				.catch((err) => dbg(`session_start: prettier install error: ${err}`));
		}
	} catch {
		// no package.json at cwd root
	}
}

/** A todo scanner that may expose a per-file API (newer) or only the
 * directory walk (older / mocked). `scanFile` returns the items array directly
 * (`TodoItem[]`); `scanDirectory` returns a `{ items }` result. */
type TodoScannerLike = {
	scanDirectory: (root: string) => { items: unknown[] };
	scanFile?: (filePath: string) => unknown[];
};

/** Scan one file via the per-file API, pushing any items. Tolerates an
 * unreadable file and a scanner without `scanFile` (no-op). */
function scanOneTodoFile(
	scanner: TodoScannerLike,
	filePath: string,
	items: unknown[],
): void {
	if (typeof scanner.scanFile !== "function") return;
	try {
		// scanFile returns TodoItem[] directly (not a { items } result).
		const result = scanner.scanFile(filePath);
		if (Array.isArray(result)) items.push(...result);
	} catch {
		// Per-file error: skip and continue (matches scanDirectory's tolerance).
	}
}

/** Collect the TODO baseline without blocking: enumerate source files and scan
 * them per-file, yielding to the event loop every 30 files. Falls back to the
 * blocking `scanDirectory` if the chunked path can't run (import error or a
 * scanner without `scanFile`). */
async function collectTodoBaselineItems(
	scanner: TodoScannerLike,
	analysisRoot: string,
	stillCurrent: () => boolean,
): Promise<unknown[]> {
	const items: unknown[] = [];
	try {
		const { getSourceFilesAsync } = await import("./scan-utils.js");
		// Enumerate with the chunked-yield walker so the file collection itself
		// (the previously-synchronous ~1.5s burst on a 2k-file tree) no longer
		// blocks the event loop before the per-file scan loop below even starts.
		const files = await getSourceFilesAsync(analysisRoot, true);
		if (!stillCurrent()) return items;
		const deadline = createDeadline(8);
		for (const file of files) {
			if (!stillCurrent()) return items;
			scanOneTodoFile(scanner, file, items);
			// scanFile cost scales with the file contents, so a count cadence cannot
			// bound the event-loop block across differently-sized corpora.
			await yieldIfOverBudget(deadline);
		}
	} catch {
		const todoResult = scanner.scanDirectory(analysisRoot);
		items.push(...todoResult.items);
	}
	return items;
}

// word-index — identifier inverted index + BM25 for ranked symbol search
// (#162). Shared load -> rebuild-if-stale -> persist lifecycle (#348), the same
// shape the call-graph task uses: reuse a fresh persisted index when the
// project `seq` hasn't moved since it was built, otherwise do a bounded
// rebuild and persist. Called from the full-mode background task AND the
// quick-mode cold-start warmup pass (below) so every startup mode ends up
// with a queryable index once per session, off the hot path.
interface WordIndexWarmupResult {
	mode: "full" | "incremental";
	refreshed: number;
	dropped: number;
	skipped?: number;
	reused: number;
}

async function buildOrRefreshWordIndex(args: {
	runtime: RuntimeCoordinator;
	sessionGeneration: number;
	analysisRoot: string;
	snapshotRoot: string;
	dbg: (msg: string) => void;
}): Promise<WordIndexWarmupResult | undefined> {
	const { runtime, sessionGeneration, analysisRoot, snapshotRoot, dbg } = args;
	if (!runtime.isCurrentSession(sessionGeneration)) return;
	const startMs = Date.now();
	let rebuildPreflightFiles:
		| import("./word-index.js").WordIndexPreflightFiles
		| undefined;

	const latestSeq = (await bounded(
		readLatestProjectSequenceAsync(
			snapshotRoot,
			snapshotSequenceBase(snapshotRoot),
		),
		{
			ms: HOOK_WALL_BUDGET_MS.session_start,
			signal: undefined,
			hook: "session_start",
			label: "buildOrRefreshWordIndex",
		},
	)) ?? { projectSeq: 0, fileSeqByPath: new Map<string, number>() };
	const effectiveSeq = runtime.projectSeq ?? latestSeq.projectSeq;
	const snapshotLoadStartMs = Date.now();
	const snapshot = loadProjectSnapshot(snapshotRoot);
	const snapshotLoadMs = Date.now() - snapshotLoadStartMs;
	if (snapshot?.wordIndex) {
		const {
			deserializeWordIndex,
			refreshWordIndexIncrementally,
			countWordIndexPostingEntries,
			estimateWordIndexResidentBytes,
			notifyWordIndexPublished,
		} = await import("./word-index.js");
		const deserializeStartMs = Date.now();
		const index = deserializeWordIndex(snapshot.wordIndex);
		const deserializeMs = Date.now() - deserializeStartMs;
		if (index) {
			try {
				const result = await refreshWordIndexIncrementally(
					index,
					analysisRoot,
					() => runtime.isCurrentSession(sessionGeneration),
				);
				if (!runtime.isCurrentSession(sessionGeneration)) return;
				if (result.mode === "full-required") {
					rebuildPreflightFiles = result.preflightFiles;
					dbg(
						`session_start word-index: incremental preflight selected full rebuild (${result.reason})`,
					);
					logWordIndex({
						phase: "incremental_fallback",
						cwd: snapshotRoot,
						trigger: "session_start",
						reason: result.reason,
						phaseDurationsMs: {
							snapshotLoadMs,
							deserializeMs,
							...result.timings,
						},
					});
				} else {
					runtime.wordIndex = index;
					notifyWordIndexPublished(snapshotRoot, index, "session_start");
					let snapshotSaveSyncMs = 0;
					// A stale project seq must be advanced even when mtimes prove every
					// indexed document reusable. Fresh snapshots with no changes avoid
					// an unnecessary rewrite of the large shared snapshot.
					if (
						!isProjectSnapshotFresh(
							snapshot,
							effectiveSeq,
							latestSeq.unlockedThrough,
						) ||
						result.refreshed > 0 ||
						result.dropped > 0 ||
						snapshot.wordIndex.truncated !== index.truncated
					) {
						const serializeSaveEnqueueStartMs = Date.now();
						saveRuntimeProjectSnapshot({ cwd: snapshotRoot, runtime, dbg });
						snapshotSaveSyncMs = Date.now() - serializeSaveEnqueueStartMs;
					}
					const phases =
						`snapshot-load=${snapshotLoadMs}ms, deserialize=${deserializeMs}ms, ` +
						`source-walk=${result.timings.sourceWalkMs}ms, stat-walk=${result.timings.statWalkMs}ms, ` +
						`refresh-reads=${result.timings.refreshReadsMs}ms, ` +
						`snapshot-save-sync=${snapshotSaveSyncMs}ms`;
					dbg(
						`session_start word-index: incremental (seq=${effectiveSeq}, refreshed=${result.refreshed}, dropped=${result.dropped}, skipped=${result.skipped}, reused=${result.reused}, ${Date.now() - startMs}ms, phases: ${phases})`,
					);
					// M2, #958: the incremental-vs-full decision + honest coverage
					// (indexedFileCount/truncated/skipped), independent of host `dbg`.
					logWordIndex({
						phase: "incremental_refresh",
						cwd: snapshotRoot,
						trigger: "session_start",
						durationMs: Date.now() - startMs,
						indexedFileCount: index.docCount,
						tokens: index.postings.size,
						postingEntries: countWordIndexPostingEntries(index),
						residentBytes: estimateWordIndexResidentBytes(index),
						truncated: index.truncated,
						phaseDurationsMs: {
							snapshotLoadMs,
							deserializeMs,
							...result.timings,
							snapshotSaveSyncMs,
						},
						refreshed: result.refreshed,
						dropped: result.dropped,
						skipped: result.skipped,
						reused: result.reused,
					});
					return result;
				}
			} catch (err) {
				// Supersession is an expected transition, not a failure: a newer
				// session_start bumped the generation mid-refresh. Return undefined the
				// way master's synchronous path did instead of reporting a fallback and
				// re-walking for a rebuild whose result this generation may not publish.
				if (!runtime.isCurrentSession(sessionGeneration)) {
					dbg("session_start word-index: incremental refresh superseded");
					return;
				}
				dbg(
					`session_start word-index: incremental refresh failed; falling back to full rebuild (${err})`,
				);
				logWordIndex({
					phase: "incremental_fallback",
					cwd: snapshotRoot,
					trigger: "session_start",
					reason: err instanceof Error ? err.message : String(err),
					phaseDurationsMs: { snapshotLoadMs, deserializeMs },
				});
			}
		}
	}

	// Shared file-walk-and-read helper (#348): the ONE collectWordIndexDocs
	// implementation backs this task, the quick-mode warmup call below, AND the
	// stateless cold-query background trigger in word-index.ts — a bound/skip
	// -rule change lands once, not in three copies.
	const {
		buildWordIndexAsync,
		collectWordIndexDocs,
		countWordIndexPostingEntries,
		estimateWordIndexResidentBytes,
		notifyWordIndexPublished,
	} = await import("./word-index.js");
	const docs = await collectWordIndexDocs(
		analysisRoot,
		() => runtime.isCurrentSession(sessionGeneration),
		rebuildPreflightFiles,
	);
	if (!runtime.isCurrentSession(sessionGeneration)) return;
	// #1197 review finding 2: `buildWordIndexAsync` THROWS on supersession, and
	// the quick-mode warmup caller (below) awaits this function OUTSIDE any
	// per-step try/catch — an escaping throw there skips the rest of warmup,
	// including the #947 LSP pre-warm, and resets `__piLensWarmupScheduled`.
	// Supersession is an expected transition (master's synchronous path just
	// returned), so absorb it here and let the caller continue.
	let rebuiltIndex: Awaited<ReturnType<typeof buildWordIndexAsync>>;
	try {
		rebuiltIndex = await buildWordIndexAsync(docs, () =>
			runtime.isCurrentSession(sessionGeneration),
		);
	} catch (err) {
		if (!runtime.isCurrentSession(sessionGeneration)) {
			dbg("session_start word-index: rebuild superseded");
			return;
		}
		throw err;
	}
	if (!runtime.isCurrentSession(sessionGeneration)) return;
	runtime.wordIndex = rebuiltIndex;
	notifyWordIndexPublished(snapshotRoot, rebuiltIndex, "session_start");
	saveRuntimeProjectSnapshot({ cwd: snapshotRoot, runtime, dbg });
	dbg(
		`session_start word-index: rebuilt (absent/stale, seq=${effectiveSeq}) ` +
			`${runtime.wordIndex.docCount} files, ${runtime.wordIndex.postings.size} tokens (${Date.now() - startMs}ms)`,
	);
	// M2, #958: full-rebuild decision + honest coverage. `docs.skipped` (L1)
	// counts files the walk saw but could not index (unreadable / over the byte
	// cap) so a partial index is never reported as complete (#533).
	logWordIndex({
		phase: "full_rebuild",
		cwd: snapshotRoot,
		trigger: "session_start",
		durationMs: Date.now() - startMs,
		indexedFileCount: runtime.wordIndex.docCount,
		tokens: runtime.wordIndex.postings.size,
		postingEntries: countWordIndexPostingEntries(runtime.wordIndex),
		residentBytes: estimateWordIndexResidentBytes(runtime.wordIndex),
		truncated: runtime.wordIndex.truncated,
		skipped: docs.skipped,
	});
	return {
		mode: "full",
		refreshed: runtime.wordIndex.docCount,
		dropped: 0,
		skipped: docs.skipped,
		reused: 0,
	};
}

// Some background scans are CPU-heavy and arrive on the event loop just as the
// user is most likely typing (right after /new). Defer those by a few seconds so
// the perceptible 50-100ms sync bursts they contain land during LLM streaming
// idle time instead. All other tasks (those not listed here) run on the next
// `setImmediate` tick as before. The delays are deliberately staggered (200ms
// apart) so two heavy tasks don't both run on the same macrotask. Keys are
// `StartupTaskName`, so a misspelled key fails the build; a key whose task
// was removed (#4352, "project index") is caught by the defer-table test.
export const STARTUP_TASK_DEFER_MS: Partial<Record<StartupTaskName, number>> = {
	"call-graph": 5000,
	"codebase-model": 5200,
	"ast-grep-exports": 5400,
};

/**
 * #4815: the one answer to a stale host ctx met while the deferred scans were
 * being scheduled. Records the skip (once per session, through the ledger's
 * existing `extension-ctx-stale` kind) and returns; any error that is NOT the
 * SDK's stale-ctx message is thrown again, unchanged.
 */
function recordStaleScanSkip(err: unknown, dbg: SessionStartDeps["dbg"]): void {
	if (!isStaleExtensionCtxError(err)) throw err;
	dbg("session_start scans: extension ctx went stale — skipped");
	recordDegradationOnce({
		kind: "extension-ctx-stale",
		subject: "session-start-scans",
		reason:
			"session-start scans skipped: the session was replaced while the analyzer bootstrap was pending",
	});
}

// Fire off heavy scans as background tasks — don't block session start.
// Each consumer already handles the "not ready yet" case gracefully
// (cachedExports.size > 0, cache miss paths).
function scheduleStartupScans(
	deps: SessionStartDeps,
	runtime: RuntimeCoordinator,
	sessionGeneration: number,
	analysisRoot: string,
	snapshotRoot: string,
	languageProfile: ReturnType<typeof detectProjectLanguageProfile>,
	dbg: SessionStartDeps["dbg"],
): void {
	// #2467: the analyzers these scans drive are loaded HERE, on the deferred
	// background path, instead of before the handler ran. This function was
	// already fire-and-forget ("don't block session start"), so resolving them
	// across one await adds no wait to the interactive path and changes no
	// ordering its caller depends on — the caller never awaited it.
	void (async () => {
		const resolved = await demandBootstrapDeps(deps, "session-start-scans");
		// Fail open: no analyzers means no scans, said out loud. The demand is
		// already counted in the ledger, so this is not a silent skip.
		if (!resolved) {
			dbg("session_start scans: analyzer bootstrap unavailable — skipped");
			return;
		}
		// #4815: the await above can outlive the session. A reload that lands
		// inside it leaves the host ctx behind `deps.getFlag` / `deps.notify`
		// stale, and the first read below throws the SDK's stale-ctx error into
		// this fire-and-forget IIFE, which has no other catch. The replacement
		// session runs its own scans, so skipping is the whole answer; anything
		// that is NOT the stale-ctx message stays as loud as it was.
		try {
			scheduleStartupScansWithClients(
				resolved,
				runtime,
				sessionGeneration,
				analysisRoot,
				snapshotRoot,
				languageProfile,
				dbg,
			);
		} catch (err) {
			recordStaleScanSkip(err, dbg);
		}
	})();
}

/** The scan bodies, once the analyzers they need are resolved. */
function scheduleStartupScansWithClients(
	deps: BootstrapResolvedDeps,
	runtime: RuntimeCoordinator,
	sessionGeneration: number,
	analysisRoot: string,
	snapshotRoot: string,
	languageProfile: ReturnType<typeof detectProjectLanguageProfile>,
	dbg: SessionStartDeps["dbg"],
): void {
	const {
		todoScanner,
		cacheManager,
		knipClient,
		jscpdClient,
		deadCodeClients,
		govulncheckClient,
		gitleaksClient,
		trivyClient,
		opengrepClient,
		astGrepClient,
		depChecker,
	} = deps;
	const analyzerEnabled = (flag: string): boolean => !deps.getFlag(flag);
	if (!analyzerEnabled("no-complexity")) {
		dbg("session_start complexity: skipped (disabled by config)");
		recordDegradationOnce({
			kind: "startup-analyzer-disabled",
			subject: "complexity",
			reason: "skipped (disabled by config)",
		});
	}

	const runTask = (
		name: StartupTaskName,
		task: () => Promise<void>,
	): Promise<void> => {
		const queuedAt = Date.now();
		const delay = STARTUP_TASK_DEFER_MS[name] ?? 0;
		dbg(`session_start task ${name}: scheduled deferMs=${delay}`);
		runtime.markStartupScanInFlight(name, sessionGeneration);
		const completion = new Promise<void>((resolve) => {
			const fire = (): void => {
				const startedAt = Date.now();
				dbg(
					`session_start task ${name}: start queuedMs=${startedAt - queuedAt}`,
				);
				void task()
					.then(() => {
						dbg(
							`session_start task ${name}: success runMs=${Date.now() - startedAt} queuedMs=${startedAt - queuedAt}`,
						);
					})
					.catch((err) => {
						dbg(`session_start: ${name} background scan failed: ${err}`);
						dbg(
							`session_start task ${name}: failed runMs=${Date.now() - startedAt} queuedMs=${startedAt - queuedAt}`,
						);
					})
					.finally(() => {
						runtime.clearStartupScanInFlight(name, sessionGeneration);
						dbg(`session_start task ${name}: end`);
						resolve();
					});
			};
			if (delay > 0) {
				// #1154: unref to match the repo-wide convention that every
				// background timer is `.unref()`'d. Full-mode deferred scans only
				// run in long-lived/interactive sessions today (never a one-shot),
				// so this is defensive — but a referenced 5s timer would keep a
				// process open were a full-mode one-shot ever introduced.
				setTimeout(fire, delay).unref?.();
			} else {
				setImmediate(fire);
			}
		});
		return completion;
	};

	const canRunJsTsHeavyScans = canRunStartupHeavyScans(languageProfile, "jsts");
	const scanNames: StartupTaskName[] = ["todo", "dead-code"];
	if (canRunJsTsHeavyScans) {
		scanNames.push("knip", "jscpd", "ast-grep-exports");
	}
	dbg(`session_start: launching background scans (${scanNames.join(", ")})`);

	void runTask("todo", async () => {
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		// The original implementation called todoScanner.scanDirectory(), which
		// walks the project synchronously and freezes the TUI for ~3s on a 2k-file
		// project. collectTodoBaselineItems re-implements the walk in async chunks
		// (per-file scan, yielding every 30 files), falling back to scanDirectory.
		const items = await collectTodoBaselineItems(
			todoScanner as TodoScannerLike,
			analysisRoot,
			() => runtime.isCurrentSession(sessionGeneration),
		);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		dbg(`session_start TODO scan: ${items.length} items (baseline stored)`);
		cacheManager.writeCache("todo-baseline", { items }, analysisRoot);
	});

	if (!canRunJsTsHeavyScans) {
		dbg(
			"session_start: skipping JS/TS startup scans (requires JS/TS language + project config)",
		);
		return;
	}

	// #462: knip/jscpd/madge/dead-code/govulncheck/gitleaks/trivy/opengrep each spawn an
	// external CLI that walks the whole project tree on its own — a walk we
	// don't control or get to route to an async collector. On a measured-slow
	// filesystem that walk reproduces the exact multi-second freeze this
	// feature exists to prevent, so skip exactly those seven with a visible
	// reason instead of leaving the agent to read an empty/stale cache as
	// "clean". The other scans in this function (todo above; call-graph/
	// codebase-model/ast-grep-exports/word-index below) walk via
	// `collectSourceFilesAsync` or build from cached review-graph data, so
	// they stay on.
	//
	// #449 slice 0: the same gate also fires inside a nicobailon/pi-subagents
	// child `pi` process (`PI_SUBAGENT_CHILD=1`) — a fan-out of N subagents in
	// the same cwd otherwise pays N full heavyweight-scan fleets for
	// short-lived task agents that rarely consult them. In-process scans stay
	// on for the same reason as slow-FS: the subagent may still use symbol
	// search / word-index.
	const isSubagent = isSubagentSession();
	const skipHeavyweightScans = isSlowFs(analysisRoot) || isSubagent;
	// The analysis root can lie above the session cwd, so it has its own answer.
	const admission = projectCodeAdmission(deps.ctxCwd ?? process.cwd());
	const runHeavyweightTask = (
		name: StartupTaskName,
		task: () => Promise<void>,
	): void => {
		const flag = `no-${name}`;
		if (name !== "opengrep" && name !== "trivy" && !analyzerEnabled(flag)) {
			dbg(`session_start ${name}: skipped (disabled by config)`);
			recordDegradationOnce({
				kind: "startup-analyzer-disabled",
				subject: name,
				reason: "skipped (disabled by config)",
			});
			return;
		}
		if (skipHeavyweightScans) return;
		void runTask(name, async () => {
			if (await admission.run(name, analysisRoot, task))
				dbg(`session_start ${name}: not run (project not trusted)`);
		});
	};
	if (skipHeavyweightScans) {
		dbg(
			`session_start: skipping knip/jscpd/madge/dead-code/govulncheck/gitleaks/trivy/opengrep (${
				isSubagent ? "subagent" : "slow-fs"
			})`,
		);
		deps.notify(
			`⏭️ Skipped background code-quality scans (knip/jscpd/madge/dead-code/govulncheck/gitleaks/trivy/opengrep): ${
				isSubagent ? subagentLightModeNotice() : slowFsDegradationNotice()
			}`,
			"info",
		);
	}

	// Knip — dead code / unused exports
	runHeavyweightTask("knip", async () => {
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<KnipResult>("knip", analysisRoot);
		if (cached) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				`session_start Knip: cache hit (${Math.round((Date.now() - new Date(cached.meta.timestamp).getTime()) / 1000)}s ago)`,
			);
		} else {
			// KnipClient skips before probing/installing when analysisRoot is not a real
			// JS/Knip project. This avoids running knip from Unity/C#/generic repos.
			const startMs = Date.now();
			const knipResult = await knipClient.analyze(
				analysisRoot,
				getKnipIgnorePatterns(),
				{ projectSeq: runtime.projectSeq },
			);
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			if (knipResult.success) {
				cacheManager.writeCache("knip", knipResult, analysisRoot, {
					scanDurationMs: Date.now() - startMs,
				});
			}
			dbg(`session_start Knip scan done (${Date.now() - startMs}ms)`);
		}
	});

	// jscpd — duplicate code detection
	runHeavyweightTask("jscpd", async () => {
		if (await jscpdClient.ensureAvailable(analysisRoot)) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			// Detect TS projects by tsconfig.json at the analysis root. When
			// set, JscpdClient.scan adds **/*.js and **/*.jsx to its ignore
			// pattern so compiled artifacts under dist/ aren't flagged as
			// duplicates of their TypeScript sources (closes #126's latent
			// dist/-as-duplicate bug). Cache scanner key varies by this flag
			// so a stale cache built with the wrong setting invalidates on
			// first read.
			const isTsProject = nodeFs.existsSync(
				path.join(analysisRoot, "tsconfig.json"),
			);
			const scannerKey = isTsProject ? "jscpd-ts" : "jscpd";
			const cached = cacheManager.readCache<
				Awaited<ReturnType<JscpdClient["scan"]>>
			>(scannerKey, analysisRoot);
			if (cached) {
				if (!runtime.isCurrentSession(sessionGeneration)) return;
				dbg(`session_start jscpd: cache hit (${scannerKey})`);
			} else {
				const startMs = Date.now();
				const jscpdResult = await jscpdClient.scan(
					analysisRoot,
					undefined,
					undefined,
					isTsProject,
				);
				if (!runtime.isCurrentSession(sessionGeneration)) return;
				if (jscpdResult.success) {
					cacheManager.writeCache(scannerKey, jscpdResult, analysisRoot, {
						scanDurationMs: Date.now() - startMs,
					});
				}
				dbg(
					`session_start jscpd scan done (${Date.now() - startMs}ms, isTsProject=${isTsProject})`,
				);
			}
		} else {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg("session_start jscpd: not available");
		}
	});

	// dead-code — cross-file dead-code for non-JS/TS languages (#127). Each
	// client self-gates via detect() (a cheap fs marker probe), so only a
	// matching-language project incurs the whole-tree scan cost. Knip remains
	// the JS/TS path (above); these run alongside it for polyglot repos.
	runHeavyweightTask("dead-code", async () => {
		const applicable = deadCodeClients.filter((c) => c.detect(analysisRoot));
		if (applicable.length === 0) return;
		await Promise.all(
			applicable.map(async (client) => {
				if (!runtime.isCurrentSession(sessionGeneration)) return undefined;
				const cacheKey = `dead-code-${client.id}`;
				const cached = cacheManager.readCache<DeadCodeResult>(
					cacheKey,
					analysisRoot,
				);
				if (cached) {
					dbg(`session_start dead-code(${client.id}): cache hit`);
					return undefined;
				}
				const startMs = Date.now();
				const result = await client.analyze(analysisRoot);
				if (!runtime.isCurrentSession(sessionGeneration)) return undefined;
				if (result.success) {
					cacheManager.writeCache(cacheKey, result, analysisRoot, {
						scanDurationMs: Date.now() - startMs,
					});
				}
				logDeadCodeScan({
					language: client.language,
					success: result.success,
					cached: false,
					unusedExports: result.unusedExports.length,
					unusedFiles: result.unusedFiles.length,
					unusedDeps: result.unusedDeps.length,
					unlistedDeps: result.unlistedDeps.length,
					durationMs: result.durationMs ?? Date.now() - startMs,
					...(!result.success && { reason: result.summary }),
				});
				dbg(
					`session_start dead-code(${client.id}) done (${Date.now() - startMs}ms, ${deadCodeIssueCount(result)} issues)`,
				);
			}),
		);
	});

	// govulncheck — Go module CVE detection (#132)
	// Skipped silently when the project isn't a Go module or when
	// `govulncheck` isn't installed (no auto-install in this slice).
	runHeavyweightTask("govulncheck", async () => {
		if (!GovulncheckClient.hasGoModule(analysisRoot)) {
			dbg("session_start govulncheck: no go.mod — skipped");
			return;
		}
		if (!(await govulncheckClient.ensureAvailable())) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				"session_start govulncheck: not installed (go install golang.org/x/vuln/cmd/govulncheck@latest)",
			);
			return;
		}
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<GovulncheckResult>(
			"govulncheck",
			analysisRoot,
		);
		if (cached) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				`session_start govulncheck: cache hit (${cached.data.findings.length} findings)`,
			);
			return;
		}
		const startMs = Date.now();
		const result = await govulncheckClient.analyze(analysisRoot);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (result.success) {
			cacheManager.writeCache("govulncheck", result, analysisRoot, {
				scanDurationMs: Date.now() - startMs,
			});
		}
		dbg(
			`session_start govulncheck: ${result.findings.length} reachable findings (${Date.now() - startMs}ms)`,
		);
	});

	// gitleaks — committed-secrets detection (#130)
	// Config-gated: opts in via .gitleaks.toml / .gitleaksignore / git
	// hook / gitleaks dep. Cross-language by design.
	runHeavyweightTask("gitleaks", async () => {
		if (!GitleaksClient.hasGitleaksSignal(analysisRoot)) {
			dbg("session_start gitleaks: no opt-in signal — skipped");
			return;
		}
		if (!(await gitleaksClient.ensureAvailable())) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg("session_start gitleaks: not available (install failed?)");
			return;
		}
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<GitleaksResult>(
			"gitleaks",
			analysisRoot,
		);
		if (cached) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				`session_start gitleaks: cache hit (${cached.data.findings.length} findings)`,
			);
			return;
		}
		const startMs = Date.now();
		const result = await gitleaksClient.scan(analysisRoot);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (result.success) {
			cacheManager.writeCache("gitleaks", result, analysisRoot, {
				scanDurationMs: Date.now() - startMs,
			});
		}
		dbg(
			`session_start gitleaks: ${result.findings.length} findings (${Date.now() - startMs}ms)`,
		);
	});

	// opengrep — full-workspace security/quality findings via a single CLI scan
	// (#584). Structurally always-on (mirrors the LSP auxiliary's own
	// enablement — see `OpengrepClient.resolveConfig`): the local rule file or
	// refreshed registry pack or `auto` ruleset always runs (#4765);
	// `resolveOpengrepConfig` only picks which. Replaces the per-file LSP sweep as the source of opengrep
	// findings for `lens_diagnostics mode=full` (`runWorkspaceDiagnostics` now
	// excludes the opengrep server from its per-file "all"-scope touch —
	// clients/lsp/index.ts `WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`); the per-edit
	// real-time LSP path is untouched.
	runHeavyweightTask("opengrep", async () => {
		if (!(await opengrepClient.ensureAvailable())) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg("session_start opengrep: not available (install failed?)");
			return;
		}
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<OpengrepResult>(
			"opengrep",
			analysisRoot,
		);
		if (cached) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				`session_start opengrep: cache hit (${cached.data.findings.length} findings)`,
			);
			return;
		}
		const startMs = Date.now();
		const result = await opengrepClient.scan(analysisRoot);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (result.success) {
			cacheManager.writeCache("opengrep", result, analysisRoot, {
				scanDurationMs: Date.now() - startMs,
			});
		}
		dbg(
			`session_start opengrep: ${result.findings.length} findings (${Date.now() - startMs}ms)`,
		);
	});

	// madge — whole-project circular-dependency detection. Session-start + cached
	// (uniform with knip/jscpd/gitleaks) so lens_diagnostics mode=full reads it
	// from the `madge` cache via the extractor registry — never a fresh scan.
	runHeavyweightTask("madge", async () => {
		if (!(await depChecker.ensureAvailable(analysisRoot))) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg("session_start madge: not available");
			return;
		}
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<{ circular: unknown[] }>(
			"madge",
			analysisRoot,
		);
		if (cached) {
			dbg(
				`session_start madge: cache hit (${cached.data.circular.length} cycles)`,
			);
			return;
		}
		const startMs = Date.now();
		const result = await depChecker.scanProject(analysisRoot);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		// #6733: a run that analysed nothing is not "no cycles"; the next
		// session asks madge again.
		if (result.analyzed !== true && result.notApplicable !== true) {
			dbg("session_start madge: the scan failed, not cached");
			return;
		}
		cacheManager.writeCache("madge", result, analysisRoot, {
			scanDurationMs: Date.now() - startMs,
		});
		dbg(
			`session_start madge: ${result.circular.length} circular dependency chain(s) (${Date.now() - startMs}ms)`,
		);
	});

	// trivy — dependency CVE detection (#131, Phase 1)
	// Explicit opt-in: `trivy.enabled: true` in .pi-lens.json AND a dependency
	// manifest present. The first run downloads Trivy's vuln DB (~30-200 MB);
	// harmless here since this whole task runs in the background session_start
	// wrapper.
	runHeavyweightTask("trivy", async () => {
		if (!TrivyClient.shouldScan(analysisRoot)) {
			dbg(
				"session_start trivy: not enabled / no dependency manifest — skipped",
			);
			return;
		}
		if (!(await trivyClient.ensureAvailable())) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg("session_start trivy: not available (install failed?)");
			return;
		}
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const cached = cacheManager.readCache<TrivyResult>("trivy", analysisRoot);
		if (cached) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(
				`session_start trivy: cache hit (${cached.data.findings.length} findings)`,
			);
			return;
		}
		const startMs = Date.now();
		const result = await trivyClient.scan(analysisRoot);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (result.success) {
			cacheManager.writeCache("trivy", result, analysisRoot, {
				scanDurationMs: Date.now() - startMs,
			});
		}
		dbg(
			`session_start trivy: ${result.findings.length} CVE findings (${Date.now() - startMs}ms)`,
		);
	});

	// call-graph — build function-level call graph from review graph data
	let callGraphIdentity:
		| { reviewGraphVersion: string; reviewGraphSignature: string }
		| undefined;
	const callGraphTask = runTask("call-graph", async () => {
		const { FactStore } = await import("./dispatch/fact-store.js");
		const {
			buildOrUpdateGraph,
			extractSymbolsAndRefsFromGraph,
			getReviewGraphCacheIdentity,
		} = await import("./review-graph/builder.js");
		const { buildCallGraph, saveCallGraph, loadCallGraph } =
			await import("./call-graph.js");
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const startMs = Date.now();
		// Build (or hydrate) the canonical review graph first. The call graph is a
		// derived projection of that graph, so its freshness is the review graph's
		// version/signature—not a second source walk and mtime policy.
		// Subject labels this store's capacity-eviction telemetry distinctly
		// from the other five production FactStore instances (#2243 review
		// round 3, F1) — this session-start walk runs BEFORE any dispatch and
		// can visit every file in the project, so a shared subject would let
		// it consume the dispatch store's once-per-session ledger slot first.
		const sessionFacts = new FactStore("runtime-session-call-graph");
		const graph = await buildOrUpdateGraph(analysisRoot, [], sessionFacts);
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		const identity = getReviewGraphCacheIdentity(analysisRoot, graph);
		if (!identity) {
			dbg(
				"session_start call-graph: canonical review-graph identity unavailable",
			);
			return;
		}
		callGraphIdentity = {
			reviewGraphVersion: identity.version,
			reviewGraphSignature: identity.signature,
		};
		const cached = loadCallGraph(snapshotRoot, {
			reviewGraphVersion: identity.version,
			reviewGraphSignature: identity.signature,
		});
		if (cached) {
			runtime.callGraph = cached.graph;
			dbg(
				`session_start call-graph: loaded from cache (${cached.graph.edges.length} edges, ${cached.graph.callers.size} callee entries, ${Date.now() - startMs}ms)`,
			);
			return;
		}
		// Build from the canonical review graph (reuses already-parsed data, no
		// duplicate parser or source walk).
		const { allSymbols, allRefs, coverage } =
			extractSymbolsAndRefsFromGraph(graph);
		const callGraph = buildCallGraph(allSymbols, allRefs, coverage);
		runtime.callGraph = callGraph;
		saveCallGraph(snapshotRoot, callGraph, {
			reviewGraphVersion: identity.version,
			reviewGraphSignature: identity.signature,
		});
		dbg(
			`session_start call-graph: built ${callGraph.edges.length} edges, ${callGraph.callers.size} callee entries (${Date.now() - startMs}ms)`,
		);
	});

	// codebase-model — build mental model from call graph (internal-only until validated)
	// Keep this deferred, but await the call-graph task's completion rather than
	// racing its independently deferred timer. Otherwise a slow graph build leaves
	// `runtime.callGraph` unset at this task's start and loses the model for the
	// entire session (#1070).
	void runTask("codebase-model", async () => {
		await callGraphTask;
		if (!runtime.isCurrentSession(sessionGeneration)) return;
		if (!runtime.callGraph) return;
		const {
			buildCodebaseModel,
			saveCodebaseModel,
			DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET,
		} = await import("./codebase-model.js");
		if (!callGraphIdentity) return;
		const model = buildCodebaseModel(
			runtime.callGraph,
			analysisRoot,
			DEFAULT_CODEBASE_MODEL_TOKEN_BUDGET,
			callGraphIdentity,
		);
		saveCodebaseModel(snapshotRoot, model);
		const top3 = model.entries
			.slice(0, 3)
			.map((e) => e.name)
			.join(", ");
		dbg(
			`session_start codebase-model: ${model.entries.length} entries, ` +
				`${model.totalTokens} tokens, top symbols: ${top3 || "(none)"}`,
		);
	});

	// ast-grep — export scan for duplicate detection
	void runTask("ast-grep-exports", async () => {
		if (await astGrepClient.ensureAvailable()) {
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			const exports = await astGrepClient.scanExports(
				analysisRoot,
				"typescript",
			);
			if (!runtime.isCurrentSession(sessionGeneration)) return;
			dbg(`session_start exports scan: ${exports.size} functions found`);
			for (const [name, file] of exports) {
				runtime.cachedExports.set(name, file);
			}
			saveRuntimeProjectSnapshot({ cwd: snapshotRoot, runtime, dbg });
		}
	});

	// word-index — identifier inverted index + BM25 for ranked symbol search
	// (#162). Load -> rebuild-if-stale -> persist lifecycle (#348), shared with
	// the quick-mode cold-start warmup pass below.
	void runTask("word-index", async () => {
		await buildOrRefreshWordIndex({
			runtime,
			sessionGeneration,
			analysisRoot,
			snapshotRoot,
			dbg,
		});
	});
}

function scheduleDeferredToolProbes(
	deps: SessionStartDeps,
	languageProfile: ReturnType<typeof detectProjectLanguageProfile>,
	startupDefaults: string[],
	dbg: SessionStartDeps["dbg"],
): void {
	// #2467: same deferral as `scheduleStartupScans` — the probes were already
	// fire-and-forget, so the analyzers they probe load here rather than before
	// the handler.
	void (async () => {
		const resolved = await demandBootstrapDeps(
			deps,
			"session-start-tool-probes",
		);
		if (!resolved) {
			dbg("session_start tools: analyzer bootstrap unavailable — no probes");
			return;
		}
		scheduleDeferredToolProbesWithClients(
			resolved,
			languageProfile,
			startupDefaults,
			dbg,
		);
	})();
}

/** The probe bodies, once the analyzers they probe are resolved. */
function scheduleDeferredToolProbesWithClients(
	deps: BootstrapResolvedDeps,
	languageProfile: ReturnType<typeof detectProjectLanguageProfile>,
	startupDefaults: string[],
	dbg: SessionStartDeps["dbg"],
): void {
	const { biomeClient, ruffClient } = deps;
	const defaultTools = new Set(startupDefaults);
	const probes: Array<[name: string, run: () => Promise<boolean>]> = [];

	// Do not probe tools already covered by startup preinstall or startup scans.
	// This keeps session_start logs from showing duplicate "ensure X: start" lines
	// while preserving lazy checks for tools that are actually relevant.
	if (languageProfile.present.jsts && !defaultTools.has("biome")) {
		probes.push(["biome", () => biomeClient.ensureAvailable()]);
	}
	if (languageProfile.present.python && !defaultTools.has("ruff")) {
		probes.push(["ruff", () => ruffClient.ensureAvailable()]);
	}

	if (probes.length === 0) {
		dbg("session_start tools: no deferred availability probes needed");
		return;
	}

	void (async () => {
		const warmStart = Date.now();
		const results = await Promise.all(
			probes.map(async ([name, run]) => {
				try {
					return [name, await run()] as const;
				} catch (err) {
					dbg(`session_start: ${name} availability check failed: ${err}`);
					return [name, false] as const;
				}
			}),
		);
		const summary = results
			.map(([name, ready]) => `${name}=${ready}`)
			.join(" ");
		dbg(
			`session_start tools (deferred probes complete, ${Date.now() - warmStart}ms): ${summary}`,
		);
	})();
}

/** Reset owner-held session state, including state shared across module graphs.
 * Host-injected runtime and analyzer clients remain the host's responsibility.
 */
export function resetSessionScopedState(
	cwd?: string,
	sessionStartMs: number = Date.now(),
): void {
	// #806: clear the shared per-directory marker index and registered
	// topology-derived caches only at session start. Mid-session edits are NOT
	// detected; #805's tsconfig matcher cache follows the same registry reset.
	resetWorkspaceTopology();
	// #2000: opaque-recovery baselines are keyed cwd:generation (unreachable
	// after reset) and the git-worktree memo must re-probe after a session
	// that may have seen a non-git dir become one.
	resetOpaqueMutationState();
	// #2430: the observational net's pending baselines are keyed by tool-call
	// id and its content ledger describes the previous session's files; both
	// mis-answer forever without this. The learned attribution map is cleared
	// and then RE-PRIMED from this project's persisted file, so a tool an
	// earlier session observed is classified by name with no snapshot at all.
	resetObservedMutationNet();
	resetMutationAttribution();
	primePersistedMutationAttribution(cwd);
	// #2026: pending auxiliary baselines are unreachable after generation bump.
	resetPendingAuxiliaryCoverage();
	// #4701 F1 (shape 17): `defer` is session-ephemeral by design (#690), so a
	// new session sees every deferred finding again. Until this line the only
	// reset was the test-only seam, so one `defer` stayed suppressed — and its
	// project stayed "marked" to the read-only turn's cost guard — for the life
	// of the PROCESS.
	resetDeferredDispositions();
	// #5784: which unconfirmed blocker lines this session already delivered.
	resetBlockerReplayState();
	// #817/#1199: Windows command resolution is cached per (command, canonical
	// effective child PATH/PATHEXT/cwd/per-drive provenance); drop it each
	// session so environment changes (e.g.
	// a tool installed mid-session or a differently-scoped managed bin) are
	// picked up fresh.
	resetSafeSpawnWindowsCommandCache();
	// #1266: the install-retry ladder of the dispatch runner availability
	// checkers (`noteInstallFailure`) ends after its last attempt, and only
	// "the next session" re-arms it (#1222) — but nothing called the reset
	// helper, so a few failed installs (npm registry blip, locked file) turned
	// the tool off for the rest of the process lifetime. Clear it here, same
	// boundary as the other per-session caches on this line.
	resetDispatchAvailabilityState();
	// Runner collect-later observations and their late findings are session
	// scoped. A new session must re-probe rather than inherit a process latch.
	resetObservedRunnerLatency();
	resetPendingRunnerFindings();
	// #1995: a command that TIMED OUT (not merely failed a probe) cools down
	// for the rest of the session so a hot loop of edits cannot hand the same
	// wedged .cmd shim a second budget. A new session may retry: the executable
	// or its environment may have changed.
	resetSpawnTimeoutCooldowns();
	// #1895: formatter PATH verdicts are session-scoped, but they live in
	// formatters.ts and are not covered by the dispatch generation. Re-arm them
	// here so a formatter installed or removed between sessions is observed by
	// the next session. `clearFormatterCache` drops the per-cwd selection cache
	// as well as the which latches, which is what a real re-probe needs: the
	// selection cache answers a same-cwd lookup before any probe runs, so
	// clearing the latches alone would leave the stale verdict standing in the
	// one directory the user is working in.
	clearFormatterCache();
	// #195: the resolved `languages` policy map has the same contract as the
	// formatter cache: pi's own config writes clear it mid-session, and a
	// config edited outside pi is read from the next session.
	resetLanguagePolicyCache();
	// #1535: same #1266 pattern, one caller earlier — the `gh auth token` latch
	// zizmor's spawn reads is process-lived storage whose durability contract is
	// per SESSION, not per process. Without this, a user who runs `gh auth
	// login` and starts a fresh session still reads the previous session's
	// stale "no token" verdict until the cooldown (if any) happens to expire.
	resetZizmorTokenAvailability();
	// #2455: same #1496/#1535 process-lifetime-latch shape, one caller later —
	// the `goClient`/`rustClient` singletons each hold their own
	// `createAvailabilityLatch()` outside the dispatch generation counter above
	// (they predate `createCwdCachedProbe`). A "missing" verdict never expires
	// on its own, so without these a go/cargo install between sessions stayed
	// unobserved for the rest of the process's life. Found by hand while
	// auditing #2455's detector widening, NOT surfaced by it: the sweep skips
	// any file exporting no reset at all, and neither client module exported
	// one, so no container predicate could have yielded them (#2455 fix round 4,
	// F5 — an earlier draft of this comment had the causality backwards).
	resetGoAvailability();
	resetRustAvailability();
	// psscriptanalyzer's three latches (interpreter, module, -File exec) are
	// module-local, so the generation counter above does not reach them
	// (#1490, #1540).
	resetPsScriptAnalyzerAvailability();
	// #1497: the install-class retry ceiling is terminal for a SESSION, but the
	// latches holding it live on process-lived client instances (bootstrap builds
	// them once). Same #1266/#1490/#1535 shape — without this line "terminal for
	// the session" is terminal for the process, and a repaired network never
	// re-earns its `go install`.
	resetInstallRetryLatches();
	// #1897: direct-LSP negative availability and bare installer paths are
	// session facts. A command or PATH entry can appear between sessions.
	resetDirectLspCommandAvailability();
	// #2052: a root may not exist when the case-sensitivity probe first sees it.
	// Re-probe it at the next session boundary after the workspace is created.
	resetLSPCaseSensitivityState();
	resetResolvedPathCache();
	// #1653: pnpm/yarn/bun/npm's availability latches (package-manager.ts) are
	// module-local, same #1490/#1535 shape as the two lines above — the
	// generation counter above does not reach them. Without this line, a
	// pnpm/yarn/bun install done mid-day stayed invisible: a genuine "missing"
	// verdict from one session latched into the next until a process restart.
	_resetPackageManagerCache();
	// #1730: the managed-tool refresh budget is a per-SESSION allowance (at most
	// one `npm update` per session). Left process-lived, one long-running pi
	// would refresh a single tool at launch and never look at the other 21
	// again — the same latch shape as the two lines above. The weekly cadence
	// itself is NOT reset here: it lives in the persisted per-tool stamp, so
	// re-arming the budget only restores the session's right to ask.
	resetManagedToolRefreshSession();
	// #1123 item 3: a fresh session can re-report smells that a prior session
	// already surfaced once (see `checkSmellsAndNoteOnce`'s once-per-session gate).
	resetSmellsSessionState();
	// #2800 item 8: the situational-tool dead-weight observation (which tools
	// this session never activated or called) is session-scoped, so its sets
	// and once-latch re-arm here beside the other registered resets. Both hosts
	// open the session's row through startSituationalToolTelemetrySession()
	// BEFORE this handler runs, and a repeated MCP session_start refresh
	// legitimately re-runs this handler — so the reset only acts when no
	// telemetry session is open; clearing a live session here would wipe the
	// calls recorded before the refresh.
	resetSituationalToolTelemetry();
	// #1782: re-arm the workspace-diagnostics cache session clock. Entries
	// written before this instant assert findings from a session that is over,
	// so they must revalidate before they can be served as current again.
	resetWorkspaceDiagnosticsCacheSession(sessionStartMs);
	// Values a fresh core reset on /reload and nothing else did: the runner
	// timeout floor and a server's missing-Node memory (#6905).
	resetRunnerTimeoutFloorCache();
	resetServerLacksNodeState();
	// #4780 review: the managed-tool refresh timer is armed by ONE activation
	// and, without this, outlives a `/reload` with that activation's own
	// `rulePack` decision. Cancel it here, beside the budget reset above: the
	// reload's own start re-arms it from the flags it just resolved.
	cancelScheduledManagedToolRefresh();
}

/**
 * Session-start orientation prepended as a context message (gated by the
 * context-injection toggle). Deliberately lean: it names the high-value tools
 * and the distinction between cached reporting and active verification
 * — per-tool argument detail lives in each tool's own registered description, so
 * re-documenting it here would just pay the tokens twice every session.
 *
 * Rendered from the registered, enabled tool set (#2967): `disabledToolNames`
 * is the registration predicate's complement (`index.ts`'s `isToolEnabled`), so a
 * tool disabled with `tools.<name>.enabled: false` is never mentioned. The
 * tool names are spelled once, in the prose below, and gated by the same
 * names; there is no parallel roster to drift from `TOOL_REGISTRY`.
 */
export interface SessionStartGuidanceOptions {
	/** #6443: the tools are reached from codemode scripts, not declared. */
	codemodeExposure?: boolean | undefined;
	/** Registry tool names absent from the loaded, enabled pi tool set. */
	disabledToolNames?: readonly string[] | undefined;
	/**
	 * Whether the orientation demands pre-existing blocking errors be fixed.
	 * Defaults true (the shipped wording); false scopes the demand to errors
	 * introduced by the agent's own edits (`contextInjection.requirePreExistingFixes`).
	 */
	requirePreExistingFixes?: boolean | undefined;
	/** One-session notice for a host trust denial; delivered outside the prompt prefix. */
	projectTrustNotice?: string | undefined;
}

/** Compose the read-substitute funnel from whichever of its tools are enabled. */
function readSubstituteGuidance(
	isEnabled: (name: string) => boolean,
): string | undefined {
	const units: Array<{ name: string; role: string }> = [];
	if (isEnabled("symbol_search")) {
		units.push({ name: "symbol_search", role: "ranked identifier search" });
	}
	if (isEnabled("module_report")) {
		units.push({
			name: "module_report",
			role: "navigable outline/callback handles",
		});
	}
	const readSymbol = isEnabled("read_symbol");
	const readEnclosing = isEnabled("read_enclosing");
	if (readSymbol && readEnclosing) {
		units.push({
			name: "read_symbol/read_enclosing",
			role: "exact body reads",
		});
	} else if (readSymbol) {
		units.push({ name: "read_symbol", role: "exact body reads" });
	} else if (readEnclosing) {
		units.push({ name: "read_enclosing", role: "exact body reads" });
	}
	if (units.length === 0) return undefined;
	const roles = units.map((unit) => unit.role);
	const roleTail =
		roles.length === 1
			? roles[0]
			: roles.length === 2
				? `${roles[0]}, then ${roles[1]}`
				: `${roles[0]}, then ${roles[1]} + ${roles[2]}`;
	return `• ${units.map((unit) => unit.name).join(" → ")} — ${roleTail}; cheaper than reading a whole file before editing.`;
}

/** Compose the situational-tool bullet from whichever members are enabled. */
function situationalGuidance(
	isEnabled: (name: string) => boolean,
	codemode: boolean,
): string | undefined {
	// #4682: the same registry rows that feed the lazy catalog (index.ts
	// LAZY_TOOL_CATALOG), so a situational tool added to TOOL_REGISTRY is named
	// without a second edit.
	const active: string[] = [];
	for (const entry of TOOL_REGISTRY) {
		if (!(entry as { situational?: true }).situational) continue;
		if (isEnabled(entry.name)) active.push(entry.name);
	}
	if (active.length === 0) return undefined;
	// #4682: one clause, true under every tools.lazy posture. With lazy=false
	// (and auto on an eager model) the tools are already declared, so nothing
	// is activated; only an unlisted tool needs the loader. Rendered once at
	// session_start, never changed mid-session (prompt-cache prefix).
	let text = codemode
		? `• Situational: ${active.join(", ")}.`
		: `• Situational (activate via pi_lens_activate_tools if unlisted): ${active.join(", ")}.`;
	if (isEnabled("ast_grep_search")) {
		text += " Use ast_grep_search dump=true to inspect AST.";
	}
	return text;
}

/** Render the orientation for one registered tool set. */
export function renderSessionStartGuidance(
	options: SessionStartGuidanceOptions = {},
): string[] {
	const disabled = new Set(options.disabledToolNames ?? []);
	const isEnabled = (name: string): boolean => !disabled.has(name);
	const requirePreExistingFixes = options.requirePreExistingFixes !== false;

	const header =
		"📌 pi-lens active — automated checks run on every edit/write; " +
		(requirePreExistingFixes
			? "blocking errors (including pre-existing) show inline and must be fixed."
			: "blocking errors you introduce must be fixed; pre-existing ones are only reported.");

	const bullets: string[] = [];
	if (isEnabled("lens_diagnostics")) {
		bullets.push(
			"• lens_diagnostics — source=session reads cache; empty cache ≠ clean; use source=lsp scope=paths for changed files with absent or stale findings (aggregate hosts: lens(action=diagnostics)).",
		);
	}
	const readSubstitute = readSubstituteGuidance(isEnabled);
	if (readSubstitute) bullets.push(readSubstitute);
	const situational = situationalGuidance(
		isEnabled,
		options.codemodeExposure === true,
	);
	if (situational) bullets.push(situational);

	const lines = [header];
	if (bullets.length > 0) {
		lines.push(
			options.codemodeExposure
				? 'Key tools (call them from codemode scripts as tools.<name>; api("lens") shows their args):'
				: "Key tools:",
		);
		lines.push(...bullets);
	}
	if (options.projectTrustNotice) lines.push(options.projectTrustNotice);
	return [lines.join("\n")];
}

/** The all-enabled default: byte-identical to the pre-#2967 constant. */
export const SESSION_START_GUIDANCE: string[] = renderSessionStartGuidance();

/**
 * The once-per-project notice that the project's `.pi-lens` folder no longer
 * holds data (#6568): claims it, records it and returns its text, or nothing.
 * Call it only where the returned text reaches a user.
 */
export function takeLegacyDataNotice(cwd: string): string | undefined {
	// A subagent session shares the parent's project; the notice is for the
	// session a user reads.
	if (isSubagentSession() || !claimLegacyDataNotice(cwd)) return undefined;
	recordDegradationOnce({
		kind: "legacy-data-dir-ignored",
		subject: getProjectDataDir(cwd).match(/([0-9a-f]{8})$/)?.[1] ?? "unknown",
		reason:
			"data in the project's own .pi-lens folder is no longer used; marks saved there no longer apply",
	});
	return `pi-lens no longer uses the project's .pi-lens folder for data. It now lives in ${displayProjectDataPath(cwd)}. Marks saved in the old folder (dismissed or suppressed findings) no longer apply. You can delete the old data; keep lsp.json and other configuration files.`;
}

export async function handleSessionStart(
	deps: SessionStartDeps,
): Promise<void> {
	resetDegradationLedger();
	// #6625: a global setting, the same for every session of this process.
	setRequirePreExistingFixes(
		deps.globalConfig?.contextInjection?.requirePreExistingFixes,
	);
	// #4126: the generation the deferred quick-mode warmup publishes under. The
	// warmup timer is armed before `runtime.resetForSession` below moves the
	// scope, so this is reassigned right after that reset; the warmup reads it
	// only after its own awaits, and nothing between this line and the reset
	// awaits, so a replacement start can never observe the pre-reset value.
	let sessionGenerationAtStart = deps.runtime.sessionGeneration;
	// #2467: re-arm the analyzer bootstrap's shutdown gate. The gate is a
	// per-SESSION claim ("this session is over") held in process-lived storage,
	// so without this a replacement session in the same process would find
	// every analyzer refused for the rest of the process — AGENTS.md defect
	// shape 17. The resident clients themselves are deliberately kept.
	resetAnalyzerBootstrapSessionState();
	resetProjectDataDirSessionState();
	resetTestRunnerDelivery();
	// #2450 fix round 3, catalog shape 17: the "bridge unavailable" dbg latch
	// (`clients/lsp-mutation.ts`) is a process-lifetime once-per-session flag,
	// same shape as the ledger's own once-per-subject bookkeeping above, but
	// kept as its own reset (not folded into `resetDegradationLedger`) to
	// avoid that module reaching back into this one — see the latch's own
	// comment for why.
	resetLspMutationNoBridgeDbgLatch();
	// #1743: the bounded-telemetry per-turn counters. The rising-edge state is
	// NOT here — it is the ledger's own tally, reset on the line above. These
	// counters are keyed by turn index, and a new session restarts turn
	// numbering at 0, so without this a stale count could survive a session
	// boundary that happened to land on the same index.
	resetBoundedTelemetry();
	// #1956 R3: stale message_end events drain after replacement. Rotate the
	// live anchor into one bounded previous slot so the queued event keeps the
	// replaced session's attribution until a newer live message_end is seen.
	rotateMessageEndAttribution();
	// #2526: the once-per-session `config_resolved` claim is NOT re-armed here.
	// index.ts resolves this session's config in `ensureLSPConfigInitialized`
	// BEFORE it calls this handler, so a re-arm on this line would fire between
	// the session's own two resolutions and the deferred `loadLSPConfig` below
	// would write a second row for one session (review round 2, F1). The re-arm
	// lives in index.ts's `session_start` closure, ahead of that ensure and
	// behind the #473 gate — see `resetOncePerSessionPhases`'s doc comment.
	const handlerEnteredAt = Date.now();
	const sessionStartMs = deps.sessionStartFiredAt ?? handlerEnteredAt;
	const cwdForTelemetry = deps.ctxCwd ?? process.cwd();
	if (deps.sessionStartFiredAt !== undefined) {
		logLatency({
			type: "phase",
			filePath: cwdForTelemetry,
			phase: "session_start_prehandler",
			startedAt: new Date(deps.sessionStartFiredAt).toISOString(),
			durationMs:
				(deps.handlerEnteredAt ?? handlerEnteredAt) - deps.sessionStartFiredAt,
			metadata: { reason: deps.sessionReason },
		});
	}
	// Cold-start input-latency mitigation. The first `session_start` of
	// the process — i.e. the one that fires immediately after the user
	// launches `pi` — must return as fast as possible so the TUI input
	// box becomes responsive. The full startup mode runs several
	// expensive synchronous walks (resolveStartupScanContext,
	// detectProjectLanguageProfile, scanProjectRules, scheduleStartupScans)
	// that together can block the event loop for 3-6s on a 2k-file
	// project, during which keystrokes are dropped or batched.
	//
	// Strategy:
	//   - Force the very first invocation to "quick" mode, which exits
	//     after a minimal runtime reset and snapshot hydration.
	//   - 2 seconds later, schedule a background warmup that walks the
	//     project asynchronously (yielding every 100 entries) and
	//     populates the in-process memo caches
	//     (startupScanContextCache + languageProfileCache).
	//   - The user's first /new (or any subsequent session_start) sees
	//     a cache hit on both walks and finishes the full path in <50ms.
	//
	// Opt-out: PI_LENS_COLD_START_QUICK=0 disables this behaviour.
	// Override: a valid PI_LENS_STARTUP_MODE (full, minimal or quick) wins (we
	//   honour it); an invalid value is ignored. deps.startupModeOverride lets
	//   a host (e.g. the MCP server, which has no TUI keystroke latency to
	//   protect) skip the quick-mode heuristic entirely — but only when
	//   PI_LENS_STARTUP_MODE names no valid mode (an explicit valid env mode
	//   still takes highest precedence).
	// Tunable: PI_LENS_WARMUP_DELAY_MS adjusts the warmup delay.
	let startupMode = resolveStartupMode(deps.projectConfig, deps.globalConfig);
	// SAFETY: these two flags are process-lifetime state pi-lens stashes on
	// `globalThis` so a second extension instance in the same process sees the
	// first one's warmup. There is no ambient declaration for them, and adding
	// one would let any module write them. Both are declared OPTIONAL here, so
	// the reads below are `undefined`-safe on a process where nothing set them.
	const processGlobals = globalThis as unknown as {
		__piLensFirstSessionDone?: boolean;
		__piLensWarmupScheduled?: boolean;
	};
	const isFirstSessionOfProcess = !processGlobals.__piLensFirstSessionDone;
	if (
		isFirstSessionOfProcess &&
		shouldForceFirstSessionQuick({
			env: process.env,
			projectConfig: deps.projectConfig,
			globalConfig: deps.globalConfig,
		})
	) {
		// Apply host-provided override (e.g. MCP server forces "full") before
		// falling back to the TUI quick-mode heuristic.
		startupMode = deps.startupModeOverride ?? "quick";
	}
	processGlobals.__piLensFirstSessionDone = true;

	// #1785 F5 (round 4, design (a)): the warmup timer body below ALREADY
	// loads the on-disk snapshot for its own purposes (`cachedSnapshot`,
	// reused for the `startupScan` verdict cache) strictly BEFORE any save it
	// might go on to make. This LOCAL variable — per-`handleSessionStart`-call,
	// deliberately NOT module-scope (see #1785 F6) — lets the warmup publish
	// that already-loaded read (narrowed to exports+rules, never the full
	// object with `wordIndex`) for `retroactivelyHydrateAfterDeferredSequence`
	// to reuse at zero additional cost, instead of this call paying for its
	// own separate synchronous capture (rounds 1-3's approach, reverted here:
	// see that function's doc comment for the full history). `undefined`
	// means the warmup hasn't reached its own read yet (or was never armed by
	// this call at all) — the quick-mode block's retroactive-hydration
	// callback then falls back to a live re-load instead.
	let warmupOwnSnapshotRead: ProjectSnapshotExportsAndRules | null | undefined;

	// #1154: quick mode is entered on BOTH `pi -p`/`--print` (a one-shot that
	// exits right after this turn) and an interactive process's first
	// session_start (forced quick to protect keystroke latency, then warms
	// caches for the NEXT /new). The warmup only benefits a *future* session in
	// the same process — a one-shot print invocation has none. Worse, in a
	// one-shot the warmup is a referenced-handle keep-alive: the +2s timer and
	// the LSP-prewarm children / language-profile source walk it launches
	// outlive settle with no session_shutdown teardown, holding the process
	// open (the #1097/#1110/#1122-hyp-A class). So skip warmup entirely in
	// print mode; interactive first-sessions (not print) still warm.
	if (
		startupMode === "quick" &&
		!isPrintMode() &&
		process.env.PI_LENS_COLD_START_QUICK !== "0" &&
		!processGlobals.__piLensWarmupScheduled
	) {
		processGlobals.__piLensWarmupScheduled = true;
		// Capped at the timer ceiling: Node arms a longer delay as 1 ms (#4907).
		const warmupDelayMs = Math.min(
			nonNegativeIntEnv("PI_LENS_WARMUP_DELAY_MS", 2000),
			MAX_TIMER_DELAY_MS,
		);
		const warmupCwd = deps.ctxCwd ?? process.cwd();
		const warmupDbg = deps.dbg;
		// #1154: `.unref()` the warmup timer so — even for a warmup that IS
		// scheduled (an interactive first-session) — the pending timer alone can
		// never hold the loop open. Interactive processes stay alive for other
		// reasons, so the warmup still fires; a one-shot never reaches here (the
		// isPrintMode gate above), and repo convention is that every background
		// timer is unref'd (this file previously had none).
		const warmupTimer = setTimeout(() => {
			const warmupStartedAt = Date.now();
			void (async () => {
				try {
					warmupDbg("warmup: starting background warmup");
					const scanContextStartedAt = Date.now();
					// Dynamic imports keep the warmup pipeline off the hot
					// startup path — these modules don't load until the timer
					// fires, well after the TUI is interactive.
					const startupScanModule = await import("./startup-scan.js");
					const languageProfileModule = await import("./language-profile.js");
					const warmupSnapshotRoot = resolveSnapshotRoot(warmupCwd);

					// #699: this background timer is the ONLY place a quick-mode
					// session (i.e. every `-p`/`--print` invocation, which forces
					// quick mode and returns before line ~1253 without ever touching
					// scan-context) computes scan-context — and that process exits
					// right after, discarding the result. Before walking, check for a
					// still-fresh persisted verdict (mirrors the interactive path's
					// snapshot reuse); after walking, persist unconditionally
					// (canWarmCaches true OR false) so the NEXT one-shot process can
					// reuse it instead of re-walking a possibly huge tree from
					// scratch on every single startup.
					const cachedSnapshot = loadProjectSnapshot(warmupSnapshotRoot);
					// #1785 F5 (round 4): publish this ALREADY-loaded read — narrowed
					// to exports+rules, never a reference to `cachedSnapshot` itself
					// (which carries `wordIndex`/`files`/`symbols`/`reverseDeps`) — for
					// `retroactivelyHydrateAfterDeferredSequence` to reuse. This read
					// strictly precedes the warmup's own possible save a few lines
					// below, so it is guaranteed to reflect disk as it stood before
					// THIS warmup could have touched it. Zero marginal cost: this read
					// already happens unconditionally for the `startupScan` verdict
					// cache below, with or without this fix.
					warmupOwnSnapshotRead = cachedSnapshot
						? {
								version: cachedSnapshot.version,
								seq: cachedSnapshot.seq,
								cachedExports: cachedSnapshot.cachedExports,
								projectRulesScan: cachedSnapshot.projectRulesScan,
							}
						: null;
					const cachedVerdict = cachedSnapshot?.startupScan;
					let scan: StartupScanContext;
					if (
						cachedVerdict &&
						startupScanModule.isStartupScanVerdictFresh(cachedVerdict)
					) {
						scan = { ...cachedVerdict, cwd: path.resolve(warmupCwd) };
						warmupDbg(
							`warmup: scan-context reused from cache (canWarm=${scan.canWarmCaches}${scan.reason ? `, reason=${scan.reason}` : ""})`,
						);
					} else {
						scan =
							await startupScanModule.resolveStartupScanContextAsync(warmupCwd);
						logLatency({
							type: "phase",
							phase: "session_start_scan_context_compute",
							filePath: warmupCwd,
							startedAt: new Date(scanContextStartedAt).toISOString(),
							durationMs: Date.now() - scanContextStartedAt,
							metadata: { mode: "quick-background" },
						});
						warmupDbg(
							`warmup: scan-context done in ${Date.now() - warmupStartedAt}ms (canWarm=${scan.canWarmCaches})`,
						);
						// Best-effort: a save failure must never affect warmup itself —
						// saveRuntimeProjectSnapshot already swallows its own errors.
						if (deps.runtime.isCurrentSession(sessionGenerationAtStart)) {
							saveRuntimeProjectSnapshot({
								cwd: warmupSnapshotRoot,
								runtime: deps.runtime,
								startupScan: scan,
								dbg: warmupDbg,
							});
						}
					}
					logLatency({
						type: "phase",
						phase: "warmup_scan_context",
						filePath: warmupCwd,
						startedAt: new Date(scanContextStartedAt).toISOString(),
						durationMs: Date.now() - scanContextStartedAt,
					});
					// Respect the startup-scan guard (#250): canWarmCaches is false for
					// home-dir / no-project-root / too-many-source-files. Proceeding into
					// the language-profile source walk in those cases lets it root at an
					// ancestor (e.g. a marker in $HOME when pi runs in ~/tmp) and traverse
					// the entire home tree — multi-hour scans. Nothing to warm anyway when
					// the guard says caches can't be warmed.
					if (!scan.canWarmCaches) {
						warmupDbg(
							`warmup: skipping language-profile (canWarm=false, reason=${scan.reason ?? "unknown"})`,
						);
						notifyStartupWarmSkip({
							scan,
							analysisRoot: scan.projectRoot ?? warmupCwd,
							notify: deps.notify,
							runtime: deps.runtime,
							sessionGeneration: sessionGenerationAtStart,
						});
						return;
					}
					const languageRoot = scan.projectRoot ?? warmupCwd;
					const languageProfileStartedAt = Date.now();
					await languageProfileModule.detectProjectLanguageProfileAsync(
						languageRoot,
					);
					warmupDbg(
						`warmup: language-profile done in ${Date.now() - languageProfileStartedAt}ms`,
					);
					logLatency({
						type: "phase",
						phase: "warmup_language_profile",
						filePath: warmupCwd,
						startedAt: new Date(languageProfileStartedAt).toISOString(),
						durationMs: Date.now() - languageProfileStartedAt,
					});
					// #348: fold the word-index build/refresh into this existing
					// cold-start warmup pass so quick-mode (and any session whose very
					// first session_start is forced quick) still ends up with a
					// queryable index — full-mode sessions get it via the "word-index"
					// runTask above; this is the quick-mode equivalent, once per
					// process, off the hot path.
					const wordIndexStartedAt = Date.now();
					const wordIndexResult = await buildOrRefreshWordIndex({
						runtime: deps.runtime,
						// #5911: the arming session's generation, never the one current
						// at fire: a session started inside the delay supersedes this
						// warmup, so its index must not replace the new session's. The
						// LSP pre-warm below keeps the current one on purpose: it warms
						// a process-wide server for the next session (#947, #1197).
						sessionGeneration: sessionGenerationAtStart,
						analysisRoot: languageRoot,
						snapshotRoot: warmupSnapshotRoot,
						dbg: warmupDbg,
					});
					warmupDbg(
						`warmup: word-index done in ${Date.now() - wordIndexStartedAt}ms`,
					);
					logLatency({
						type: "phase",
						phase: "warmup_word_index",
						filePath: warmupCwd,
						startedAt: new Date(wordIndexStartedAt).toISOString(),
						durationMs: Date.now() - wordIndexStartedAt,
						metadata: wordIndexResult ? { ...wordIndexResult } : undefined,
					});
					// #947: fold the dominant-language LSP pre-warm into this
					// warmup pass. The first-session-of-process heuristic forces
					// quick mode, and the pre-warm below is gated on
					// allowBootstrapTasks (full mode only) — so it NEVER ran in
					// practice and every session's first edit paid a cold LSP
					// spawn (~750ms wait + ~2.5s spawn, measured). Fire it here
					// instead: off the interactive path, once per process (the
					// __piLensWarmupScheduled guard above), generation-guarded
					// inside igniteDominantLanguageWarm, and honoring the same
					// skips as the full-mode path — subagent light mode (#449),
					// warm-attach (#822), the no-lsp flag, and the
					// canWarmCaches guard (the early return above). Concurrent
					// secondaries never reach handleSessionStart at all (the
					// #473 guard in index.ts), so they never schedule this
					// warmup in the first place.
					const lspPrewarmStartedAt = Date.now();
					// #4913: a session started with `--no-lens` starts no language
					// server, so the pre-warm skips on `no-lens` as it does on `no-lsp`.
					if (deps.getFlag("no-lsp")) {
						warmupDbg("warmup: skipping LSP pre-warm (no-lsp)");
					} else if (deps.getFlag("no-lens")) {
						warmupDbg("warmup: skipping LSP pre-warm (no-lens)");
					} else if (isSubagentSession()) {
						warmupDbg("warmup: skipping LSP pre-warm (subagent session)");
					} else if (isWarmAttached()) {
						warmupDbg("warmup: skipping LSP pre-warm (attached to incumbent)");
					} else {
						// #957 review: honor explicit warmFiles (#203) like the full
						// path does — configured projects warm exactly what they
						// asked for; dominant-language warm is the fallback.
						const lspConfig = await loadLSPConfig(warmupCwd).catch(() => ({
							warmFiles: [] as string[],
						}));
						const warmFiles = lspConfig.warmFiles ?? [];
						if (warmFiles.length > 0) {
							await igniteWarmFiles(
								warmupCwd,
								warmFiles,
								deps.runtime,
								deps.runtime.sessionGeneration,
								warmupDbg,
							);
						} else {
							await igniteDominantLanguageWarm(
								languageRoot,
								deps.runtime,
								deps.runtime.sessionGeneration,
								warmupDbg,
							);
						}
						logLatency({
							type: "phase",
							phase: "warmup_lsp_prewarm",
							filePath: warmupCwd,
							startedAt: new Date(lspPrewarmStartedAt).toISOString(),
							durationMs: Date.now() - lspPrewarmStartedAt,
						});
						warmupDbg(
							`warmup: lsp-prewarm done in ${Date.now() - lspPrewarmStartedAt}ms`,
						);
					}
					warmupDbg(`warmup: total ${Date.now() - warmupStartedAt}ms`);
				} catch (err) {
					warmupDbg(`warmup: error ${err}`);
					// Allow a future session to retry the warmup.
					processGlobals.__piLensWarmupScheduled = false;
				} finally {
					logLatency({
						type: "phase",
						phase: "warmup_total",
						filePath: warmupCwd,
						startedAt: new Date(warmupStartedAt).toISOString(),
						durationMs: Date.now() - warmupStartedAt,
					});
				}
			})();
		}, warmupDelayMs);
		warmupTimer.unref?.();
	}

	const allowBootstrapTasks = startupMode === "full";
	const quickMode = startupMode === "quick";
	const {
		ctxCwd,
		getFlag,
		notify,
		dbg,
		log,
		runtime,
		cacheManager,
		ensureTool,
		cleanStaleTsBuildInfo,
		resetDispatchBaselines,
		resetLSPService,
	} = deps;

	// Lightweight phase timer — resets after each call so each log line shows
	// the cost of that phase alone, not cumulative time from session start.
	let _phaseT = Date.now();
	const phase = (name: string): void => {
		dbg(`session_start phase ${name}: ${Date.now() - _phaseT}ms`);
		_phaseT = Date.now();
	};

	getDiagnosticTracker().reset();
	clearFileTimeSessions();
	runtime.complexityBaselines.clear();
	resetDispatchBaselines(ctxCwd);
	resetSessionScopedState(ctxCwd, sessionStartMs);
	// Some embedders inject a capability-shaped Knip client rather than the
	// concrete KnipClient. Session reset is an optional lifecycle capability;
	// its absence must not make session_start fail.
	// #2467: `peek`, never a load. An unloaded knip client has no session state
	// to clear, and loading the analyzer graph in order to reset nothing is the
	// interactive-path cost this issue removes.
	deps.bootstrap.peek()?.knipClient.resetSessionState?.();
	runtime.resetForSession(sessionStartMs);
	sessionGenerationAtStart = runtime.sessionGeneration;
	logLatency({
		type: "phase",
		phase: "session_start_runtime_reset",
		filePath: ctxCwd ?? process.cwd(),
		startedAt: new Date(handlerEnteredAt).toISOString(),
		durationMs: Date.now() - handlerEnteredAt,
		metadata: {
			mode: startupMode,
			reason: deps.sessionReason,
			// #4704: true when another live session keeps the shared LSP fleet.
			sharedLspKept: deps.keepSharedLsp === true,
		},
	});

	// #1019: log cleanup is deferred OFF the interactive critical path. It does
	// fs sweeps (~7ms) and nothing on the hot path reads its result, so running
	// it inline just taxed every session start. It still runs every session, on
	// the next tick. A successful sweep goes to the debug log (#6488); only an
	// unusable limit variable reaches the user. Errors are swallowed to a
	// dbg line: a best-effort log sweep must never surface as a session failure.
	// #5702: the sweep is async (the socket row dials stale endpoints) and the
	// callback is not awaited by this hook, so its failure path stays inside.
	const cleanupCwd = ctxCwd ?? process.cwd();
	setImmediate(() => {
		void (async () => {
			const logCleanupStartedAt = Date.now();
			try {
				const logCleanup = await runLogCleanup(dbg, {
					cwd: cleanupCwd,
					// The same id the turn-end arm persists session state under
					// (index.ts's persistScope call), so the sweep exempts the
					// file a live session saves into.
					currentSessionId: deps.runtime.telemetrySessionId,
				});
				logLatency({
					type: "phase",
					phase: "session_start_log_cleanup",
					filePath: cleanupCwd,
					startedAt: new Date(logCleanupStartedAt).toISOString(),
					durationMs: Date.now() - logCleanupStartedAt,
					metadata: {
						mode: startupMode,
						reason: deps.sessionReason,
						deferred: true,
					},
				});
				if (logCleanup.invalid.length > 0) {
					notify(`🧹 ${logCleanup.report}`, "warning");
				} else if (logCleanup.cleaned > 0 || logCleanup.rotated > 0) {
					dbg(`session_start: ${logCleanup.report}`);
				}
			} catch (err) {
				dbg(`session_start: deferred log cleanup failed: ${err}`);
			}
		})();
	});
	dbg(`session_start startup mode: ${startupMode}`);

	if (deps.keepSharedLsp) {
		dbg("session_start: LSP service kept for a live in-process session");
	} else if (!getFlag("no-lsp")) {
		resetLSPService({ fast: true, reason: "session_start" });
		dbg("session_start: LSP service reset");
		dbg(
			"session_start: phase0 workspace diagnostics observation enabled (capability probe only)",
		);
	}

	const hasWorkspaceCwd = typeof ctxCwd === "string" && ctxCwd.length > 0;
	const cwd = ctxCwd ?? process.cwd();
	// #2526 review round 3, S1: this handler no longer predicts whether config
	// will resolve. `loadLSPConfig` itself publishes a `config_resolution_pending`
	// mark, from inside the function, at the instant a resolution is actually
	// attempted — see that function's doc comment (`clients/lsp/config.ts`) for
	// why a prediction mirrored against this handler's own gates drifted from
	// what index.ts and this handler's callers actually schedule.
	// #1228: generic atomic-write stages are shared by several project stores,
	// so the review-graph-specific sweep cannot own this namespace. Sweep the
	// project data roots and machine-global registry root once per session start;
	// this is fire-and-forget and bounded so it never delays startup.
	const projectDataDir = getProjectDataDir(cwd);
	// #2874: `getProjectDataDir` queues one migration per old-slug directory
	// it renames (or finds coexisting with its hashed successor). Drain here
	// so each migration emits one bounded record per session at most.
	for (const migration of drainProjectDataDirMigrations()) {
		const targetName = path.basename(migration.to);
		const hash = targetName.match(/([0-9a-f]{8})$/)?.[1] ?? "unknown";
		if (migration.outcome === "ephemeral") {
			// #1129 decision B: say once that this root's state dies with the process.
			recordDegradationOnce({
				kind: "data-dir-ephemeral",
				subject: hash,
				reason:
					"temporary checkout: project data lives in a process-owned directory and is not kept after exit",
			});
			continue;
		}
		recordDegradationOnce({
			kind: "data_dir_migrated",
			subject: hash,
			reason:
				migration.outcome === "renamed"
					? "using hashed directory after renaming legacy directory"
					: migration.outcome === "coexisting"
						? "using hashed directory because legacy and hashed directories both exist"
						: migration.outcome === "rename-failed"
							? "using legacy directory after hashed-directory rename failure"
							: migration.outcome === "adopted"
								? "copied the data an earlier version stored under the root's link spelling into the real path's directory; the old directory is kept"
								: migration.outcome === "adopt-failed"
									? "some data an earlier version stored under the root's link spelling could not be copied and stays in the old directory"
									: "using resolved directory after realpath fallback",
		});
	}
	const tellOnce =
		deps.tellOnce === undefined
			? (msg: string) => notify(msg, "warning")
			: deps.tellOnce;
	if (tellOnce) {
		const message = takeLegacyDataNotice(cwd);
		if (message) tellOnce(message);
	}
	// #1609 review F1: sweepOwnStagingFiles does not recurse, so the installer's
	// bin/ and tools/ subdirectories (clients/installer/index.ts's
	// GITHUB_BIN_DIR / TOOLS_DIR, now atomic-write.js writers too) need their
	// own entries — otherwise an orphaned staging file from a kill mid-install
	// (this PR's own motivating scenario) never gets reaped, and unique
	// pid-thread-seq staging names mean repeated kills ACCUMULATE full-size
	// orphan binaries instead of being cleaned up.
	const globalDir = getGlobalPiLensDir();
	void sweepAtomicWriteStages([
		projectDataDir,
		path.join(projectDataDir, "cache"),
		path.join(projectDataDir, "sessions"),
		globalDir,
		path.join(globalDir, "bin"),
		path.join(globalDir, "tools"),
	]).catch(() => {
		// best-effort lifecycle cleanup — never fail session_start
	});
	// #1129: reap the ephemeral data dirs of processes that died before their
	// exit hook ran. Fire-and-forget and bounded like the stage sweep above.
	void sweepDeadEphemeralDataDirs({ isPidAlive: realIsPidAlive }).catch(() => {
		// best-effort lifecycle cleanup — never fail session_start
	});
	if (quickMode) {
		runtime.projectRoot = cwd;
		const snapshotRoot = resolveSnapshotRoot(cwd);
		// #1785 F5 (round 4): the getter closes over `warmupOwnSnapshotRead`
		// directly (a `let` in this same `handleSessionStart` invocation's
		// scope), so it reads whatever value is current AT DEFERRED-RESOLVE
		// TIME — not whatever it was at this wiring instant. See
		// `retroactivelyHydrateAfterDeferredSequence`'s doc comment for the
		// full design.
		await readSequenceAndHydrateFreshSnapshot({
			snapshotRoot,
			cwd,
			runtime,
			sessionGeneration: runtime.sessionGeneration,
			dbg,
			onDeferredSequenceResolved: retroactivelyHydrateAfterDeferredSequence({
				getWarmupOwnSnapshotRead: () => warmupOwnSnapshotRead,
				snapshotRoot,
				runtime,
				dbg,
			}),
		});
		const quickTools: string[] = [];
		if (!getFlag("no-lsp")) {
			quickTools.push("LSP Service");
		}
		log(`Active tools: ${quickTools.join(", ")}`);
		dbg(
			`session_start tools: ${quickTools.join(", ") || "deferred (quick mode)"}`,
		);
		dbg(
			"session_start: quick mode active - skipping slow tool probes, language profiling, preinstall, scans, and error debt baseline",
		);
		// #1911: the debug line above says WHICH steps were skipped, but nothing
		// bounded or structured said so — quick mode's absence of work and an
		// absent LOGGER read identically in latency.log. This record is that
		// line's structured twin: one bounded gauge per quick-mode session_start,
		// naming exactly the step set skipped, so a reader can tell "quick mode
		// correctly skipped these" from "the probes silently never ran".
		logLatency({
			type: "phase",
			phase: "session_start_skipped_steps",
			filePath: cwd,
			durationMs: 0,
			metadata: {
				mode: startupMode,
				reason: deps.sessionReason,
				// #1911 review F3: this `if (quickMode)` branch is an early return —
				// the whole quick path — so there is no enumerable list of "steps
				// run vs. skipped" this array could be derived from mechanically. It
				// is DESCRIPTIVE documentation of what the early return skips,
				// matching the `dbg()` line above word for word; keep both in sync by
				// hand if either changes. It also does NOT narrow under
				// `getFlag("no-lsp")` — quick mode skips the same five steps either
				// way; the LSP flag instead affects `quickTools` above, a separate
				// record.
				steps: [
					"slow_tool_probes",
					"language_profiling",
					"tool_preinstall",
					"startup_scans",
					"error_debt_baseline",
				],
			},
		});
		const totalDurationMs = Date.now() - sessionStartMs;
		dbg(`session_start total: ${totalDurationMs}ms (interactive path)`);
		logLatency({
			type: "phase",
			phase: "session_start_total",
			filePath: cwd,
			startedAt: new Date(sessionStartMs).toISOString(),
			durationMs: totalDurationMs,
			metadata: {
				mode: startupMode,
				reason: deps.sessionReason,
				// #2129: the root-identity input decideSessionStart consulted,
				// alongside `mode` — every start reaching this line already
				// classified `primary`/`sequential-replacement` (a `secondary-root`
				// start returns before `handleSessionStart` is ever called).
				...sessionStartDecisionMetadata(deps),
			},
		});
		logHostReadyDelay(deps, cwd);
		emitSmellsSessionStartLine(dbg, sessionStartMs);
		if (
			deps.projectTrustNotice &&
			runtime.isCurrentSession(sessionGenerationAtStart)
		) {
			cacheManager.writeCache<SessionStartGuidanceRecord>(
				"session-start-guidance",
				{
					content: deps.projectTrustNotice,
					sessionId: runtime.telemetrySessionId,
				},
				cwd,
			);
		}
		return;
	}

	const tools: string[] = [];
	if (!getFlag("no-lsp")) tools.push("LSP Service");

	if (allowBootstrapTasks && !getFlag("no-lsp")) {
		const cleaned = cleanStaleTsBuildInfo(ctxCwd ?? process.cwd());
		if (cleaned.length > 0) {
			notify(
				`🧹 Deleted stale TypeScript build cache (${cleaned.map((f) => path.basename(f)).join(", ")}) — phantom errors suppressed.`,
				"warning",
			);
			dbg(`session_start: cleaned stale tsbuildinfo: ${cleaned.join(", ")}`);
		}
	}

	// Captured here (not at first use, below) because #1162's bounded read
	// needs it to gate the deferred reseed against a stale/moved-on session —
	// it's stable for the rest of this call (no further `resetForSession`
	// between here and the later uses of the same generation).
	const sessionGeneration = runtime.sessionGeneration;
	const snapshotRoot = resolveSnapshotRoot(cwd);
	// #1785: deliberately no `onDeferredSequenceResolved`. Unlike quick mode's
	// cold path (which does nothing when the snapshot isn't trusted), full
	// mode's cold path computes this same state itself with a real rescan
	// below, so it wants no late fill from the on-disk snapshot (the callee
	// only fills empty state; it never overwrites, but the fill would still
	// race what the rescan computes). The absence is pinned by the
	// full-mode stall cell in
	// `tests/clients/runtime-session-sequence-read-budget.test.ts`.
	const freshSnapshot = await readSequenceAndHydrateFreshSnapshot({
		snapshotRoot,
		cwd,
		runtime,
		sessionGeneration,
		dbg,
	});

	// #699: a persisted `too-many-source-files` verdict is only reused while
	// still within its TTL (isStartupScanVerdictFresh) — the seq-based
	// freshness check above (isProjectSnapshotFresh) never fires for that
	// reason on its own, since pi-lens never wrote anything while
	// canWarmCaches was false, so the snapshot's seq never advances.
	const cachedStartupScan =
		freshSnapshot?.startupScan &&
		isStartupScanVerdictFresh(freshSnapshot.startupScan)
			? freshSnapshot.startupScan
			: undefined;
	const startupScanSource = cachedStartupScan ? "snapshot" : "computed";
	let startupScan: StartupScanContext;
	if (cachedStartupScan) {
		startupScan = { ...cachedStartupScan, cwd: path.resolve(cwd) };
	} else {
		const scanContextStartedAt = Date.now();
		startupScan = resolveStartupScanContext(cwd);
		logLatency({
			type: "phase",
			phase: "session_start_scan_context_compute",
			filePath: cwd,
			startedAt: new Date(scanContextStartedAt).toISOString(),
			durationMs: Date.now() - scanContextStartedAt,
			metadata: { mode: startupMode },
		});
	}
	phase("scan-context");
	dbg(`session_start scan-context source=${startupScanSource}`);
	const scanRoot = startupScan.projectRoot ?? cwd;
	// Both "tree is too big" verdicts still found a real project root — the
	// walk just refused to warm caches over it — so signals stay anchored at
	// that root rather than falling back to cwd (#758 added too-many-entries
	// as the sibling of too-many-source-files).
	const useScanRootForSignals =
		startupScan.canWarmCaches ||
		startupScan.reason === "too-many-source-files" ||
		startupScan.reason === "too-many-entries";
	const analysisRoot = useScanRootForSignals ? scanRoot : cwd;
	runtime.projectRoot = cwd;
	const languageProfileSource = freshSnapshot?.languageProfile
		? "snapshot"
		: "computed";
	const languageProfile = freshSnapshot?.languageProfile
		? freshSnapshot.languageProfile
		: detectProjectLanguageProfile(
				analysisRoot,
				startupScan.canWarmCaches ? undefined : [],
			);
	phase("language-profile");
	dbg(`session_start language-profile source=${languageProfileSource}`);
	dbg(`session_start cwd: ${cwd}`);
	dbg(
		`session_start scan root: ${scanRoot} (warmCaches=${startupScan.canWarmCaches}${startupScan.reason ? `, reason=${startupScan.reason}` : ""})`,
	);
	dbg(`session_start analysis root: ${analysisRoot}`);
	dbg(`session_start workspace root: ${runtime.projectRoot}`);
	dbg(
		`session_start language profile: ${languageProfile.detectedKinds.join(", ") || "none"}`,
	);
	dbg(
		`session_start language counts: ${JSON.stringify(languageProfile.counts)} configured=${JSON.stringify(languageProfile.configured)}`,
	);
	dbg(`session_start workspace cwd available: ${hasWorkspaceCwd}`);
	if (useScanRootForSignals && analysisRoot !== cwd) {
		dbg(`session_start: monorepo analysis root override -> ${analysisRoot}`);
	}

	// Slow-FS probe (#462): classify the workspace filesystem by measurement
	// (median fs.statSync cost) before any tree walk runs. WSL 9p mounts cost
	// ~1.3ms/stat vs ~17µs native — a 75x slowdown that turns a 5,000-file sync
	// walk into a multi-second TUI freeze. Logged to the latency log so
	// dogfooding can see the verdict; a visible notice fires when engaged so a
	// degraded scan is never mistaken for a silently-empty one.
	const slowFsVerdict = getSlowFsVerdict(analysisRoot);
	logLatency({
		type: "phase",
		phase: "slow_fs_probe",
		filePath: analysisRoot,
		durationMs: 0,
		metadata: {
			slow: slowFsVerdict.slow,
			medianStatMicros: slowFsVerdict.medianStatMicros,
			samples: slowFsVerdict.samples,
		},
	});
	dbg(
		`session_start slow-fs probe: slow=${slowFsVerdict.slow} medianStatMicros=${slowFsVerdict.medianStatMicros.toFixed(1)} samples=${slowFsVerdict.samples}`,
	);
	if (slowFsVerdict.slow) {
		notify(
			`🐢 Slow filesystem detected (median ${slowFsVerdict.medianStatMicros.toFixed(0)}µs/stat) — reduced-scan mode engaged (set PI_LENS_ALLOW_SLOW_FS_SCAN=1 to override).`,
			"warning",
		);
	}

	// Subagent light mode (#449 slice 0): detected once per session, alongside
	// the slow-FS probe above. Logged to the latency log so dogfooding can see
	// how often subagent fan-outs engage it and what identity they carry.
	const subagentSession = isSubagentSession();
	if (isWarmAttached()) {
		dbg("session_start lsp-warm: skipping pre-warm (attached to incumbent)");
	} else if (subagentSession) {
		const identity = getSubagentIdentity();
		logLatency({
			type: "phase",
			phase: "subagent_light_mode",
			filePath: analysisRoot,
			durationMs: 0,
			metadata: {
				runId: identity?.runId,
				agentName: identity?.agentName,
				marker: identity?.marker,
			},
		});
		dbg(
			`session_start subagent light mode: engaged (marker=${identity?.marker ?? "unknown"} runId=${identity?.runId ?? "unknown"} agentName=${identity?.agentName ?? "unknown"})`,
		);
	}

	const lensLspEnabled = !getFlag("no-lsp");
	const startupDefaults = getDefaultStartupTools(languageProfile).filter(
		(tool) => {
			if (
				(tool === "typescript-language-server" || tool === "pyright") &&
				!lensLspEnabled
			) {
				return false;
			}
			return true;
		},
	);

	if (!allowBootstrapTasks) {
		dbg("session_start: skipping tool preinstall (startup mode)");
	} else if (startupDefaults.length > 0) {
		dbg(`session_start: pre-install defaults -> ${startupDefaults.join(", ")}`);
		firePreinstallDefaults(ensureTool, dbg, startupDefaults);
	} else {
		dbg("session_start: no language defaults selected for pre-install");
	}

	const startupScansEnabled =
		deps.projectConfig?.startup?.scans?.enabled ??
		deps.globalConfig?.startup?.scans?.enabled ??
		true;
	if (allowBootstrapTasks) {
		scheduleDeferredToolProbes(deps, languageProfile, startupDefaults, dbg);
		scheduleManagedToolRefresh(dbg, !deps.getFlag("no-opengrep"));
	}

	if (allowBootstrapTasks) {
		// Fire-and-forget like other tool probes
		void probePrettierInstall(ensureTool, dbg, analysisRoot);
	} else {
		dbg("session_start: skipping prettier preinstall probe (startup mode)");
	}

	// #2467: the first point on the FULL-mode path that genuinely needs the
	// analyzer clients, so it is where the load is paid. Quick mode — the
	// process's first session, the one the user is waiting on — returns above
	// and never reaches here. Fail open: an unavailable bootstrap drops these
	// three entries from the "Active tools" line rather than failing the start.
	const summaryClients = await deps.bootstrap.request("session-start-tools");
	const detectedRunner =
		summaryClients?.testRunnerClient.detectRunner(analysisRoot);
	phase("test-runner-detect");
	if (detectedRunner) tools.push(`Test runner (${detectedRunner.runner})`);
	if (await summaryClients?.goClient.isGoAvailableAsync())
		tools.push("Go (go vet)");
	if (await summaryClients?.rustClient.isAvailableAsync())
		tools.push("Rust (cargo)");
	log(`Active tools: ${tools.join(", ")}`);
	dbg(`session_start tools: ${tools.join(", ")}`);

	const agentStartupGuidance = renderSessionStartGuidance({
		disabledToolNames: deps.disabledToolNames,
		codemodeExposure: deps.codemodeExposure,
		requirePreExistingFixes:
			deps.globalConfig?.contextInjection?.requirePreExistingFixes,
		projectTrustNotice: deps.projectTrustNotice,
	});

	runtime.projectRulesScan = scanProjectRules(analysisRoot);
	saveRuntimeProjectSnapshot({
		cwd: snapshotRoot,
		runtime,
		startupScan,
		languageProfile,
		dbg,
	});
	phase("project-rules");
	if (runtime.projectRulesScan.hasCustomRules) {
		const ruleCount = runtime.projectRulesScan.rules.length;
		const sources = [
			...new Set(runtime.projectRulesScan.rules.map((r) => r.source)),
		];
		dbg(
			`session_start: found ${ruleCount} project rule(s) from ${sources.join(", ")}`,
		);
	} else {
		dbg("session_start: no project rules found");
	}

	// #5792: stamped with this session's id (`consumeSessionStartGuidance`
	// compares it), the same id its `context` requests read as. A post-await
	// publish like its siblings, so a start a later one superseded stamps
	// nothing: the id read here would be the successor's (catalog shape 22).
	if (runtime.isCurrentSession(sessionGeneration)) {
		cacheManager.writeCache<SessionStartGuidanceRecord>(
			"session-start-guidance",
			{
				content: agentStartupGuidance.join("\n"),
				sessionId: runtime.telemetrySessionId,
			},
			// The folder pi runs in, which its reader asks for; not the project's root.
			cwd,
		);
	}

	// `sessionGeneration` was captured earlier (#1162's bounded sequence read
	// needs it before this point) and is stable across this whole call.
	if (!allowBootstrapTasks) {
		dbg("session_start: skipping startup background scans (startup mode)");
	} else if (!startupScansEnabled) {
		dbg(
			"session_start: skipping startup background scans (disabled by config)",
		);
		recordDegradationOnce({
			kind: "startup-analyzer-disabled",
			subject: "startup-scans",
			reason: "skipped (disabled by config)",
		});
	} else if (!startupScan.canWarmCaches) {
		dbg(
			`session_start: skipping heavy scans (${startupScan.reason ?? "unknown"})`,
		);
		dbg(
			`session_start: skipping TODO scan (${startupScan.reason ?? "unknown"})`,
		);
		// #775: mirror the slow-fs notify above — a size-skipped warm pipeline is
		// otherwise silent (debug-log only), so a large project can look like
		// pi-lens just isn't scanning anything. Fires ONCE per session (this
		// `else` branch runs once per handleSessionStart call — the
		// dominant-language LSP pre-warm skip further down reuses this same
		// verdict rather than notifying a second time).
		notifyStartupWarmSkip({
			scan: startupScan,
			analysisRoot,
			notify,
			runtime,
			sessionGeneration,
		});
	} else {
		scheduleStartupScans(
			deps,
			runtime,
			sessionGeneration,
			analysisRoot,
			snapshotRoot,
			languageProfile,
			dbg,
		);
	}

	// LSP warm files — deferred to the next event-loop turn so the config walk
	// (several ENOENT readFile calls up the directory tree) never runs on the
	// interactive path. setImmediate guarantees handleSessionStart has already
	// resolved before loadLSPConfig is even called.
	//
	// #449 slice 0: skip both the explicit warmFiles warm and the
	// dominant-language auto-warm inside a subagent session — a fan-out of N
	// subagents otherwise pays N full LSP pre-warms in the same cwd. Per-edit
	// LSP dispatch is untouched (see `pipeline.ts`), so a subagent that
	// actually edits code still gets diagnostics; it just spawns the server
	// lazily on first edit instead of eagerly at session start.
	if (subagentSession) {
		dbg("session_start lsp-warm: skipping pre-warm (subagent session)");
	} else if (getFlag("no-lens")) {
		// #4913: `--no-lens` starts no language server, even for a configured
		// warm file; the first edit after a `/lens-toggle` spawns it lazily.
		dbg("session_start lsp-warm: skipping pre-warm (no-lens)");
	} else if (!getFlag("no-lsp") && allowBootstrapTasks) {
		setImmediate(() => {
			void loadLSPConfig(cwd).then((lspConfig) => {
				const warmFiles = lspConfig.warmFiles ?? [];
				dbg(
					`session_start lsp-config: loaded (${warmFiles.length} warm file(s) configured)`,
				);
				if (warmFiles.length > 0) {
					igniteWarmFiles(
						cwd,
						warmFiles,
						runtime,
						sessionGeneration,
						dbg,
					).catch((err) =>
						dbg(`session_start lsp-warm: unhandled error: ${err}`),
					);
				} else if (startupScan.canWarmCaches) {
					// No explicit warmFiles — pre-spawn just the dominant language's
					// LSP so the first edit doesn't pay the cold-spawn stall (#203).
					// Only do the auto-discovery warm on guarded real project roots; on
					// home/no-project/too-large roots this source walk can become the same
					// delayed background tree scan that the startup-scan guard prevents.
					igniteDominantLanguageWarm(
						analysisRoot,
						runtime,
						sessionGeneration,
						dbg,
					).catch((err) =>
						dbg(`session_start lsp-warm: unhandled dominant error: ${err}`),
					);
				} else {
					dbg(
						`session_start lsp-warm: skipping dominant-language auto-warm (${startupScan.reason ?? "unknown"})`,
					);
				}
			});
		});
		phase("lsp-config");
	}

	setSessionLanguages(languageProfile.detectedKinds);

	const totalDurationMs = Date.now() - sessionStartMs;
	dbg(
		`session_start total: ${totalDurationMs}ms (interactive path; background tasks may continue)`,
	);
	logLatency({
		type: "phase",
		phase: "session_start_total",
		filePath: cwd,
		startedAt: new Date(sessionStartMs).toISOString(),
		durationMs: totalDurationMs,
		metadata: {
			mode: startupMode,
			reason: deps.sessionReason,
			// #2129: see the quick-mode session_start_total record above.
			// Keep the full path's durable shape identical to quick mode.
			...sessionStartDecisionMetadata(deps),
		},
	});
	logHostReadyDelay(deps, cwd);
	emitSmellsSessionStartLine(dbg, sessionStartMs);
}

/**
 * What `decideSessionStart` consulted, for both `session_start_total` rows
 * (#2129, #3873 O6). `sameRoot` is explicit when unknown, because
 * `JSON.stringify` omits `undefined` and strict log readers must tell unknown
 * from a legacy row. `basis` names the classifier branch, `gapMs` the age of
 * a replacement gap's marker and `lineageMatch` the start against the
 * successor that marker named, so a `primary` with `sameRoot: unknown` says
 * why it was primary.
 */
function sessionStartDecisionMetadata(
	deps: SessionStartDeps,
): Record<string, unknown> {
	return {
		classification: deps.sessionStartClassification,
		sameRoot: deps.sessionStartSameRoot ?? "unknown",
		basis: deps.sessionStartBasis,
		gapMs: deps.sessionStartGapMs,
		lineageMatch: deps.sessionStartLineageMatch,
	};
}

/**
 * #1123 item 3: one bounded `session_start` line surfacing smells the manual
 * `npm run logs:smells` analyzer would otherwise only catch on demand — see
 * `clients/smells-rollup.ts` for the tail-scan cost bound and threshold
 * gating. Never throws: a rollup miss must not break session_start.
 */
function emitSmellsSessionStartLine(
	dbg: (msg: string) => void,
	sessionStartMs: number,
): void {
	try {
		const line = formatSmellsSessionStartLine(
			countRecentSmells(undefined, sessionStartMs),
		);
		if (line) dbg(line);
	} catch {
		// best-effort — smells rollup must never break session_start
	}
}
