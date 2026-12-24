import "./clients/console-guard-install.js";
import { BoundedSet } from "./clients/bounded-cache.js";
import {
	bounded,
	combineAbortSignals,
	withDeadline,
} from "./clients/deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "./clients/hook-budgets.js";
import {
	closeModuleLoadConsoleWindow,
	installConsoleGuard,
	logExtension,
	runInConsoleCaptureWindow,
	withConsoleCaptureWindows,
} from "./clients/extension-log.js";
import { wireUserNotifier } from "./clients/user-notify.js";
import {
	getDegradationSummary,
	incrementDegradationCount,
	recordDegradation,
	renderDegradationLines,
} from "./clients/degradation-ledger.js";
import {
	TOOL_REGISTRY,
	toolRegistryEntryForPi,
} from "./clients/tool-config.js";
import {
	adoptProjectTrustFromPorts,
	assertInstallAllowed,
	UNTRUSTED_PROJECT_NOTICE,
	readProjectTrustFromContext,
	setHostProjectTrustLoader,
	withProjectTrustRefused,
} from "./clients/project-trust.js";
import {
	type ExtensionRunMode,
	modeSuppressionNote,
	readExtensionMode,
	suppressesUserNotify,
	supportsTuiWidget,
} from "./clients/extension-mode.js";
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type * as HostSdk from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	checkHostVersionFloor,
	claimHostVersionFloorWarning,
} from "./clients/host-version.js";
import {
	createDefaultHostPorts,
	type HostPorts,
} from "./clients/host-ports.js";
import { AstGrepClient } from "./clients/ast-grep-client.js";
import {
	loadBootstrapClients,
	markAnalyzerBootstrapShutdown,
	peekBootstrapClients,
	requestBootstrapClients,
	getAgentBehaviorClient,
	type SessionBootstrapAccess,
} from "./clients/bootstrap.js";
import { CacheManager } from "./clients/cache-manager.js";
// #1561 F2: the retire hook re-syncs the gate latch and the persisted record
// the same way the per-dispatch path does, so a retired blocker stops gating
// the commit.
import { resolveSkillPaths } from "./clients/skills-resolver.js";
import {
	advanceWidgetTurn,
	getFailedLspServerIds,
	getSessionLanguages,
	getWidgetSummary,
	reconcileCascadeNeighborLspErrors,
	renderWidget,
	scheduleStaleReconcile,
	setRenderCallback,
	setWidgetChangeCallback,
	clearWidgetChangeCallback,
	wireWidgetDispositionSubscriber,
} from "./clients/widget-state.js";
import { formatIssuesStatus } from "./clients/issues-status.js";
import { selectLspStatus } from "./clients/lsp-status.js";
import {
	branchToolResultIds,
	logReadGuardBranchMove,
	READ_GUARD_CELL,
	readSessionHeaderId,
} from "./clients/read-guard-branch.js";
import {
	adoptHandoff,
	asManager,
	beginScope,
	bindSessionId,
	discardHandoff,
	forwardHandoff,
	type LineageHandle,
	logScopeTransition,
	retireScope,
	reserveSessionStart,
	type SessionScope,
	scopeCell,
	sessionLookupKey,
	startKey,
	stashHandoff,
	successorStartKey,
	unbindScope,
} from "./clients/session-scope.js";
import { sanitizeCorrelationId } from "./clients/read-guard-logger.js";
import {
	type MutationBridgeDeps,
	registerMutationBridge,
} from "./clients/mutation-bridge.js";
import {
	OBSERVED_TRACKED_MAX_FILES,
	refreshObservedMutationLedger,
	runObservedSettledSweep,
} from "./clients/observed-mutation.js";
import {
	collectTrackedPaths,
	replayThroughMutationBridge,
	storedLineHashesFor,
} from "./clients/observed-mutation-sources.js";
import { classifyMutatingTool } from "./clients/mutating-tool.js";
import { isEditClassToolResult } from "./clients/bash-file-access.js";
import { resolveLanguageRootForFile } from "./clients/language-profile.js";
import { countFileLines } from "./clients/read-guard-tool-lines.js";
import { registerReadBridge } from "./clients/read-bridge.js";
import {
	type IOBridgeDeps,
	recordIOEntry,
	registerIOBridge,
} from "./clients/io-bridge.js";
import {
	rebindableProcessBridgeDeps,
	type BridgeActivation,
} from "./clients/process-bridge.js";
import {
	isExternalOrVendorFile,
	resolveToolCallFilePath,
	toPosix,
} from "./clients/path-utils.js";
import {
	isPathIgnoredByProject,
	isRecordableProjectPath,
} from "./clients/file-utils.js";
import {
	loadSessionState,
	persistScope,
} from "./clients/session-state-store.js";
import { getDiagnosticTracker } from "./clients/diagnostic-tracker.js";
import {
	warmDispatchIntegration,
	loadDispatchIntegration,
} from "./clients/dispatch/lazy.js";
import {
	getFormatService,
	resetFormatService,
} from "./clients/format-service.js";
import { getAllToolStatuses } from "./clients/installer/index.js";
import {
	loadPiLensGlobalConfig,
	resolvePiLensFlag,
	resolvePiLensFlagWithSource,
} from "./clients/lens-config.js";
import {
	LENS_FLAGS,
	readLazyToolsSetting,
	readToolExposureSetting,
} from "./clients/lens-flag-registry.js";
import {
	LENS_TOOL_NAMES,
	resolveLensToolEnabled,
} from "./clients/tool-config.js";
import { recordDegradationOnce } from "./clients/degradation-ledger.js";
import { flushAllNdjsonWriters } from "./clients/ndjson-logger.js";
import { wrapToolsForCompactLine } from "./clients/tool-render.js";
import {
	finalizeToolResultWithDelivery,
	renderToolText,
} from "./tools/render-compact.js";
import { loadPiLensProjectConfig } from "./clients/project-lens-config.js";
import { initLensEventsGetter } from "./clients/lens-events.js";
import { wireBusEmitterGetter } from "./clients/bus-publish.js";
import { wireDiagnosticsBusEmitterGetter } from "./clients/diagnostics-publish.js";
import { wireDispositionBusEmitterGetter } from "./clients/disposition-publish.js";
import { wireFormatEventsBusEmitterGetter } from "./clients/format-events-publish.js";
import { emitBusEventRollupAtSessionEnd } from "./clients/bus-event-rollup.js";
import { emitFenceRollupAtSessionEnd } from "./clients/generation-guard.js";
import {
	emitVerifiedPathAttributionRollup,
	resetVerifiedPathAttributionGuessCount,
} from "./clients/path-attribution-telemetry.js";
import {
	buildWithheldAdvisory,
	consumeAgentNudge,
	queueAgentAdvisory,
	recordCrossProcessTouches,
	wireAgentNudgeSubscriber,
} from "./clients/agent-nudge.js";
import {
	readCrossProcessTouchesForSessionStart,
	readCrossProcessTouchesForTurnStart,
} from "./clients/recent-touches.js";
import { registerCascadeTierReconcileTask } from "./clients/lsp/cascade-tier.js";
import {
	buildResolvedFoundCascadeRun,
	forgetCascadePendingNeighbor,
	PRIMARY_SERVER_SOURCES,
} from "./clients/cascade-format.js";
import { initLSPConfig } from "./clients/lsp/config.js";
import { getLSPService, resetLSPService } from "./clients/lsp/capabilities.js";
import { shouldInitializeSessionRoot } from "./clients/lsp/session-roots.js";
import { warmLspService } from "./clients/lsp-lazy.js";
import {
	sweepOrphans,
	scheduleUntrackedOrphanSweep,
} from "./clients/instance-reaper.js";
import {
	deregisterInstance,
	settleRegistryWritesBeforeExit,
	deregisterInstanceRoot,
	readInstanceRegistry,
	recordRootDeregistrationFailure,
	registerInstance,
	registerInstanceRoot,
} from "./clients/instance-registry.js";
import { logVanishedInstances } from "./clients/vanished-instance-marker.js";
import {
	buildMemorySample,
	formatMemoryHealthLine,
	type MemorySample,
	recordMemorySampleOutcome,
	recordMemoryTurnEnd,
	resetMemorySamplerCadence,
	shouldEmitMemorySampleAdaptive,
	takeMemoryIdleGapMs,
} from "./clients/memory-sampler.js";
import { dumpActiveHandles } from "./clients/debug-handles.js";
import {
	isDebugHeapEnabled,
	writeHeapSnapshotNow,
} from "./clients/debug-heap.js";
import {
	checkSmellsAndNoteOnce,
	countRecentSmells,
	formatSmellsHealthLine,
	shouldCheckSmellsThisTurn,
} from "./clients/smells-rollup.js";
import { configureWarmAttach } from "./clients/warm-attach.js";
import { checkCrossProcessLspBudget } from "./clients/lsp-budget.js";
import { handleAgentEnd } from "./clients/runtime-agent-end.js";
import { consumeSessionStartGuidance } from "./clients/runtime-context.js";
import {
	BLOCKER_LEDGER_CELL,
	lateAnswerBlockers,
} from "./clients/open-blockers.js";
import {
	FINDING_CUSTOM_TYPE,
	lateFindingsMessage,
	readTranscript,
	renderFindingMessage,
} from "./clients/transcript-delivery.js";
import {
	createTurnFindingEntries,
	type FindingReader,
} from "./clients/turn-finding-entries.js";
import { updateDeliverySlot } from "./clients/turn-end-deliveries.js";
import {
	consumeStagedTestRunnerFindings,
	deliverStagedTestRunnerFindings,
	stageTestRunnerDelivery,
} from "./clients/test-runner-delivery.js";
import {
	readHostModelIdentity,
	RuntimeCoordinator,
} from "./clients/runtime-coordinator.js";
import { handleSessionStart } from "./clients/runtime-session.js";
import { resetTurnContext } from "./clients/turn-context.js";
import { handleToolCall } from "./clients/runtime-tool-call.js";
import {
	isStaleExtensionCtxError,
	surfaceHandlerCrash,
	wrapSessionEventHandler,
	wrapSessionEventHandlerWithResult,
} from "./clients/session-event-guard.js";
import {
	classifyCurrentSessionEmission,
	decideSessionStart,
	decrementSecondarySessionCount,
	getActivePrimaryRoot,
	hasLiveSessionInProcess,
	hasPrimaryRegistration,
	isLiveSessionMember,
	isPrimarySessionOwner,
	namedSuccessorReason,
	expiredSuccessorReason,
	noteSessionShutdown,
	releasePrimarySession,
	probeCtxActive,
	trackLiveSessionMembers,
} from "./clients/session-lifecycle.js";
import {
	clearLastAnalyzedStateCache,
	flushDebouncedToolResults,
	handleToolExecutionEnd,
	handleToolResult,
	publishSettledSweepDrift,
} from "./clients/runtime-tool-result.js";
import { collectSettledLateAnswers } from "./clients/late-answer-drain.js";
import { cancelLSPIdleReset, handleTurnEnd } from "./clients/runtime-turn.js";
import {
	registerBuiltinQuietWindowTasks,
	registerQuietWindowTask,
	runQuietWindow,
} from "./clients/quiet-window.js";
import {
	setAmbientAbortSignal,
	spawnAbortScope,
} from "./clients/safe-spawn.js";
import { initI18n, t } from "./i18n.js";
import {
	createActivateToolsTool,
	type ActivatableToolInfo,
} from "./tools/activate-tools.js";
import { createLensDiagnosticsTool } from "./tools/lens-diagnostics.js";
import { createLensDiagnosticMarkTool } from "./tools/lens-diagnostic-mark.js";
import { createAstGrepReplaceTool } from "./tools/ast-grep-replace.js";
import { createAstGrepSearchTool } from "./tools/ast-grep-search.js";
import { createAstGrepOutlineTool } from "./tools/ast-grep-outline.js";
import { createLspNavigationTool } from "./tools/lsp-navigation.js";
import {
	createModuleReportTool,
	createReadEnclosingTool,
	createReadSymbolTool,
} from "./tools/module-report.js";
import { createProjectReportTool } from "./tools/project-report.js";
import { createEffectiveConfigTool } from "./tools/effective-config.js";
import { createSymbolSearchTool } from "./tools/symbol-search.js";
import {
	getLastLoggedPhase,
	getPhaseForWindow,
	getRecentLoggedPhases,
	logLatency,
	resetCurrentPhaseForSession,
	resetOncePerSessionPhases,
} from "./clients/latency-logger.js";
import { emitBounded } from "./clients/bounded-telemetry.js";
import {
	getLastLiveMessageEndSessionId,
	noteLiveMessageEndSessionId,
} from "./clients/message-end-attribution.js";

/**
 * Identity for the `loop_block` record (#1743). An event-loop block is a
 * process-wide fact — there is no file, tool, or request to discriminate on —
 * so the identity is this fixed marker, the same value the record's
 * `filePath` has carried since #192.
 */
const LOOP_BLOCK_IDENTITY = "<pi-lens>";
import {
	isFreshSessionStart,
	getRememberedLazyTools,
	applyCodemodeExposure,
	type CodemodeExposureResult,
	lazyToolsApply,
	planToolSet,
	recordToolSetDecision,
	recordToolSetMutation,
	rememberLazyTools,
	resolveLazyToolsMode,
	supportsDeferredTools,
	supportsMidConvoSystemMessages,
} from "./clients/tool-set-policy.js";
import {
	endSituationalToolTelemetry,
	observeSituationalToolActivation,
	observeSituationalToolCall,
	startSituationalToolTelemetrySession,
} from "./clients/situational-tool-telemetry.js";
import {
	type CacheContextInjectionSlice,
	type CacheContextPlacement,
	type CacheContextRetention,
	clearCachePrefixSession,
	emitCacheUsageSummaryAtSessionEnd,
	logCacheUsage,
	observeCacheContext,
	observeCachePrefix,
	observedProviderCacheHit,
	recordToolResultDelivery,
	recordTurnEndAdvisoryBytes,
} from "./clients/cache-observability.js";
import {
	createInjectionLedger,
	resolveRetainInjections,
	retainedSnapshotLabel,
	retainLimitsFromConfig,
} from "./clients/context-injection-ledger.js";
import {
	buildStartupTimingRecords,
	getPiLensEvalMs,
	markPiLensLoaded,
	getPiLensLoadedAtMs,
	consumeHostReadyDelayAnchor,
	PI_LENS_LOADED_FROM,
} from "./clients/startup-timing.js";
import { toRunnerDisplayPath } from "./clients/dispatch/runner-context.js";
import {
	formatTurnSummaryLine,
	TURN_SUMMARY_CUSTOM_TYPE,
} from "./clients/turn-summary.js";
import { renderTurnSummaryMessage } from "./clients/turn-summary-render.js";
import {
	getEventLoopStats,
	resetEventLoopMonitor,
	shouldLogLoopBlock,
	shouldLogWorstBlock,
	startEventLoopMonitor,
} from "./clients/event-loop-monitor.js";
import {
	formatBuildIdentity,
	getBuildIdentity,
} from "./clients/build-identity.js";
import { logSessionStart } from "./clients/sessionstart-logger.js";
import {
	emitConcurrentSessionBindRollupAtSessionEnd,
	logConcurrentSessionBind,
	logSharedTeardownForSecondarySession,
	resetConcurrentSessionBindRollupCounts,
} from "./clients/session-start-observability.js";
import { normalizeToolDefinition } from "./clients/tool-definition.js";
import { warmFormatters } from "./clients/formatters-lazy.js";
import {
	noteHostSessionManager,
	setHostFileMutationQueueLoader,
} from "./clients/file-mutation-queue.js";

type DispatchIntegration = Awaited<ReturnType<typeof loadDispatchIntegration>>;
let loadedDispatchIntegration: DispatchIntegration | undefined;

/**
 * The session-start view of the analyzer bootstrap (#2467).
 *
 * Activation binds this and nothing more: no `import()` of the seventeen
 * analyzer modules runs until a consumer asks. `peek` serves the two
 * session-start resets, which are vacuous when nothing is loaded;
 * `request` serves the deferred scans and probes.
 *
 * No abort signal is bound here. Session start is not turn-scoped work, and a
 * `session_start` that lands mid-turn (sequential replacement, `/new`) would
 * arrive with the OUTGOING turn's ambient signal still installed — folding it
 * in cancelled every startup scan, with no retry, for the whole session
 * (#1394's lesson, found in review). Both bounds still hold inside
 * `requestBootstrapClients`, which races its wall-clock ceiling against the
 * seam's own session-teardown signal.
 */
const sessionBootstrapAccess: SessionBootstrapAccess = {
	peek: () => peekBootstrapClients(),
	// `session_start` is not a guess: this adapter IS the session-start seam —
	// `SessionBootstrapAccess` is constructed here and reached only from
	// `handleSessionStart`'s three demands (#2557 review F7).
	request: (reason) =>
		requestBootstrapClients({ reason, hook: "session_start" }),
};

function warmDispatchAtSessionStart(): void {
	void warmDispatchIntegration()
		.then((integration) => {
			loadedDispatchIntegration = integration;
		})
		.catch((err) => {
			logExtension({
				subsystem: "dispatch",
				level: "warn",
				message: `dispatch warm failed: ${err}`,
			});
		});
}

function resetDispatchBaselines(cwd?: string): void {
	void loadDispatchIntegration().then(({ resetDispatchBaselines }) => {
		resetDispatchBaselines(cwd);
	});
}

// First executable statement: every import above has been evaluated, so the
// full load/transpile cost has been paid. Capture it now.
const PI_LENS_LOAD_MS = markPiLensLoaded();
const PI_LENS_LOADED_AT_MS = getPiLensLoadedAtMs();
const PI_LENS_EVAL_MS = getPiLensEvalMs() ?? 0;
// Start the event-loop occupancy monitor as early as possible so startup
// blocks are captured. Native histogram — no per-event overhead. (#192)
startEventLoopMonitor();
// Worst event-loop block already persisted to latency.log (so we only log a
// *new* worst freeze per turn, not the same growing max). (#192) A suspected
// system stall (sleep/paging) never advances this high-water, so a machine
// freeze can't permanently suppress logging of later genuine blocks. (#1122)
let lastLoggedLoopWorstMs = 0;
// Worst *genuine* (non-stall) block this session, for the health readout — the
// per-turn histogram window (#1122) is reset each turn, so the session-scoped
// worst is tracked here instead of read from the live histogram.
let sessionWorstRealBlockMs = 0;
// How many turns logged a suspected system stall (sleep/paging) this session —
// surfaced in /lens-health so a machine freeze reads as environment, not a
// pi-lens block (#1122).
let sessionSuspectedStalls = 0;

function dbg(msg: string) {
	logSessionStart(msg);
}

/**
 * The most recent event ctx, kept ONLY so `clients/user-notify.ts` can resolve
 * a live `ctx.ui.notify` at delivery time (#1333). Never dereferenced eagerly
 * and never captured by a long-lived closure — a session replacement swaps the
 * ctx, and `notifyUserDegradation` swallows the stale-ctx throw.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
let latestEventCtx: any;

/** Refresh the notify target from whichever event ctx just arrived. */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
function rememberEventCtx(ctx: any): void {
	if (ctx) latestEventCtx = ctx;
}

/**
 * Mode-aware `ctx.ui.notify` (#1334 S2). Every user-facing notify in this file
 * goes through here so terminal ownership is derived from the HOST's
 * `ctx.mode`, not from pi-lens guessing. In "print"/"json" the message is
 * logged instead of rendered — those modes are one-shot pipelines whose stdout
 * belongs to the run's actual output, not to extension chatter. "tui" and
 * "rpc" notify exactly as before.
 */
function notifyUi(
	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	ctx: any,
	message: string,
	level: "info" | "warning" | "error" = "info",
): void {
	const mode = readExtensionMode(ctx);
	if (suppressesUserNotify(mode)) {
		recordDegradation({
			kind: "mode-suppression",
			subject: "ctx.ui.notify",
			reason: modeSuppressionNote(mode),
		});
		dbg(`notify ${modeSuppressionNote(mode)}: ${message.split("\n")[0]}`);
		return;
	}
	ctx?.ui?.notify?.(message, level);
}

/**
 * Record the cached host-floor verdict once in this session's degradation
 * ledger, and deliver the process's one below-floor UI warning on the first
 * session with a UI. A session reset clears the ledger, so the record is
 * re-recorded from the cached read after every session reset; the warning is
 * process-scoped and rides the mode-aware notify seam.
 */
function deliverHostFloorNotice(ctx: Parameters<typeof notifyUi>[0]): void {
	const notice = checkHostVersionFloor();
	if (notice.refusal !== undefined) {
		recordDegradationOnce({
			kind: "pi-host-unsupported",
			subject: "pi host floor",
			reason: notice.refusal,
		});
		if (!suppressesUserNotify(readExtensionMode(ctx))) {
			const refusalText = claimHostVersionFloorWarning();
			if (refusalText !== undefined) notifyUi(ctx, refusalText, "warning");
		}
		return;
	}
	if (notice.unreadable !== undefined) {
		recordDegradationOnce({
			kind: "pi-host-version-unreadable",
			subject: "pi host floor",
			reason: notice.unreadable,
		});
	}
}

/**
 * Best-effort read of the STABLE pi session id off an event ctx
 * (`ctx.sessionManager.getSessionId()`), the same accessor #473's
 * session_start handling and #791's deferred-format ownership tagging both
 * rely on. Never throws — returns `undefined` on any unexpected ctx shape
 * or accessor error.
 */
function getStableSessionId(ctx: unknown): string | undefined {
	try {
		return (
			ctx as
				| { sessionManager?: { getSessionId?: () => string } }
				| null
				| undefined
		)?.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

export interface CreateHostPortsOptions {
	getContext: () => unknown;
	/**
	 * The context a status write targets. Defaults to `getContext`; an activation
	 * that owns a status projection passes its OWN live event ctx, so a sibling
	 * activation's later event cannot redirect that activation's footer write.
	 */
	getStatusContext?: () => unknown;
	getProjectRoot?: () => string | undefined;
	getRenderInvalidator?: () => (() => void) | undefined;
}

/** Assemble pi's live ExtensionAPI/context projections behind HostPorts. */
export function createHostPorts(
	pi: ExtensionAPI,
	options: CreateHostPortsOptions,
): HostPorts {
	const context = () => options.getContext() as any;
	const statusContext = () =>
		(options.getStatusContext
			? options.getStatusContext()
			: options.getContext()) as any;
	const currentMode = () => readExtensionMode(context());
	const emit = (channel: string, payload: unknown): void => {
		pi.events.emit(channel, payload);
	};
	return createDefaultHostPorts({
		notify: {
			user(message, level) {
				const mode = currentMode();
				if (mode === "print" || mode === "json") {
					// #1366: suppressed notices are still LEDGERED so headless
					// operators can see them in pilens_health.
					recordDegradation({
						kind: "mode-suppression",
						subject: "user degradation notice",
						reason: modeSuppressionNote(mode),
					});
					return;
				}
				context()?.ui?.notify?.(message, level ?? "warning");
			},
		},
		trust: {
			isProjectTrusted: () => {
				const ctx = context();
				return ctx ? readProjectTrustFromContext(ctx) : "unknown";
			},
		},
		mode: {
			current: currentMode,
			supportsTuiWidget: () => supportsTuiWidget(currentMode()),
			suppressesUserNotify: () => suppressesUserNotify(currentMode()),
		},
		log: {
			extension: logExtension,
			debug: (message, metadata) =>
				logExtension({ subsystem: "host", level: "debug", message, metadata }),
			// DECLARATION-ONLY in S2 (#1367 review): no production code consumes
			// ports.log.sink yet -- the 13 subsystem loggers still own their
			// NDJSON files directly. Migrating them onto this port (routing to
			// their per-subsystem files, NOT extension.log) is S4 scope; this
			// placeholder exists so the interface is complete for contract tests.
			sink: (subsystem) => (entry) =>
				logExtension({
					subsystem,
					level: "debug",
					message: "host sink entry",
					metadata: { entry },
				}),
		},
		emit: { bus: emit },
		status: {
			set: (name, value) => statusContext()?.ui?.setStatus?.(name, value),
		},
		spawn: {
			abortSignal: () => context()?.signal,
			isAllowed: assertInstallAllowed,
		},
		render: { invalidate: () => options.getRenderInvalidator?.()?.() },
		session: { id: () => getStableSessionId(context()) },
		workspace: {
			cwd: () => context()?.cwd,
			projectRoot: () => options.getProjectRoot?.(),
		},
		flags: { get: (name) => pi.getFlag(name) },
		tools: {
			has: async (name) =>
				typeof (
					pi as unknown as { getTool?: (tool: string) => unknown }
				).getTool?.(name) !== "undefined",
			getActive: () => pi.getActiveTools(),
			setActive: (names) => pi.setActiveTools(names),
		},
	});
}

// Log how long pi took to load pi-lens — the jiti transpile of every module is
// paid by now. Source mode includes transpiling ~200 .ts files; the precompiled
// dist build does not, so the delta is the #182 startup win. One line per load.
dbg(
	`pi-lens loaded: ${PI_LENS_LOAD_MS}ms after process start (from ${PI_LENS_LOADED_FROM})`,
);
for (const record of buildStartupTimingRecords({
	loadMs: PI_LENS_LOAD_MS,
	evalMs: PI_LENS_EVAL_MS,
})) {
	logLatency(record);
}

// No-op log function (verbose console logging was removed with lens-verbose flag)
function log(_msg: string) {
	// Previously tied to --lens-verbose flag, now disabled
}

// --- State ---

const runtime = new RuntimeCoordinator();
// #2423 review round 1 (F6): module scope, beside `runtime`, NOT inside
// `activateExtension`. The mutation bridge and the read bridge are registered
// once per process (`_mutationBridgeRegistered`) and hold their dependencies
// through getters; a `cacheManager` declared inside the activation closure
// would pin the FIRST activation's instance forever, so a re-activation
// (#473 in-process subagent re-bind, extension reload) would write its turn
// state into an object nothing else reads. `runtime` has always been module
// scope for exactly this reason.
const cacheManager = new CacheManager();
// #484: the quiet-window task registry (clients/quiet-window.ts `_tasks`) is
// module-level and survives factory re-activation in the same process (#473
// in-process subagent re-binds, reload). Register the turn-summary emit task
// ONCE (flag below, same pattern as registerCascadeTierReconcileTask) and
// have it read the CURRENT activation's pi/flag closures through this
// holder, refreshed on every activation — never a stale captured `pi`.
let _bridgeGetFlag:
	| ((name: string) => boolean | string | undefined)
	| undefined;
// #2423: the mutation bridge is the write-side sibling of the read bridge and
// follows its registration discipline exactly — mount once per process, refresh
// the flag getter on every activation.
// #3654: the unified I/O bridge composes the read-guard and the mutation
// seam; it follows the same once-per-process discipline and is mounted in the
// same first-wins pass as the two v1 shims it supersedes.

/**
 * Read a bridge flag without letting a session replacement obstruct the
 * producer. The flag is advisory: if its captured ctx is stale, treating it
 * as unset records the read/write instead of creating a false read-before-edit
 * failure. This is the inverse of runtime-tool-result.ts's authorship rule,
 * where absent evidence must never grant authority; both fail toward not
 * obstructing the user at their respective seams.
 */
function getBridgeFlag(
	getter: ((name: string) => boolean | string | undefined) | undefined,
	bridge: "read" | "mutation" | "io",
	name = "no-read-guard",
): boolean | string | undefined {
	try {
		return getter?.(name);
	} catch (err) {
		if (!isStaleExtensionCtxError(err)) throw err;
		recordDegradationOnce({
			kind: "extension-ctx-stale",
			subject: `${bridge}-bridge`,
			reason: `${bridge}-bridge flag read met a stale extension ctx; treating the flag as unset`,
		});
		return undefined;
	}
}
let _turnSummaryEmitRegistered = false;
type TurnSummaryEmitCtx = {
	runtime: RuntimeCoordinator;
	pi: ExtensionAPI;
	getLensFlag: (name: string) => boolean | string | undefined;
	isLensEnabled: () => boolean;
};
let _turnSummaryEmitCtxGetter:
	| (() => TurnSummaryEmitCtx | undefined)
	| undefined;
let _testRunnerDeliveryRegistered = false;
let _nextTestRunnerDeliveryOwnerId = 0;
/**
 * A memo cap, not a mirror of the session-root registry's own bound (#2518).
 * It used to be described as matching that registry so an uninitializable root
 * could not stay served; the check below asks the registry directly instead, so
 * the two numbers no longer have to agree for the answer to be right.
 */
const LSP_CONFIG_CWD_CAP = 128;
const _lspConfigInitializedCwds = new BoundedSet<string>(LSP_CONFIG_CWD_CAP);

async function ensureLSPConfigInitialized(cwd: string): Promise<void> {
	const normalizedCwd = path.resolve(cwd);
	// #2518: the memo alone is not enough, exactly as in `mcp/server.ts`'s
	// `ensureReady`. `initLSPConfig` also runs from `clients/runtime-session.ts`
	// and `clients/lens-engine.ts`, which this memo never sees, so the registry
	// can evict this cwd while the memo still calls it initialized — and the
	// evicted entry carries the operator's `disabledServers` denial with it.
	if (!shouldInitializeSessionRoot(normalizedCwd, _lspConfigInitializedCwds)) {
		return;
	}
	await initLSPConfig(normalizedCwd);
	_lspConfigInitializedCwds.add(normalizedCwd);
}

/**
 * Adopt this activation's telemetry identity from the host CONTEXT (#1655
 * item 2).
 *
 * This used to read `provider`/`model`/`sessionId`/`session.id`/`id` off the
 * EVENT. pi sets none of them on either event that called it: `session_start`
 * is `{ type, reason }`
 * (`@earendil-works/pi-coding-agent/dist/core/agent-session.js:152`,
 * `:2072`), and `tool_result` is exactly
 * `type`/`toolName`/`toolCallId`/`input`/`content`/`details`/`isError`/`usage`
 * (`dist/core/agent-session.js:243-256`, source
 * `src/core/agent-session.ts:502-516`). So every call passed all-undefined,
 * `setTelemetryIdentity` ignored it, and `runtime.telemetryModel` stayed
 * `"unknown"` for the whole session against a real host.
 *
 * The ctx DOES carry the model. `ExtensionContext.model` is the live `Model`
 * (`dist/core/extensions/runner.js:488-491` → `AgentSession.model`, `:580-582`)
 * with `id` and `provider` (`@earendil-works/pi-ai/dist/types.d.ts:661-667`).
 *
 * SESSION ID IS DELIBERATELY NOT SET HERE. `runtime.setSessionLifecycle`
 * already pins it from `ctx.sessionManager.getSessionId()` inside
 * `session_start`, behind the #473 concurrent-secondary guard. Adopting it
 * again from a `tool_result` ctx would let a concurrent in-process secondary
 * session overwrite the parent's identity on every tool result — the exact
 * clobber that guard exists to prevent.
 */
function updateRuntimeIdentityFromCtx(ctx: unknown): void {
	runtime.setTelemetryIdentity(readHostModelIdentity(ctx));
}

function normalizeCommandArgs(args: unknown): string[] {
	if (Array.isArray(args)) {
		return args.filter((arg): arg is string => typeof arg === "string");
	}
	if (typeof args === "string") {
		return args.trim().split(/\s+/).filter(Boolean);
	}
	return [];
}

function cleanStaleTsBuildInfo(cwd: string): string[] {
	const cleaned: string[] = [];
	try {
		// Find all tsbuildinfo files in the project (max depth 3 to avoid crawling)
		const candidates = nodeFs
			.readdirSync(cwd)
			.filter((f) => f.endsWith(".tsbuildinfo"))
			.map((f) => path.join(cwd, f));

		for (const infoPath of candidates) {
			try {
				const data = JSON.parse(nodeFs.readFileSync(infoPath, "utf-8"));
				const root: string[] = data.root ?? [];
				const dir = path.dirname(infoPath);
				const isStale = root.some(
					(f) => !nodeFs.existsSync(path.resolve(dir, f)),
				);
				if (isStale) {
					nodeFs.unlinkSync(infoPath);
					cleaned.push(infoPath);
				}
			} catch {
				// Malformed or unreadable - skip
			}
		}
	} catch {
		// readdirSync failed - skip
	}
	return cleaned;
}

// --- Extension ---

/**
 * The extension activation. Always reached through the default export below,
 * which runs it inside a console capture window (#1434).
 */
function activateExtension(
	hostPi: ExtensionAPI,
	loadHostSdk: () => Promise<typeof HostSdk>,
) {
	// #1434: every pi-lens entry point registered through this API runs inside a
	// capture window, so a dependency writing to console during our work reaches
	// the log instead of pi's frame. Host-initiated output stays on the real
	// console, because it runs outside every window.
	const pi = withConsoleCaptureWindows(hostPi, underOwnTrust);
	// #3506: pi-lens' format and autofix writers join pi's per-file mutation
	// queue. The lookup runs on the first write. It reaches the running host's
	// copy of the package when jiti transpiles the file that holds the import
	// (its native import fails on the host-provided static imports) and can
	// reach a second copy where those resolve natively;
	// clients/file-mutation-queue.ts checks which, and a host without the export
	// records a degradation. #5469: adopted-root trust reads pi's trust store
	// through the same single lazy lookup.
	setHostProjectTrustLoader(loadHostSdk);
	setHostFileMutationQueueLoader(loadHostSdk);
	// #6362: read the host package manifest once per process at activation.
	// The read is a small file read, not a host-SDK import, so it stays off
	// session_start's critical path; each session_start records the cached
	// verdict and the first UI session delivers the process's one notice
	// through `deliverHostFloorNotice`.
	checkHostVersionFloor();
	const testRunnerDeliveryOwnerId = `activation-${++_nextTestRunnerDeliveryOwnerId}`;
	// Event contexts belong to the activation that owns this factory closure.
	// The process-global latest ctx remains only a boot-window fallback.
	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	let ownEventCtx: any;
	// #1996 review: role belongs to THIS extension activation. A secondary can
	// be positively identified at session_start even when its stable id is
	// unavailable later; recomputing from process-global primary state would then
	// misclassify its context/message_end/shutdown as primary. Closure ownership
	// avoids a shared mutable "last session" race between sibling activations.
	let ownedSessionRole: "primary" | "concurrent-secondary" | undefined;
	// #3849: this activation's own holder id in the registry entry, and the
	// root it asked to hold as a declined secondary. Its shutdown ends only
	// this holder's record, so a hold already ended by a primary reload, a cap
	// eviction or an add that found no entry cannot free another holder's root.
	const secondaryRootHolder = `secondary:${randomUUID()}`;
	let ownedSecondaryRoot: string | undefined;
	// #4554: ONE activation can serve SEVERAL live sessions. pi re-runs this
	// factory per session, but a host (and pi's own in-process handling) can also
	// deliver several `session_start` events to one activation: M, then S1, S2…,
	// same root and M live, so M is `primary` and each S is a declined
	// `concurrent-secondary`. `ownedSessionRole` above is last-write-wins, so a
	// secondary's start overwrote the primary's role and EVERY later shutdown —
	// M's included — took the local-only branch: `cancelLSPIdleReset`,
	// `resetLSPService`, `deregisterInstance` and `releasePrimarySession` never
	// ran for the process, which kept its `instances.json` entry and its stale
	// primary registration. Membership, not the stored role, decides the shared
	// teardown: it runs once, when the LAST live member leaves.
	// #4704: last in the PROCESS, not in this activation. pi 1.3.0 runs this
	// factory once per session load, so an in-process subagent is ANOTHER
	// activation, and reading only this list tore the shared infra down under
	// it. The list stays this activation's own; `trackLiveSessionMembers`
	// makes it readable to the others, and `hasLiveSessionInProcess` merges
	// every list at read. `ctx` is the start's context, which that read probes.
	const liveSessionMembers: Array<{
		sessionId: string | undefined;
		role: "primary" | "concurrent-secondary";
		ctx: unknown;
		scope?: SessionScope;
		onDisposed: () => void;
	}> = [];
	// Whether this activation ever ran a full admission (#4106: an activation
	// that admitted none keeps the classifier's answer for an unmatched leave).
	let admittedPrimary = false;
	const enterLiveSession = (
		sessionId: string | undefined,
		role: "primary" | "concurrent-secondary",
		ctx: unknown,
	): (typeof liveSessionMembers)[number] => {
		trackLiveSessionMembers(liveSessionMembers);
		// A session re-announcing its own id in one activation is one member, not
		// two: its single shutdown must still be able to be the last leave.
		const known = liveSessionMembers.find(
			(member) => sessionId !== undefined && member.sessionId === sessionId,
		);
		if (known) {
			known.role = role;
			// The registration is keyed by the context its admission used, so a
			// re-admission's context is the one this member's leave must hold.
			known.ctx = ctx;
		}
		const member = known ?? {
			sessionId,
			role,
			ctx,
			onDisposed: () => endDisposedMember(member),
		};
		if (!known) liveSessionMembers.push(member);
		// #4965: every start reads the process, so a member pi disposed with no
		// shutdown ends by the next start, not only at a primary start or a leave.
		hasLiveSessionInProcess(member);
		return member;
	};
	/**
	 * #4965: a member pi disposed with no shutdown (#4704) gives its session
	 * id back to the lookup, as its leave would have. Its scope retires only
	 * when no member of this activation is live, the last leave's rule: the
	 * coordinator's scope is every member's, and `scope` may name this one.
	 */
	const endDisposedMember = (
		member: (typeof liveSessionMembers)[number],
	): void => {
		// #5770: the member's retained injections end with it, as a shutdown's do
		// (the ledger's key is the same `getSessionId()` the member was recorded
		// under). Every later read calls this again for a member still listed;
		// a repeat finds nothing left to clear.
		injectionLedger.clearSession(member.sessionId);
		if (!member.scope) return;
		// #6296 F7: a disposed member's cascade cell dies with it, before the
		// binding goes away and no id lookup can find the scope again.
		runtime.clearCascadeState(member.scope);
		if (liveSessionMembers.some(isLiveSessionMember)) unbindScope(member.scope);
		else retireScope(member.scope, "disposed");
	};
	/**
	 * End this leave's membership, answering whether it was the activation's
	 * LAST live member and which role THAT member's own start recorded.
	 *
	 * The member's own record, not `ownedSessionRole`, is what a leave is
	 * labelled with: that closure field is overwritten by every later start, so
	 * after a sibling's start it named the sibling rather than this session
	 * (#4554).
	 *
	 * An unmatched leave — a shutdown whose id is unreadable, or one whose start
	 * this activation never recorded or already retired — is not the last leave
	 * while a member this activation DID record is still live (#4554 r6). It
	 * answers `isLast` only when no live member remains, and no role: the caller
	 * falls back to the shared classifier for its own labelling. When membership
	 * is empty the fail-safe direction still holds — skipping the teardown is the
	 * #472 orphan class (a leaked LSP fleet and registry entry), so an unmatched
	 * leave with nothing left is treated as the last one.
	 *
	 * `isLast` is this activation's answer, which retires its own scope.
	 * `isLastInProcess` is the process's (#4704): no activation, this one
	 * included, still holds a live session, which is when the shared teardown
	 * may run.
	 */
	const leaveLiveSession = (
		sessionId: string | undefined,
	): {
		isLast: boolean;
		isLastInProcess: boolean;
		role: "primary" | "concurrent-secondary" | undefined;
		ctx: unknown;
		scope: SessionScope | undefined;
		matched: boolean;
	} => {
		const memberIndex = liveSessionMembers.findIndex(
			(member) => member.sessionId === sessionId,
		);
		const member =
			memberIndex >= 0
				? liveSessionMembers.splice(memberIndex, 1)[0]
				: undefined;
		return {
			// Last means NO live member remains, matched or not. A leave this
			// activation cannot place is still not the last leave while a member it
			// did record is live: the superseded primary's delayed shutdown is
			// exactly that leave (its record left at the replacement's full
			// admission), and reading it as last reset the shared LSP fleet and the
			// registry entry under the live replacement, and retired that
			// replacement's scope in the `finally` (#4554 r6).
			// #4704: a member pi disposed with no shutdown never leaves, so it is
			// not live here either (the process read's own predicate).
			isLast: !liveSessionMembers.some(isLiveSessionMember),
			isLastInProcess: !hasLiveSessionInProcess(),
			role: member?.role,
			ctx: member?.ctx,
			scope: member?.scope,
			matched: member !== undefined,
		};
	};
	// Most recent event scope for existing delivery handlers. Shutdown reads
	// the departing member's scope, since an activation can serve siblings.
	let scope: SessionScope | undefined;
	/**
	 * The scope of the session an event came from: the member that session's
	 * own start recorded (#4554), by pi's stable id. `scope` names only the
	 * session that started LAST, so a request or a tool call from an earlier
	 * live sibling on this activation read or wrote that sibling's state
	 * (#4631 r5, #4723 r4). An id this activation never recorded falls back to
	 * `scope`, the only answer left.
	 */
	const scopeOfSession = (
		sessionId: string | undefined,
	): SessionScope | undefined =>
		(sessionId === undefined
			? undefined
			: liveSessionMembers.find((member) => member.sessionId === sessionId)
					?.scope) ?? scope;
	// #3613: turn_end can deliver after another in-process activation has
	// started its next session and changed the live coordinator scope. Keep the
	// identity that owned this turn, rather than resolving ownership at delivery
	// time after the secondary's scope has been overwritten.
	let turnStartScope: SessionScope | undefined;
	// #3881: this activation's primary session_start is still in flight
	// (before its hand-off adoption ran), with its start reason. pi does not
	// stop a concurrent reload while it awaits the start's emit.
	let startInFlight:
		| { reason: string | undefined; shutDown: boolean }
		| undefined;
	const classifyOwnedSessionEmission = (
		ctx: unknown,
		sessionId: string | undefined,
	): "primary" | "concurrent-secondary" =>
		ownedSessionRole ?? classifyCurrentSessionEmission(ctx, sessionId);
	const classifyOwnedSessionShutdown = (
		ctx: unknown,
		sessionId: string | undefined,
		// #2146 F1: this session's own root. Only consulted on the fallback path
		// below — when this extension instance never recorded a role of its own,
		// so the shared registration is the only evidence available.
		root: string | undefined,
	): "primary" | "secondary" =>
		ownedSessionRole === "concurrent-secondary"
			? "secondary"
			: ownedSessionRole === "primary"
				? "primary"
				: noteSessionShutdown(
						ctx,
						sessionId,
						root,
						// #4106: a role-less shutdown in a named gap is told
						// apart by this session's key.
						startKey(getSessionFile(ctx), getSessionManager(ctx)),
					);
	/** The role of the session `ctx` belongs to: its own start's record (#4554). */
	const roleOfSession = (ctx: unknown): typeof ownedSessionRole => {
		const sessionId = getStableSessionId(ctx);
		return (
			(sessionId === undefined
				? undefined
				: liveSessionMembers.find((member) => member.sessionId === sessionId)
						?.role) ?? ownedSessionRole
		);
	};
	/**
	 * A second session in this process answers to pi for itself: while pi does
	 * not trust it, every call pi makes into it runs refused. pi passes the
	 * session's ctx last; a call without one has no answer, so it is refused
	 * too. `session_start` decides the role, so it is not judged by the old one.
	 */
	function underOwnTrust(
		fn: (...args: unknown[]) => unknown,
	): (...args: unknown[]) => unknown {
		return function (this: unknown, ...args: unknown[]): unknown {
			const run = () => fn.apply(this, args);
			const ctx = args.at(-1) as { isProjectTrusted?: unknown } | undefined;
			const event = args[0] as { type?: unknown } | undefined;
			const allowed =
				roleOfSession(ctx) !== "concurrent-secondary" ||
				event?.type === "session_start" ||
				(typeof ctx?.isProjectTrusted === "function" &&
					readProjectTrustFromContext(ctx) === "trusted");
			return allowed ? run() : withProjectTrustRefused(run);
		};
	}
	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	const rememberOwnEventCtx = (ctx: any): void => {
		if (!ctx) return;
		ownEventCtx = ctx;
		rememberEventCtx(ctx);
	};
	let renderInvalidator: (() => void) | undefined;
	const hostPorts = createHostPorts(pi, {
		getContext: () => latestEventCtx,
		// Status writes belong to THIS activation's live ctx. `latestEventCtx`
		// belongs to whichever activation received the last event, so a sibling's
		// start would otherwise redirect this activation's footer write.
		getStatusContext: () => ownEventCtx,
		getProjectRoot: () => runtime.projectRoot,
		getRenderInvalidator: () => renderInvalidator,
	});
	// #1333 — defense in depth, the pi-side mirror of `mcp/server.ts`'s
	// `console.log = console.error` guard. pi owns the terminal (raw mode +
	// cursor-addressed diff repaints), so a raw byte from ANY transitively
	// loaded module desyncs its screen model. pi-lens's own sites are migrated
	// to real ndjson sinks; this net catches everything else. The REAL install
	// happens at import time via `clients/console-guard-install.js` (index.ts's
	// first import) so module-init writes are covered too; this call is an
	// idempotent re-install for tests that invoke the factory directly. No-op
	// under test mode and under `PI_LENS_CONSOLE_GUARD=0`.
	installConsoleGuard();
	initI18n(pi);
	// #1333 HUMAN channel: user-facing degradations found deep in clients/
	// (invalid config, offline grammar fetch, WASM abort) reach the user
	// through the host's own render path. Per the #338/#798 detached-callback
	// rule the notifier is resolved from the LATEST event ctx at delivery time,
	// never captured once — a session replacement invalidates the old ctx.ui.
	// #1334 S2: the ports notifier owns mode suppression + live-ctx resolution
	// (per-call, never captured -- the #338/#798 detached-callback rule).
	// The `pi-lens-issues` key is a projection of the widget store, published
	// from the live status port so RPC and non-TUI modes reach it too. The
	// flag is read at publish time (#4913 forbids a factory-time read), and
	// identical consecutive text is dropped: `setStatus` repaints the host.
	let issuesStatusPublished = false;
	let lastIssuesStatus: string | undefined;
	function resetIssuesStatusPublish(): void {
		issuesStatusPublished = false;
		lastIssuesStatus = undefined;
	}
	function updateIssuesStatus(): void {
		const enabled = getLensFlag("lens-issues-status") === true;
		const next = enabled ? formatIssuesStatus(getWidgetSummary()) : undefined;
		if (issuesStatusPublished && next === lastIssuesStatus) return;
		// Flag off from the start: publish nothing, so the footer is
		// byte-identical to a pi-lens without the feature.
		if (!enabled && !issuesStatusPublished) return;
		// The store write that triggered this call already committed; a stale ctx
		// or a host that refuses the key must not escape the writer. The dedupe
		// state advances only AFTER the host accepted the value, so a failed
		// publish is retried on the next store change.
		try {
			hostPorts.status.set("pi-lens-issues", next);
		} catch (err) {
			dbg(
				`pi-lens-issues publish skipped: ${err instanceof Error ? err.message : String(err)}`,
			);
			return;
		}
		issuesStatusPublished = true;
		lastIssuesStatus = next;
	}
	const refreshCtxDerivedPlumbing = (): void => {
		// These targets are module singletons, while hostPorts is scoped to this
		// extension activation. A sibling activation can overwrite them and then
		// become stale; every session_start must reclaim them before #473 can
		// return early for a concurrent in-process subagent. (#1383)
		wireUserNotifier(hostPorts);
		const getLiveEmit = () => ({
			emit: hostPorts.emit.bus,
			// H2 (#1415 review): NOT `?? latestEventCtx`. The global belongs to
			// whichever activation last received an event — a SIBLING activation
			// after a replacement, with no relation to this closure's `pi.events`.
			// Falling back to it pairs a live emitter with a foreign ctx, which
			// the stale-session probe cannot catch (it looks live) and silently
			// drops every publish until this activation's own first handler
			// fires. An unset `ownEventCtx` (this activation's own boot window)
			// must probe undefined -> "ready" -> delivery attempted, exactly like
			// today, not borrow a sibling's ctx.
			ctx: ownEventCtx,
		});
		initLensEventsGetter(getLiveEmit);
		wireBusEmitterGetter(getLiveEmit);
		wireDiagnosticsBusEmitterGetter(getLiveEmit);
		wireDispositionBusEmitterGetter(getLiveEmit);
		wireFormatEventsBusEmitterGetter(getLiveEmit);
		setRenderCallback(() => hostPorts.render.invalidate());
	};
	refreshCtxDerivedPlumbing();
	// #485: read-only bus subscriber — never publishes, so the #482 loop guard
	// (ingest -> write -> publish) has no write side to trip here.
	// #1434 residual risk, accepted not fixed: `pi.events` is the raw host bus,
	// not `pi` itself, so `withConsoleCaptureWindows` does not wrap its
	// `subscribe`. A future subscriber body that logs would bypass the capture
	// window. Subscribers registered on this bus are subscribe-only today
	// (never publish), so nothing currently exercises that gap — revisit if
	// `pi.events` grows a subscriber that does real work inside its callback.
	wireAgentNudgeSubscriber({
		events: pi.events,
		getReadGuard: () => runtime.readGuard,
		dbg,
	});
	wireWidgetDispositionSubscriber({ events: pi.events });
	const astGrepClient = new AstGrepClient();

	type LspStatusTheme = {
		fg: (
			color: "accent" | "success" | "error" | "warning" | "dim",
			text: string,
		) => string;
	};

	function updateLspStatus(
		setStatus: (id: string, text: string | undefined) => void,
		theme: LspStatusTheme,
	) {
		try {
			// #3099: opt-in off mode. Publishing undefined removes the key entirely
			// so a host that renders extension statuses stops showing it at all —
			// stronger than compact, which still publishes a glyph. Checked first
			// and before any of the selection work below: off outranks compact
			// when both are set, since there is nothing left to render compactly
			// once the key itself is gone. Nothing leaves the surface — the ids
			// stay reachable through /lens-tools and lens_health.
			if (getLensFlag("lens-hide-lsp-status") === true) {
				setStatus("pi-lens-lsp", undefined);
				return;
			}
			// Active and Failed coexist (#170): show the working servers in green
			// AND any language whose servers all failed in red, side by side. A
			// failed server is suppressed when a live sibling covers its language
			// (alt-LSP fallback) or its kind is no longer in use this session.
			const { activeIds, failedIds } = selectLspStatus(
				getLSPService().getAliveServerIds(),
				getFailedLspServerIds(),
				getSessionLanguages(),
			);
			const parts: string[] = [];
			// #3099: opt-in compact rendering. Server names stay the default (#267);
			// the compact form trades them for one glyph per state group so the line
			// fits a statusline that cannot spare the width. Nothing leaves the
			// surface — the ids stay reachable through /lens-tools and lens_health.
			const compact = getLensFlag("lens-compact-lsp-status") === true;
			const activeText = compact
				? "LSP ✓"
				: `LSP Active: ${activeIds.join(", ")}`;
			const failedText = compact
				? "LSP ✗"
				: `LSP Failed: ${failedIds.join(", ")}`;
			const inactiveText = compact ? "LSP ✗" : "LSP Inactive";
			if (activeIds.length > 0) {
				parts.push(theme.fg("success", activeText));
			}
			if (failedIds.length > 0) {
				parts.push(theme.fg("error", failedText));
			}
			// Inactive is a passive state (no server running for this file, or the
			// idle timer released them) — not a fault. Render it neutral/grey, not
			// red, only when there is nothing else to show.
			setStatus(
				"pi-lens-lsp",
				parts.length > 0 ? parts.join(" · ") : theme.fg("dim", inactiveText),
			);
		} catch (err) {
			// Theme may not be fully initialized during early session startup.
			// Skip the status update rather than crashing the event handler.
			dbg(`lsp status update skipped: ${err}`);
		}
	}

	function captureLspStatusRepaint(ctx: unknown): (() => void) | undefined {
		let ui:
			| {
					setStatus?: (id: string, text: string | undefined) => void;
					theme?: LspStatusTheme;
			  }
			| undefined;
		try {
			ui = (
				ctx as {
					ui?: {
						setStatus?: (id: string, text: string | undefined) => void;
						theme?: LspStatusTheme;
					};
				}
			).ui;
		} catch (err) {
			// Accessing ctx.ui is guarded by pi and can throw after session
			// replacement. Capture during an active event when possible; detached
			// timers must not touch the ctx getter later (#338).
			dbg(`lsp status repaint capture skipped: ${err}`);
			return undefined;
		}
		if (!ui || typeof ui.setStatus !== "function" || !ui.theme) {
			return undefined;
		}
		const { setStatus, theme } = ui;
		return () => updateLspStatus(setStatus, theme);
	}

	// --- Flags ---

	// #166: registration is driven by clients/lens-flag-registry.ts, the same
	// declarative array that drives config parsing and precedence resolution, so
	// a flag cannot exist on the CLI without a config key (or vice versa).
	for (const spec of LENS_FLAGS) {
		pi.registerFlag(spec.name, {
			description: spec.description,
			type: "boolean",
			default: spec.default,
		});
	}
	pi.registerFlag("no-tool", {
		description: "Disable a lens tool for this session (repeatable).",
		type: "string",
	});

	const globalConfig = loadPiLensGlobalConfig();
	function getLensFlag(
		name: string,
		editedFilePath?: string,
	): boolean | string | undefined {
		const projectConfig = loadPiLensProjectConfig(runtime.projectRoot);
		return resolvePiLensFlag(
			name,
			pi.getFlag(name),
			globalConfig,
			projectConfig,
			editedFilePath,
			runtime.projectRoot,
		);
	}

	// #792: sibling of getLensFlag reporting WHICH config tier decided the
	// value, so mutation-skip dbg lines can name it (e.g. "source=project")
	// instead of a bare boolean. Threaded to pipeline/agent_end via the
	// optional `getFlagSource` field — zero effect on getLensFlag itself.
	function getLensFlagSource(
		name: string,
		editedFilePath?: string,
	): ReturnType<typeof resolvePiLensFlagWithSource>["source"] {
		const projectConfig = loadPiLensProjectConfig(runtime.projectRoot);
		return resolvePiLensFlagWithSource(
			name,
			pi.getFlag(name),
			globalConfig,
			projectConfig,
			editedFilePath,
			runtime.projectRoot,
		).source;
	}
	const noToolFlag = (): string | undefined => {
		const value = pi.getFlag("no-tool");
		const cliValues = process.argv
			.filter((arg) => arg.startsWith("--no-tool="))
			.map((arg) => arg.slice("--no-tool=".length));
		if (typeof value === "string") cliValues.unshift(value);
		return cliValues.length > 0 ? cliValues.join(",") : undefined;
	};
	// Project tool config is read at the cwd of the session asked about: each
	// caller passes its own. Sessions sharing this activation can disagree, so
	// no cwd is remembered here (#6443). `runtime.projectRoot` answers only
	// where no session exists yet, at factory time.
	const cwdOf = (ctx: unknown): string | undefined =>
		(ctx as { cwd?: string } | undefined)?.cwd;
	const isToolEnabled = (name: string, cwd: string | undefined): boolean =>
		resolveLensToolEnabled(
			name,
			globalConfig,
			loadPiLensProjectConfig(cwd ?? runtime.projectRoot).raw,
			noToolFlag(),
		);
	// Read at use, never at load: `--no-tool <name>` reaches `pi.getFlag` only
	// after every factory has run (#4913).
	const disabledToolNames = (cwd: string | undefined): string[] =>
		LENS_TOOL_NAMES.filter((name) => !isToolEnabled(name, cwd));
	const isToolEnabledFor = (name: string, ctx: unknown): boolean =>
		isToolEnabled(name, cwdOf(ctx));
	const formatDisabledToolNames = (names: readonly string[]): string => {
		const shown = names.slice(0, 8);
		const omitted = names.length - shown.length;
		const suffix = omitted > 0 ? ` and ${omitted} more` : "";
		return `${shown.join(", ")}${suffix} (${names.length} total)`;
	};

	// #4913: pi applies command-line flag values AFTER every factory has run, so
	// a factory-time read of `no-lens` answers the registered default. The
	// `session_start` handler sets this from the flag once per activation; the
	// session's own `/lens-toggle` wins from then on.
	let lensEnabled = true;

	// Bridges: refresh the flag getter on every factory activation so the
	// live getLensFlag closure is always used (same pattern as _turnSummaryEmitCtx).
	// Each singleton is registered once; later activations only refresh the getter.
	_bridgeGetFlag = getLensFlag;

	// Mutation bridge (#2423): same live-getter discipline as the read bridge.
	// An in-process producer that writes a file outside pi-lens's tool-event
	// path records it here, and the same bookkeeping runs.
	const mutationBridgeDeps: MutationBridgeDeps = {
		getRuntime: () => runtime,
		getCacheManager: () => cacheManager,
		getProjectRoot: () => runtime.projectRoot || process.cwd(),
		getDispatchCwd: (filePath: string) =>
			resolveLanguageRootForFile(
				filePath,
				runtime.projectRoot || process.cwd(),
			),
		countFileLines,
		// #2465: unlike the read bridge below (whose whole purpose IS the
		// read-guard stamp, so `no-read-guard` correctly disables it
		// entirely), this bridge also drives turn-state and the change-log
		// receipt. `no-read-guard` gates ONLY the read-guard stamp — the same
		// canonical split `clients/runtime-tool-result.ts` applies at
		// `recordWritten` (:1859) — so it must not appear in the recordability
		// gate `recordMutationThroughSeam` early-returns on. That gate stays
		// path-scope only (ignored/vendor); the flag is threaded separately
		// below via `shouldStampReadGuard`.
		isRecordable(filePath: string): boolean {
			return isRecordableProjectPath(filePath, runtime.projectRoot);
		},
		shouldStampReadGuard(): boolean {
			return !getBridgeFlag(_bridgeGetFlag, "mutation");
		},
		dbg,
	};
	// Unified File I/O bridge (#3654): the v2 surface. It composes the mutation
	// seam with the read guard and the confirmed-delete lifecycle. The v1 read
	// shim below runs this same body with these same deps, and the v1 mutation
	// shim calls the bookkeeping owner the v2 mutate facet also calls, so a v1
	// producer gets the unified behavior (disk-evidence reads, the
	// `pilens:format:queued` publish) without changing its own call.
	const ioBridgeDeps: IOBridgeDeps = {
		...mutationBridgeDeps,
		getReadGuard: () => runtime.readGuard,
		getTurnIndex: () => runtime.turnIndex,
		peekWriteIndex: () => runtime.peekWriteIndex(),
		getFlag: (name: string, bridge?: "read" | "mutation" | "io") =>
			getBridgeFlag(_bridgeGetFlag, bridge ?? "io", name),
		isExternalOrVendorFile: (filePath: string) =>
			isExternalOrVendorFile(filePath, runtime.projectRoot),
		isPathIgnoredByProject: (filePath: string) =>
			isPathIgnoredByProject(filePath, runtime.projectRoot, false),
		// #3654: resolved lazily through the live LSP client seam, so a test mock
		// of `clients/lsp/capabilities.js` that predates this bridge (and so omits the
		// named export) cannot break the delete path. This is exactly what the
		// module-level `notifyExternalFileChange` does
		// (`getLSPService().notifyExternalFileChange(...)`), so the real path is
		// unchanged.
		notifyExternalFileChange: (filePath: string, type: number) =>
			getLSPService().notifyExternalFileChange(filePath, type),
		nodeFs: { existsSync: nodeFs.existsSync, statSync: nodeFs.statSync },
	};

	const recordBridgeUnavailable = (): void => {
		recordDegradationOnce({
			kind: "process-bridge-unavailable",
			subject: "primary-session-gap",
			reason:
				"bridge call refused while no live primary session owns its dependencies",
		});
	};
	const preSessionActivation = { role: "pre-session" as const };
	const registerPrimaryBridges = (activation?: BridgeActivation): void => {
		const scopedActivation =
			activation &&
			typeof activation === "object" &&
			"role" in activation &&
			(activation.role === "primary" || activation.role === "secondary")
				? (activation as SessionScope)
				: undefined;
		if (
			scopedActivation &&
			(scopedActivation.role !== "primary" || !scopedActivation.isLive())
		)
			return;
		registerReadBridge(
			{
				onUnavailable: recordBridgeUnavailable,
				isRecordable(filePath: string): boolean {
					// Unknown during a replacement/reload records the read. The guard is
					// the obstruction here, so failure must fall toward not blocking the
					// user's later edit; recording while disabled is harmless.
					if (getBridgeFlag(_bridgeGetFlag, "read")) return false;
					return isRecordableProjectPath(filePath, runtime.projectRoot);
				},
				forward: (entry) => recordIOEntry(entry, ioBridgeDeps),
			},
			activation,
		);
		registerMutationBridge(
			{ ...mutationBridgeDeps, onUnavailable: recordBridgeUnavailable },
			activation,
		);
		registerIOBridge(
			{ ...ioBridgeDeps, onUnavailable: recordBridgeUnavailable },
			activation,
		);
	};
	// Mount at factory activation so third-party producers can call the bridge
	// before the first session_start. A primary scope rebinds the cell later.
	registerPrimaryBridges(preSessionActivation);
	// Automatic context injection (the `context` hook). Independent of lensEnabled
	// so tools/LSP/read-guard/formatting keep running when it is off. Precedence:
	// env override → CLI flag → global config, all resolved inside getLensFlag
	// from the registry's PI_LENS_NO_CONTEXT_INJECTION env binding (#166). Set
	// from the flag in `session_start`, like `lensEnabled` (#4913).
	let contextInjectionEnabled = true;
	// #5905: whether new finding entries are drawn in the terminal; set with
	// `contextInjectionEnabled` in `session_start`, and read once per entry.
	let findingsShown = false;
	// #4743: opt-in retained injections. The ledger belongs to this activation,
	// and pi re-runs this factory for every new, resumed, forked or switched
	// session and for /reload, so each of those starts with an empty ledger.
	// The flag is read per request because pi applies extension flag values
	// after the factory runs; its CLI value and the global config are fixed per
	// load.
	const injectionLedger = createInjectionLedger(
		retainLimitsFromConfig(globalConfig?.contextInjection),
	);
	const turnFindings = createTurnFindingEntries({
		runtime,
		cacheManager,
		isShown: () => findingsShown,
	});
	/** The session a hook runs for, as `turnFindings` reads it (#5905). */
	const findingReader = (ctx: ExtensionContext): FindingReader => ({
		cwd: ctx.cwd ?? process.cwd(),
		// The turn end's own expression for its session (`deliverySessionId`).
		sessionId: getStableSessionId(ctx) ?? runtime.telemetrySessionId,
		transcript: readTranscript(ctx.sessionManager),
	});
	let lensWidgetVisible = globalConfig?.widget?.visible !== false;
	// The header row is a click target: a plain left click hides every row below
	// it until the next header click. Session-scoped, so a widget hidden and
	// mounted again keeps the user's choice.
	let lensWidgetCollapsed = false;
	let mountedLensWidgetUi: LensWidgetUi | undefined;
	let widgetMountFailureLogged = false;
	type LensWidgetTui = { requestRender: (force?: boolean) => void };
	type LensWidgetTheme = { fg: (color: string, s: string) => string };
	/** The subset of pi-tui's `TuiMouseEvent` the header click reads. */
	type LensWidgetMouseEvent = {
		type: string;
		button: string;
		y: number;
		shift: boolean;
		alt: boolean;
		ctrl: boolean;
	};
	type LensWidgetComponent = {
		render: (width: number) => string[];
		invalidate: () => void;
		/** Optional: hosts predating mouse dispatch never call it. */
		handleMouse?: (
			event: LensWidgetMouseEvent,
		) => { handled: true } | undefined;
	};
	type LensWidgetFactory = (
		tui: LensWidgetTui,
		theme: LensWidgetTheme,
	) => LensWidgetComponent;
	type LensWidgetUi = { setWidget?: unknown };
	type LensWidgetSetWidget = (
		id: string,
		widget: LensWidgetFactory | undefined,
		options?: { placement: "aboveEditor" | "belowEditor" },
	) => void;
	// widget.position / widget.hideWhenClean (global config only).
	const widgetPlacement: "aboveEditor" | "belowEditor" =
		globalConfig?.widget?.position ?? "belowEditor";
	const widgetHideWhenClean = globalConfig?.widget?.hideWhenClean === true;
	// widget.autoClearTurns: footer rows for files untouched for more than this
	// many turns retire at a later turn boundary (`advanceWidgetTurn`, called
	// from `turn_end`). 0 (unset) keeps rows until a newer check replaces them.
	const widgetAutoClearTurns = globalConfig?.widget?.autoClearTurns ?? 0;

	/** True when a mouse event is the widget's collapse toggle: an unmodified
	 * left `click` on row 0, on row 1 while collapsed, or on the last row while
	 * expanded (the `click to collapse` hint, always the expanded frame's last
	 * row when it has more than one line). A one-line frame has no body to hide,
	 * so it takes no toggle at all (#6049 review). */
	function isWidgetCollapseClick(
		event: LensWidgetMouseEvent,
		collapsed: boolean,
		contentLines: number,
	): boolean {
		if (contentLines <= 1) return false;
		if (event.type !== "click" || event.button !== "left") return false;
		if (event.shift || event.alt || event.ctrl) return false;
		return (
			event.y === 0 ||
			(collapsed && event.y === 1) ||
			(!collapsed && event.y === contentLines - 1)
		);
	}

	/** Flip the widget's collapsed state for one event. Kept beside the mount
	 * rather than inside it so its branches do not raise that function's
	 * complexity (#6049 review). */
	function toggleWidgetCollapsed(
		event: LensWidgetMouseEvent,
		tui: LensWidgetTui,
		contentLines: number,
	): { handled: true } | undefined {
		if (!isWidgetCollapseClick(event, lensWidgetCollapsed, contentLines)) {
			return undefined;
		}
		lensWidgetCollapsed = !lensWidgetCollapsed;
		// The collapsed↔expanded step changes the widget's height, so the host
		// needs a forced repaint, not a plain invalidation.
		tui.requestRender(true);
		return { handled: true as const };
	}

	/**
	 * #1334 S2: the widget is a terminal-only custom component. The host's own
	 * types say so — *"Use `"tui"` to guard terminal-only UI such as custom
	 * components"* — so mounting is gated on the mode pi reports, not attempted
	 * blindly. `rpc` is excluded despite `hasUI: true`: dialogs travel over the
	 * protocol there, a belowEditor component does not.
	 */
	function mountLensWidget(
		ui: LensWidgetUi | undefined,
		mode: ExtensionRunMode,
	): boolean {
		if (!supportsTuiWidget(mode)) {
			dbg(`widget mount ${modeSuppressionNote(mode)}`);
			return false;
		}
		if (typeof ui?.setWidget !== "function") {
			if (!widgetMountFailureLogged) {
				widgetMountFailureLogged = true;
				logExtension({
					subsystem: "widget",
					level: "debug",
					message: "widget mount unavailable: host ui.setWidget is missing",
				});
			}
			return false;
		}
		const setWidget = ui.setWidget as LensWidgetSetWidget;
		setWidget(
			"pi-lens",
			(tui: LensWidgetTui, theme: LensWidgetTheme) => {
				// #3959: read once per mount, like the other session-scoped flags.
				const compactWidget = getLensFlag("lens-compact-widget") === true;
				// The CONTENT lines this component drew last, separator excluded. A
				// click on a one-line widget (an LSP-only session's header) has no body
				// to hide, and flipping the state unseen would make the next blocker
				// frame open collapsed (#6049 review).
				let renderedLines = 0;
				renderInvalidator = () => tui.requestRender();
				setRenderCallback(() => {
					scheduleStaleReconcile(getLensFlag);
					hostPorts.render.invalidate();
				});
				// `ui.compactWidget` already draws the header alone, so there is no
				// body left to collapse there.
				const handleMouse = compactWidget
					? undefined
					: (event: LensWidgetMouseEvent) =>
							toggleWidgetCollapsed(event, tui, renderedLines);
				return {
					render: (width: number) => {
						scheduleStaleReconcile(getLensFlag);
						const lines = renderWidget(width, theme, {
							compact: compactWidget,
							hideWhenClean: widgetHideWhenClean,
							collapsed: lensWidgetCollapsed,
						});
						renderedLines = lines.length;
						// Above the editor, a trailing blank line separates the
						// widget from the next widget stacked beneath it.
						return widgetPlacement === "aboveEditor" && lines.length > 0
							? [...lines, ""]
							: lines;
					},
					invalidate: () => {
						renderInvalidator = undefined;
						setRenderCallback(() => {});
					},
					// exactOptionalPropertyTypes: only present when it exists, so the
					// strict-optional ratchet sees no new `undefined` assignment.
					...(handleMouse ? { handleMouse } : {}),
				};
			},
			{ placement: widgetPlacement },
		);
		mountedLensWidgetUi = ui;
		return true;
	}

	function unmountLensWidget(ui: LensWidgetUi | undefined): boolean {
		renderInvalidator = undefined;
		setRenderCallback(() => {});
		if (typeof ui?.setWidget !== "function") return false;
		const setWidget = ui.setWidget as LensWidgetSetWidget;
		setWidget("pi-lens", undefined);
		mountedLensWidgetUi = undefined;
		return true;
	}

	// #484, #5905: how pi draws pi-lens's own transcript entries.
	try {
		pi.registerMessageRenderer(
			TURN_SUMMARY_CUSTOM_TYPE,
			renderTurnSummaryMessage,
		);
		pi.registerMessageRenderer(FINDING_CUSTOM_TYPE, renderFindingMessage);
	} catch (registerRendererErr) {
		dbg(`message renderer registration failed: ${registerRendererErr}`);
	}
	// --- Commands ---

	pi.registerCommand("lens-toggle", {
		description:
			"Toggle pi-lens on/off for the current session. Usage: /lens-toggle",
		handler: async (_args, ctx) => {
			lensEnabled = !lensEnabled;
			notifyUi(
				ctx,
				lensEnabled
					? "pi-lens enabled for this session."
					: "pi-lens disabled for this session. Run /lens-toggle again to resume.",
				lensEnabled ? "info" : "warning",
			);
		},
	});

	pi.registerCommand("lens-context-toggle", {
		description:
			"Toggle automatic context injection on/off for the current session (tools/LSP/read-guard/formatting stay active). Usage: /lens-context-toggle",
		handler: async (_args, ctx) => {
			contextInjectionEnabled = !contextInjectionEnabled;
			notifyUi(
				ctx,
				contextInjectionEnabled
					? "pi-lens context injection enabled — findings will be added to the next turn."
					: "pi-lens context injection disabled — findings are still cached (lens_diagnostics, /lens-health) but not added to model context.",
				contextInjectionEnabled ? "info" : "warning",
			);
		},
	});

	pi.registerCommand("lens-context-show-toggle", {
		description:
			"Show or hide, for the current session, the findings pi-lens gives the agent. Usage: /lens-context-show-toggle",
		handler: async (_args, ctx) => {
			findingsShown = !findingsShown;
			const state = findingsShown
				? "New findings for the agent will be shown in the conversation; earlier ones stay as they are."
				: "New findings for the agent will be hidden from the conversation; the agent still gets them.";
			notifyUi(
				ctx,
				lensEnabled && contextInjectionEnabled
					? state
					: "Context injection is off, so no new findings will appear. The setting is kept for when it is on: findings " +
							(findingsShown ? "shown." : "hidden."),
				"info",
			);
		},
	});

	pi.registerCommand("lens-widget-toggle", {
		description:
			"Show or hide the pi-lens diagnostics widget. Usage: /lens-widget-toggle",
		handler: async (_args, ctx) => {
			const nextVisible = !lensWidgetVisible;
			const mode = readExtensionMode(ctx);
			// #1334 S2: distinguish "this pi is too old" from "this run mode has
			// no terminal to draw into" — the old single message blamed the pi
			// version for what is really a mode constraint.
			if (nextVisible && !supportsTuiWidget(mode)) {
				notifyUi(
					ctx,
					`pi-lens widget needs an interactive TUI — unavailable in "${mode}" mode.`,
					"warning",
				);
				return;
			}
			const changed = nextVisible
				? mountLensWidget(ctx.ui, mode)
				: unmountLensWidget(ctx.ui);
			if (!changed) {
				notifyUi(
					ctx,
					"pi-lens widget is not supported by this pi version.",
					"warning",
				);
				return;
			}

			lensWidgetVisible = nextVisible;
			notifyUi(
				ctx,
				lensWidgetVisible
					? "pi-lens widget shown. Run /lens-widget-toggle to hide it."
					: "pi-lens widget hidden. Run /lens-widget-toggle to show it.",
				"info",
			);
		},
	});

	pi.registerCommand("lens-tdi", {
		description:
			"Show Technical Debt Index (TDI) and project health trend. Usage: /lens-tdi",
		handler: async (_args, ctx) => {
			const { loadHistory, computeTDI } =
				await import("./clients/metrics-history.js");
			const history = loadHistory();
			const tdi = computeTDI(history);

			let summary = "🔴 High debt - run lens_diagnostics mode=full for details";
			if (tdi.score <= 30) {
				summary = "✅ Codebase is healthy!";
			} else if (tdi.score <= 60) {
				summary = "⚠️ Moderate debt - consider refactoring";
			}
			const lines = [
				`📊 TECHNICAL DEBT INDEX: ${tdi.score}/100 (${tdi.grade})`,
				``,
				`Files analyzed: ${tdi.filesAnalyzed}`,
				`Files with debt: ${tdi.filesWithDebt}`,
				`Avg MI: ${tdi.avgMI}`,
				`Total cognitive complexity: ${tdi.totalCognitive}`,
				``,
				`Debt breakdown:`,
				`  Maintainability: ${tdi.byCategory.maintainability}% (MI-based)`,
				`  Cognitive: ${tdi.byCategory.cognitive}%`,
				`  Nesting: ${tdi.byCategory.nesting}%`,
				`  Max Cyclomatic: ${tdi.byCategory.maxCyclomatic}% (worst function)`,
				`  Entropy: ${tdi.byCategory.entropy}% (code unpredictability)`,
				``,
				summary,
			];

			notifyUi(ctx, lines.join("\n"), "info");
		},
	});

	pi.registerCommand("lens-health", {
		description:
			"Show pi-lens runtime health: pipeline crashes, slow runners, and last dispatch latency. Usage: /lens-health",
		handler: async (_args, ctx) => {
			const crashEntries = runtime
				.getCrashEntries()
				.sort((a, b) => b[1] - a[1]);
			const totalCrashes = crashEntries.reduce(
				(sum, [, count]) => sum + count,
				0,
			);

			const dispatchIntegration =
				loadedDispatchIntegration ?? (await loadDispatchIntegration());
			loadedDispatchIntegration = dispatchIntegration;
			const reports = dispatchIntegration.getLatencyReports();
			const last = reports.length > 0 ? reports[reports.length - 1] : undefined;
			const diagStats = getDiagnosticTracker().getStats();
			const slowRunners = last
				? [...last.runners]
						.sort((a, b) => b.durationMs - a.durationMs)
						.slice(0, 3)
				: [];

			// Session duration
			const sessionAge = Date.now() - runtime.sessionStartedAt;
			const sessionMins = Math.floor(sessionAge / 60_000);
			const sessionHrs = Math.floor(sessionMins / 60);
			const sessionAgeStr =
				sessionHrs > 0
					? `${sessionHrs}h ${sessionMins % 60}m`
					: `${sessionMins}m`;
			const startedAt = new Date(runtime.sessionStartedAt).toLocaleTimeString(
				[],
				{ hour: "2-digit", minute: "2-digit" },
			);

			const lines: string[] = [
				t("lens.health.title", "🩺 PI-LENS HEALTH"),
				`Session started: ${startedAt} (${sessionAgeStr} ago)`,
				"",
				t("lens.health.crashes", "Pipeline crashes (session): {count}", {
					count: totalCrashes,
				}),
				t("lens.health.files", "Files affected: {count}", {
					count: crashEntries.length,
				}),
			];

			// Lazy and bounded: lens-engine is not on the session-start eager
			// allowlist, and only the health command needs the effective config.
			const effectiveTools = (
				await withDeadline(
					import("./clients/lens-engine.js").then(({ effectiveConfig }) =>
						effectiveConfig({
							cwd: runtime.projectRoot,
							noTools: noToolFlag(),
						}),
					),
					{ ms: 5_000 },
				)
			).tools;
			const enabledTools = effectiveTools
				.filter((tool) => tool.enabled)
				.map((tool) => tool.name);
			const disabledTools = effectiveTools
				.filter((tool) => !tool.enabled)
				.map((tool) => tool.name);
			lines.push("", `Tools enabled: ${enabledTools.join(", ") || "none"}`);
			if (disabledTools.length > 0) {
				lines.push(`Tools disabled: ${formatDisabledToolNames(disabledTools)}`);
			}
			lines.push("Skills: managed by pi package filters");
			const slopScoreLine = dispatchIntegration.getDispatchSlopScoreLine();

			if (crashEntries.length > 0) {
				lines.push("", t("lens.health.topCrashFiles", "Top crash files:"));
				for (const [file, count] of crashEntries.slice(0, 5)) {
					lines.push(`  ${path.basename(file)}: ${count}`);
				}
			}

			if (last) {
				lines.push(
					"",
					`Last dispatch: ${path.basename(last.filePath)} (${last.totalDurationMs}ms, ${last.totalDiagnostics} diagnostics)`,
				);
				if (slowRunners.length > 0) {
					lines.push("Top runners (last dispatch):");
					for (const runner of slowRunners) {
						lines.push(
							`  ${runner.runnerId}: ${runner.durationMs}ms (${runner.status})`,
						);
					}
				}
			} else {
				lines.push(
					"",
					t("lens.health.noLatency", "No dispatch latency reports yet."),
				);
			}

			lines.push(
				"",
				t("lens.health.diagnosticsShown", "Diagnostics shown: {count}", {
					count: diagStats.totalShown,
				}),
				t("lens.health.autoFixed", "Auto-fixed: {count}", {
					count: diagStats.totalAutoFixed,
				}),
				t("lens.health.agentFixed", "Agent-fixed: {count}", {
					count: diagStats.totalAgentFixed,
				}),
				t("lens.health.unresolved", "Unresolved carryover: {count}", {
					count: diagStats.totalUnresolved,
				}),
			);

			// Event-loop occupancy — the dimension our duration logs were blind to
			// (#192). The histogram window is now per-turn (#1122), so the session
			// worst genuine (non-stall) block is tracked separately; p99/mean here
			// reflect the current turn window.
			const elStats = getEventLoopStats();
			if (elStats) {
				lines.push(
					"",
					`Event loop: worst genuine block ${sessionWorstRealBlockMs}ms (session) · p99 ${elStats.p99Ms}ms · mean ${elStats.meanMs}ms (turn)`,
				);
				if (sessionWorstRealBlockMs > 100) {
					lines.push(
						"  ⚠ a >100ms synchronous block can stutter the TUI — check latency.log (#192)",
					);
				}
				if (sessionSuspectedStalls > 0) {
					lines.push(
						`  ${sessionSuspectedStalls} suspected system stall(s) (sleep/paging) this session — excluded from the block figure above (#1122)`,
					);
				}
			}

			// Memory attribution (#1123 item 2) — reuses the same O(1) accessors the
			// periodic latency.log `memory_sample` uses; see clients/memory-sampler.ts.
			try {
				lines.push(
					"",
					formatMemoryHealthLine(buildMemorySample(runtime.wordIndex)),
				);
			} catch {
				// best-effort — a health-line render must never break /lens-health
			}

			// On-demand heap snapshot (#1126) — the retainer-attribution half of the
			// memory line above: it says how many bytes are resident by subsystem,
			// this captures WHICH objects retain them. Gated behind PI_LENS_DEBUG_HEAP
			// (zero cost + no file when unset) and only ever triggered from this
			// operator-invoked diagnostics command — never a hot path or timer, so the
			// synchronous multi-second snapshot pause is opt-in and explicit. See
			// clients/debug-heap.ts.
			if (isDebugHeapEnabled()) {
				try {
					const snap = writeHeapSnapshotNow("lens_health");
					if (snap) {
						lines.push(
							`Heap snapshot written: ${snap.path} (RSS ${Math.round(snap.rssBytes / (1024 * 1024))}MB, ${snap.durationMs}ms) — open in Chrome DevTools › Memory`,
						);
					}
				} catch {
					// best-effort — a snapshot write must never break /lens-health
				}
			}

			// Smells self-surfacing (#1123 item 3) — same bounded tail-scan the
			// session_start line and turn_end note use; see clients/smells-rollup.ts.
			try {
				lines.push(formatSmellsHealthLine(countRecentSmells()));
			} catch {
				// best-effort — a health-line render must never break /lens-health
			}

			if (diagStats.repeatOffenders.length > 0) {
				lines.push(t("lens.health.repeatOffenders", "Repeat offenders:"));
				for (const offender of diagStats.repeatOffenders.slice(0, 5)) {
					lines.push(
						`  ${path.basename(offender.filePath)}:${offender.line} ${offender.ruleId} (${offender.count}x)`,
					);
				}
			}

			if (diagStats.topViolations.length > 0) {
				lines.push(t("lens.health.topNoisyRules", "Top noisy rules:"));
				for (const v of diagStats.topViolations.slice(0, 5)) {
					const samplePath =
						v.samplePaths.length > 0
							? toPosix(path.relative(runtime.projectRoot, v.samplePaths[0]))
							: "";
					const pathSuffix = samplePath ? ` (e.g. ${samplePath})` : "";
					lines.push(`  ${v.ruleId}: ${v.count}${pathSuffix}`);
				}
			}

			// #3255 round-3 verify: a pi user with no Stop hook and no `/lens-perf`
			// read had no automatic notice that this session lost its warm
			// incumbent to a renamed endpoint — the remedy (restart the peer) is
			// not something the local fallback can discover. Rendered through the
			// SHARED renderer on a summary filtered to that one kind, so the
			// wording cannot drift from `/lens-perf` and `pilens_health` (the
			// #2515 divergence this repo already paid for once) and `/lens-health`
			// gains no output for any other degradation.
			try {
				lines.push(
					...renderDegradationLines(
						getDegradationSummary().filter(
							(group) => group.kind === "warm-ipc-endpoint-missing",
						),
					),
				);
			} catch {
				// best-effort — a health-line render must never break /lens-health
			}

			// LSP status
			const lspClients = getLSPService().getStatus();
			if (lspClients.length > 0) {
				lines.push("", "LSP servers:");
				for (const { serverId, root, connected } of lspClients) {
					const state = connected ? "✓" : "✗";
					const rootLabel = path.relative(runtime.projectRoot, root) || ".";
					lines.push(`  ${state} ${serverId} (${rootLabel})`);
				}
			} else {
				lines.push("", "LSP servers: none started");
			}

			// Cascade summary
			const cascadeStats = dispatchIntegration.getCascadeSessionStats();
			if (cascadeStats.runs > 0) {
				lines.push(
					"",
					`Cascade runs: ${cascadeStats.runs}`,
					`Cascade diagnostics surfaced: ${cascadeStats.diagnosticsSurfaced}`,
				);
				if (cascadeStats.coldSnapshotTouches > 0) {
					lines.push(
						`Cold-snapshot touches: ${cascadeStats.coldSnapshotTouches}`,
					);
				}
			}

			if (slopScoreLine) {
				lines.push("", slopScoreLine);
			}

			notifyUi(ctx, lines.join("\n"), "info");
		},
	});

	pi.registerCommand("lens-perf", {
		description:
			"Show the slowest latency-log phases by p50 and p99 for the current process session and machine-wide active log window. Usage: /lens-perf",
		handler: async (_args, ctx) => {
			try {
				const { collectLatencyPerformance, renderLatencyPerformanceReport } =
					await import("./clients/performance-report.js");
				const report = await collectLatencyPerformance({
					sessionStartedAt: runtime.sessionStartedAt,
				});
				// Shared with the MCP `pilens_health` path (#2515 review, S3): a
				// hand-rolled renderer here used to diverge from
				// `renderDegradationLines()` (e.g. printing `log-sink-rotated` with
				// a fabricated subject/reason instead of the bare informational
				// count the shared renderer gives it), so the two surfaces
				// disagreed about the exact same ledger.
				const degradationLines = renderDegradationLines(
					getDegradationSummary(),
				);
				const degradationText = degradationLines.length
					? `\n\n${degradationLines.join("\n")}`
					: "";
				notifyUi(
					ctx,
					`${renderLatencyPerformanceReport(report)}${degradationText}`,
					"info",
				);
			} catch (err) {
				notifyUi(
					ctx,
					`Failed to read performance telemetry: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			}
		},
	});

	pi.registerCommand("lens-tools", {
		description:
			"Show pi-lens tool installation status: globally installed, auto-installed, or npx fallback. Usage: /lens-tools",
		handler: async (_args, ctx) => {
			const statuses = await getAllToolStatuses();

			const bySource = {
				"global-path": statuses.filter((s) => s.source === "global-path"),
				"npm-global": statuses.filter((s) => s.source === "npm-global"),
				"pip-user": statuses.filter((s) => s.source === "pip-user"),
				"pi-lens-auto": statuses.filter((s) => s.source === "pi-lens-auto"),
				"github-release": statuses.filter((s) => s.source === "github-release"),
				"npx-fallback": statuses.filter((s) => s.source === "npx-fallback"),
				"not-installed": statuses.filter((s) => s.source === "not-installed"),
			};

			const lines: string[] = [
				"🔧 PI-LENS TOOLS STATUS",
				"",
				`Installed: ${statuses.filter((s) => s.installed).length}/${statuses.length}`,
			];

			// Global PATH tools
			if (bySource["global-path"].length > 0) {
				lines.push("", `📍 Global PATH (${bySource["global-path"].length}):`);
				for (const tool of bySource["global-path"]) {
					const version = tool.version ? ` (${tool.version})` : "";
					lines.push(`  ✓ ${tool.name}${version}`);
				}
			}

			// npm global tools
			if (bySource["npm-global"].length > 0) {
				lines.push("", `📦 npm global (${bySource["npm-global"].length}):`);
				for (const tool of bySource["npm-global"]) {
					lines.push(`  ✓ ${tool.name}`);
				}
			}

			// pip user tools
			if (bySource["pip-user"].length > 0) {
				lines.push("", `🐍 pip user (${bySource["pip-user"].length}):`);
				for (const tool of bySource["pip-user"]) {
					lines.push(`  ✓ ${tool.name}`);
				}
			}

			// GitHub releases
			if (bySource["github-release"].length > 0) {
				lines.push(
					"",
					`⬇️ GitHub releases (${bySource["github-release"].length}):`,
				);
				for (const tool of bySource["github-release"]) {
					lines.push(`  ✓ ${tool.name}`);
				}
			}

			// pi-lens auto-installed
			if (bySource["pi-lens-auto"].length > 0) {
				lines.push(
					"",
					`🤖 Auto-installed (${bySource["pi-lens-auto"].length}):`,
				);
				for (const tool of bySource["pi-lens-auto"]) {
					lines.push(`  ✓ ${tool.name}`);
				}
			}

			// npx fallback
			if (bySource["npx-fallback"].length > 0) {
				lines.push(
					"",
					`📦 npx fallback (${bySource["npx-fallback"].length} - on-demand install):`,
				);
				for (const tool of bySource["npx-fallback"]) {
					lines.push(`  ⬜ ${tool.name}`);
				}
			}

			// Not installed (should be empty for npm tools, they'll use npx)
			const trulyMissing = bySource["not-installed"].filter(
				(s) => s.strategy !== "npm",
			);
			if (trulyMissing.length > 0) {
				lines.push("", `❌ Missing (${trulyMissing.length}):`);
				for (const tool of trulyMissing) {
					// The same-session install-failure reason, when the attempt
					// recorded one, bounded for the TUI line (#5827).
					const reason = tool.reason
						? ` — ${
								tool.reason.length > 200
									? `${tool.reason.slice(0, 197)}…`
									: tool.reason
							}`
						: "";
					lines.push(`  ✗ ${tool.name} (${tool.strategy})${reason}`);
				}
				lines.push(
					"",
					"Note: GitHub-release tools auto-install when you open files of those languages",
				);
			}

			notifyUi(ctx, lines.join("\n"), "info");
		},
	});

	pi.registerCommand("lens-allow-edit", {
		description:
			"Allow one edit to a file without a prior read. Usage: /lens-allow-edit <path>",
		handler: async (args, ctx) => {
			const [rawTarget] = normalizeCommandArgs(args);
			// Shape 74: the exemption is keyed like the edit's own tool call, so the
			// path resolves through the same host seam (`~`, `@`, `file://`).
			const target = resolveToolCallFilePath(
				rawTarget,
				ctx.cwd,
				runtime.projectRoot,
			);
			if (!target) {
				notifyUi(ctx, "Usage: /lens-allow-edit <path>", "warning");
				return;
			}
			const targetPath = target.path;
			runtime.readGuardFor(getStableSessionId(ctx)).addExemption(targetPath);
			notifyUi(
				ctx,
				`Read guard override armed for next edit: ${targetPath}`,
				"info",
			);
		},
	});

	// --- Tools (extracted to tools/) ---
	// Guard each registration: if another extension (e.g. @narumitw/pi-lsp) already
	// owns the same tool name, registerTool throws and would abort extension load.
	// Catch the collision silently so both extensions can coexist.
	//
	// Always-active tools (5): stay on for every turn — cheap, broadly useful,
	// or (in the loader's case) required to bootstrap dynamic activation below.
	const alwaysActiveTools = [
		createLensDiagnosticsTool(
			cacheManager,
			() => runtime.projectRoot,
			undefined,
			// Flush pending per-edit dispatches before reporting so fixes made
			// earlier this turn are reflected (not the stale pre-fix state) (#190).
			() => flushDebouncedToolResults(),
			// #571: reconcile mode=full's fresh, confirmed results into the footer
			// (widget-state's allDiagnostics) using the SAME write-ordering token
			// source pipeline.ts's per-edit recordDiagnostics calls draw from, so
			// a scan-originated write can't clobber a concurrent newer per-edit
			// write (or vice versa). #3540: ordered turn first, as the pipeline's.
			() => runtime.nextWriteOrderToken(),
			captureLspStatusRepaint,
			() => runtime,
			() => Boolean(getLensFlag("lens-guard")),
			// #4323: `--no-opengrep` / `opengrep.enabled=false` keep the explicit
			// `source=lsp` probe from starting Opengrep, as they do for dispatch.
			// #6418: a project switch resolves per target file, so forward it.
			(name, filePath) => getLensFlag(name, filePath),
		),
		createSymbolSearchTool(() => runtime.projectRoot),
		createEffectiveConfigTool(() => runtime.projectRoot, noToolFlag),
		createProjectReportTool(() => runtime.projectRoot),
		createModuleReportTool(() => runtime.projectRoot),
		createReadSymbolTool(
			() => runtime.projectRoot,
			// Read-substitute tie-in (#245): a returned symbol body is a genuine read
			// of that range, so record it as read-guard coverage for the symbol.
			(filePath, symbol, toolCallId, ctx) =>
				runtime
					.readGuardFor(getStableSessionId(ctx))
					.recordSymbolRead(
						filePath,
						symbol,
						runtime.turnIndex,
						runtime.peekWriteIndex(),
						sanitizeCorrelationId(toolCallId),
					),
		),
		createReadEnclosingTool(
			() => runtime.projectRoot,
			(filePath, symbol, toolCallId, ctx) =>
				runtime
					.readGuardFor(getStableSessionId(ctx))
					.recordSymbolRead(
						filePath,
						symbol,
						runtime.turnIndex,
						runtime.peekWriteIndex(),
						sanitizeCorrelationId(toolCallId),
					),
		),
	];

	const deferredToolSupport = (ctx: unknown): boolean => {
		try {
			return supportsDeferredTools(
				(ctx as { model?: Parameters<typeof supportsDeferredTools>[0] })?.model,
			);
		} catch {
			return false;
		}
	};
	// Situational tools (6): registered but, on hosts that support pi's dynamic
	// tooling (`pi.getActiveTools`/`pi.setActiveTools`), left inactive at load —
	// deactivated in the block below right after registration. The model
	// activates the ones it needs via `pi_lens_activate_tools`. On hosts without
	// that API this whole tier is simply left statically active, matching
	// pi-lens's behavior before this feature existed.
	const lazyTools = [
		createAstGrepSearchTool(astGrepClient),
		createAstGrepReplaceTool(astGrepClient, () =>
			runtime.captureSessionGeneration(),
		),
		createAstGrepOutlineTool(astGrepClient),
		createLspNavigationTool(
			(name, cwd, filePath) => getLensFlag(name, filePath ?? cwd),
			{
				runtime,
				cacheManager,
				readGuard: runtime.readGuard,
				readGuardFor: (sessionId) => runtime.readGuardFor(sessionId),
				dbg,
			},
		),
		createLensDiagnosticMarkTool(
			() => runtime.projectRoot,
			() => ({
				model: runtime.telemetryModelId,
				provider: runtime.telemetryProviderId,
			}),
			() => runtime.captureSessionGeneration(),
		),
	];
	const LAZY_TOOL_CATALOG: ActivatableToolInfo[] = TOOL_REGISTRY.filter(
		(
			entry,
		): entry is Extract<
			(typeof TOOL_REGISTRY)[number],
			{ situational: true }
		> => "situational" in entry && entry.situational === true,
	).map(({ name, summary }) => ({ name, summary }));
	const enabledLazyTools = new Set(
		LAZY_TOOL_CATALOG.filter((tool) =>
			isToolEnabled(tool.name, runtime.projectRoot),
		).map((tool) => tool.name),
	);
	const filteredLazyTools = lazyTools.filter((tool) =>
		enabledLazyTools.has((tool as { name: string }).name),
	);
	const filteredLazyCatalog = LAZY_TOOL_CATALOG.filter((tool) =>
		enabledLazyTools.has(tool.name),
	);
	// #1453/#2889: activation memory is module-owned and keyed by pi's session
	// file, so it survives this factory re-run while staying conversation-local.
	const getSessionFile = (ctx: unknown): string | undefined => {
		try {
			return (
				ctx as {
					sessionManager?: { getSessionFile?: () => string | undefined };
				}
			)?.sessionManager?.getSessionFile?.();
		} catch {
			return undefined;
		}
	};
	// #3819: a file-less hand-off slot's ticket is bound to pi's session
	// manager. A stale ctx throws on the read. The domain type is the one
	// `clients/session-scope.ts` owns: only an object can key the slot's
	// WeakMap, and every consumer narrows with the same `asManager`.
	const getSessionManager = (ctx: unknown): object | undefined => {
		try {
			return asManager((ctx as { sessionManager?: unknown }).sessionManager);
		} catch {
			return undefined;
		}
	};
	const activateToolsTool = createActivateToolsTool(pi, filteredLazyCatalog, {
		isEnabled: isToolEnabledFor,
		onActivated: (names, ctx) => {
			observeSituationalToolActivation(names);
			// #3612: the calling session's scope owns its activations (#4723 r4).
			rememberLazyTools(scopeOfSession(getStableSessionId(ctx)), names);
		},
		onRejected: (name) => {
			if (LENS_TOOL_NAMES.includes(name as (typeof LENS_TOOL_NAMES)[number])) {
				recordDegradationOnce({
					kind: "tool-disabled",
					subject: name,
					reason: `disabled by tools.${name}.enabled or --no-tool`,
				});
			}
		},
		deferredToolSupport,
		onMutation: recordToolSetMutation,
	});

	// #1327: opt-in compact one-line tool rendering. The flag-off path registers
	// the ORIGINAL tool definitions untouched — byte-identical to pre-#1327
	// behavior (no renderCall/renderResult added or altered). pi applies the
	// flag's command-line value after this factory ran (#4913), so the factory
	// registers the originals and `session_start` registers the wrapped copies
	// of `loadedLensTools` over them when the flag is on. Only tools that
	// already define `renderResult` (every substantive pi-lens tool — see
	// tools/render-compact.ts) are wrapped; the rest pass through
	// wrapToolsForCompactLine unchanged.
	const loadedLensTools: Array<Record<string, unknown>> = [];
	const toolsToRegister = [
		...alwaysActiveTools,
		activateToolsTool,
		...filteredLazyTools,
	].filter(
		(tool) =>
			tool.name === "pi_lens_activate_tools" ||
			isToolEnabled(tool.name, runtime.projectRoot),
	);
	for (const tool of toolsToRegister) {
		try {
			const normalized = normalizeToolDefinition(tool) as Record<
				string,
				unknown
			>;
			const execute = normalized.execute;
			if (typeof execute === "function") {
				const recordDelivery = (
					delivery: {
						deliveredBytes: number;
						truncated: boolean;
					},
					args: unknown[],
				) => {
					if (!lensEnabled) return;
					try {
						const ctx = args[4];
						const sessionId = getStableSessionId(ctx);
						recordToolResultDelivery({
							sessionId,
							sessionRole: classifyOwnedSessionEmission(ctx, sessionId),
							bytes: delivery.deliveredBytes,
							truncated: delivery.truncated,
						});
					} catch {
						// Observability must never break tool delivery.
					}
				};
				// #5097: pi hands each call its abort signal (positional and
				// `ctx.signal`), but the spawns and LSP requests a tool reaches read
				// the ambient default. One scope per call puts the signal there, so
				// Esc kills the call's children.
				const scoped = (args: unknown[]): unknown => {
					const signal = combineAbortSignals(
						args[2] as AbortSignal | undefined,
						(args[4] as { signal?: AbortSignal } | undefined)?.signal,
					);
					return signal
						? spawnAbortScope.run(signal, () => execute(...args))
						: execute(...args);
				};
				normalized.execute = (...args: unknown[]) =>
					Promise.resolve(scoped(args)).then(
						(result) => {
							const delivery = finalizeToolResultWithDelivery(
								result as Parameters<typeof finalizeToolResultWithDelivery>[0],
							);
							// #2800 item 7: the per-turn cache_usage row sums each delivered
							// tool result's bytes. The SDK hands the live ExtensionContext as
							// the fifth execute argument, so attribution mirrors the
							// message_end handler: stable session id plus this activation's
							// owned role.
							recordDelivery(delivery, args);
							return delivery.result;
						},
						(err) => {
							const text = err instanceof Error ? err.message : String(err);
							const delivery = finalizeToolResultWithDelivery({
								...renderToolText(text),
								isError: true,
							});
							recordDelivery(delivery, args);
							return delivery.result;
						},
					);
			}
			pi.registerTool(normalized as any);
			loadedLensTools.push(normalized);
		} catch {
			// another extension already registered a tool with this name
		}
	}

	// Dynamic tooling (#pi 0.80.x+): deactivate the 5 situational tools so they
	// start inactive and the model must call `pi_lens_activate_tools` to bring
	// them in (next-turn visibility, per the docs' loader pattern). This used
	// to run synchronously right here, immediately after registration — but
	// that point is still inside the extension's own load/activation function,
	// before the runtime considers itself initialized, so `setActiveTools`
	// structurally cannot succeed yet on ANY host (#643: it threw "Extension
	// runtime not initialized. Action methods cannot be called during
	// extension loading" on effectively every session_start, regardless of
	// host version — the 5 lazy tools were never actually deactivated). Moved
	// into the `pi.on("session_start", ...)` handler below, which fires after
	// the extension has finished loading — see the deactivation block there.

	// REMOVED: ~450 lines of inline tool definitions moved to tools/
	// See tools/ast-grep-search.ts, tools/ast-grep-replace.ts, tools/lsp-navigation.ts

	// Runtime state is managed by RuntimeCoordinator.

	// Project rules scan result and per-turn state live in RuntimeCoordinator.

	// --- Skills ---
	// The four shipped skills are declared by the `pi.skills` manifest
	// (`./skills`), which pi loads for every package install and filters with
	// the settings package filters (`packages[].skills`: `[]`, `!pattern`,
	// `-path`) — those filters narrow manifest resources only.
	//
	// This handler used to contribute `skillPaths: [<packageRoot>/skills]`. pi
	// merges extension-contributed paths raw (`ResourceLoader.extendResources`
	// -> `loadSkills`, which loads a directory wholesale), bypassing the
	// `enabled` flag the package filter sets, so it re-added every skill the
	// user excluded (#1416, observed on 4.3.0 against pi 0.99.2 and 1.0.0).
	// It contributes nothing now; a direct `extensions`/`-e` load never reads
	// the manifest and so delivers no skills, but that is not a documented
	// install (`pi install npm:` / `git:` / `./path`, README "Install").
	//
	// The call is kept for #2626: `resolveSkillPaths` records ONE bounded
	// `skills-dir-missing` degradation and one `skills_resolved` latency row
	// when pi's own discovery rule would load nothing there, so a missing
	// manifest skills dir stays visible. Its path result is deliberately not
	// contributed (#1416).
	pi.on("resources_discover", async (_event, _ctx) => {
		void resolveSkillPaths(import.meta.url);
	});

	// --- Events ---

	// Dynamic tooling (#pi 0.80.x+): put this session's active tool set back to
	// the posture its conversation had: the always-active baseline plus exactly
	// the lazy tools (LAZY_TOOL_CATALOG) the model activated via
	// pi_lens_activate_tools. session_start is the correct lifecycle point for
	// this call (#643; see the comment left at the old call site above, right
	// after tool registration, for why it can never succeed there).
	//
	// #1453: this RESTORES, it does not merely shrink. Every session_start
	// reason arrives with all registered pi-lens tools active, because the
	// host builds a fresh AgentSession with `includeAllExtensionTools: true` on
	// fork/reload/resume just as it does on startup, and never persists an
	// active-tool set per session. Rebuilding the same set keeps the prompt
	// prefix identical. The remembered set is this activation's scope's
	// `lazy-tool-memory` store, which the hand-off restored (#3604).
	//
	// #3653: every start runs it, a concurrent secondary's included. pi binds
	// `pi.setActiveTools` to this activation's own session, so the plan never
	// touches another session's set; #473 only keeps a secondary out of
	// handleSessionStart.
	//
	// Under `--no-lazy-tools` the plan is the eager one, which keeps every
	// enabled tool active (a no-op on a host start).
	//
	// #4687 item 7: whether the lazy tools start inactive follows `tools.lazy`
	// (`lazyToolsApply`): lazy on every model by default; under `"auto"`, a
	// model that folds system messages into one head gets every tool from the
	// start, because each later tool-set change would rewrite the whole cached
	// prefix. The plan runs at session_start and
	// on a model switch only, so the set never flips within one model. An
	// eager plan is the lazy one with every enabled lazy tool remembered: it
	// re-activates what a lazy model left inactive and changes nothing on a
	// host start, where every registered tool is already active.
	const applyToolSetPlan = (
		ctx: unknown,
		reason: string | undefined,
		trigger: "session_start" | "model_select" = "session_start",
		modelSource: unknown = ctx,
	): void => {
		if (codemodeExposure?.applied) return;
		try {
			const model = (
				modelSource as
					| { model?: Parameters<typeof lazyToolsApply>[1] }
					| undefined
			)?.model;
			const mode = resolveLazyToolsMode(
				getLensFlag("no-lazy-tools") === true,
				readLazyToolsSetting(globalConfig),
			);
			const lazy = lazyToolsApply(mode, model);
			recordToolSetDecision({
				trigger,
				mode,
				lazy,
				supportsMidConvoSystemMessages: supportsMidConvoSystemMessages(model),
			});
			const lazyNames = new Set(enabledLazyTools);
			const plan = planToolSet(
				pi.getActiveTools(),
				lazyNames,
				lazy ? getRememberedLazyTools(scope) : lazyNames,
				// #4913: `--no-tool <name>` arrives after registration, so the
				// tools it names are registered and dropped here.
				new Set(disabledToolNames(cwdOf(ctx))),
			);
			if (!plan.changed) return;
			pi.setActiveTools(plan.desired);
			// #4913: a policy removal (config or `--no-tool`) has its own row; the
			// lazy posture's row counts only what the posture itself added or removed.
			const lazyRemoved = plan.removedCount - plan.policyDisabledCount;
			if (plan.policyDisabledCount > 0)
				recordToolSetMutation({
					addedCount: 0,
					removedCount: plan.policyDisabledCount,
					reason: "policy_disabled_tool",
					deferralApplies: supportsDeferredTools(model),
				});
			if (plan.addedCount > 0 || lazyRemoved > 0)
				recordToolSetMutation({
					addedCount: plan.addedCount,
					removedCount: lazyRemoved,
					reason:
						trigger === "model_select"
							? "model_switch"
							: isFreshSessionStart(reason)
								? "fresh_session_lazy_deactivation"
								: "session_rebuild_restore",
					deferralApplies: supportsDeferredTools(model),
				});
		} catch (toolSetErr) {
			dbg(`dynamic tool set restore failed: ${toolSetErr}`);
		}
	};

	// #6443: `tools.exposure: "codemode"`. Decided at every session_start;
	// `undefined` means the setting is off. While it is applied the lazy plan
	// below never runs: every enabled tool is script-callable and undeclared.
	let codemodeExposure: CodemodeExposureResult | undefined;
	const decideCodemodeExposure = (cwd: string | undefined): void => {
		codemodeExposure = undefined;
		if (readToolExposureSetting(globalConfig) !== "codemode") return;
		codemodeExposure = applyCodemodeExposure(
			pi,
			getLensFlag("lens-compact-tool-line") === true
				? wrapToolsForCompactLine(loadedLensTools as any)
				: loadedLensTools,
			(name) => name === "pi_lens_activate_tools" || !isToolEnabled(name, cwd),
		);
	};
	// Recorded after `handleSessionStart` reset the ledger, or the row is lost.
	const recordCodemodeExposure = (ctx: unknown): void => {
		if (!codemodeExposure) return;
		if (!codemodeExposure.applied) {
			recordDegradationOnce({
				kind: "codemode-exposure-unavailable",
				subject: codemodeExposure.failed,
				reason: `tools stay declared: ${codemodeExposure.condition}`,
			});
			return;
		}
		recordToolSetMutation({
			addedCount: 0,
			removedCount: codemodeExposure.removedCount,
			reason: "codemode_exposure",
			deferralApplies: deferredToolSupport(ctx),
		});
	};

	// #1929: wrapped like the other reachable handlers. The ctx delivered here
	// is USUALLY the announced session's own, built moments earlier, so the
	// probe answers `true` and nothing changes. It is not always: a session
	// replacement can land while this event sits in the queue, and then every
	// ctx read below throws. Before the wrapper that arrived as
	// `session_start crashed: …`, indistinguishable from a real handler bug,
	// and it counted nothing. Now it is one bounded `extension-ctx-stale`
	// record subject-keyed to `session_start`.
	//
	// Skipping the whole handler is the right stale-path answer, not a loss:
	// `rememberOwnEventCtx` would otherwise store the DEAD ctx as pi-lens's
	// own, and the warms plus per-session resets above all re-run when the
	// replacement session fires its own live `session_start`.
	pi.on(
		"session_start",
		wrapSessionEventHandler(
			"session_start",
			async (event, ctx) => {
				const sessionStartEvent = event as {
					reason?: string;
					previousSessionFile?: string;
				};
				// pi's RPC double may deliver the same event object to a replacement
				// extension factory. Genuine starts are newly allocated objects, even
				// when their fields match an earlier start (#2891).
				const isNewSessionStartEvent = reserveSessionStart(
					sessionStartEvent as Record<string, unknown>,
				);
				const sessionStartReason = sessionStartEvent.reason;
				const sessionIdentityParts = (() => {
					try {
						const sessionManager = (
							ctx as {
								sessionManager?: {
									getSessionId?: () => string | undefined;
									getSessionFile?: () => string | undefined;
								};
							}
						)?.sessionManager;
						// #3506: the host's own instance, to tell its SDK copy apart.
						noteHostSessionManager(sessionManager);
						return {
							sessionId: sessionManager?.getSessionId?.(),
							sessionFile: getSessionFile(ctx),
						};
					} catch {
						return { sessionId: undefined, sessionFile: undefined };
					}
				})();
				if (!isNewSessionStartEvent) {
					const duplicateSubject =
						sessionIdentityParts.sessionId ??
						sessionIdentityParts.sessionFile ??
						"session_start";
					emitBounded(
						"session_start_duplicate_suppressed",
						duplicateSubject,
						{
							durationMs: 0,
							metadata: {
								reason: "duplicate start suppressed",
								eventIdentity: "same-event-object",
							},
						},
						{
							ledgerKind: "session-start-duplicate",
							risingEdgePer: "identity",
							reason: "duplicate start suppressed",
						},
					);
					return;
				}
				const sessionStartMonotonicAt = performance.now();
				// #4913: the first point at which pi has applied the command-line
				// flag values, and BEFORE any warm-up below, so a session started
				// with `--no-lens` warms nothing. Once per activation (the duplicate
				// start above returned), so a `/lens-toggle` or `/lens-context-toggle`
				// after this line keeps winning for the rest of the session. The
				// warm-ups load lazily on first use, so a toggle back on loses
				// nothing but the head start.
				lensEnabled = !getLensFlag("no-lens");
				contextInjectionEnabled = !getLensFlag("no-lens-context");
				findingsShown = globalConfig?.contextInjection?.show === true;
				if (lensEnabled) {
					warmDispatchAtSessionStart();
					void warmLspService()
						.then(() =>
							logExtension({
								subsystem: "lsp",
								level: "debug",
								message: "LSP warm resolved",
							}),
						)
						.catch((err) =>
							logExtension({
								subsystem: "lsp",
								level: "warn",
								message: `LSP warm failed: ${err}`,
							}),
						);
					void warmFormatters().catch((err) =>
						logExtension({
							subsystem: "format",
							level: "warn",
							message: `formatter warm failed: ${err}`,
						}),
					);
				}
				rememberOwnEventCtx(ctx);
				refreshCtxDerivedPlumbing();
				const sessionStartFiredAt = Date.now();
				try {
					dbg("session_start fired");
					const startCwd = cwdOf(ctx);
					// The wrapped tool definitions register here for the same reason
					// (see `loadedLensTools`).
					if (getLensFlag("lens-compact-tool-line") === true) {
						for (const tool of wrapToolsForCompactLine(loadedLensTools as any))
							pi.registerTool(tool as any);
					}
					// #1775: one bounded build-identity line per session start —
					// commit/entryMtime/version — so dogfood forensics ("does this
					// session include PR #N?") reads it off the log instead of
					// re-deriving it by hand in the serving checkout each time.
					// getBuildIdentity is a pure fs read (no spawn) and returns
					// undefined inside the test runner, so nothing is computed when
					// this line would be a no-op anyway.
					const buildIdentity = getBuildIdentity(import.meta.url);
					if (buildIdentity) dbg(formatBuildIdentity(buildIdentity));
					const sessionReason = sessionStartReason;
					// After the compact copies, which it re-registers over.
					decideCodemodeExposure(startCwd);
					const disabledTools = disabledToolNames(startCwd);
					if (disabledTools.length > 0) {
						dbg(
							`session_start: disabled tools = ${formatDisabledToolNames(disabledTools)}`,
						);
					}

					// #190: pi's session lifecycle. `reason` distinguishes new/resume/fork/
					// reload/startup; the STABLE session id comes from the session manager
					// (the event carries none), and is what lets a resumed session rehydrate.
					const stableSessionId = (() => {
						try {
							return (
								ctx as { sessionManager?: { getSessionId?: () => string } }
							)?.sessionManager?.getSessionId?.();
						} catch {
							return undefined;
						}
					})();

					// #473: distinguish a concurrently-live in-process subagent bind
					// (tintinweb/pi-subagents-style) from a real sequential session
					// replacement BEFORE touching any process-shared singleton. A
					// concurrent secondary must not run handleSessionStart (which resets
					// the shared LSP fleet + runtime generation out from under the still
					// -live parent) or updateRuntimeIdentityFromCtx (which would
					// overwrite the parent's telemetry identity).
					// #2129: the third argument is this start's PROJECT ROOT. Without
					// it, a subagent temp worktree arriving with an already-disposed
					// prior ctx classified `sequential-replacement`, stole the primary
					// registration, and re-ran the whole session_start battery against
					// unchanged content. Root identity is now a classification input.
					// Read defensively, and do NOT fall back to `process.cwd()`.
					// `ctx.cwd` is an `assertActive()`-wrapped accessor, so a ctx the
					// SDK already invalidated throws on the plain read. A
					// `process.cwd()` fallback would also be worse than no value: it is
					// identical for every root in the process, so a temp worktree would
					// compare equal to the primary and the decline could never fire.
					// An unreadable cwd yields `undefined` — "root unknown" — which
					// changes no verdict.
					const sessionStartCwd = (() => {
						try {
							return (ctx as { cwd?: string })?.cwd;
						} catch {
							return undefined;
						}
					})();
					const sessionStartDecision = decideSessionStart(
						ctx,
						stableSessionId,
						sessionStartCwd,
						// #3662: a `startup` start in a replacement gap is not the
						// successor, so it must not take the primary slot.
						sessionStartReason,
						// #3855: nor is any start whose reason and key differ from
						// the successor the primary's shutdown named.
						startKey(getSessionFile(ctx), getSessionManager(ctx)),
					);
					ownedSessionRole = sessionStartDecision.runFullSessionStart
						? "primary"
						: "concurrent-secondary";
					// #1334 S5: adopt the HOST's project-trust decision before anything
					// below can auto-install a tool or spawn an LSP server. pi-lens is a
					// CONSUMER of trust (`ctx.isProjectTrusted()`), never a handler of the
					// `project_trust` event — answering that question on the user's behalf
					// is the host's/user's job. Re-read here and on every turn_start because
					// fork/reload/resume can change cwd and trust can change mid-session.
					// Only the primary's answer is the process's, so the role comes first.
					const trustState = adoptProjectTrustFromPorts(
						hostPorts,
						sessionStartDecision.runFullSessionStart,
					);
					if (trustState !== "unknown") {
						dbg(`session_start: project trust = ${trustState}`);
					}
					if (trustState === "untrusted") {
						dbg(
							"session_start: untrusted project — tool auto-install and LSP spawns are disabled for this session",
						);
					}
					// #6098: told once per session start, to the user here and to the
					// model through the session-start guidance. `unknown` (an MCP host or
					// before any decision is adopted) stays silent: nothing says the
					// project is untrusted.
					const projectTrustNotice =
						trustState === "untrusted" ? UNTRUSTED_PROJECT_NOTICE : undefined;
					if (projectTrustNotice !== undefined)
						notifyUi(ctx, projectTrustNotice, "warning");

					// #4554: every start of this activation is one live member, declined
					// or not; the full start is also what makes the shared teardown this
					// activation's to run.
					if (sessionStartDecision.runFullSessionStart) {
						admittedPrimary = true;
						// Full admission supersedes the previous primary, even when
						// its stale host never delivered session_shutdown (#4554 r5).
						for (let i = liveSessionMembers.length - 1; i >= 0; i--) {
							if (liveSessionMembers[i]!.role === "primary")
								liveSessionMembers.splice(i, 1);
						}
					}
					const startingMember = enterLiveSession(
						stableSessionId,
						ownedSessionRole,
						ctx,
					);
					if (!sessionStartDecision.runFullSessionStart) {
						dbg(
							`session_start: ${sessionStartDecision.classification} detected (count=${sessionStartDecision.secondaryCount}, sameRoot=${sessionStartDecision.sameRoot}) — skipping handleSessionStart`,
						);
						// #6192: on a module instance no start has bound (pi
						// re-evaluated the extension for this load), this session is
						// the root's only claimant; a bound root stays (#473).
						const boundRoot =
							typeof sessionStartCwd === "string" &&
							runtime.bindProjectRootIfUnbound(sessionStartCwd);
						logConcurrentSessionBind({
							boundRoot,
							secondaryCount: sessionStartDecision.secondaryCount,
							sessionReason,
							sameCwd: (ctx as { cwd?: string })?.cwd === process.cwd(),
							// #2129: `sameCwd` above compares against `process.cwd()`,
							// which answers a different question and read `true` for every
							// pre-fix bind. These three fields record the input the
							// classification actually consulted — the registered PRIMARY's
							// root — so a log reader can tell a root-declined start from a
							// live-sibling one.
							classification: sessionStartDecision.classification,
							sameRoot: sessionStartDecision.sameRoot,
							primaryRoot: sessionStartDecision.primaryRoot,
						});
						// #2130 review F2: a declined start returns BEFORE
						// `registerInstance` (which lives in the full-start body below),
						// so without this the secondary's root would be absent from
						// `instances.json` entirely — the shared-checkout guard and warm
						// attach would know LESS about it than they did before #2130, and
						// `deregisterInstanceRoot` at its shutdown would have nothing to
						// remove. Only the ROOT is added: none of `registerInstance`'s
						// other side effects (RSS resample, startedAt reseed, subagent
						// identity capture) belong to a session that is being declined.
						// Gated on `sameRoot === false` — positive evidence of a
						// different root — because a secondary in the primary's own
						// directory adds nothing to the set.
						if (
							sessionStartDecision.sameRoot === false &&
							typeof sessionStartCwd === "string"
						) {
							ownedSecondaryRoot = sessionStartCwd;
							void registerInstanceRoot(
								sessionStartCwd,
								secondaryRootHolder,
							).catch(() => {
								// best-effort observability — never fail session_start
							});
						}
						// #3819 r2: a demoted real successor (a row-17 start holds the
						// primary registration) discards the slot left for it, so the
						// session cannot take it stale once it classifies primary again.
						const discardedSlot = discardHandoff({
							reason: sessionReason,
							sessionFile: getSessionFile(ctx),
							sessionManager: getSessionManager(ctx),
						});
						// #3611: a secondary's own scope. The coordinator, and so the
						// primary's generation, stays untouched (#473).
						scope = beginScope({ role: "secondary" });
						startingMember.scope = scope;
						// #4965: a caller holding only this session's id reaches its scope.
						bindSessionId(
							scope,
							sessionLookupKey(stableSessionId, ownedSessionRole),
						);
						logScopeTransition(scope, {
							transition: "start",
							reason: sessionReason,
							sessionId: stableSessionId,
							cwd: sessionStartCwd ?? runtime.projectRoot,
						});
						// #3873 O4: a start the replacement gap declined because it is
						// not the successor the shutdown named (#3855) is a demotion; a
						// plain concurrent subagent is not, and writes only its `start`.
						if (sessionStartDecision.basis === "successor-pending")
							logScopeTransition(scope, {
								transition: "demote",
								reason: sessionReason,
								sessionId: stableSessionId,
								cwd: sessionStartCwd ?? runtime.projectRoot,
								detail: {
									classification: sessionStartDecision.classification,
									basis: sessionStartDecision.basis,
									gapMs: sessionStartDecision.gapMs,
									lineageMatch: sessionStartDecision.lineageMatch,
									discardedSlot,
								},
							});
						deliverHostFloorNotice(ctx);
						return;
					}

					// #3881: set before this path's first await; the finally clears it.
					const inFlight = { reason: sessionReason, shutDown: false };
					startInFlight = inFlight;
					// #2319: this process-singleton tally belongs to the primary
					// session that owns the session-end rollup. A concurrent secondary
					// must not erase a live primary's count before this decision.
					resetVerifiedPathAttributionGuessCount();

					// #1723 review F4: the in-flight-phase live-bracket map/closed-ring
					// (clients/latency-logger.ts) is process-shared state, exactly like
					// the LSP fleet / runtime generation the #473 gate above already
					// protects — so this reset belongs BEHIND that gate, not before it.
					// A concurrent secondary's session_start must not wipe brackets a
					// still-live PARENT activation genuinely has open; only a confirmed
					// full session start (this line has already returned otherwise) may
					// assume no sibling activation still owns live brackets in this
					// process. See `resetCurrentPhaseForSession`'s doc comment for the
					// accepted cost on the other side (a torn-down secondary's own
					// bracket goes stale until the next full session start).
					resetCurrentPhaseForSession();
					// #2526 review round 2, F1: the once-per-session phase claims
					// (`config_resolved`) and the session record identity they are
					// stamped with are re-armed HERE, not inside handleSessionStart.
					// `ensureLSPConfigInitialized` below resolves this session's
					// config BEFORE the handler runs, so a re-arm inside the handler
					// fires between the session's own two resolutions and the
					// deferred `loadLSPConfig` writes a SECOND row for one session.
					// Same #473 gate and the same reason as the line above: the claim
					// set is process-shared, and a concurrent secondary — which never
					// reaches handleSessionStart and so never publishes an expectation
					// line of its own — must not re-arm a live primary's claims.
					resetOncePerSessionPhases();
					// #5935: an admitted full session_start (including sequential-replacement
					// for the same session id without an intervening session_shutdown) clears
					// the incoming session's retained entries and warning latch together,
					// leaving live siblings and duplicate deliveries untouched.
					injectionLedger.clearSession(stableSessionId);
					// #2858: pi owns one observation set per session file. A replacement
					// shutdown emits the ending file's row before the next set opens.
					// Open this before the handler below can hang (#2859), so the
					// session-end row does not depend on handleSessionStart returning.
					startSituationalToolTelemetrySession("pi");
					// #2249: same gate — a declined bind's own session_start must never
					// reach here (it returned above), so this only fires for a genuine
					// new primary. A crash or forced kill can skip session_shutdown's
					// own emit+reset below, so the rollup also re-arms here rather than
					// trusting shutdown alone (AGENTS.md catalog shape 17).
					// #2312 review F1: on the sequential-replacement path (prior primary
					// never reached session_shutdown), the reset below would otherwise
					// silently discard an unemitted tally. Emit first — a no-op when
					// nothing was declined — so the crash/kill case still produces its
					// one summary row instead of losing it.
					emitConcurrentSessionBindRollupAtSessionEnd(runtime.projectRoot);
					resetConcurrentSessionBindRollupCounts();

					// #449 slice 1 / #472: register this process in the cross-process
					// instance registry and fire-and-forget an orphan-LSP sweep. Below the
					// #473 guard deliberately: a concurrent secondary neither re-registers
					// (the pid's entry already exists) nor re-sweeps (a fan-out would run
					// up to maxConcurrent redundant sweeps). Neither call is awaited —
					// registry I/O and the reaper must never delay session start; both are
					// internally best-effort (never throw).
					await configureWarmAttach(ctx.cwd ?? process.cwd());
					void registerInstance(ctx.cwd ?? process.cwd()).catch(() => {
						// best-effort observability — never fail session_start over this
					});
					// #1123 item 2: log a sessionstart.log marker for any registry entry
					// whose owning pid is confirmed dead — this instance vanished without
					// reaching deregisterInstance()'s clean-shutdown removal. MUST read the
					// registry and log BEFORE sweepOrphans (below) prunes exactly these same
					// dead-pid entries out from under it, or the vanished set would already
					// be empty by the time this runs — hence the explicit read here rather
					// than letting sweepOrphans's own internal read race it.
					void readInstanceRegistry()
						.then((registry) => logVanishedInstances(registry))
						.catch(() => {
							// best-effort observability — never fail session_start over this
						})
						.finally(() => {
							void sweepOrphans();
						});
					// #658: registry-INDEPENDENT backstop sweep, running alongside the
					// registry-driven one above. `sweepOrphans` can only ever see pids
					// still listed in some instance's `lspChildren[]`; once that trace is
					// lost (stale-heartbeat entry removal, or a silently-failed
					// `killPidTree`), the child becomes permanently invisible to it. This
					// backstop instead scans the OS process table directly for known
					// pi-lens-managed binary names and only acts on ones that are BOTH
					// untracked by the current registry snapshot AND have a
					// confirmed-dead parent — never on name alone. Fire-and-forget, same
					// non-blocking/never-throws contract as `sweepOrphans`.
					//
					// #1857: SCHEDULED, not called. The sweep's OS-process enumeration was
					// measured at 9344ms on the session_start critical path, exactly
					// overlapping and starving `warmup_language_profile`. It now fires on
					// an unref'd timer well after warmup, under a machine-wide cooldown.
					scheduleUntrackedOrphanSweep(undefined, {
						getServers: () =>
							import("./clients/lsp/server.js").then(
								({ LSP_SERVERS }) => LSP_SERVERS,
							),
					});
					// #449 slice 2 (prototype): machine-wide LSP budget check. Reads the
					// same registry, decides locally whether THIS session should skip
					// spawning auxiliary LSP servers, and caches the decision for
					// clients/dispatch/auxiliary-lsp.ts to read on later dispatch calls.
					// Never awaited — a registry read must not delay session start, and
					// dispatch doesn't happen until later in the turn anyway, so the cache
					// is populated well before it's first read in practice.
					void checkCrossProcessLspBudget();
					// #492: child-at-session_start cross-process nudge consumer. Reads
					// `recent-touches.json` (clients/recent-touches.ts) for entries from
					// OTHER pi-lens instances (pid-excluded) within the 15-minute
					// freshness window whose file still exists, and feeds them into the
					// same #485 accumulator a bus event would use — the first `context`
					// call this session makes (clients/agent-nudge.ts, wired below) then
					// injects one batched provenance message. This is the "child blind to
					// parent" direction from #492: a subagent asked to `git status` right
					// after spawn otherwise sees unexplained `M` files with no
					// explanation. Never awaited-to-block session_start; internally
					// best-effort (recent-touches.ts never throws).
					void readCrossProcessTouchesForSessionStart({
						cwd: ctx.cwd ?? process.cwd(),
					})
						.then((entries) => {
							if (entries.length === 0) return;
							recordCrossProcessTouches(
								entries.map((e) => ({
									path: e.path,
									reason: e.reason,
									sessionId: e.sessionId,
								})),
							);
							dbg(
								`session_start: cross-process nudge — ${entries.length} file(s) from other instance(s)`,
							);
						})
						.catch((err) => {
							dbg(`session_start: cross-process nudge read failed: ${err}`);
						});
					updateRuntimeIdentityFromCtx(ctx);
					try {
						await ensureLSPConfigInitialized(ctx.cwd ?? process.cwd());
					} catch (cfgErr) {
						dbg(`lsp config init failed: ${cfgErr}`);
					}

					// #2467: no eager analyzer-bootstrap load here. This await used to
					// sit between the host's session_start and `handleSessionStart`,
					// paying the whole seventeen-module graph on the interactive path —
					// and the process's FIRST session runs in quick mode, which uses
					// none of those clients, so it was paid for nothing on exactly the
					// start the user is waiting on. The handler now takes the on-demand
					// seam and its consumers load what they need, off this path.
					const handlerEnteredAt = Date.now();
					// Consume the process-lifetime measurement at the first real session
					// start. Concurrent secondary starts never reach this handler.
					const emitHostReadyDelay = consumeHostReadyDelayAnchor();
					// #1999: rising-edge sampler state is session-scoped module state —
					// reset beside the primary session-start reset block so a tightened
					// sampling window cannot leak across sessions.
					resetMemorySamplerCadence();
					// #2815 R7: reset before the handler can publish its
					// session_start_prehandler row. Keep this inside the primary gate so
					// a concurrent secondary cannot erase the primary's live counter.
					resetTurnContext(stableSessionId);
					const sessionStartWork = handleSessionStart({
						ctxCwd: ctx.cwd,
						sessionStartFiredAt,
						sessionStartMonotonicAt,
						extensionLoadedAt: PI_LENS_LOADED_AT_MS,
						emitHostReadyDelay,
						sessionReason,
						handlerEnteredAt,
						globalConfig,
						// Read at the session's cwd: the handler binds the root itself.
						projectConfig: loadPiLensProjectConfig(startCwd ?? process.cwd()),
						projectTrustNotice,
						// #2967: the session-start orientation renders from the set the
						// registration predicate actually loaded, never a constant.
						disabledToolNames: disabledTools,
						codemodeExposure: codemodeExposure?.applied === true,
						// #2129: this call site is only reached for "primary"/
						// "sequential-replacement" — a declined start returned above.
						sessionStartClassification: sessionStartDecision.classification,
						sessionStartSameRoot: sessionStartDecision.sameRoot,
						sessionStartBasis: sessionStartDecision.basis,
						sessionStartGapMs: sessionStartDecision.gapMs,
						sessionStartLineageMatch: sessionStartDecision.lineageMatch,
						// #4704: another live session in the process (an in-process
						// subagent) still drives the shared LSP fleet, so this full
						// start must not reset it under that session.
						keepSharedLsp: hasLiveSessionInProcess(startingMember),
						getFlag: (name: string) => getLensFlag(name),
						notify: (msg, level) => notifyUi(ctx, msg, level),
						dbg,
						log,
						runtime,
						cacheManager,
						astGrepClient,
						bootstrap: sessionBootstrapAccess,
						ensureTool: async (name: string) =>
							(await import("./clients/installer/index.js")).ensureTool(name),
						cleanStaleTsBuildInfo,
						resetDispatchBaselines,
						resetLSPService,
					});
					// #3611: handleSessionStart's resetForSession began this session's
					// scope before its first await. Take it now (#3612): a throw later
					// in the handler must not leave this activation without its scope.
					scope = runtime.sessionScope;
					startingMember.scope = scope;
					// #4965: a caller holding only this session's id reaches its scope.
					bindSessionId(
						scope,
						sessionLookupKey(stableSessionId, ownedSessionRole),
					);
					registerPrimaryBridges(scope);
					_turnSummaryEmitCtxGetter = rebindableProcessBridgeDeps(
						"turn-summary-emit-context",
						1,
						scope,
						{
							runtime,
							pi,
							getLensFlag: (name: string) => getLensFlag(name),
							isLensEnabled: () => lensEnabled,
						},
					);
					// Pin the stable identity + reason over the fresh random id that
					// reset drew (#190). #3613 F1: before the await, for the same
					// reason as the scope: a throw later in the handler must not leave
					// the coordinator on the random id, or every turn of this primary
					// would take `beginTurn`'s other-session path.
					runtime.setSessionLifecycle({
						sessionId: stableSessionId,
						reason: sessionReason,
					});
					await bounded(sessionStartWork, {
						ms: HOOK_WALL_BUDGET_MS.session_start,
						signal: ctx.signal,
						hook: "session_start",
						label: "handleSessionStart",
					});
					// After handleSessionStart's session reset (which clears the
					// degradation ledger), re-record the cached host-floor verdict and
					// deliver the process's one UI notice.
					deliverHostFloorNotice(ctx);
					if (ctx.ui) updateLspStatus(ctx.ui.setStatus, ctx.ui.theme);
					// #3612: the coordinator's fresh guard is this scope's read-guard
					// cell, which the read-guard stores snapshot and restore.
					scopeCell(scope, READ_GUARD_CELL, () => runtime.readGuard);
					// #5905: the open blockers a fork, a resume or a restart keeps.
					scopeCell(scope, BLOCKER_LEDGER_CELL, () => runtime.blockers);

					// #3612: every session store takes this start's hand-off (design
					// §3.4): the slot the replaced activation left at its shutdown
					// (`/reload`, `/fork`, `/clone`), else a sidecar: its own for a
					// resume or a `pi --session` launch (a launch fires "startup", not
					// "resume"), the parent's for `pi --fork` and a fork whose slot
					// is gone. `/new` resets.
					// #3881: this activation shut down while the start was in flight
					// (another extension's shutdown handler kept pi from invalidating
					// the ctx yet). That shutdown handed the slot on; adopt nothing.
					if (inFlight.shutDown) return;
					const stateCwd = ctx.cwd ?? process.cwd();
					const handoffSource = await adoptHandoff(scope, {
						reason: sessionReason,
						sessionFile: getSessionFile(ctx),
						sessionManager: ctx.sessionManager,
						cwd: stateCwd,
						dbg,
						loadOwnSidecar: () => loadSessionState(stateCwd, stableSessionId),
						loadParentSidecar: async () => {
							const parentFile = (() => {
								try {
									return (
										ctx as {
											sessionManager?: {
												getHeader?: () => { parentSession?: string } | null;
											};
										}
									)?.sessionManager?.getHeader?.()?.parentSession;
								} catch {
									return undefined;
								}
							})();
							const parentId = parentFile
								? await readSessionHeaderId(parentFile)
								: undefined;
							return loadSessionState(stateCwd, parentId);
						},
					});
					logScopeTransition(scope, {
						transition: "start",
						reason: sessionReason,
						sessionId: stableSessionId,
						cwd: stateCwd,
						handoffSource,
					});
					dbg(
						`session_start: ${sessionReason ?? "startup"} — session stores from ${handoffSource}`,
					);
					// Resumed state and `/new` both land in the store above; publish
					// once now rather than only on the next store mutation. Only the
					// admitted primary owns the status listener: a declined
					// concurrent secondary must not replace it with its own closure.
					// The host clears extension statuses on a session reset, so the
					// dedupe must not suppress this session's first publish.
					setWidgetChangeCallback(updateIssuesStatus);
					resetIssuesStatusPublish();
					updateIssuesStatus();

					if (lensWidgetVisible) {
						mountLensWidget(ctx.ui, readExtensionMode(ctx));
					}
				} catch (sessionErr) {
					// The stale-ctx class has ONE classifier and one record, in
					// clients/session-event-guard.ts. Rethrow so the wrapper around
					// this registration owns it, instead of this catch logging a
					// session swap as a pi-lens crash (#1929, same shape as the
					// agent_end and turn_end catches).
					if (isStaleExtensionCtxError(sessionErr)) throw sessionErr;
					// #2859/#2884: `dbg` writes nothing in tests, so a crashed
					// session_start was indistinguishable from a completed one —
					// fourteen awaits in tests/index-integration.test.ts rejected into
					// this catch (a leaked `vi.doMock` had dropped an installer
					// export), every assertion after them was vacuous, and the whole
					// file stayed green. A test budget cannot see this: the handler
					// settles promptly, it just did nothing. `surfaceHandlerCrash`
					// logs, records one bounded ledger row, and under the runner
					// rethrows so the crash fails the test that caused it; production
					// keeps the swallow, because a pi-lens session_start bug must
					// never take down the host's session. #2866 wrote that guard
					// inline here; #2884 folded it onto the shared helper so the nine
					// sibling catches below cannot drift from it.
					surfaceHandlerCrash("session_start", sessionErr, { dbg });
				} finally {
					startInFlight = undefined;
					// #3653: primary and secondary alike, after the hand-off
					// restored this scope's activations, and even when a step above
					// threw, so a session never keeps every lazy tool active.
					recordCodemodeExposure(ctx);
					applyToolSetPlan(ctx, sessionStartReason);
				}
			},
			{ dbg },
		),
	);

	// #4687 item 7: a model switch re-decides the lazy-tools posture for the
	// new model. pi's switch already starts a fresh prompt cache, so the one
	// tool-set write it may cause costs no extra prefix rewrite. pi emits this
	// only when the model really changed (`modelsAreEqual`), and the plan is
	// idempotent, so a switch between two models with the same capability
	// writes nothing.
	pi.on("model_select", (event, ctx) => {
		applyToolSetPlan(ctx, undefined, "model_select", event);
	});

	// #3521: `/tree` moves the conversation inside this activation. Keep only
	// the reads whose tool result is on the new branch. A concurrent secondary
	// shares the module-level runtime, so its tree moves never touch the
	// primary's guard, and the primary's never touch a secondary's (#4942: each
	// session has its own read guard, which closes #3521 F2's residual).
	// `session_before_tree` can still be cancelled by a later handler, so
	// nothing happens there.
	(pi as any).on(
		"session_tree",
		wrapSessionEventHandler(
			"session_tree",
			(
				_event: unknown,
				ctx: { cwd?: string; sessionManager?: unknown } | undefined,
			) => {
				try {
					if (ownedSessionRole !== "primary") return;
					const branch = branchToolResultIds(ctx?.sessionManager);
					const retained = runtime.readGuard.retainBranch(branch.ids);
					logReadGuardBranchMove({
						trigger: "tree",
						source: "live",
						kept: retained.kept,
						dropped: retained.dropped,
						branch,
						cwd: ctx?.cwd ?? runtime.projectRoot ?? process.cwd(),
					});
					// #3611: retainBranch moved the scope's branch epoch.
					logScopeTransition(runtime.sessionScope, {
						transition: "tree",
						reason: "tree",
						sessionId: runtime.telemetrySessionId,
						cwd: ctx?.cwd ?? runtime.projectRoot ?? process.cwd(),
					});
				} catch (treeErr) {
					if (isStaleExtensionCtxError(treeErr)) throw treeErr;
					surfaceHandlerCrash("session_tree", treeErr, { dbg });
				}
			},
			{ dbg },
		),
	);

	pi.on("tool_call", async (event, ctx) => {
		const toolEntry = toolRegistryEntryForPi(
			(event as { toolName?: string }).toolName ?? "",
		);
		if (toolEntry && "situational" in toolEntry && toolEntry.situational) {
			observeSituationalToolCall(toolEntry.name);
			// #4723 F3: a tool the model called is a tool the conversation asked
			// for, whichever posture made it active. Remembering it keeps a later
			// switch to the lazy posture (or a reload) from hiding a tool in use.
			// A disabled tool is never registered, so pi never delivers its call.
			// r4: into the CALLING session's memory, not the last-started one's.
			rememberLazyTools(scopeOfSession(getStableSessionId(ctx)), [
				toolEntry.name,
			]);
		}
		return handleToolCall({
			event: event as unknown as Parameters<typeof handleToolCall>[0]["event"],
			ctx: ctx as unknown as Parameters<typeof handleToolCall>[0]["ctx"],
			lensEnabled,
			getFlag: (name: string, filePath?: string) => getLensFlag(name, filePath),
			dbg,
			runtime,
			cacheManager,
			ensureLSPConfigInitialized,
			updateLspStatus,
			sessionId: getStableSessionId(ctx),
		});
	});

	// Real-time feedback on file writes/edits
	// biome-ignore lint/suspicious/noExplicitAny: pi.on overload mismatch for tool_result event type
	const onToolResult = async (event: any, ctx: any) => {
		// #5108 G2: the registration wrapper's bound, the one the host's answer
		// rides on, is armed as this handler returns its promise, so its
		// deadline counts from here, not from after the bootstrap await below.
		const hookEntryMs = Date.now();
		rememberOwnEventCtx(ctx);
		if (!lensEnabled) return;
		updateRuntimeIdentityFromCtx(ctx);
		// Publish this turn's abort signal so the dispatch's linter/type-check
		// child processes are killed if the agent is interrupted (#197 ctx.signal).
		setAmbientAbortSignal(ctx?.signal);
		// Earliest possible marker for the edit pipeline: the first instrumented
		// phase is `read_file` deep inside runPipeline, so a stall before that (or
		// upstream, before pi-lens even received the event) leaves NO trace — that
		// is exactly why a wedged-LSP edit hang was invisible in latency.log. This
		// row means "pi-lens received this edit"; if it is present but nothing
		// follows, the stall is in the pipeline; if it is absent, it is upstream.
		//
		// #2423 review round 1 (F4): this was a SIXTEENTH comparison of the
		// tool name against the two built-in literals, missed by the class sweep
		// because it lives in `index.ts` — which the grep guard did not walk —
		// under a local whose name the guard's pattern did not match. A
		// third-party edit therefore reached the pipeline with no
		// "pi-lens received this edit" row, which is precisely the trace the
		// marker exists to leave. It now asks the seam, and the guard walks
		// `index.ts` and `tools/` too.
		const rtToolName = (event as { toolName?: string })?.toolName;
		const rtMutation = classifyMutatingTool(event, { recognizeOnly: true });
		// #2939 F3: one edit-class predicate, shared with the `budgetKey`
		// callback below — the two copies used to disagree on third-party
		// shell tools carrying `input.command`.
		const editClass = isEditClassToolResult(
			event as { toolName?: string; input?: { command?: unknown } },
			ctx?.cwd ?? runtime.projectRoot ?? process.cwd(),
			runtime,
		);
		if (rtMutation) {
			logLatency({
				type: "phase",
				phase: "tool_result_received",
				filePath:
					rtMutation.path ??
					(event as { input?: { path?: string } })?.input?.path ??
					"<unknown>",
				durationMs: 0,
				metadata: {
					toolName: rtToolName,
					mutationKind: rtMutation.kind,
					mutationProvenance: rtMutation.provenance,
				},
			});
		}
		// Read/search results still need the complete handler for read registration,
		// bash recovery, and observed third-party mutations. Use only resident
		// clients on that path; the handler requests them lazily if mutation work
		// actually reaches the pipeline.
		try {
			const resident = editClass
				? await bounded(loadBootstrapClients(), {
						ms: HOOK_WALL_BUDGET_MS.tool_result_edit,
						signal: ctx.signal,
						hook: "tool_result_edit",
						label: "tool-result-bootstrap",
					})
				: peekBootstrapClients();
			// #5108: a run without authorship (#3226) withholds its blockers from
			// the STOP block and says so in its tool result. When the bound below
			// abandons the handler that result is never shown, so the lines it
			// collects here are queued for the agent's next context call instead.
			const withheldNotices: string[] = [];
			// #5165 F1: the host's own liveness for this call, beside the notices it
			// collects. `bounded` below abandons the wait, not the work: a dispatch
			// that settles after it still runs, and what it logs as "inline" is text
			// this wall already discarded. The callback reads this flag live.
			const hostDelivery = { abandoned: false };
			// #5108 F1: every advisory from this tool result is for the session
			// that made the call, resolved as its `context` drain resolves it.
			// The coordinator's scope is the primary's, so a concurrent
			// secondary's notices reached the primary and never the secondary.
			const advisoryScope =
				scopeOfSession(getStableSessionId(ctx))?.capture() ??
				runtime.captureSessionGeneration();
			const budgetMs = editClass
				? HOOK_WALL_BUDGET_MS.tool_result_edit
				: HOOK_WALL_BUDGET_MS.tool_result_read_only;
			const work = handleToolResult({
				signal: ctx.signal,
				event: event as any,
				getFlag: (name: string, filePath?: string) =>
					getLensFlag(name, filePath),
				getFlagSource: (name: string, filePath?: string) =>
					getLensFlagSource(name, filePath),
				dbg,
				runtime,
				cacheManager,
				biomeClient: resident?.biomeClient,
				ruffClient: resident?.ruffClient,
				resetLSPService,
				// #4942: the read guard of the session whose tool result this is.
				readGuard: runtime.readGuardFor(getStableSessionId(ctx)),
				agentBehaviorRecord: (toolName, filePath, progress) =>
					(
						resident?.agentBehaviorClient ?? getAgentBehaviorClient()
					).recordToolCall(toolName, filePath, progress),
				formatBehaviorWarnings: (warnings) =>
					(
						resident?.agentBehaviorClient ?? getAgentBehaviorClient()
					).formatWarnings(warnings as any),
				// #791: tags any deferred-format record queued from this tool_result
				// with the STABLE session id of the ctx that produced it, so a
				// later agent_end can tell its own queued work apart from a
				// concurrent in-process secondary session's.
				sessionId: getStableSessionId(ctx),
				sessionRole:
					ownedSessionRole === "concurrent-secondary" ? "secondary" : "primary",
				// #4504: the same per-session cwd the `tool_call` hook hands the
				// opaque prescan. A concurrent secondary's ctx carries ITS root while
				// the shared coordinator keeps the primary's, and the prescan's two
				// lookups must agree on one root.
				cwd: ctx?.cwd,
				withheldNotices,
				hostDelivery,
				advisoryScope,
			});
			let handlerSettled = false;
			const markSettled = () => {
				handlerSettled = true;
			};
			work.then(markSettled, () => {
				// none: `bounded()` below hands a rejection to the host; this chain
				// only records that the handler is no longer running.
				markSettled();
			});
			// The `await` below must stay inside this `try`: it has a `finally` that clears
			// the ambient abort signal. Without the await the `finally` runs the
			// instant the promise is RETURNED, so the slot is empty for the whole
			// pipeline and an Escape mid-edit no longer kills its child processes
			// (#2897 round 2 V2; #2939 round 2 restored it after measuring the
			// deletion observable).
			// #5108 G2: the wait ends on the host's own deadline, so
			// `handlerSettled` is false exactly when the host got no result.
			const result = await bounded(work, {
				ms: Math.max(0, budgetMs - (Date.now() - hookEntryMs)),
				signal: ctx.signal,
				hook: editClass ? "tool_result_edit" : "tool_result_read_only",
				label: "handleToolResult",
			});
			if (!handlerSettled) {
				// Abandoned, not cancelled: it still finishes and records. What it
				// withheld reaches the agent at its next context call, with the
				// abandonment stated (defect shape 10: a bound on an agent-facing
				// path discloses its truncation on the surface).
				hostDelivery.abandoned = true;
				void work.then(
					() => {
						if (withheldNotices.length === 0) return;
						queueAgentAdvisory(
							buildWithheldAdvisory(
								rtToolName,
								budgetMs,
								withheldNotices,
								"host-deadline",
							),
							advisoryScope,
						);
						logLatency({
							type: "phase",
							phase: "withheld_blocker_late_advisory",
							filePath: rtToolName ?? "tool_result",
							durationMs: 0,
							metadata: { notices: withheldNotices.length, budgetMs },
						});
					},
					() => {
						// none: the wrapper and `bounded()` already ledger a rejection;
						// this only keeps the derived promise from going unhandled.
					},
				);
			}
			return result;
		} finally {
			setAmbientAbortSignal(undefined);
		}
	};
	// biome-ignore lint/suspicious/noExplicitAny: pi.on overload mismatch for tool_result event type
	(pi as any).on(
		"tool_result",
		wrapSessionEventHandler("tool_result", onToolResult, {
			dbg,
			budgetKey: (event, _ctx) => {
				try {
					// #2939 F3: the same predicate as the handler body above.
					return isEditClassToolResult(
						event as { toolName?: string; input?: { command?: unknown } },
						(_ctx as { cwd?: string })?.cwd ??
							runtime.projectRoot ??
							process.cwd(),
						runtime,
					)
						? "tool_result_edit"
						: "tool_result_read_only";
				} catch {
					return "tool_result_read_only";
				}
			},
		}),
	);

	// #4185 round 4: the call is over. A read that ended in error, failed by
	// the host or blocked by a later extension after pi-lens captured it (pi
	// then emits no tool_result), releases its capture here, before the next
	// tool_call of the run can count it.
	pi.on("tool_execution_end", (event, ctx) => {
		handleToolExecutionEnd(
			event,
			runtime.readGuardFor(getStableSessionId(ctx)),
		);
	});

	/** #1123 item 2 / #1332: one `memory_sample` latency record. `idleGapMs` is
	 *  the post-idle tag (#1332); null for the periodic cadence sample. Returns
	 *  the sample, or null when the observability failed; it never fails the
	 *  turn it rides on. */
	const emitMemorySample = (idleGapMs: number | null): MemorySample | null => {
		try {
			const sample = buildMemorySample(
				runtime.wordIndex,
				undefined,
				undefined,
				{
					sessionAgeMs: Math.max(0, Date.now() - runtime.sessionStartedAt),
					sessionStartedAt: runtime.sessionStartedAt,
					turnCount: runtime.turnIndex,
					// #2130: root discriminator. Two roots in one host emitted
					// the same turnIndex with nothing to separate them.
					root: getActivePrimaryRoot(),
				},
			);
			logLatency({
				type: "phase",
				filePath: "<pi-lens>",
				phase: "memory_sample",
				durationMs: 0,
				metadata: {
					turnIndex: runtime.turnIndex,
					...sample,
					...(idleGapMs === null
						? { idle: false }
						: { idle: true, idleMs: idleGapMs }),
				},
			});
			return sample;
		} catch {
			return null;
		}
	};

	// --- Turn end: batch jscpd/madge on collected files, then clear state ---
	// Clear cascade snapshot at start of each new turn so stale data never leaks
	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	const onTurnStart = (_event: any, ctx: any) => {
		rememberOwnEventCtx(ctx);
		// A sibling activation can take the process-global listener slot; the
		// live primary reclaims it each turn, as it reclaims the render callback.
		if (ownedSessionRole === "primary")
			setWidgetChangeCallback(updateIssuesStatus);
		// Trust can change without a new session. Re-adopt before this turn can
		// reach any install-capable or LSP-spawn path.
		adoptProjectTrustFromPorts(hostPorts, roleOfSession(ctx) === "primary");
		if (
			lensWidgetVisible &&
			ctx?.ui &&
			(mountedLensWidgetUi === undefined || mountedLensWidgetUi !== ctx.ui)
		) {
			mountLensWidget(ctx.ui, readExtensionMode(ctx));
		}
		// #3613 (S4, N2): the turn's own session. A concurrent secondary's turn
		// advances only its own turn identity and per-turn records; the
		// coordinator's turn state is the primary's.
		runtime.beginTurn(getStableSessionId(ctx));
		// #1332: post-idle heap reading. Bounded by this session's turn-end marker:
		// at most one idle sample per idle period.
		const idleGapMs = takeMemoryIdleGapMs(
			sessionLookupKey(getStableSessionId(ctx), ownedSessionRole),
			Date.now(),
		);
		if (idleGapMs !== null) emitMemorySample(idleGapMs);
		// Capture before any awaited turn-end work can let a sibling session start.
		turnStartScope = scope ?? runtime.sessionScope;
		if (
			ownedSessionRole === "concurrent-secondary" &&
			getStableSessionId(ctx) !== undefined
		) {
			cacheManager.ensureSecondaryTurnStatePartition(
				(ctx as { cwd?: string })?.cwd ?? process.cwd(),
				getStableSessionId(ctx)!,
			);
		}
		// #4751: the primary's half. The worklist writer reads the role from the
		// envelope's owner, so the live primary takes it over from an in-process
		// predecessor, under the id its writers and its turn end use.
		if (ownedSessionRole === "primary") {
			const turnStateCwd = (ctx as { cwd?: string })?.cwd ?? process.cwd();
			const to = getStableSessionId(ctx) ?? runtime.telemetrySessionId;
			const claim = cacheManager.claimPrimaryTurnState(turnStateCwd, to);
			// One row per hand-off: the claim writes only while another id owns it.
			if (claim)
				logLatency({
					type: "phase",
					toolName: "turn_start",
					filePath: turnStateCwd,
					phase: "session_handoff_turn_state",
					durationMs: 0,
					metadata: { ...claim, to },
				});
		}
		// Every turn, a secondary's too: clearing only re-runs a duplicate
		// same-state analysis, while keeping it would skip a secondary's next
		// turn (the dedupe keys on the primary's turn index).
		clearLastAnalyzedStateCache();

		// #492: parent-at-turn_start cross-process nudge consumer — the "parent
		// blind to child" direction, arguably the more important one (the
		// child is ephemeral; the parent keeps editing the same tree after a
		// subagent returns and its pi-lens has autoformatted on top of the
		// child's edits). Hot path: `readCrossProcessTouchesForTurnStart`
		// mtime-gates itself (ONE `fs.stat`, no read/parse when the record
		// hasn't changed since the last turn_start), so this call is
		// effectively free on every turn that has no cross-process activity —
		// fire-and-forget, never awaited (must not delay turn_start), and
		// internally never throws.
		const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
		void readCrossProcessTouchesForTurnStart({ cwd })
			.then((entries) => {
				if (entries.length === 0) return;
				// Relevance filter (#492 point 6): readCrossProcessTouchesForTurnStart
				// already applied the shared baseline filter (foreign pid, 15-minute
				// freshness window, file still exists) plus the consumed-cursor
				// dedup — same baseline as the session_start reader. A parent's own
				// read-guard history is the FIRST signal for most entries (files it
				// read/edited this session, same as the #485 local filter) — but
				// unlike the local filter, an entry the parent has NEVER seen still
				// passes through here: a parent about to `git commit` needs
				// attribution for cross-process drift even in files it hasn't
				// opened yet this session, so there is deliberately no read-guard
				// drop path — every entry that reaches this point is relevant by
				// construction.
				recordCrossProcessTouches(
					entries.map((e) => ({
						path: e.path,
						reason: e.reason,
						sessionId: e.sessionId,
					})),
				);
				dbg(
					`turn_start: cross-process nudge — ${entries.length} file(s) from other instance(s)`,
				);
			})
			.catch((err) => {
				dbg(`turn_start: cross-process nudge read failed: ${err}`);
			});
	};
	pi.on(
		"turn_start",
		wrapSessionEventHandler("turn_start", onTurnStart, { dbg }),
	);

	// #1654: `agent_end` fires every time pi's internal `_runAgentPrompt` loop
	// finishes A run — including a run that is about to auto-retry or resume
	// after overflow-compaction. pi computes `willRetry` only AFTER emitting
	// this event and never exposes it to extensions (source-level audit:
	// `AgentEndEvent` is `{type, messages}` only, pi agent-session.ts:643-645;
	// see node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts).
	// The #1387 deferred-format/autofix drain below therefore used to be able
	// to fire MID-RUN, between retries — formatting files the agent is still
	// actively working on, which can shift lines under queued work and stale
	// in-flight content bindings (the #1642 harm family).
	//
	// `agent_settled` is the documented once-per-run signal — "fired after an
	// agent run has fully settled and no automatic retry, compaction, or
	// queued continuation will run" (AgentSettledEvent, same types.d.ts) — so
	// the drain moves there (see the `agent_settled` registration below) and
	// is no longer run from `agent_end` at all.
	//
	// There is deliberately no capability-detection fallback back onto
	// `agent_end` for a host that never fires `agent_settled`: `pi.on`
	// registration is a silent no-op push onto a plain Map regardless of
	// whether the host will ever emit the event (see quiet-window.ts's module
	// doc), so "registration succeeded" proves nothing about whether the
	// event will actually fire — a heuristic built on that would be as
	// unreliable as no heuristic at all, and a timer-based "drain if settled
	// hasn't fired within N ms" watchdog would reintroduce this exact bug on
	// a SUPPORTED host whenever a retry/compaction cycle legitimately takes
	// longer than the watchdog window.
	//
	// There is also deliberately no separate "drain at session_shutdown"
	// safety net (review round 1, F2/F3/F4/F5): `agent_settled` is
	// documented to fire from `_runAgentPrompt`'s `finally` on normal
	// completion, on an aborted run, AND on a throw — the only way to miss it
	// is the process itself dying (a hard kill, an OOM, a host crash before
	// the finally runs), and a `session_shutdown`-based net cannot help with
	// that case either (the process is gone before any handler could run). A
	// run that dies without settling therefore strands its queued records in
	// this session's in-memory `_pendingDeferredMutations` map — but not
	// permanently: `claimDeferredMutations`'s existing staleness fallback
	// (`DEFERRED_FORMAT_STALE_AFTER_MS`, 10 minutes — the same mechanism
	// #791 already uses to recover a concurrent-secondary session's orphaned
	// records) lets the NEXT session in this process claim them as orphaned
	// once they've aged out. That is a real, honestly-documented behavior
	// change from pre-#1654 (deferred format used to run every `agent_end`,
	// so it never truly stranded), traded for correctness: it beats
	// formatting files the agent is still actively working on mid-retry.
	type DeferredDrainCtx = {
		cwd?: string;
		signal?: AbortSignal | undefined;
		ui?: {
			setStatus?: (id: string, text: string | undefined) => void;
			theme?: LspStatusTheme;
		};
	};

	/**
	 * #2430 item 3. Kept separate from `runDeferredMutationDrain` so a throw
	 * here can never take the drain with it: the sweep is a last-resort net for
	 * changes nothing else saw, and the drain is the pipeline's contract.
	 *
	 * #2465 round 2: this used to blanket-return under `no-read-guard`, on the
	 * theory that the sweep's baseline only exists because the read-guard is
	 * active. That is false — `clients/runtime-tool-call.ts`'s `recordRead`
	 * (the call that seeds `getTrackedPaths`/`storedLineHashesFor`) has no flag
	 * gate; only the pre-edit BLOCKING checks are gated, matching the flag's
	 * documented meaning ("disable read-before-edit behavior monitor" —
	 * `clients/lens-flag-registry.ts`). Under `no-read-guard` the sweep still
	 * has real drift to catch, and skipping it here dropped turn-state, the
	 * change-log receipt, and the `noteMutationHandled` mark right along with
	 * the stamp — the same bridge-recordability conflation this issue already
	 * fixed one layer down, just repeated here. The flag is threaded ONLY into
	 * the replay's read-guard stamp step via the mutation bridge's
	 * `shouldStampReadGuard` seam (see its registration above) — reused, not
	 * duplicated.
	 */
	async function runObservedSettledSweepSafely(
		ctx: DeferredDrainCtx,
		readGuardBranchEpoch: number,
		lineage: LineageHandle,
	): Promise<void> {
		const cwd = ctx.cwd ?? runtime.projectRoot;
		// #4942: the files THIS settling session read or wrote are the ones to
		// sweep; the coordinator's guard holds only the primary's. The replay
		// below still stamps the coordinator's guard (the mutation bridge's
		// stamp reads no session), which only ever tightens it: settled-sweep
		// drift never creates an authorship (#4210).
		const settleSessionId = getStableSessionId(ctx);
		const settleGuard = runtime.readGuardFor(settleSessionId);
		try {
			const result = await runObservedSettledSweep({
				turnIndex: runtime.turnIndex,
				getTrackedPaths: () =>
					collectTrackedPaths({
						readGuard: settleGuard,
						cwd,
						limit: OBSERVED_TRACKED_MAX_FILES,
					}),
				// #3521: a /tree can land while the sweep awaits; the replayed
				// write then must not vouch for a file the new branch never showed.
				// #3620: nor, after `/new`, for one the new session never read.
				// #4943: the settling session owns what its sweep found, so the
				// drain right after this sweep formats it.
				record: (entry) =>
					replayThroughMutationBridge({
						...entry,
						readGuardBranchEpoch,
						lineage,
						...(settleSessionId !== undefined && {
							sessionId: settleSessionId,
						}),
					}),
				getStoredLineHashes: (candidate) =>
					storedLineHashesFor(settleGuard, candidate),
				projectRoot: cwd,
				// Merge of #2449 into #2450: #2449 wrote this gate as the
				// hand-spelled `isPathIgnoredByProject` + `isExternalOrVendorFile`
				// pair, which is the duplication #2450's review round 2 (F4)
				// consolidated into `isRecordableProjectPath`. Routed through the
				// helper so the settled sweep, the read bridge, the mutation
				// bridge and the direct LSP path all ask ONE question.
				isRecordable: (candidate) => isRecordableProjectPath(candidate, cwd),
				signal: ctx?.signal,
				dbg,
			});
			if (result.drifted.length > 0 || result.unverifiable.length > 0) {
				dbg(
					`observed_settled_sweep: ${result.drifted.length} drifted file(s), ${result.replayed} replayed, ` +
						`${result.unverifiable.length} unverifiable; scanned ${result.scanned}, ${result.notReachedThisPass} not reached this pass (cursor ${result.cursor})`,
				);
				// #4535 slice 3: the replay above reaches the mutation bridge only.
				// The same finding is also a disk change no tool explains, so the
				// language servers and the diagnostics cache hear it too. Detached:
				// `agent_settled` never waits on a server; the chain records its own
				// failures (`publishSettledSweepDrift`).
				void publishSettledSweepDrift(cwd, result).catch((publishErr) => {
					// none: the chain records its own failures per chunk
					// (`disk-change-recovered-drift-failed`) and the publisher never
					// rejects, so only a programming error reaches here and `dbg` names it.
					dbg(`observed_settled_sweep: publish failed: ${publishErr}`);
				});
			}
		} catch (sweepErr) {
			surfaceHandlerCrash("observed_settled_sweep", sweepErr, { dbg });
		}
	}

	/**
	 * Post-drain re-baseline; see the call site for why it exists.
	 *
	 * No `getTrackedPaths` here on purpose (#2449 review round 5, F2): the
	 * refresh's traversal is the `handled` set — the files THIS run's pipeline
	 * or drain actually wrote — not the tracked set, so it needs no path
	 * collection of its own.
	 *
	 * #2465 round 2: same fix as `runObservedSettledSweepSafely` above — no
	 * blanket `no-read-guard` early return. This pass only re-baselines files
	 * the drain just wrote (the `handled` set); it neither reads nor writes
	 * the read-guard staleness stamp, so the flag has nothing to gate here.
	 */
	async function refreshObservedLedgerSafely(
		ctx: DeferredDrainCtx,
	): Promise<void> {
		const signal = ctx?.signal;
		try {
			await refreshObservedMutationLedger({
				turnIndex: runtime.turnIndex,
				// Same seeding shortcut the sweep uses: a file first seen here
				// gets its baseline from the read-guard's stored per-line hashes
				// rather than a read (#2449 review round 2, F3).
				getStoredLineHashes: (candidate) =>
					storedLineHashesFor(
						runtime.readGuardFor(getStableSessionId(ctx)),
						candidate,
					),
				signal,
			});
		} catch (refreshErr) {
			surfaceHandlerCrash("observed_ledger_refresh", refreshErr, { dbg });
		}
	}

	async function runDeferredMutationDrain(
		ctx: DeferredDrainCtx,
	): Promise<void> {
		const currentSessionId = getStableSessionId(ctx);
		// #791, #4943: a firing positively identified as a live sibling
		// secondary's (an in-process subagent, or a start declined for another
		// root) drains only the records its own session owns, and skips the
		// primary-only parts: the ownerless and stale-orphan claims and the
		// actionable-warning quick fixes. Fail-safe: any inconclusive signal
		// classifies "primary" and runs as before.
		const sessionRole = classifyOwnedSessionEmission(ctx, currentSessionId);
		if (sessionRole === "concurrent-secondary") {
			dbg(
				`deferred_mutation_drain: concurrent secondary session detected — draining its own records only (sessionId=${currentSessionId})`,
			);
			logLatency({
				type: "phase",
				filePath: ctx.cwd ?? "<pi-lens>",
				phase: "agent_end_concurrent_secondary_skip",
				durationMs: 0,
				metadata: { sessionId: currentSessionId },
			});
		}
		await handleAgentEnd({
			signal: ctx.signal,
			ctxCwd: ctx.cwd,
			getFlag: (name: string, filePath?: string) => getLensFlag(name, filePath),
			getFlagSource: (name: string, filePath?: string) =>
				getLensFlagSource(name, filePath),
			notify: (msg, level) => notifyUi(ctx, msg, level),
			dbg,
			runtime,
			cacheManager,
			// The process has one format service; a secondary's id would replace
			// the primary's, so every drain asks for the coordinator's.
			getFormatService: () =>
				getFormatService(runtime.telemetrySessionId, true),
			getAutofixClients: async () => {
				const { biomeClient, ruffClient } = await loadBootstrapClients();
				return { biomeClient, ruffClient };
			},
			currentSessionId,
			sessionRole,
			// #5108 F5: the drain's agent advisory is for this session, resolved
			// as its `context` drain resolves it (the tool_result rule).
			advisoryScope:
				scopeOfSession(currentSessionId)?.capture() ??
				runtime.captureSessionGeneration(),
		});
		if (ctx.ui?.setStatus && ctx.ui.theme) {
			updateLspStatus(ctx.ui.setStatus, ctx.ui.theme);
		}
	}

	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	const onAgentEnd = async (_event: any, ctx: any) => {
		if (!lensEnabled) return;
		// Esc/abort during the debounce flush kills in-flight children. The
		// deferred-format/autofix drain no longer runs from this handler at
		// all (#1654 — see the module comment above); its own abort/requeue
		// handling is wired at the `agent_settled` registration below instead.
		try {
			// Inside the try so the `finally` below covers it: reading
			// `ctx.signal` is itself a guarded SDK accessor that can throw when a
			// session replacement lands after the guard's pre-dispatch probe
			// (#1925).
			setAmbientAbortSignal((ctx as { signal?: AbortSignal })?.signal);
			// Ensure any pipeline still queued in the debounce window finishes
			// before agent_end runs — otherwise project change-log entries and
			// modified ranges this turn produced may not be reflected yet. This
			// is per-turn bookkeeping for edits the agent already made, not the
			// once-per-run deferred-format/autofix drain (#1654: that moved to
			// `agent_settled` below, since — unlike this flush — running it here
			// can fire mid-run, between auto-retries).
			await flushDebouncedToolResults();
			if (ctx.ui) updateLspStatus(ctx.ui.setStatus, ctx.ui.theme);
		} catch (agentEndErr) {
			// The stale-ctx class has ONE classifier and one record, in
			// clients/session-event-guard.ts. Rethrow so the wrapper around this
			// registration owns it, instead of a second copy here logging it as a
			// crash (#1925).
			if (isStaleExtensionCtxError(agentEndErr)) throw agentEndErr;
			surfaceHandlerCrash("agent_end", agentEndErr, { dbg });
		} finally {
			setAmbientAbortSignal(undefined);
		}
	};
	pi.on("agent_end", wrapSessionEventHandler("agent_end", onAgentEnd, { dbg }));

	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi event ctx shapes
	const onTurnEnd = async (event: any, ctx: any) => {
		if (!lensEnabled) return;
		// #1332: the idle gap is measured from here to this session's next turn
		// start; another session's turn never reads it (#4761 review F1).
		recordMemoryTurnEnd(
			sessionLookupKey(getStableSessionId(ctx), ownedSessionRole),
			Date.now(),
		);
		// Esc/abort during the turn-end flush (knip/madge/tests + debounced
		// dispatch) kills in-flight children instead of waiting out their timeout.
		try {
			// Inside the try for the same reason as `agent_end` above (#1925).
			setAmbientAbortSignal((ctx as { signal?: AbortSignal })?.signal);
			const repaintLspStatus = captureLspStatusRepaint(ctx);
			// Persist every event-loop block over the floor to latency.log,
			// attributed to this turn, so freezes are queryable across sessions
			// (#192). Logging used to gate on "new session worst" alone, which
			// hid every sub-maximum block after a session's first large one —
			// exactly the blocks that need to be checked against LSP pull
			// timeouts (#1549/#1713), so #1723 widened the gate to the floor and
			// kept "new worst" only as metadata / high-water bookkeeping. Volume
			// stays bounded because this runs at most once per turn (the window
			// is per-turn, #1122): one `loop_block` record per turn, not one per
			// sample. The window is per-turn also so the probe cannot itself see
			// machine sleep or commit-charge paging, both of which freeze the
			// process and masquerade as huge synchronous blocks — samples the
			// turn's CPU budget can't account for are tagged
			// `suspectSystemStall` and excluded from the genuine-block
			// high-waters. `lastPhase`/`recentPhases` are cheap block attribution
			// (#1123 item 1, widened #1723 item 2) — the phases that ran before
			// the block was detected; a bounded ring rather than one pointer,
			// because the phase actually causing a synchronous block is often
			// still in flight (and so unlogged) when the block fires, so the
			// single last-COMPLETED phase can point at unrelated prior work.
			const elStats = getEventLoopStats();
			const loopMaxMs = elStats?.maxMs ?? 0;
			const suspectSystemStall = elStats?.suspectSystemStall ?? false;
			if (shouldLogLoopBlock(loopMaxMs)) {
				const lastPhase = getLastLoggedPhase();
				const recentPhases = getRecentLoggedPhases(3);
				// #1723 residual, redesigned after review (F1/F2/F3): `lastPhase`/
				// `recentPhases` above only ever name a phase that already
				// FINISHED. The motivating case — an 18s synchronous full-scan
				// block — had no attribution because the phase burning the CPU was
				// still running when the probe sampled, so it hadn't logged a
				// completion yet. `getPhaseForWindow` (clients/latency-logger.ts)
				// checks the block's own time window against both the still-live
				// brackets dispatcher.ts's `runRunner` keeps open AND a short ring
				// of recently CLOSED ones — the latter is load-bearing, not
				// redundant: `phaseFinished` resumes as a microtask, `turn_end` is
				// scheduled as a macrotask, and microtasks always drain first, so a
				// genuinely synchronous phase has typically ALREADY closed by the
				// time this line runs. Checking live brackets alone would read
				// empty for exactly the case this exists to catch. Both bracket
				// sites are wired now: the runner chokepoint (`runRunner` in
				// dispatcher.ts, #1805) and the LSP workspace-diagnostics sweep
				// (clients/lsp/index.ts), the latter as ONE bracket around the
				// whole per-file loop so it survives the closed-bracket ring to
				// reach this read point.
				//
				// #1723 review round 3: this window — [now - loopMaxMs, now] —
				// assumes the block ENDED right at this sample, which is a
				// reasonable approximation, not a measured fact (getEventLoopStats
				// reports the window's max delay, not its precise end instant). A
				// human reader has `inFlightPhaseStartedAt`/`inFlightPhaseElapsedMs`/
				// `inFlightPhaseStillRunning` on the record below to judge that
				// assumption per-block; an automated correlation (#1549) should
				// account for the same slack rather than treating these window
				// edges as exact.
				const blockSampledAtMs = Date.now();
				const inFlight = getPhaseForWindow(
					blockSampledAtMs - loopMaxMs,
					blockSampledAtMs,
				);
				const isNewSessionWorst = shouldLogWorstBlock(
					loopMaxMs,
					lastLoggedLoopWorstMs,
				);
				// #1743: routed through the bounded-telemetry helper. No
				// `capPerTurn` here, deliberately: this site's bound is its CALL
				// CADENCE (#1723) — `turn_end` runs it at most once per turn
				// because the histogram window resets every turn — so a
				// `capPerTurn: 1` would be a second, redundant guard that could
				// only ever fire in a harness that drives two `turn_end`s without
				// an intervening `turn_start`. The helper still supplies the
				// registry membership the sweep checks.
				emitBounded("loop_block", LOOP_BLOCK_IDENTITY, {
					type: "phase",
					durationMs: Math.round(loopMaxMs),
					metadata: {
						worstSoFar: isNewSessionWorst,
						turnIndex: runtime.turnIndex,
						suspectSystemStall,
						// #1980: the CPU-vs-wall split, read from the record alone.
						// `windowCpuMs` has sat beside every block since #1122 and
						// was never read together with `durationMs`; nine of sixteen
						// genuine 5s+ blocks in a 23h window burned less CPU than the
						// block lasted, which makes them parked, not computing. The
						// monitor owns the verdict (clients/event-loop-monitor.ts's
						// `classifyLoopBlock`) so `suspectSystemStall` and
						// `stallClass` cannot disagree about one sample.
						stallClass: elStats?.stallClass,
						cpuCoverageRatio: elStats?.cpuCoverageRatio,
						windowCpuMs: elStats?.windowCpuMs,
						windowWallMs: elStats?.windowWallMs,
						lastPhase: lastPhase?.phase,
						lastPhaseAt: lastPhase?.ts,
						recentPhases,
						inFlightPhase: inFlight?.phase,
						inFlightPhaseStartedAt: inFlight?.startedAt,
						inFlightPhaseElapsedMs: inFlight?.elapsedMs,
						inFlightPhaseStillRunning: inFlight?.stillRunning,
					},
				});
				// A system stall must not raise the "new worst genuine block"
				// bar, or it would silence every real block that follows it.
				if (suspectSystemStall) {
					sessionSuspectedStalls += 1;
				} else if (isNewSessionWorst) {
					lastLoggedLoopWorstMs = loopMaxMs;
					sessionWorstRealBlockMs = Math.max(
						sessionWorstRealBlockMs,
						loopMaxMs,
					);
				}
			}
			// Start a fresh per-turn occupancy window so the next turn's worst
			// block is attributable to that turn and its CPU budget is measured
			// over the same span (#1122).
			resetEventLoopMonitor();

			// #1123 item 2 + #1999: periodic memory-attribution sample. Base cadence
			// is every MEMORY_SAMPLE_TURN_INTERVAL turns; when heapUsed grew >20%
			// between samples the gate tightens to every turn until growth stabilizes
			// (see clients/memory-sampler.ts). Session age + turn count ride along so
			// growth-vs-age curves are plottable from logs alone. Still cheap:
			// O(1)/O(bounded-cache-size) reads only, no extra throttling needed.
			// #3613 G1: process-level cadences pace on every session's turn
			// starts. The primary's index stands still through a subagent's run
			// (it would fire at every subagent turn end while on a sampling
			// turn), and a subagent's fractional turn key never meets `% N`.
			const cadenceTurn = runtime.turnStartCount;
			if (shouldEmitMemorySampleAdaptive(cadenceTurn)) {
				const sample = emitMemorySample(null);
				if (sample)
					recordMemorySampleOutcome(sample.process.heapUsedBytes, cadenceTurn);
			}

			// #1123 item 3: bounded smells re-check, same cadence style as the memory
			// sample above — at most once per SMELLS_TURN_CHECK_INTERVAL turns, and
			// each smell notifies at most once per session (checkSmellsAndNoteOnce's
			// gate). See clients/smells-rollup.ts for the tail-scan cost bound.
			if (shouldCheckSmellsThisTurn(cadenceTurn)) {
				try {
					// S3c (#1432 review): use the in-process session start instead of
					// letting countRecentSmells() fall back to its 24h rolling
					// window — turn_end already knows exactly when this session
					// began, so admitted rows are scoped to it, not to a day-wide
					// guess that could straddle multiple sessions.
					for (const note of checkSmellsAndNoteOnce(
						countRecentSmells(undefined, runtime.sessionStartedAt),
					)) {
						notifyUi(ctx, note, "warning");
					}
				} catch {
					// best-effort observability — never fail turn_end over this
				}
			}

			// Drain any tool_result still in the debounce window so turn_end
			// reads consistent state (cache, modified ranges, change-log).
			await flushDebouncedToolResults();
			const reader = findingReader(ctx);
			turnFindings.settle(reader);
			const { knipClient, deadCodeClients, depChecker, testRunnerClient } =
				await loadBootstrapClients();
			await handleTurnEnd({
				ctxCwd: ctx.cwd,
				getFlag: (name: string, filePath?: string) =>
					getLensFlag(name, filePath),
				dbg,
				runtime,
				cacheManager,
				knipClient,
				deadCodeClients,
				depChecker,
				testRunnerClient,
				sessionId: getStableSessionId(ctx),
				transcript: reader.transcript,
				// #4154: this activation's own scope, so a concurrent secondary's
				// late dead-code scan never lands in the primary's cell.
				// Test/MCP hosts may emit turn_end without turn_start. Real pi turns
				// use the captured snapshot; this fallback preserves that host contract.
				sessionScope: turnStartScope ?? scope ?? runtime.sessionScope,
				signal: ctx.signal,
				onTestRunnerComplete: (delivery) =>
					stageTestRunnerDelivery({
						...delivery,
						owner: {
							ownerId: testRunnerDeliveryOwnerId,
							cacheManager,
							runtime,
							getCtx: () => ownEventCtx ?? {},
						},
					}),
				// The LSP idle reset (240s of no turns) releases the warm servers
				// from a detached timer, with no pi event in flight — so nothing
				// would repaint the footer and it would keep showing a stale
				// "LSP Active". Wrap the reset to refresh the status right after it
				// fires; resetLSPService nulls the singleton synchronously, so the
				// repaint sees zero alive servers and renders "LSP Inactive" (#281).
				// Capture the repaint callback during the active event — detached timers
				// must not touch ctx.ui after session replacement/reload (#338).
				resetLSPService: () => {
					try {
						resetLSPService({ reason: "idle" });
					} finally {
						repaintLspStatus?.();
					}
				},
				resetFormatService,
			});
			repaintLspStatus?.();

			// widget.autoClearTurns: one turn boundary passed. Age out footer rows
			// that hold no finding, unchecked notice, formatter failure, or pending
			// evidence for N full untouched turns. Runs after the turn-end settles
			// so this turn's folds and retirements are what gets aged. Only the
			// coordinator session's turns advance the shared counter: a concurrent
			// secondary's turn_end (#473) must not age the primary's rows, and a
			// turn with no session id of its own is the coordinator's (#3613).
			if (runtime.isCoordinatorSession(getStableSessionId(ctx))) {
				advanceWidgetTurn(widgetAutoClearTurns);
			}

			// #190: persist this session's settled widget diagnostics so a later
			// resume (`pi --session <id>`) can rehydrate them. Only when pi gave us
			// a stable session id (else the file would be orphaned, never loaded).
			// Fire-and-forget — persistence must never delay or break a turn.
			// #3612: every session store rides this snapshot (the read-set for
			// #1041, filtered to its branch on resume by #3521).
			// #4921: the coordinator's scope and id are its own session's, so only
			// a turn of that session saves them. A concurrent in-process
			// secondary's turn (#473) saved the primary's sidecar into the
			// secondary's project dir; like the shutdown arm, it saves none.
			if (
				runtime.hasStableSessionId &&
				runtime.isCoordinatorSession(getStableSessionId(ctx))
			) {
				persistScope(
					ctx.cwd ?? process.cwd(),
					runtime.telemetrySessionId,
					runtime.sessionScope,
				);
			}

			// #484: the turn-summary entry is deliberately NOT emitted here.
			// sendMessage while the session is streaming STEERS the live model
			// conversation (SDK sendCustomMessage's isStreaming branch), and a
			// mid-run turn_end plausibly fires while streaming — so the emit
			// lives in the agent_settled quiet window below, where the session
			// is idle and sendMessage takes the safe append branch. The
			// collector accumulates across the run's turns until then.

			// #5905: pi replaces its entry list with the returned one, so another
			// extension's drafts stay in it. A turn that was aborted or failed gets
			// no entry: the message waits for the next prompt.
			if (!lensEnabled || !contextInjectionEnabled) return undefined;
			if (event?.outcome !== "completed") return undefined;
			const message = turnFindings.draft(reader);
			return (
				message && {
					entries: [
						...event.entries,
						{ type: "custom_message" as const, ...message },
					],
				}
			);
		} catch (turnEndErr) {
			// One classifier for the stale-ctx class — see `agent_end` above.
			if (isStaleExtensionCtxError(turnEndErr)) throw turnEndErr;
			surfaceHandlerCrash("turn_end", turnEndErr, { dbg });
		} finally {
			setAmbientAbortSignal(undefined);
		}
	};
	pi.on("turn_end", wrapSessionEventHandler("turn_end", onTurnEnd, { dbg }));

	// #5905: what the last turn could not tell goes right after the new prompt.
	pi.on(
		"before_agent_start",
		wrapSessionEventHandler(
			"before_agent_start",
			async (_event, ctx) => {
				const reader = findingReader(ctx);
				turnFindings.settle(reader);
				if (!lensEnabled || !contextInjectionEnabled) return undefined;
				const message = await bounded(
					(signal) => turnFindings.draftForPrompt(reader, signal),
					{
						ms: HOOK_WALL_BUDGET_MS.before_agent_start,
						signal: ctx.signal,
						hook: "before_agent_start",
						label: "openBlockerReminder",
					},
				);
				return message && { message };
			},
			{ dbg, budgetKey: "before_agent_start" },
		),
	);

	pi.on(
		"agent_before_settle",
		wrapSessionEventHandler(
			"agent_before_settle",
			async (event, ctx) => {
				if (!lensEnabled || !contextInjectionEnabled) return;
				if (event.outcome !== "completed") return;
				const sessionId = ctx.sessionManager.getSessionId();
				const fence = (scope ?? runtime.sessionScope).capture();
				const toldBy = lateAnswerBlockers(runtime, findingReader(ctx));
				const content = await bounded(
					(signal) =>
						collectSettledLateAnswers({
							cwd: ctx.cwd,
							sessionId,
							signal,
							isCurrent: () => fence.isCurrent(),
							runtime,
							cacheManager,
							scope: scopeOfSession(sessionId),
							lensGuardEnabled: Boolean(getLensFlag("lens-guard")),
							isDeliveryEnabled: () => lensEnabled && contextInjectionEnabled,
						}),
					{
						ms: HOOK_WALL_BUDGET_MS.agent_before_settle,
						signal: ctx.signal,
						hook: "agent_before_settle",
						label: "collectSettledLateAnswers",
					},
				);
				if (
					!content ||
					!fence.isCurrent() ||
					!lensEnabled ||
					!contextInjectionEnabled
				)
					return;
				// @delivery-surface: index:settle-late-auxiliary
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							...lateFindingsMessage(content, toldBy()),
						},
					],
					continue: true,
				};
			},
			{ dbg, budgetKey: "agent_before_settle" },
		),
	);

	// --- Quiet window (#483): pi 0.80.6 agent_settled — fires once the whole
	// agent run (incl. any retry/continue loop) is fully idle, on both normal
	// completion and aborts (SDK finally-block). Additive to turn_end, not a
	// replacement: turn_end still settles cascade work under its own tight cap
	// so the next turn sees fresh state; this is a second, more generous
	// attempt for anything still carried over, plus other deferrable work.
	//
	// The SDK awaits each handler in sequence before `_runAgentPrompt`
	// returns, so this handler must NOT await the task chain itself — that
	// would hold up the host returning control (e.g. blocking the user from
	// starting a new turn). Kick it off unawaited and return immediately.
	registerBuiltinQuietWindowTasks(() => runtime);
	if (!_testRunnerDeliveryRegistered) {
		_testRunnerDeliveryRegistered = true;
		registerQuietWindowTask("test_runner_delivery", (quietContext) => {
			deliverStagedTestRunnerFindings(quietContext);
		});
	}
	// #458: reconcile any cascade-lane Tier-3 touches that skipped their
	// in-lane wait (clients/lsp/cascade-tier.ts) in the same quiet window.
	// #1023: re-inject a cold-snapshot neighbor whose error resolved after the
	// turn ended through the SAME turn-end cascade seam (append a CascadeRun the
	// next turn_end merges), reusing the existing neighbor→turn-end formatting —
	// previously this outcome was logs-only, a silent under-report (#533).
	registerCascadeTierReconcileTask(() => getLSPService(), {
		// #4495 round 3: the whole neighbour goes through, so its read bound
		// (`touchedAt`) reaches the run with its publish stamp.
		onResolvedFound: (neighbor) => {
			const run = buildResolvedFoundCascadeRun(runtime.projectRoot, neighbor);
			// #1443: the appended run outlives this turn's consumption —
			// `beginTurn` carries it into the next turn_end exactly once instead
			// of wiping it (which used to dead-end this whole delivery path).
			// #6296 F1/F4: the run belongs to the scope that dispatched the
			// touch, never the coordinator while that owner is live.
			if (run && neighbor.owner && neighbor.ownerCell)
				runtime.appendCascadeRun(run, {
					scope: neighbor.owner,
					cell: neighbor.ownerCell,
				});
			else if (run) runtime.appendCascadeRun(run, neighbor.owner);
		},
		// #1444 (issue impact #2): the mirror case — the neighbour published
		// CLEAN after the skipped in-lane wait. The in-lane path reconciles that
		// into the footer (`reconcileCascadeNeighborLspErrors`, the #1093 seam);
		// the skipped path never could, so a fixed neighbour kept showing its old
		// errors. Errors-only MERGE, so a live warning/biome finding survives; no
		// write token exists at quiet-window time (the run is idle, nothing is
		// racing this write), and `publishedAt` stamps the real observation time.
		// Scope caveat: the touch was `clientScope: "primary"`, so this clears the
		// LSP-error entries of a multi-primary-server file on one server's clean —
		// the same errors-only tradeoff the in-lane reconcile documents.
		// #4487: the same clean also clears the neighbour's pending cascade
		// errors, when it is newer than the observation that recorded them.
		onResolvedClean: ({ filePath, publishedAt }) => {
			reconcileCascadeNeighborLspErrors(filePath, [], undefined, publishedAt);
			// The touch was primary-scope: only the rows the primary server
			// raised (#5804 sweep).
			forgetCascadePendingNeighbor(
				filePath,
				publishedAt,
				PRIMARY_SERVER_SOURCES,
			);
		},
	});
	// #484: emit the opt-in run summary entry HERE, not at turn_end. The SDK's
	// sendCustomMessage STEERS the live model conversation when the session
	// isStreaming, and turn_end can fire mid-stream; at agent_settled the
	// session is idle, so sendMessage takes the safe append branch (persisted
	// transcript entry, rendered immediately, expandable in place). Note the
	// entry is NOT display-only: a CustomMessageEntry participates in LLM
	// context (`display` only controls TUI rendering) — its `content` reaches
	// the model as a user message on the NEXT context build, which is why
	// `content` is kept to the single collapsed line (~80 chars, an accepted
	// residue largely redundant with the #493 agent nudge); `details` (the
	// file-major expansion) never reaches the model. The collector accumulates
	// across the run's turns (never cleared at beginTurn) and is consumed
	// exactly once here; empty run ⇒ no entry, no latency phase. Task
	// contract per clients/quiet-window.ts: never throws (each task is
	// try/caught by the scheduler, and sendMessage is guarded so a host
	// failure degrades to a dbg line).
	// Registration is once-per-process (the quiet-window registry outlives
	// factory re-activation); the ctx holder keeps the closure current.
	if (!_turnSummaryEmitRegistered) {
		_turnSummaryEmitRegistered = true;
		registerQuietWindowTask("turn_summary_emit", () => {
			const emitCtx = _turnSummaryEmitCtxGetter?.();
			if (!emitCtx || !emitCtx.isLensEnabled()) return;
			// The captured `pi` can go STALE between the activation that set this
			// holder and this fire-and-forget quiet-window run: an interim
			// newSession/fork/switchSession/reload invalidates the runtime, after
			// which any `pi.*` call — the getFlag below (reached first), or the
			// sendMessage later — throws the SDK's stale-ctx guard. That is benign
			// here: the session this run's summary belonged to is gone, so there is
			// nothing to emit into. Treat it as a no-op, NOT a task failure — this
			// exact throw at the flag read (outside the sendMessage try/catch)
			// spammed the live-dogfood sessionstart.log 55× as `quiet_window:
			// task "turn_summary_emit" failed` — the single most frequent error in
			// that log. A non-stale error still propagates to the scheduler so it
			// is recorded (ok:false) + logged with its stack.
			let turnSummaryEnabled: boolean | string | undefined;
			try {
				turnSummaryEnabled = emitCtx.getLensFlag("lens-turn-summary");
			} catch (err) {
				if (isStaleExtensionCtxError(err)) {
					dbg(
						"turn_summary_emit: skipped — captured pi ctx is stale (session replaced/reloaded before the quiet window ran)",
					);
					return;
				}
				throw err;
			}
			if (!turnSummaryEnabled) return;
			if (emitCtx.runtime.turnSummary.isEmpty()) return;
			const summaryStart = Date.now();
			const cwd = emitCtx.runtime.projectRoot || process.cwd();
			const details = emitCtx.runtime.turnSummary.consume(
				emitCtx.runtime.turnIndex,
				(fp) => toRunnerDisplayPath(cwd, fp),
			);
			const line = formatTurnSummaryLine(details);
			try {
				emitCtx.pi.sendMessage({
					customType: TURN_SUMMARY_CUSTOM_TYPE,
					content: line,
					display: true,
					details,
				});
				recordTurnEndAdvisoryBytes(
					emitCtx.runtime.telemetrySessionId,
					Buffer.byteLength(line, "utf8"),
				);
			} catch (sendErr) {
				if (isStaleExtensionCtxError(sendErr)) {
					dbg(
						"turn_summary_emit: skipped emit — pi ctx went stale (session replaced/reloaded)",
					);
					return;
				}
				dbg(`turn-summary sendMessage failed: ${sendErr}`);
			}
			logLatency({
				type: "phase",
				toolName: "agent_settled",
				filePath: cwd,
				phase: "turn_summary",
				durationMs: Date.now() - summaryStart,
				metadata: {
					files: details.files.length,
					diagnostics: details.counts.diagnostics,
					autofixes: details.counts.autofixes,
					formats: details.counts.formats,
				},
			});
		});
	}
	const onAgentSettled = async (_event: unknown, ctx: DeferredDrainCtx) => {
		if (!lensEnabled) return;
		// #5905: no request follows the entry a run's last turn end returned.
		turnFindings.settle(findingReader(ctx as ExtensionContext));
		// #3521: pi marks the run inactive before it awaits this handler, so a
		// /tree can land while the sweep below awaits. Captured before the first
		// await: its replayed writes from before the move are not credited. The
		// drain carries its own epochs: a record's queue-time epoch, and the
		// quick fix's report epoch (#3676).
		const settleBranchEpoch = runtime.readGuard.currentBranchEpoch;
		// Keep the activation-owned live ctx current for the detached delivery
		// task. It must probe idleness and append through this run's host seam.
		rememberOwnEventCtx(ctx);
		// #1654: the #1387 deferred-format/autofix drain runs HERE, not at
		// agent_end — see `runDeferredMutationDrain`'s doc comment above.
		// Awaited (unlike the quiet-window tasks below): this mirrors the
		// user-facing latency the drain already had pre-#1654 (it used to
		// block `agent_end` the same way), just correctly gated on true
		// settlement instead of firing mid-retry. A throw here must not
		// skip the quiet window below.
		//
		// Review round 1 (F1): `agent_settled` fires on an ABORTED run too
		// (ESC), and `ctx.signal` on that firing still reflects the
		// aborted controller. `handleAgentEnd`'s abort/requeue branches
		// (clients/runtime-agent-end.ts) read the ambient signal via
		// `getAmbientAbortSignal()`, not a parameter — exactly like
		// `agent_end`/`turn_end` already do around their own work — so an
		// ESC-aborted settle must set it here too, or every queued record
		// gets FORMATTED instead of requeued (an inversion of the #1642
		// harm this issue exists to fix) and the requeue branches become
		// production-unreachable.
		try {
			setAmbientAbortSignal(ctx?.signal);
			// #3576: the session this settle's drain runs in. `/new`, fork and
			// resume can land while the drain awaits its formatter; the refresh
			// below then belongs to a session that no longer exists.
			const settleSession = runtime.captureSessionGeneration();
			try {
				// #2430 item 3: the turn-boundary net runs BEFORE the drain, so a
				// file a path-less third-party tool changed is queued in time to be
				// formatted in this same settle rather than a run later. It
				// hash-checks the tracked-file set only — read-guard reads/writes,
				// widget diagnostic files, open LSP documents — and never walks the
				// workspace. Bounded on both axes (timeout + this ctx's abort) and
				// wrapped, because an advisory sweep must never cost the drain.
				await runObservedSettledSweepSafely(
					ctx,
					settleBranchEpoch,
					settleSession,
				);
				await runDeferredMutationDrain(ctx);
				// The drain just wrote formatted/autofixed bytes to files pi-lens
				// itself owns. Re-baseline them, or the NEXT settle reads our own
				// formatter output as unexplained third-party drift and requeues the
				// same files forever. #3576: with this session's read guard and
				// handled set only.
				await settleSession.guardedWrite(
					`observed-ledger-refresh:${ctx?.cwd ?? runtime.projectRoot}`,
					() => refreshObservedLedgerSafely(ctx),
				);
			} catch (drainErr) {
				// #1924 classified the stale-ctx case inline here. #1925 moved the
				// classifier and its record to clients/session-event-guard.ts, so
				// this site only declines to swallow it: rethrow, and the wrapper
				// around the registration skips the run and counts it.
				if (isStaleExtensionCtxError(drainErr)) throw drainErr;
				// Under the runner the two `…Safely` helpers above rethrow their own
				// crash into this catch, so ONE crash can leave two ledger subjects
				// (the inner site and this one). That is a test-path artifact and
				// deliberately not deduplicated: in production the inner catches
				// swallow, so this catch only ever sees a crash the drain itself
				// raised, and the record stays one row per real crash.
				surfaceHandlerCrash("agent_settled deferred_mutation_drain", drainErr, {
					dbg,
				});
			} finally {
				setAmbientAbortSignal(undefined);
				// #4124: the run is over, so the word index's incremental-serialize
				// memo (a second copy of its postings) is released once per run. After
				// the drain, whose formatted writes can still schedule a persist. This
				// session's index only: a concurrent secondary's settle must not drop
				// the primary's mid-run memo, and a session replaced while the drain
				// awaited owns a different index. Lazy and unawaited: a session that
				// never built an index never loads the module (the eager allowlist
				// stays as is), and a settle handler must not wait on an import. The
				// index is captured here, under the guards.
				const settledIndex = runtime.wordIndex;
				if (
					settledIndex &&
					settleSession.isCurrent() &&
					classifyOwnedSessionEmission(ctx, getStableSessionId(ctx)) ===
						"primary"
				) {
					void import("./clients/word-index.js")
						.then(({ releaseWordIndexMemoAtSettle }) =>
							releaseWordIndexMemoAtSettle(settledIndex),
						)
						.catch((err) =>
							surfaceHandlerCrash("word_index_memo_release", err, {
								dbg,
								rethrow: false,
							}),
						);
				}
			}
			const cwd = ctx?.cwd;
			void runQuietWindow({
				runtime,
				dbg,
				cwd,
				sessionId: getStableSessionId(ctx),
				ownerId: testRunnerDeliveryOwnerId,
			}).catch((err) => {
				// This is the only fire-and-forget site of the nine. Nothing awaits
				// this promise, so rethrowing here creates an unhandled rejection
				// that can terminate the pi host. The bounded row is the observable
				// for this site; production and the test runner must keep the host alive.
				surfaceHandlerCrash("quiet_window", err, { dbg, rethrow: false });
			});
			// #1123 item 4: dump active handles AFTER the quiet-window work is
			// scheduled — the #1097-class leak (a stray ref'd timer surviving
			// past settle) is only visible once whatever settle itself queued is
			// already in flight. No-op unless PI_LENS_DEBUG_HANDLES=1.
			dumpActiveHandles("agent_settled");
		} catch (settledErr) {
			setAmbientAbortSignal(undefined);
			throw settledErr;
		}
	};
	// #1925: #1924's inline stale-ctx guard moved onto the shared wrapper
	// (clients/session-event-guard.ts), so `agent_settled` is a consumer of
	// the central path rather than the one handler with its own copy of the
	// policy. Behavior is unchanged — the run is skipped and nothing throws
	// into the host — and the skip is now counted in the degradation ledger.
	pi.on(
		"agent_settled",
		wrapSessionEventHandler("agent_settled", onAgentSettled, { dbg }),
	);

	// #3611: retire this activation's scope once, with pi's shutdown reason.
	const retireOwnScope = (
		reason: string | undefined,
		sessionId: string | undefined,
		endingScope = scope,
	): void => {
		if (!endingScope) return;
		retireScope(endingScope, reason);
		logScopeTransition(endingScope, {
			transition: "shutdown",
			reason: endingScope.retiredBy(),
			sessionId,
			cwd: runtime.projectRoot,
		});
	};

	// --- Session shutdown: release all handles so subagent processes exit cleanly ---
	// The LSP idle-reset timer (240s) is unref'd but we cancel it explicitly here
	// so it does not fire after shutdown. resetLSPService shuts down any live clients.
	(pi as any).on("session_shutdown", (event: unknown, ctx: unknown) => {
		// A departed activation must not keep publishing to a footer its host has
		// already replaced; the clear is identity-checked, so a successor's
		// listener is untouched.
		clearWidgetChangeCallback(updateIssuesStatus);
		// #473: a concurrently-live in-process subagent session shutting down
		// (its sibling primary — the real parent — still active) must NOT run
		// the shared-infra teardown below: no LSP fleet shutdown, no idle-timer
		// cancel that the parent still relies on. Role-local cache observability
		// summary/cleanup is safe before the return; all shared-infra teardown
		// remains below and is skipped by a secondary.
		const stableSessionId = (() => {
			try {
				return (
					ctx as { sessionManager?: { getSessionId?: () => string } }
				)?.sessionManager?.getSessionId?.();
			} catch {
				return undefined;
			}
		})();
		// #2146 F1: read once, up here, so the classifier and the scoped
		// deregistration below both see the same value. A stale ctx must never
		// break teardown, so an unreadable cwd degrades to `undefined`, which
		// changes no verdict.
		const shutdownCwd = (() => {
			try {
				return (ctx as { cwd?: string })?.cwd;
			} catch {
				return undefined;
			}
		})();
		// #4554: the membership answers which session this leave is, and the shared
		// teardown belongs to the LAST one, whatever role each was classified as.
		// The stored role said `secondary` for every member here, so the primary's
		// own shutdown skipped it and nothing ever released the process's shared
		// infra.
		const leave = leaveLiveSession(stableSessionId);
		const isLastLiveMember = leave.isLast;
		const shutdownScope = leave.matched ? leave.scope : scope;
		// The member's own recorded role wins: the one this activation's start
		// classified IT as, not the last start's. The classifier's answer stands
		// for a leave this activation never recorded (a gap shutdown, #4106).
		const shutdownClassification: "primary" | "secondary" =
			leave.role === undefined
				? classifyOwnedSessionShutdown(ctx, stableSessionId, shutdownCwd)
				: leave.role === "primary"
					? "primary"
					: "secondary";
		// #4704: two facts with two owners. The primary REGISTRATION is per
		// primary: the leave of the session that holds it releases it, whatever
		// else is live, so its successor (a cross-root `/resume` included) is
		// admitted rather than declined behind a dead registration. A
		// superseded activation never holds its successor's (#4554 r5); one
		// that admitted none keeps the classifier's answer (#4106, #4113). The
		// process's shared INFRA is per process: only a leave that leaves no
		// session live in ANY activation tears it down. Every step of that
		// teardown is a no-op with nothing up, so a delayed leave after the
		// last one repeats nothing harmful.
		// The holder is the member whose start context the registration was
		// admitted with: the ownership identity, not the stable session id,
		// which a reload can re-register in another activation (#4554 r5).
		const holdsRegistration = leave.matched
			? isPrimarySessionOwner(leave.ctx)
			: !admittedPrimary && shutdownClassification === "primary";
		const runsSharedTeardown = leave.isLastInProcess;
		// The last live leave also releases a registration still held by a
		// session that can no longer leave (pi disposed it with no shutdown).
		const releasesRegistration =
			holdsRegistration || (leave.isLastInProcess && hasPrimaryRegistration());

		const shutdownEvent = event as
			| { reason?: string; targetSessionFile?: string }
			| undefined;
		const shutdownReason = shutdownEvent?.reason;
		// #3611/#4554 r5: handoff and member cleanup share the teardown's
		// existing retirement boundary, including a throwing store snapshot.
		try {
			// #3612 (D3): hand this scope's stores to the successor that
			// continues its conversation (`/reload`, `/fork`, `/clone`), before
			// any teardown below. This portion stays synchronous; the hook returns
			// its bounded writer-drain promise after teardown. The
			// slot's sidecar save is its fallback (a fork's parent sidecar).
			// #3881: a start still in flight never adopted; the slot left for it
			// is the conversation's state, so hand that on instead.
			// #4113: a start interrupted before pi-lens's handler ran has no mark
			// and no scope. Its shutdown is primary only with the gap's named key
			// (#4106), so the gap's name is the start reason it never saw. A
			// started activation holds its scope and stashes it, even in a gap
			// it does not own (a same-file second primary, R2: verify X1).
			// Handoff belongs to the departing primary, even with live siblings.
			// Handoff remains per activation even after shared ownership transfers.
			if (shutdownClassification === "primary") {
				const unstartedReason =
					startInFlight || shutdownScope !== undefined
						? undefined
						: (namedSuccessorReason() ?? expiredSuccessorReason());
				if (startInFlight || unstartedReason !== undefined) {
					if (startInFlight) startInFlight.shutDown = true;
					forwardHandoff({
						startReason: startInFlight ? startInFlight.reason : unstartedReason,
						reason: shutdownReason,
						sessionFile: getSessionFile(ctx),
						targetSessionFile: shutdownEvent?.targetSessionFile,
						sessionManager: getSessionManager(ctx),
					});
				} else if (
					shutdownScope &&
					stashHandoff(shutdownScope, {
						reason: shutdownReason,
						sessionFile: getSessionFile(ctx),
						targetSessionFile: shutdownEvent?.targetSessionFile,
						// #3819: a file-less successor finds this slot's ticket through
						// the session manager pi hands it.
						sessionManager: getSessionManager(ctx),
					}) &&
					// #4554 r6: the DEPARTING member's identity names its sidecar.
					// `runtime` is this module's process-wide coordinator, so its
					// telemetry identity is last-write-wins: once another activation
					// admitted a replacement it named THAT session, and this leave's
					// stores were written into the replacement's file. A leave this
					// activation recorded is the only one with a scope of its own to
					// save, which is the same membership identity the shared-teardown
					// decision uses.
					stableSessionId !== undefined &&
					leave.matched
				) {
					persistScope(
						shutdownCwd ?? process.cwd(),
						stableSessionId,
						shutdownScope,
					);
				}
			}

			// `primary` here means this session really was the primary — it left
			// while a sibling it never tore down was still live — so its own cache
			// records are labelled for what it was, never as a secondary's.
			const localRole =
				shutdownClassification === "secondary"
					? "concurrent-secondary"
					: "primary";
			// A departing primary leaves its persisted work for successor replay;
			// every other leave clears its turn partition (#3676). #4704: that is
			// the registration holder, whether or not the shared infra goes too.
			if (
				stableSessionId !== undefined &&
				shutdownCwd !== undefined &&
				!holdsRegistration
			) {
				cacheManager.clearTurnState(
					shutdownCwd,
					{
						kind: "pi",
						id: stableSessionId,
					},
					stableSessionId,
				);
				// #5999 S1: its delivery slot goes with it, or every ended subagent
				// would hold one of the project's slots until the window passed.
				updateDeliverySlot(shutdownCwd, stableSessionId, {
					staged: undefined,
					last: undefined,
				});
			} else if (stableSessionId !== undefined && shutdownCwd !== undefined) {
				// #5987 r2: its work beside another process's envelope sits in its
				// own partition; mark it for the in-process successor's claim.
				cacheManager.departTurnStatePartition(shutdownCwd, stableSessionId);
			}
			emitCacheUsageSummaryAtSessionEnd(stableSessionId, localRole);
			clearCachePrefixSession(stableSessionId, localRole);
			// #3613: its per-turn records end with it.
			runtime.forgetTurnSession(stableSessionId);
			// #5770: so do its retained injections; with `retainMaxSessions: 0` no
			// LRU eviction would ever drop them while the activation lives on.
			injectionLedger.clearSession(stableSessionId);
			// The counter counts LIVE secondaries; a primary leaving first is not a
			// secondary departure.
			if (shutdownClassification === "secondary")
				decrementSecondarySessionCount();
			// #2129 review F3: a departed primary's registration must not outlive
			// it. Root identity made a stale `activeRoot` decisive: without this,
			// once root A's primary ended, every later start in root B would
			// classify `secondary-root` forever. #3662: a replacement reason
			// leaves the slot pending for its successor. #3855: and names it by
			// the key its start will compute. Read after the stash or forward
			// above, which bind a file-less successor's ticket.
			if (releasesRegistration)
				releasePrimarySession(
					shutdownReason,
					successorStartKey({
						reason: shutdownReason,
						sessionFile: getSessionFile(ctx),
						targetSessionFile: shutdownEvent?.targetSessionFile,
						sessionManager: getSessionManager(ctx),
					}),
				);
			if (!runsSharedTeardown) {
				// #2130: scoped deregistration. A secondary's shutdown must never run
				// `deregisterInstance()` — the process lives on and the primary still
				// owns the entry. End only THIS activation's own hold (#3849): the
				// root leaves the entry only when no other holder, the host's
				// primary record included, still lists it. A secondary in the
				// primary's own directory added nothing and removes nothing, and a
				// hold the registry already ended is a documented no-op inside
				// `deregisterInstanceRoot`.
				//
				// #2130 round 2: the call is now QUEUED, so it lands behind this
				// session's own `void registerInstanceRoot(cwd)` from the declined
				// start above rather than racing ahead of it and leaving the temp
				// root behind. Fire and forget is still correct — the tail owns the
				// ordering, and teardown must not block on a registry write.
				if (
					ownedSecondaryRoot !== undefined &&
					shutdownClassification === "secondary"
				) {
					const releasedRoot = ownedSecondaryRoot;
					// #4596: the queued deregistration can still reject (the residual
					// the registry's own fs failures do not cover). Teardown must not
					// fail on it, and the root then stays registered, so the rejection
					// is recorded at the registry's owner with the root it held rather
					// than swallowed.
					void deregisterInstanceRoot(releasedRoot, secondaryRootHolder).catch(
						(err: unknown) => {
							recordRootDeregistrationFailure(
								releasedRoot,
								secondaryRootHolder,
								err,
							);
						},
					);
				}
				dbg(
					shutdownClassification === "secondary"
						? "session_shutdown: concurrent secondary — skipping shared-infra teardown"
						: "session_shutdown: not the last live session — skipping shared-infra teardown",
				);
				return;
			}
			if (shutdownClassification === "secondary") {
				// #4554: the last member is a session classified secondary, so the
				// shared teardown runs on its behalf. One bounded record names that
				// (the shared branch's own records describe the PRIMARY's infra).
				logSharedTeardownForSecondarySession({
					sessionId: stableSessionId,
					cwd: shutdownCwd ?? runtime.projectRoot,
				});
			}
			const shutdownBudgetKey =
				shutdownReason === "quit"
					? "session_shutdown_quit"
					: "session_shutdown";
			// Start this before synchronous teardown so writes emitted by the teardown
			// itself join the same serialized writer drain. Returning the promise keeps
			// pi's awaited shutdown boundary without delaying synchronous lifecycle work
			// for existing embedders that call handlers directly.
			const shutdownDeadline =
				Date.now() + HOOK_WALL_BUDGET_MS[shutdownBudgetKey];
			const ndjsonDrain = flushAllNdjsonWriters();

			const switchesSessionFile =
				typeof shutdownEvent?.targetSessionFile === "string" &&
				shutdownEvent.targetSessionFile.length > 0;
			if (
				switchesSessionFile ||
				shutdownReason === "quit" ||
				shutdownReason === undefined
			) {
				endSituationalToolTelemetry();
			}

			cancelLSPIdleReset();
			// Registration intent ends synchronously; quit leaves row removal to
			// the exit listener after the awaited registry join (#6081).
			// #5699: on a quit the entry outlives this call while LSP children
			// are held; the exit hook removes it once their kills are confirmed.
			deregisterInstance({
				processExiting: shutdownReason === "quit",
				deadlineAt: shutdownDeadline,
			});
			// #2467: no analyzer bootstrap may START loading from here on. A demand
			// already in flight keeps its promise and still settles — the gate is
			// checked only when no flight exists. Nothing is spawned, which is what
			// AGENTS.md's #234 teardown rule requires of a session_shutdown-time
			// call; a replacement session re-arms the gate at its session_start.
			markAnalyzerBootstrapShutdown();
			// processExiting: the loop is closing here — killing LSP servers must NOT
			// spawn taskkill, or libuv aborts on uv_async_send to the closing loop
			// (Assertion !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c) — seen
			// on `pi update`. Direct handle-kill only. Grandchildren behind a
			// shell/.cmd wrapper are NOT reaped by the OS (Windows does not kill
			// children when a parent dies) — they rely on stdin EOF, LSP
			// `initialize.processId` self-watchdog compliance, and the #449/#472
			// cross-process instance registry's orphan reaper as the backstop (#472).
			resetLSPService({
				fast: true,
				processExiting: true,
				reason: "session_shutdown",
			});
			// S2d (gap 5, #1432 review): one session_end_bus_rollup row per event
			// name with any activity this session — same primary-only placement as
			// the shared-infra teardown above (a concurrent secondary already
			// returned before reaching here), since the rollup counters are
			// process-wide module state a live secondary would still need.
			emitBusEventRollupAtSessionEnd(runtime.projectRoot);
			// #3873 O5: the fence side of the same rollup. The bus row proves
			// `skipped_stale_session`; this one gives each generation fence its
			// guarded and dropped counts, so zero drops is distinguishable from
			// a fence nothing exercised.
			emitFenceRollupAtSessionEnd(runtime.projectRoot);
			emitVerifiedPathAttributionRollup(runtime.projectRoot);
			// #2249: same primary-only placement — one concurrent_session_bind_rollup
			// row summarizing this session's declined binds by classification, a
			// no-op when none occurred.
			emitConcurrentSessionBindRollupAtSessionEnd(runtime.projectRoot);
			// #1123 item 4: dump active handles AFTER teardown — whatever is still
			// alive at this point is exactly what would keep a --print/--no-session
			// process from exiting (the #1097 lesson: what survives IS the leak).
			// No-op unless PI_LENS_DEBUG_HANDLES=1.
			dumpActiveHandles("session_shutdown");
			return bounded(
				shutdownReason === "quit"
					? Promise.all([settleRegistryWritesBeforeExit(), ndjsonDrain]).then(
							() => undefined,
						)
					: ndjsonDrain,
				{
					ms: shutdownDeadline - Date.now(),
					signal: undefined,
					hook: "session_shutdown",
					label: "ndjson-writers",
				},
			);
		} finally {
			// A non-last leave keeps the activation current for its siblings,
			// and gives its session id back to the lookup (#4965).
			if (isLastLiveMember)
				retireOwnScope(shutdownReason, stableSessionId, shutdownScope);
			else if (leave.scope) unbindScope(leave.scope);
		}
	});

	// --- Prompt-cache response-side usage observability (#1018) ---
	// On each assistant message_end, append ONE `cache_usage` latency record with
	// the provider-reported token/cost breakdown. The handler never throws out
	// to the host.
	pi.on("message_end", (event: unknown, ctx: unknown) => {
		if (!lensEnabled) return;
		try {
			const sessionId = getStableSessionId(ctx);
			// #1956: a CONFIRMED-stale ctx has no stable session id, so the
			// cache_usage row below writes unattributed. That is right — the
			// `message` payload is valid provider token/cost data and must
			// keep writing; skipping it would lose real usage numbers. The
			// lost attribution is still a degrade, and one a session
			// replacement can repeat for every queued message_end, so it is
			// counted through the bounded ledger (`cache-usage-attribution-
			// stale`, subject `message_end`; durable `degradation_ledger`
			// rows at the first and power-of-two milestones). Never a skip,
			// and never recorded for a LIVE ctx that merely lacks a session
			// id — `probeCtxActive` returning `false` is the proof.
			const ctxActive = probeCtxActive(ctx);
			const staleCtx = ctxActive === false;
			if (ctxActive === true) {
				noteLiveMessageEndSessionId(sessionId);
			}
			logCacheUsage((event as { message?: unknown })?.message, dbg, {
				sessionId,
				sessionRole: classifyOwnedSessionEmission(ctx, sessionId),
				turnIndex: runtime.turnIndex,
			});
			if (staleCtx) {
				const degradation = {
					kind: "cache-usage-attribution-stale",
					subject: "message_end",
					reason:
						"message_end met a stale extension ctx; cache_usage row wrote without a stable session id",
					metadata: {
						sessionId: getLastLiveMessageEndSessionId() ?? "unknown",
					},
				};
				// Keep the stale-only guard narrow: live and inconclusive probes
				// must not be classified as attribution loss.
				// The cache_usage row is priority; this is best-effort.
				incrementDegradationCount(degradation);
			}
		} catch (err) {
			// #2884 class sweep: the ninth member. The issue's grep looked for
			// `… crashed: ` and this one says `handler error`, so it was not in
			// the table — same shape, same fix.
			surfaceHandlerCrash("message_end", err, { dbg });
		}
	});

	// --- Inject turn-end findings into next agent turn ---
	// jscpd, madge, and turn-end delta results are cached at turn_end and consumed here
	// via the context event, which fires before each provider request.
	// Placement (#1016, #3693): never prepend at index 0. Prepending flipped
	// messages[0] every turn, which invalidated the entire prompt-cache prefix on
	// EVERY prefix-caching provider (Anthropic, Bedrock, AND OpenAI — all key the
	// cache on the exact token prefix). When the last message is a plain user
	// prompt, the findings are APPENDED to that prompt's own content (copy on
	// write), so the prior conversation AND the prompt's text stay a byte-stable
	// prefix and the transcript keeps a single trailing `user` message — the
	// cache breakpoint and the historical fe0ed5da guarantee that input is never
	// empty (existingMessages are always preserved, never dropped). #1016's
	// earlier splice-before-final placement is retired (#3693).
	//
	// The `context` event fires before EVERY provider/LLM call, not just at turn
	// boundaries (clients/agent-nudge.ts), so mid-agentic-loop the trailing message
	// is often a `tool_result` — which MUST stay immediately adjacent to the
	// assistant message carrying its matching `tool_use`/`tool_calls`, across all of
	// Anthropic, Bedrock, and OpenAI (a 400 otherwise). The trailing-role guard
	// (isPlainUserPrompt) therefore only appends to the last message when it is a
	// plain user prompt; otherwise it APPENDS after the whole transcript, which both
	// preserves that adjacency and is still fully cache-friendly (the entire prior
	// transcript stays an untouched prefix).
	const isPlainUserPrompt = (msg: {
		role: string;
		content: unknown;
	}): boolean => {
		if (msg.role !== "user") return false;
		if (typeof msg.content === "string") return true;
		if (!Array.isArray(msg.content)) return false;
		return !msg.content.some(
			(block) =>
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "tool_result",
		);
	};
	const appendToUserPromptContent = (
		content: string | unknown[],
		injectedText: string,
	): string | unknown[] => {
		if (typeof content === "string") {
			return content.length > 0
				? `${content}\n\n${injectedText}`
				: injectedText;
		}
		return [...content, { type: "text", text: injectedText }];
	};
	// #4631: pi splits the request transform in two. A `context` handler sees
	// the conversation WITHOUT its system messages, and a changed list makes pi
	// rebuild one merged system head from every system message
	// (`restoreSystemMessages` in the host's core/extensions/runner). A transcript
	// carrying a mid-list system message — pi appends one whenever prompt sections
	// or tools change, which `pi_lens_activate_tools` and a reload both do — then
	// got a head the provider had never cached, so every injecting turn missed the
	// prompt cache (#4631: 22.8k cacheRead on injecting turns against 212k+ on
	// quiet ones). `context_with_system` receives the full transcript and its
	// returned list is used verbatim, so the head stays byte-identical; pi-lens
	// injects from that hook alone.
	type ContextEventMessages = Array<{ role: string; content: unknown }>;
	const injectIntoRequest = async (
		event: { messages?: ContextEventMessages } | unknown,
		ctx: { cwd?: string; model?: { api?: unknown } },
	) => {
		// #1018: context telemetry deliberately runs even when the lens or its
		// injection toggle is off, so an A/B run has a no-injection observation.
		const existingMessages =
			(event as { messages?: ContextEventMessages })?.messages ?? [];
		const prefixSessionId = getStableSessionId(ctx);
		const sessionRole = classifyOwnedSessionEmission(ctx, prefixSessionId);
		// #1938: `observeCachePrefix` still owns the unbounded, always-accurate
		// `cache_prefix_break` signal below. Its return value used to be threaded
		// into `observeCacheContext` as `prefixObservation`, but that field was
		// removed there (see the cache-observability.ts module doc) — the call
		// stays for its `cache_prefix_break` side effect only.
		observeCachePrefix(
			existingMessages,
			runtime.turnIndex,
			prefixSessionId,
			sessionRole,
			dbg,
		);
		const effectiveInjectionEnabled = lensEnabled && contextInjectionEnabled;
		let telemetryLogged = false;
		const logContextObservation = (
			resultMessages: Array<{ role: string; content: unknown }>,
			placement: CacheContextPlacement,
			// #1071: the per-source slices ARE the telemetry input. The source
			// name list and the flat message list are both derived from them
			// inside observeCacheContext, so this call site cannot report a
			// source that contributed nothing.
			injectionSlices: ReadonlyArray<CacheContextInjectionSlice>,
			// #4743: where pi-lens spans begin in `resultMessages`, new or
			// retained, so the next request's divergence can name a dropped one.
			injectedPositions: readonly number[] = [],
			retention?: CacheContextRetention,
		) => {
			if (telemetryLogged) return;
			telemetryLogged = true;
			observeCacheContext({
				existingMessages,
				resultMessages,
				sessionId: prefixSessionId,
				sessionRole,
				turnIndex: runtime.turnIndex,
				injectionEnabled: effectiveInjectionEnabled,
				injectionSlices,
				placement,
				// #4631: this observation came from the full-transcript request
				// hook, never the `context` hook that filters system messages out.
				injectionHook: "context_with_system",
				injectedPositions,
				...(retention ? { retention } : {}),
				dbg,
			});
		};
		try {
			const cwd = ctx.cwd ?? process.cwd();
			turnFindings.settle(findingReader(ctx as ExtensionContext));

			if (!effectiveInjectionEnabled) {
				// #4743: injection switched off mid-session also stops re-sending
				// what was retained, so no request carries pi-lens bytes while off.
				// Unconditional (a Map delete): the API default is resolved only past
				// this return, so a lens-off request never logs its row (#5770).
				injectionLedger.clearSession(prefixSessionId);
				logContextObservation(existingMessages, "none", []);
				return;
			}

			// #6109: the endpoint the evidence rule compares against, read the same
			// way the cache records read it.
			const hostIdentity = readHostModelIdentity(ctx);
			// #4743: off, the ledger is neither read nor written, and the request is
			// exactly what it was without the flag. #5770, #5852: unset, it is on
			// for the API, provider and base URL THIS request's model reports
			// (`ctx.model` is the host's live model, so a mid-session switch
			// changes the answer at the next request); the flag and
			// `contextInjection.retain` decide alone. #6109: and on once this
			// session's own usage records prove the provider serves cached prompts,
			// which is the only evidence a self-hosted engine behind a public
			// hostname leaves.
			const retainInjections = resolveRetainInjections(
				resolvePiLensFlagWithSource(
					"lens-retain-injections",
					pi.getFlag("lens-retain-injections"),
					globalConfig,
					loadPiLensProjectConfig(runtime.projectRoot),
				),
				ctx.model,
				prefixSessionId,
				observedProviderCacheHit(
					prefixSessionId,
					hostIdentity.provider,
					hostIdentity.model,
					sessionRole,
				),
			);
			const ledger = retainInjections ? injectionLedger : undefined;

			// #4743 (`--lens-retain-injections`): put back what earlier requests of
			// this session injected, byte for byte and where it sat, BEFORE this
			// request adds anything. Rendered text only: no record is read or
			// consumed for it. Off, `base` is pi's own list.
			const rebuilt = ledger?.rebuild(
				prefixSessionId,
				existingMessages,
				appendToUserPromptContent,
				(message, level) => notifyUi(ctx, message, level),
			);
			const base = rebuilt?.messages ?? existingMessages;
			const retention = (
				retainedNew: boolean,
				declined?: string,
			): CacheContextRetention | undefined =>
				rebuilt
					? {
							reemitted: rebuilt.reemitted,
							reemittedBytes: rebuilt.reemittedBytes,
							pruned: rebuilt.pruned,
							retainedNew,
							...((declined ?? rebuilt.declined)
								? { declined: declined ?? rebuilt.declined }
								: {}),
						}
					: undefined;
			const retainedPositions = rebuilt?.retainedPositions ?? [];
			const contributeBase = () =>
				base === existingMessages ? undefined : { messages: base };

			// #4943: the turn end's own expression for its session
			// (`deliverySessionId`), so this request takes only what its own
			// session's turn end staged. The test-runner slot is keyed the same
			// way (`firedSessionId`): a concurrent secondary never pins
			// `telemetrySessionId`, so that id would read its own delivery as
			// another session's (#4961 review F1).
			const readerSessionId = prefixSessionId ?? runtime.telemetrySessionId;
			const lastMessage = existingMessages[existingMessages.length - 1];
			// #5792: the guidance record is the writing session's, like the turn-end
			// slot above; `telemetrySessionId` is the coordinator's id, the one its
			// `session_start` stamped.
			const sessionGuidance = consumeSessionStartGuidance(cacheManager, cwd, {
				sessionId: readerSessionId,
				coordinatorId: runtime.telemetrySessionId,
			});
			const testFindings = consumeStagedTestRunnerFindings({
				cwd,
				sessionId: readerSessionId,
				ownerId: testRunnerDeliveryOwnerId,
				cacheManager,
				runtime,
			});
			// #4631 round 5 (F3): drain the nudge for the scope THIS request
			// belongs to, not the activation-wide `scope` above. `session_start`
			// reassigns that variable (both the primary and the declined-secondary
			// arms), and this consume runs in `context_with_system` — the
			// LAST phase of the host's `emitContext`, after every other extension's
			// `context` handler has been awaited. A concurrent in-process session
			// start (#473) landing in that window used to reassign `scope`, so this
			// request drained the OTHER session's advisories into its own messages
			// and the owning session lost them. `liveSessionMembers` records each
			// session's own scope at its start (#4554), and this is the same
			// identity `leaveLiveSession` reads; `scopeOfSession` keeps the
			// activation-wide scope as the fallback for a session it never recorded.
			const agentNudge = consumeAgentNudge(
				dbg,
				scopeOfSession(prefixSessionId),
			);
			const sourceMessages = [
				{
					source: "session-guidance" as const,
					messages: sessionGuidance?.messages ?? [],
				},
				{
					source: "test-findings" as const,
					messages: testFindings?.messages ?? [],
				},
				{
					source: "agent-nudge" as const,
					messages: agentNudge?.messages ?? [],
				},
			].filter((source) => source.messages.length > 0);
			const injectedMessages = sourceMessages.flatMap(
				(source) => source.messages,
			);
			if (injectedMessages.length === 0) {
				logContextObservation(
					base,
					"none",
					[],
					retainedPositions,
					retention(false),
				);
				return contributeBase();
			}

			// Empty transcript (no turns yet): fall back to prepend semantics —
			// there is no trailing user message to sit before, and we must never
			// emit empty input (fe0ed5da: OpenAI Responses fails on empty input).
			if (existingMessages.length === 0) {
				const resultMessages = [...injectedMessages];
				logContextObservation(resultMessages, "prepend", sourceMessages, [0]);
				return { messages: resultMessages };
			}

			// The placement rule reads pi's own last message. With retention on,
			// `base` ends with that same message too: a retained span after it is
			// an "after" entry, which only a non-prompt last message gets, so the
			// prompt path below never meets one.
			const lastPosition = base.length - 1;
			// #4743: a retained injection says in its own bytes that it is a
			// snapshot, so the label is part of what every later request repeats.
			const snapshotLabel = ledger ? retainedSnapshotLabel() : undefined;

			// Mid-loop the tail can be a tool_result (or assistant/tool) message;
			// inserting before it would break tool_use↔tool_result adjacency. Only
			// splice before the last message when it is a plain user prompt.
			if (!isPlainUserPrompt(lastMessage)) {
				// Append after the whole transcript — pure append preserves the
				// adjacency AND leaves the entire prior transcript as an untouched
				// cache prefix.
				const labelled = snapshotLabel
					? injectedMessages.map((message, index) =>
							index === injectedMessages.length - 1
								? {
										...message,
										content: `${message.content}\n\n${snapshotLabel}`,
									}
								: message,
						)
					: injectedMessages;
				const declined = rebuilt?.retain({
					kind: "after",
					messages: labelled,
				});
				// A declined injection is not repeated, so it must not say it is.
				const delivered = declined ? injectedMessages : labelled;
				const resultMessages = [...base, ...delivered];
				logContextObservation(
					resultMessages,
					"append",
					sourceMessages,
					[...retainedPositions, base.length],
					retention(rebuilt !== undefined && declined === undefined, declined),
				);
				return { messages: resultMessages };
			}

			const joinedText = injectedMessages.map((m) => m.content).join("\n\n");
			if (!joinedText) {
				logContextObservation(
					base,
					"none",
					[],
					retainedPositions,
					retention(false),
				);
				return contributeBase();
			}
			const labelledText = snapshotLabel
				? `${joinedText}\n\n${snapshotLabel}`
				: joinedText;
			const declined = rebuilt?.retain({
				kind: "user-text",
				text: labelledText,
			});
			// A declined injection is not repeated, so it must not say it is.
			const injectedText = declined ? joinedText : labelledText;

			const lastBaseMessage = base[lastPosition] ?? lastMessage;
			const updatedLastMessage = {
				...lastBaseMessage,
				content: appendToUserPromptContent(
					lastBaseMessage.content as string | unknown[],
					injectedText,
				),
			};

			const resultMessages = [...base.slice(0, -1), updatedLastMessage];
			logContextObservation(
				resultMessages,
				"append-to-last-user",
				sourceMessages,
				[...retainedPositions, lastPosition],
				retention(rebuilt !== undefined && declined === undefined, declined),
			);
			return { messages: resultMessages };
		} catch (err) {
			// The stale-ctx class has ONE classifier and one record, in
			// clients/session-event-guard.ts. Rethrow BEFORE the fallback
			// observation (#1929): a session that no longer exists must not
			// leave a "no injection" cache-context row behind, and the
			// wrapper's own record is the accurate one.
			if (isStaleExtensionCtxError(err)) throw err;
			if (!telemetryLogged) logContextObservation(existingMessages, "none", []);
			dbg(`context event error: ${err}`);
		}
	};
	// #1929: `context_with_system` is reachable with a ctx the SDK already
	// invalidated, exactly like the five handlers #1925 wrapped. It cannot use the
	// void wrapper because the host CONSUMES its return value on the live path, so
	// it uses the value-returning variant and states its own stale-path answer
	// below. Before this, a stale ctx surfaced as `context event error: …`,
	// indistinguishable from a real handler bug, and counted nothing.
	const contextInjectionGuard = {
		dbg,
		// #1929: a dead ctx means pi-lens contributes NOTHING to this request.
		// `undefined` is that answer, and is what the non-injecting paths above
		// already return, so the host keeps its own message list byte-for-byte.
		// Never a half-built injection: the consume* calls that feed one have side
		// effects and may not have run.
		onStaleResult: () => undefined,
	};
	// biome-ignore lint/suspicious/noExplicitAny: pi.on("context_with_system") overload has TS resolution bug
	(pi as any).on(
		"context_with_system",
		wrapSessionEventHandlerWithResult(
			"context_with_system",
			(
				event: { messages?: ContextEventMessages } | unknown,
				ctx: { cwd?: string },
			) => injectIntoRequest(event, ctx),
			contextInjectionGuard,
		),
	);
}

/**
 * pi calls this with one argument. The built package's entry
 * (scripts/dist-entry/index.mjs) passes its own SDK import as the second,
 * because pi's loader serves the SDK only to that file, not to the core that
 * Node loads (#6473).
 */
export default function (
	pi: ExtensionAPI,
	loadHostSdk = () => import("@earendil-works/pi-coding-agent"),
) {
	return runInConsoleCaptureWindow(() => activateExtension(pi, loadHostSdk));
}

// #1434: the import graph has finished evaluating, so the module window closes
// here. Everything after this point is host-owned execution, until one of
// pi-lens's own entry points opens its own window. This must stay the last
// statement in index.ts.
closeModuleLoadConsoleWindow();
