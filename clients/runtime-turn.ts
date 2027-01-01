import {
	type ActionableWarningsReport,
	type ActionableWarningsAdvisoryFilterResult,
	buildActionableWarningsReport,
	formatActionableWarningsAdvisory,
	publishActionableWarningsReport,
	writeDeferredActionableWarningsReport,
} from "./actionable-warnings.js";
import { type PathKey, diskPathForSyscall } from "./path-types.js";
import { logActionableWarningsEvent } from "./actionable-warnings-logger.js";
import {
	appendCodeQualityWarningsHistory,
	buildCodeQualityWarningsReport,
	formatCodeQualityWarningsAdvisory,
	writeCodeQualityWarningsReport,
} from "./code-quality-warnings.js";
import {
	type CacheEntry,
	fromTurnStateKey,
	type ModifiedRange,
	turnStateFile,
} from "./cache-manager.js";
import {
	releaseDeletedTestHolds,
	retireSettledGitGuardRecord,
} from "./git-guard.js";
import { readDeliverySlot } from "./turn-end-deliveries.js";
import { logCascade } from "./cascade-logger.js";
import {
	isUnderDir,
	normalizeMapKey,
	pathsEqual,
	toDisplayPath,
} from "./path-utils.js";
import { compareOrdinal } from "./string-utils.js";

import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import { displayedMessage } from "./finding-identity.js";
import {
	admitsProjectWideFindings,
	formatCacheAgeLabel,
} from "./finding-delivery-gate.js";
import {
	getFullScanWallClockMs,
	isWorkspaceSweepActive,
	runWhenWorkspaceSweepIdle,
	SWEEP_IDLE_SAFETY_MARGIN_MS,
} from "./lsp/workspace-sweep-hold.js";
import { isTestRoleCollateral } from "./collateral-test-role.js";
import type { TrivyResult } from "./trivy-client.js";
import { isSecretWarning, secretLocationKey } from "./secret-findings.js";
import { runTurnEndDeadCode } from "./turn-end/lanes/dead-code.js";
import { govulncheckLane } from "./turn-end/lanes/govulncheck.js";
import { runTurnEndKnip } from "./turn-end/lanes/knip.js";
import { checkTurnEndCircularImports } from "./turn-end/lanes/madge.js";
import { secretsLane } from "./turn-end/lanes/secrets.js";
import { renderTrivySections } from "./turn-end/lanes/trivy.js";
import type { ProjectScanTurn } from "./turn-end/project-scan.js";
import type { TurnEndDeps } from "./turn-end/deps.js";
import { deliver, fit } from "./turn-end/delivery.js";
import {
	settleTurn,
	type TakenByTurn,
	type TurnExit,
	type TurnWorklist,
} from "./turn-end/settle.js";
import type { TurnEndLaneContext } from "./turn-end/lane.js";
import { startTurnEndTests } from "./turn-end/test-runs.js";
import {
	currentReplayPart,
	type ReplayPart,
	resyncCommitGateForReadOnlyTurn,
	retireRenderedWidgetDemotions,
	settleRecordedBlockers,
	sweepRecordedBlockers,
	takeResolvedBlockerLines,
} from "./turn-end/blockers.js";
import { takeLateAnswers } from "./turn-end/late-answers.js";
import { tellLateRunners } from "./turn-end/late-runners.js";
import { type TurnEndHold, TurnEndMessage } from "./turn-end/message.js";
import { settleTurnCascade } from "./turn-end/cascade.js";
import { nextOrderTurn } from "./session-scope.js";
import {
	PROJECT_DIAGNOSTICS_CACHE_VERSION,
	writeProjectDiagnosticsDeltaReport,
} from "./project-diagnostics/cache.js";
import { projectCodeAdmission } from "./project-code-admission.js";
import type { ProjectDiagnostic } from "./project-diagnostics/types.js";
import { logLatency } from "./latency-logger.js";
import {
	getLspBudgetIdleTimeoutMs,
	shouldShortenLspIdleTimeout,
} from "./lsp-budget.js";
import { updateHeartbeat } from "./instance-registry.js";
import { RUNTIME_CONFIG } from "./runtime-config.js";
import { capTurnEndMessage } from "./turn-end/message-cap.js";
import { isSubagentSession } from "./subagent-mode.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import type { TurnStateOwner } from "./cache-manager.js";
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
// #2001/#2002: collect-later delivery for slow auxiliary LSP servers.
import { getLSPService } from "./lsp/capabilities.js";
import { hasStoredLateAnswer } from "./late-answer-drain.js";
import {
	type PersistentReverifyResult,
	runPersistentReverify,
} from "./persistent-reverify.js";
import {
	forgetCascadePendingNeighbor,
	listCascadePendingNeighbors,
} from "./cascade-format.js";
import {
	applyPushedFindingPolicyByFile,
	filterFindingsByDisposition,
} from "./dispatch/finding-policy.js";
import {
	IMPORT_RECHECK_WAIT_MS,
	recheckBlockersOfChangedImports,
} from "./blocker-recheck.js";
import { pendingRunnerFindingsSize } from "./dispatch/pending-runner-findings.js";
import { lateFindingKey } from "./dispatch/utils/lsp-diagnostics.js";
// #1631 review V2: moved to its own leaf module so a low-level store
// (widget-state.ts) can use the marker without importing this orchestrator —
// see clients/stale-marker.ts's doc comment.
import { incrementDegradationCount } from "./degradation-ledger.js";
import { getAmbientAbortSignal } from "./safe-spawn.js";
import { getActiveSessionId } from "./session-lifecycle.js";
import { bounded } from "./deadline-utils.js";
import { timerDelay } from "./env-utils.js";
import { HOOK_WALL_BUDGET_MS } from "./hook-budgets.js";

// LSP idle reset scheduling — prevents thrashing by delaying shutdown
let lspIdleResetTimeout: ReturnType<typeof setTimeout> | null = null;
// #1618: set while this timer's fire is deferred behind an in-flight
// workspace sweep (see `scheduleLSPIdleReset`'s `isWorkspaceSweepActive`
// branch). `cancelLSPIdleReset` must be able to cancel THIS too — otherwise
// an active-editing turn that cancels idle reset while a sweep is still
// running would have it silently resurrected once the sweep finishes, even
// though the session is no longer idle.
let pendingSweepRearm: { cancelled: boolean } | null = null;

function emitIdleResetReporterWarning(reportErr: unknown): void {
	try {
		process.emitWarning(
			`pi-lens LSP idle reset error reporter failed: ${reportErr}`,
			{ code: "PI_LENS_LSP_IDLE_RESET_REPORTER_FAILED" },
		);
	} catch {
		// Preserve the detached-timer invariant: this path must never crash.
		void reportErr;
	}
}

function reportIdleResetError(
	onError: ((err: unknown) => void) | undefined,
	err: unknown,
): void {
	try {
		onError?.(err);
	} catch (reportErr) {
		emitIdleResetReporterWarning(reportErr);
	}
}

/**
 * The ONE session idle-reset timer: it replaces any timer already pending, and
 * `cancelLSPIdleReset` cancels it. Two hosts arm it: `handleTurnEnd` on a pi
 * turn end, and since #5700 the MCP host after every tool call (a client that
 * never sends `pilens_turn_end` still idles).
 */
export function scheduleLSPIdleReset(
	resetFn: () => void,
	delayMs: number,
	options: {
		isCurrentSession?: () => boolean;
		/**
		 * #2157 fix round 2: an idle-reset timer armed by a SECONDARY session
		 * (e.g. a subagent evaluation, `isSubagentSession()`) must not tear down
		 * a PRIMARY session's shared LSP fleet. `isCurrentSession` alone cannot
		 * catch this — it only asks whether THIS evaluation's own session
		 * generation moved on, which stays true for the secondary's own
		 * generation for its whole (shortened) delay while it fires against the
		 * fleet the primary is actively using. Mirrors the
		 * `pipeline_crash`-reset gate in `runtime-tool-result.ts`
		 * (`getActiveSessionId()` vs `runtime.telemetrySessionId`): undefined
		 * primary (no registration yet) is fail-safe "belongs to primary", same
		 * as today's un-gated behavior.
		 */
		isPrimarySession?: () => boolean;
		onError?: (err: unknown) => void;
	} = {},
): void {
	// Clear any pending reset to avoid multiple timers. #1618: also cancel a
	// rearm still waiting on a prior sweep's hold — otherwise re-scheduling
	// here (this call) leaves that OLD waiter armed too, and the sweep's
	// eventual release would fire a SECOND, independent `scheduleLSPIdleReset`
	// alongside this fresh one.
	if (lspIdleResetTimeout) {
		clearTimeout(lspIdleResetTimeout);
	}
	if (pendingSweepRearm) {
		pendingSweepRearm.cancelled = true;
		pendingSweepRearm = null;
	}
	lspIdleResetTimeout = setTimeout(() => {
		lspIdleResetTimeout = null;
		// #1618: a full workspace sweep (`lens_diagnostics mode=full`) grants
		// itself a wall-clock ceiling that can outlive this timer's delay — this
		// used to fire straight into an in-flight sweep and destroy the very
		// service the sweep was actively touching, mislabeling every file the
		// sweep had not yet reached as budget exhaustion. Defer instead of
		// firing: re-arm a FRESH `delayMs` timer once the sweep releases its
		// hold, rather than resuming a countdown that's already elapsed (which
		// would fire the instant the hold releases) or destroying mid-sweep.
		if (isWorkspaceSweepActive()) {
			const rearmToken = { cancelled: false };
			pendingSweepRearm = rearmToken;
			runWhenWorkspaceSweepIdle(() => {
				if (rearmToken.cancelled) return;
				if (pendingSweepRearm === rearmToken) pendingSweepRearm = null;
				scheduleLSPIdleReset(resetFn, delayMs, options);
			});
			return;
		}
		try {
			if (options.isCurrentSession && !options.isCurrentSession()) {
				return;
			}
			if (options.isPrimarySession && !options.isPrimarySession()) {
				return;
			}
			resetFn();
		} catch (err) {
			// Detached timers run outside a pi event boundary. They must never crash
			// the extension process (for example if a host UI object was invalidated
			// by session replacement before the timer fired).
			reportIdleResetError(options.onError, err);
		}
	}, delayMs);
	// unref so this timer does not prevent the process from exiting naturally
	// (critical for subagent / --mode json -p usage where the process should
	// exit after completing its work, not wait 240 seconds for this to fire)
	lspIdleResetTimeout.unref();
}

// #1618 acceptance criterion 6: FULL_SCAN_WALL_CLOCK_MS (the full-sweep wall
// clock ceiling, `tools/lens-diagnostics.ts`) must stay under EVERY idle
// reset delay this module can arm — derived, not asserted, so the constants
// can't drift back into a relationship where a still-running sweep can
// outlive the timer. The AC1 hold above already makes a mid-sweep fire
// impossible regardless of this margin; this is defense in depth against a
// future caller that touches the LSP service outside
// `runWorkspaceDiagnostics`' hold. `SWEEP_IDLE_SAFETY_MARGIN_MS` is
// single-sourced from `workspace-sweep-hold.ts`, which also uses it for its
// own max-hold-age failsafe — one tunable, not two.
const DEFAULT_LSP_IDLE_RESET_MS = 240_000;

function sweepDerivedFloorMs(): number {
	return getFullScanWallClockMs() + SWEEP_IDLE_SAFETY_MARGIN_MS;
}

/** The normal (non-subagent, non-budget-pressured) idle-reset delay. */
function getBaseLspIdleResetMs(): number {
	return Math.max(DEFAULT_LSP_IDLE_RESET_MS, sweepDerivedFloorMs());
}

/**
 * #1618 (R4): the subagent-light (#713) and cross-process-budget-pressured
 * (#449) paths used to arm a flat, much SHORTER delay (60s default) than the
 * sweep's own 300s ceiling — a 5:1 inversion covered only by the AC1 hold.
 * Deriving this path too means AC6 ("the sweep's ceiling stays under every
 * idle-reset delay") holds universally, not just for the common path, and an
 * env override to either constant can never invert it (`Math.max` floors at
 * the derived value no matter how small the override pushes the other side).
 *
 * Accepted cost (deliberate, not incidental — see R6 in the PR body): under
 * default settings this now ALSO arms the ~360s derived floor rather than a
 * true 60s teardown, trading some of #713's "release a short-lived
 * subagent's fleet fast" benefit for AC6 holding without exceptions.
 */
function getShortenedLspIdleResetMs(): number {
	return Math.max(getLspBudgetIdleTimeoutMs(), sweepDerivedFloorMs());
}

/** The idle-reset delay `handleTurnEnd` actually arms on a file-less turn —
 *  exported so tests assert against the REAL computed value instead of a
 *  hand-derived literal that can silently drift from this function. */
export function getEffectiveLspIdleResetMs(): number {
	// Capped at the timer ceiling: the delay is the sweep's wall clock plus a
	// margin, so even a clamped wall clock sums past it, and Node arms a longer
	// delay as 1 ms (#4907).
	return timerDelay(
		isSubagentSession() || shouldShortenLspIdleTimeout()
			? getShortenedLspIdleResetMs()
			: getBaseLspIdleResetMs(),
	);
}

export function cancelLSPIdleReset(): void {
	if (lspIdleResetTimeout) {
		clearTimeout(lspIdleResetTimeout);
		lspIdleResetTimeout = null;
	}
	if (pendingSweepRearm) {
		pendingSweepRearm.cancelled = true;
		pendingSweepRearm = null;
	}
}

export async function handleTurnEnd(deps: TurnEndDeps): Promise<void> {
	await settleTurn(deps, composeTurnEnd);
}

/**
 * Read the turn's findings, compose its message and stage it. Every way out
 * returns the exit it took; what that exit cleans up is `settleTurn`'s.
 */
async function composeTurnEnd(
	deps: TurnEndDeps,
	taken: TakenByTurn,
): Promise<TurnExit> {
	const {
		ctxCwd,
		getFlag,
		dbg,
		runtime,
		cacheManager,
		testRunnerClient,
		sessionId,
		host = "pi",
		owner,
		resetLSPService,
	} = deps;

	// #449 slice 1: piggyback the instance-registry heartbeat on this existing
	// per-turn touchpoint rather than adding a new timer/interval. Cheap (reads
	// process.memoryUsage().rss, one read-modify-write of instances.json) and
	// fire-and-forget — the kill-switch check + no-op behavior live inside
	// updateHeartbeat itself, so this call site doesn't need to know about it.
	//
	// #620: intentionally RSS-only here — CPU%/LSP-child sampling (which shells
	// out to `pidusage`, and a full CIM query on Windows for a spawn's process
	// tree) is left to the quiet-window "instance_registry_heartbeat" task
	// (clients/quiet-window.ts's `buildHeartbeatResourcePatch`), which fires on
	// the idle `agent_settled` window rather than every single turn end. Every
	// turn end is a much hotter path than an idle window, and the issue's own
	// guardrail is not to let the measurement itself become a new source of
	// per-turn overhead worth investigating.
	void updateHeartbeat().catch(() => {
		// best-effort observability — never fail turn_end over this
	});

	const cwd = ctxCwd ?? process.cwd();
	const isSecondarySession = deps.sessionScope?.role === "secondary";
	const sessionRole = isSecondarySession ? "secondary" : "primary";
	// #6296: the turn's own session scope. The coordinator's for the primary
	// and the MCP route, the secondary's own for a concurrent subagent. Its
	// turn-state cell owns this turn's cascade runs and pending computes.
	const turnScope = deps.sessionScope ?? runtime.sessionScope;
	const allowProjectWideFindings = admitsProjectWideFindings(sessionRole);
	// A positively classified secondary reads its id-scoped durable partition;
	// any other caller reads the envelope, or its own partition when another
	// live owner holds the envelope (#5987, below).
	let turnStateSessionId = isSecondarySession ? sessionId : undefined;

	// A live foreign writer owns the envelope. Do not clear or consume another
	// pi/MCP session's files; a dead/aged owner is safely evicted instead.
	// #2504: `sessionStartedAt` dates the persisted worklist against THIS
	// session. Without it an ownerless turn-state.json — the resting shape
	// before #2504 — read back as "owned" no matter how old it was.
	const currentOwner: TurnStateOwner = {
		...(owner ?? {
			kind: "pi",
			id: sessionId ?? runtime.telemetrySessionId,
			pid: process.pid,
			lastSeen: new Date().toISOString(),
		}),
		sessionStartedAt: owner?.sessionStartedAt ?? runtime.sessionStartedAt,
	};
	// #5987: one read of the file selects this turn end's worklist (#5994 C3).
	const selection = isSecondarySession
		? undefined
		: cacheManager.selectTurnStateWorklist(cwd, currentOwner);
	let turnState =
		selection?.envelope ?? cacheManager.readTurnState(cwd, turnStateSessionId);
	const access = selection?.access ?? "owned";
	// Captured BEFORE the eviction below rewrites the file: the owner the gate
	// actually judged. This pair is what would have settled #2504 from the
	// debug log alone.
	const gateOwnerLabel = turnState.owner
		? `${turnState.owner.kind}:${turnState.owner.id}`
		: turnState.sessionId
			? `legacy:${turnState.sessionId}`
			: "none";
	const sameProcessPiSessionHandoff =
		access === "foreign-live" &&
		currentOwner.kind === "pi" &&
		turnState.owner?.kind === "pi" &&
		turnState.owner.pid === process.pid &&
		turnState.owner.id !== currentOwner.id;
	// #5987: this session's worklist is its own partition once it has one, or
	// while another live owner holds the envelope. Its turn end runs over that
	// partition and leaves the envelope to its owner. It used to return here
	// with no record, and its edits had been refused from the worklist.
	const ownPartition = sameProcessPiSessionHandoff
		? undefined
		: selection?.partition;
	if (selection !== undefined && ownPartition !== undefined) {
		turnStateSessionId = ownPartition;
		turnState = selection.worklist;
		if (access === "foreign-live")
			logLatency({
				type: "phase",
				toolName: "turn_end",
				filePath: cwd,
				phase: "turn_state_own_partition",
				durationMs: 0,
				metadata: {
					owner: `${currentOwner.kind}:${currentOwner.id}`,
					envelopeOwner: gateOwnerLabel,
					files: Object.keys(turnState.files).length,
				},
			});
	} else if (
		access === "available" &&
		(turnState.files || turnState.owner || turnState.sessionId)
	) {
		dbg("turn_end: evicting stale turn-state owner");
		cacheManager.clearTurnState(cwd, currentOwner, turnStateSessionId);
		turnState = cacheManager.readTurnState(cwd, turnStateSessionId);
	}

	const ownFiles = Object.keys(turnState.files);
	// A read-only secondary may still render project-wide scanner results cached
	// for the primary, but it never adopts those paths as its worklist: any
	// turn-end write/clear remains keyed to the secondary partition.
	// A secondary with no partition has no turn work. It must not borrow the
	// legacy primary list merely because both activations share a project.
	const files = ownFiles;
	const worklist: TurnWorklist = {
		cwd,
		files: files.map((file) => turnStateFile(cwd, file)),
		owner: currentOwner,
		sessionId: turnStateSessionId,
	};

	/**
	 * Arm the session's LSP idle reset from this turn end: after a quiet turn
	 * and, since #5700, after an edit turn too. A later turn end re-arms it, so
	 * it fires only after a whole idle window with no turn end.
	 */
	const armLspIdleReset = (): void => {
		// #713: subagent sessions use a shorter idle reset (nominally 60s) — a
		// short-lived task agent holding a warm fleet for 4 minutes after its
		// last turn is pure waste under fan-out. Classify ONCE here so every
		// tick in this call path shares the same answer. PI_LENS_SUBAGENT_FULL=1
		// restores the base delay via isSubagentSession() returning false.
		// #1618: both branches route through `getEffectiveLspIdleResetMs` so
		// AC6's derivation applies universally — see that function's doc for
		// why the "shorter" path is not always literally 60s anymore.
		const idleResetMs = getEffectiveLspIdleResetMs();
		dbg(
			`turn_end: ${files.length} modified file(s), scheduling LSP idle reset (${idleResetMs / 1000}s)`,
		);
		if (getFlag("no-lsp")) return;
		const sessionGeneration = runtime.sessionGeneration;
		scheduleLSPIdleReset(resetLSPService, idleResetMs, {
			isCurrentSession: () => runtime.isCurrentSession(sessionGeneration),
			// #2157 fix round 2: a secondary (subagent) evaluation's own timer
			// must not release the primary's shared fleet — see the option's
			// doc comment on `scheduleLSPIdleReset`.
			isPrimarySession: () => {
				const activePrimarySessionId = getActiveSessionId();
				return (
					activePrimarySessionId === undefined ||
					activePrimarySessionId === runtime.telemetrySessionId
				);
			},
			onError: (err) => dbg(`lsp idle reset failed: ${err}`),
		});
	};

	// Before the read-only return: a quiet turn repaints the footer too.
	const widgetDemotedFindingsRetired = retireRenderedWidgetDemotions(cwd);

	// R1 (#1443 follow-up): a read-only turn (no files touched) must not take
	// the fast idle-reset path while a carried cascade run — or one still
	// settling — is waiting for its delivery opportunity. Falling through to
	// the normal pipeline lets the settle/drain/merge logic below run exactly
	// as it does for an edit turn, so a carried finding reaches the agent
	// instead of dying unrendered. `hasCascadeRuns()` is a cheap peek (no
	// pending work almost every turn), so the common read-only turn still
	// takes the early return below.
	// A session beside a foreign live owner delivers only its own process's
	// pending findings: each process holds its own coordinator (#5987).
	// A no-file turn falls through when this process has pending runner work so
	// the ordinary freshness gate and delivery cache can run. Max-cycle cleanup
	// below intentionally remains a terminal reset; its pending work stays in
	// the bounded handoff store for the next eligible turn.
	// #6162: set when only a stored late answer keeps a quiet turn going; that
	// turn reads it and sends no request of its own.
	let storedLateOnly = false;
	// #5700 (B3): every turn end restarts the idle window. An edit turn used to
	// cancel it and nothing armed it again, so a session whose last turn wrote a
	// file kept its whole fleet; a read-only turn that delivered a carried
	// cascade run armed nothing either (#6225). Re-arming replaces the pending
	// timer and any rearm parked behind a workspace sweep (#1618), so a parked
	// rearm cannot fire early against a session that went back to editing.
	// #5737 (thread Q): a secondary session re-arms nothing.
	if (!isSecondarySession) armLspIdleReset();
	// #6797: before the record is read or retired below.
	const releasedHolds =
		getFlag("lens-guard") && !isSecondarySession
			? releaseDeletedTestHolds(runtime, cacheManager, cwd)
			: undefined;
	if (files.length === 0 && !runtime.hasCascadeRuns() && !isSecondarySession) {
		// #4698: the one action this turn may still have taken is a disposition
		// mark, and the policy pass that reconciles the commit-gate latch with it
		// is below this return. Reconcile it here, BEFORE the record cleanup
		// below reads the latch it just moved.
		resyncCommitGateForReadOnlyTurn({
			runtime,
			cwd,
			lensGuardEnabled: Boolean(getFlag("lens-guard")),
			sessionId,
		});
		// A genuinely clean session must invalidate the persisted guard record.
		// Blocker records are retained only while the runtime still reports one.
		if (getFlag("lens-guard") && !runtime.gitGuardHasBlockers) {
			retireSettledGitGuardRecord(runtime, cacheManager, cwd, sessionId);
		}
		// #3218 criterion 2: a retirement nobody has reported (a
		// `lens_diagnostics` confirmation lands on exactly this turn) falls
		// through to the composer like a carried runner finding.
		// So does a read-only turn while this session holds a blocker the agent
		// was already told about (its delivery slot's `last`, #5999 S1: another
		// session's delivery never hides it): the sweeps below may find it fixed,
		// and a compaction may have taken it out of view (#5905). A held blocker nothing
		// delivered yet keeps the early return: the cost pin of #4698 (a quiet
		// turn pays no policy pass).
		const quietSessionId = sessionId ?? runtime.telemetrySessionId;
		if (
			releasedHolds === undefined &&
			pendingRunnerFindingsSize() === 0 &&
			!runtime.blockers.hasResolvedBlockerFiles() &&
			runtime.blockers.errorsOlderThanSession(sessionId).length === 0 &&
			(runtime.blockers.getInlineBlockersSnapshot({ sessionId }).length === 0 ||
				readDeliverySlot(cwd, deps.deliveryAddress ?? quietSessionId).last
					?.sessionId !== quietSessionId)
		) {
			const storedPeekSignal = deps.signal;
			const stored = await bounded(hasStoredLateAnswer(quietSessionId), {
				ms: HOOK_WALL_BUDGET_MS.turn_end,
				signal: storedPeekSignal,
				hook: "turn_end",
				label: "stored-late-answer-peek",
			});
			if (stored !== true) return { kind: "read-only" };
			storedLateOnly = true;
		}
	}

	dbg(
		`turn_end: ${files.length} file(s) modified, cycles: ${turnState.turnCycles}/${turnState.maxCycles}, access: ${access}, owner: ${gateOwnerLabel}`,
	);

	if (cacheManager.isMaxCyclesExceeded(cwd, turnStateSessionId)) {
		dbg("turn_end: max cycles exceeded, clearing state and forcing through");
		return { kind: "max-cycles", worklist };
	}

	const turnEndStart = Date.now();
	const message = new TurnEndMessage(cwd, deps.transcript);
	// #6797: said in this message, and the hold ends only once the cap keeps
	// the sentence; a cut one leaves the record to say it next turn.
	if (releasedHolds) {
		// @delivery-surface: runtime-turn:deleted-test-release
		message.addPart("advisory", {
			text: releasedHolds.part,
			speaksFor: { noFile: "this-turn" },
			hold: releasedHolds,
		});
	}
	/**
	 * #4161/#4168: identity follows the store's owner, each taken here, at
	 * entry. `turnScope` is the activation's scope (the coordinator's for the
	 * primary and on the MCP route, its own for a concurrent secondary): it
	 * owns the late dead-code scan cell (#4154) and, since #6296, its own
	 * turn-state cell holding its cascade runs and pending computes. `holdScope`
	 * is the coordinator's scope: it fences the coordinator-held stores (the
	 * module-level late-auxiliary and runner stores) and the coordinator's own
	 * replacement, which a concurrent secondary shares with the primary (#3613).
	 * A session replaced mid-turn owns none of the held state any more, and that
	 * is judged at every access, not here: the hold stores are drained after
	 * awaits that a replacement can land in, so a drain or a write-back runs
	 * through `holdScope.guardedWrite` and nothing is drained once the
	 * coordinator's scope has ended (one counted `generation-guard-stale-write`
	 * row per store or lane). The turn-state cell's own writes are fenced by
	 * their owner: cascade runs and pending computes use `turnScopeFence`,
	 * while cut-advisory park and take name the dispatch-captured cell
	 * `turnCascade`, so a live secondary keeps its state across the primary's
	 * reset (#6296) and a retired scope or replaced cell drops the park or
	 * take instead of creating or reusing another cell. A secondary's own end
	 * never drains the primary's cascade cell; its own cell is checked live by
	 * the coordinator, so a retired secondary drops its runs and pending
	 * computes instead of restoring them to the primary.
	 */
	const holdScope = runtime.captureSessionGeneration();
	taken.unsettled = { holds: message.holds, fence: holdScope };
	const turnScopeFence = turnScope.capture();
	const turnCascade = runtime.captureCascadeCell(turnScope) ?? turnScope;
	/**
	 * #3813/#3901/#6296: a parked lane belongs to the session that cut it, on
	 * that session's turn-state cell, not a coordinator-wide map. A secondary
	 * neither takes nor shows the primary's parked items, and its lanes cannot
	 * evict the primary's; park and take both name the dispatch-captured cell
	 * (`turnCascade`), whose liveness and cell identity fence the write, so a
	 * live secondary still takes after the primary resets and a retired scope
	 * or replaced cell drops the write instead of touching another cell.
	 */
	const carryLane = (...parts: string[]): string => parts.join(":");
	/** #3901/#4161: a lane's parked items, taken once, by its owning cell. */
	const takeParked = <T>(lane: string): T[] =>
		runtime.takeCutAdvisoryItems<T>(lane, turnCascade);
	/**
	 * #3813/#3901: the hold for an item-bearing advisory whose producer has no
	 * queue to restore (knip, dead-code, call-graph impact). `shown` are the
	 * items the part names. A cut part parks the ones that were new this turn
	 * for the lane's next run, which re-checks each against its own fresh data.
	 * An item that is itself a re-offer (`isReOffer`) is not parked again, so
	 * nothing rides every turn: it is counted instead, and a part showing only
	 * re-offers cannot be held at all.
	 */
	const cutAdvisoryHold = <T>(
		family: "knip" | "dead-code" | "call-graph",
		lane: string,
		shown: readonly T[],
		isReOffer: (item: T) => boolean,
	): TurnEndHold => {
		const fresh = shown.filter((item) => !isReOffer(item));
		const recordDropped = (reason: string): void => {
			incrementDegradationCount({
				kind: "turn-end-advisory-carry-dropped",
				subject: family,
				reason,
			});
		};
		return {
			canHold: () => fresh.length > 0,
			onHeldSelfFenced: true,
			onHeld: () => {
				for (const evicted of runtime.parkCutAdvisoryItems(
					lane,
					fresh,
					turnCascade,
				)) {
					recordDropped(
						`${evicted} evicted: more lanes had cut items parked than the carry bound keeps`,
					);
				}
				if (fresh.length < shown.length) {
					recordDropped(
						"the cap cut items this lane had already re-offered once",
					);
				}
			},
			onDropped: () =>
				recordDropped(
					"the cap cut a part that showed only items it had already re-offered once",
				),
		};
	};
	const projectDiagnosticsDelta: ProjectDiagnostic[] = [];
	const projectDiagnosticsSources = new Set<string>();

	// #3814: the late linter runs are told BEFORE the blocker replay below. A
	// blocking survivor is recorded into the inline-blocker map, so the replay
	// delivers it as the one blocker section a finding gets and the composer
	// persists it with the turn's other blockers; the late advisory carries the
	// non-blocking survivors only. Delivered after the replay, a finding the
	// commit gate had recorded first reached the agent twice in one message, and
	// the persisted record said no blockers.
	const runnerFindingsStart = Date.now();
	const deliverySessionId = sessionId ?? runtime.telemetrySessionId;
	const deliveryAddress = deps.deliveryAddress ?? deliverySessionId;
	// #6368 T4: a process-monotone turn boundary (`nextOrderTurn`, never
	// restarted by `resetForSession`), so a carry crosses every later turn end
	// even after a primary reset rewinds the per-session `turnKey`.
	const deliveryTurnOrder = nextOrderTurn();
	// #6560: a blocker of an unchanged file whose import changed is checked
	// again first, so the drain below settles the answer in this turn.
	const recheckSignal = deps.signal;
	// #6162: a stored-only turn starts no tool and sends no server request.
	if (!storedLateOnly)
		await bounded(
			recheckBlockersOfChangedImports(runtime, cwd, {
				pi: { getFlag },
				sessionId,
				deliverySessionId,
				sessionGeneration: holdScope,
			}),
			{
				ms: IMPORT_RECHECK_WAIT_MS,
				signal: recheckSignal,
				hook: "turn_end",
				label: "recheckBlockersOfChangedImports",
			},
		);
	await tellLateRunners(deps, {
		cwd,
		rows: message.rows,
		tellPart: (part) => {
			// @delivery-surface: runtime-turn:late-runner-findings
			message.addPart("advisory", part);
		},
		turnScope,
		sessionId: deliverySessionId,
		turnOrder: deliveryTurnOrder,
		startedAt: runnerFindingsStart,
	});

	const writtenFileSet = files
		.slice()
		.sort((a, b) => compareOrdinal(a, b))
		.join("|");
	// #6162: the late absorb and drain send one request between them.
	const lateRequested = new Set<string>();
	const deadLinesByPath = await sweepRecordedBlockers({
		deps,
		cwd,
		lateRequested,
		storedLateOnly,
	});
	const recorded = settleRecordedBlockers({
		deps,
		cwd,
		writtenFileSet,
		deadLinesByPath,
	});
	const unresolvedBlockers = recorded.remaining;
	/** Puts one replay part in its tier; a live one goes `at` its place. */
	const addReplayPart = (entry: ReplayPart, at?: number): void => {
		// #4617: the part is about this file, which a no-write turn did not edit; a
		// late runner's blocking survivor is pending, not resolved.
		if (entry.demoted) {
			// @delivery-surface: runtime-turn:unresolved-inline-blocker
			message.addPart("advisory", entry.part);
		} else {
			// @delivery-surface: runtime-turn:unresolved-inline-blocker
			message.addPart("blocker", entry.part, at);
		}
	};
	for (const entry of recorded.replay) addReplayPart(entry);
	for (const part of recorded.older) {
		// @delivery-surface: runtime-turn:unresolved-inline-blocker
		message.addPart("advisory", part);
	}

	const cascade = await settleTurnCascade({
		runtime,
		cwd,
		sessionId,
		signal: deps.signal,
		files,
		worklistFiles: worklist.files,
		turnScope,
		fence: turnScopeFence,
		cell: turnCascade,
	});
	const telling = cascade.tell({
		testRunnerClient,
		tellSection: (part) => {
			// @delivery-surface: runtime-turn:cascade-section
			message.addPart("blocker", part);
		},
		tellGap: (part) => {
			// @delivery-surface: runtime-turn:cascade-gap-notes
			message.addPart("advisory", part);
		},
	});
	const cascadeResults = cascade.results;
	// #6745: the pending section's place; it is written after the last await.
	const pendingAt = message.texts("blocker").length;

	if (telling) await telling;

	const admission = projectCodeAdmission(cwd);
	// Both scans run BEFORE the projectDiagnosticsDelta write below, or a turn
	// with only their findings would persist nothing.
	const scanTurn: ProjectScanTurn = {
		runtime,
		cacheManager,
		dbg,
		signal: deps.signal,
		cwd,
		files,
		startedAt: turnEndStart,
		storedLateOnly,
		scope: turnScope,
		admission,
		takeParked,
		deliver: ({ tier, family, part, cites, lane, shown, isReOffer }) => {
			const said = {
				text: part,
				speaksFor: { cites },
				hold: cutAdvisoryHold(family, lane, shown, isReOffer),
			};
			if (tier === "blocker") {
				// @delivery-surface: runtime-turn:knip-blocker
				message.addPart("blocker", said);
			} else {
				// @delivery-surface: runtime-turn:knip-advisory,runtime-turn:dead-code-advisory
				message.addPart("advisory", said);
			}
		},
		recordDelta: (source, diagnostics) => {
			projectDiagnosticsDelta.push(...diagnostics);
			projectDiagnosticsSources.add(source);
		},
	};
	await runTurnEndKnip(scanTurn, deps.knipClient);
	await runTurnEndDeadCode(scanTurn, deps.deadCodeClients);

	// #1617: running total of findings this turn's advisory/blocker sections
	// dropped because an agent/user marked them false-positive/won't-fix —
	// the #1616 suppressed-bucket rule applied to turn_end's own reporting
	// lanes, so a mark's effect stays visible even though the finding itself
	// no longer appears above. Review-round F4 (#1625): kept per-lane, not
	// just a bare total, so the eventual trace says WHICH lane's marks did
	// the suppressing.
	let dispositionSuppressedTotal = 0;
	const dispositionSuppressedByLane: Record<string, number> = {};
	function recordDispositionSuppressed(
		byLane: Readonly<Record<string, number>> = {},
	): void {
		for (const [store, count] of Object.entries(byLane)) {
			if (count <= 0) continue;
			dispositionSuppressedTotal += count;
			dispositionSuppressedByLane[store] =
				(dispositionSuppressedByLane[store] ?? 0) + count;
		}
	}

	// #1892: ONE read per scanner store per turn_end. The inline lanes got this
	// for free by reading each cache into a local; now that a lane reads its own
	// stores (`TurnEndLaneContext.readScannerCache`), the composer and the lanes
	// must still share one envelope per store — two reads of one store inside
	// one delivery is the parallel-store shape this umbrella exists to kill, and
	// the cache's TTL boundary can fall between them, so the secrets tier and
	// the CVE tier would disagree about the trivy store they both read.
	//
	// #3274: the memo holds the PROMISE of each store's envelope, not the
	// envelope. The read itself moved to `CacheManager.readCacheAsync`, which
	// suspends on `fs.promises`, so `bounded()` finally has something to bound:
	// the sync `readCache` completed during ARGUMENT EVALUATION, before
	// `bounded()` was ever handed a promise, and a wrapper around it registered
	// a turn_end budget that could never be spent (probed on #3274 with an
	// already-aborted signal and `ms: 0` — bounded returned undefined and the
	// read had already parsed). Memoizing the promise is also what keeps the
	// one-envelope-per-store rule under concurrency: two lanes that await the
	// same store share ONE read and ONE TTL boundary even when neither has
	// settled yet, which a value memo could not do.
	//
	// An abandoned read yields null, never a throw and never a late envelope:
	// `bounded()` resolves `undefined` on the budget or the hook's signal and
	// records ONE `hook-await-exceeded` row per (hook, label) for the deadline
	// arm, and the memoized promise is already settled by the time the
	// abandoned read resolves, so nothing mutates after the delivery composed.
	// A lane that receives null behaves exactly as it does for a cold cache.
	const scannerCacheReads = new Map<
		string,
		Promise<CacheEntry<unknown> | null>
	>();
	// Stores this delivery composed WITHOUT because a bound fired, in read
	// order. `bounded()` records the AWAIT's own row (`hook-await-exceeded`),
	// but only for the deadline arm and only about the await; the agent-facing
	// consequence — the secrets tier went out with no gitleaks store behind it,
	// which looks exactly like a clean scan (AGENTS.md defect shape 10) — has no
	// record otherwise, on either arm. One row per DELIVERY, below, never one
	// per store and never on a healthy turn.
	const scannerStoresUnread: string[] = [];
	function readScannerCache<T>(scanner: string): Promise<CacheEntry<T> | null> {
		let pending = scannerCacheReads.get(scanner);
		if (pending === undefined) {
			// An already-aborted turn does not start the read at all. `bounded()`
			// abandons the await but cannot cancel work already dispatched, so
			// without this the cancelled turn still pays six file reads whose
			// result nothing can use. Checked AFTER the memo lookup: a signal that
			// fires mid-delivery must not give the second lane a different answer
			// from the first (that is the TTL-boundary split this memo exists for).
			// It records nothing, on purpose: an already-cancelled turn is Escape,
			// which `bounded()` also keeps off the ledger — the row below is for a
			// delivery that went out degraded, not one the user stopped.
			pending = deps.signal?.aborted
				? Promise.resolve(null)
				: bounded(cacheManager.readCacheAsync<unknown>(scanner, cwd), {
						ms: HOOK_WALL_BUDGET_MS.turn_end,
						signal: deps.signal,
						hook: "turn_end",
						label: `readScannerCache:${scanner}`,
					}).then((entry) => {
						if (entry === undefined) scannerStoresUnread.push(scanner);
						return entry ?? null;
					});
			scannerCacheReads.set(scanner, pending);
		}
		return pending as Promise<CacheEntry<T> | null>;
	}
	const laneCtx: TurnEndLaneContext = {
		cwd,
		signal: deps.signal,
		readScannerCache,
		peekActionableWarnings: () => runtime.peekActionableWarnings(sessionId),
	};

	// govulncheck — the session_start-cached Go CVE store, delivered as ONE
	// advisory tier by the govulncheck LANE
	// (`clients/turn-end/lanes/govulncheck.ts`), which owns every rule this block
	// used to state inline: the `onMissing: "demote"` freshness declaration and
	// its first-filename-frame `citedPath` (#1622 H1), the disposition anchor
	// over BOTH freshness arms (#1694 F1), the stale-line withholding and marker,
	// the module/package fallback, the fix hint and the display cap. No per-turn
	// re-run in this slice; the cache refreshes at next session_start. Like every
	// lane it does NOT gate itself — the freshness pass below is shared.
	const govSources = await govulncheckLane.collect(laneCtx);
	const trivyCacheEntry = await readScannerCache<TrivyResult>("trivy");
	// The secrets lane (`clients/turn-end/lanes/secrets.ts`) reads the gitleaks
	// and trivy stores, classifies, and states the freshness policy its rows
	// need; every rendering and disposition rule for the two secrets tiers lives
	// there. It does NOT gate itself either.
	const secretsSources = await secretsLane.collect(laneCtx);
	// #1892: ONE freshness pass for the three cached scanner stores that cite a
	// file. Each store keeps its own `scannedAt` and its own `onMissing` — the
	// gate carries source identity, so gitleaks' older scan cannot demote a
	// trivy secret its newer scan covers, and govulncheck's `demote` verdict for
	// a deleted path cannot reach gitleaks, which must drop it. What IS shared
	// is the filesystem: one `statSync` per unique cited path per delivery, one
	// stat budget, and one bounded drop/demote record instead of up to six.
	//
	// #1461 slice 1 (#1460) on gitleaks: the cache is TTL-only, so a finding for
	// a file deleted after the scan was served as a 🔴 blocker for the rest of
	// the 30-minute window — 119 of 126 findings in pi-lens's own cache. This
	// read is the single agent-facing consumer of that store (session_start's
	// read only decides whether to re-scan; the project-diagnostics path
	// re-scans fresh and reconciles at load), so the drop belongs here, before
	// the findings enter the shared secret pipeline. #1622 extends the gate from
	// existence to freshness, and adds trivy secrets — the sibling store with
	// the identical shape. A cited file edited after the scan keeps its finding
	// but loses its line number: the credential may still be there, just not
	// where the snapshot says. Dropping instead would let any edit — malicious
	// or accidental — mute a real secret.
	if (scannerStoresUnread.length > 0) {
		logLatency({
			type: "phase",
			toolName: "turn_end",
			filePath: cwd,
			phase: "scanner_cache_read_abandoned",
			durationMs: 0,
			metadata: {
				stores: scannerStoresUnread.join("+"),
				aborted: deps.signal?.aborted === true,
			},
		});
	}
	const scannerGates = gateFindingsByPathFreshness({
		cwd,
		sources: {
			...govSources,
			...secretsSources,
		},
	});
	const govGate = scannerGates.govulncheck;
	const gitleaksGate = scannerGates.gitleaks;
	const trivySecretsGate = scannerGates["trivy-secrets"];
	const govDelivery = allowProjectWideFindings
		? govulncheckLane.render(
				govulncheckLane.gate({ govulncheck: govGate }, laneCtx),
				laneCtx,
			)
		: {};
	recordDispositionSuppressed(govDelivery.dispositionSuppressed);
	for (const lanePart of govDelivery.advisories ?? []) {
		// @delivery-surface: runtime-turn:govulncheck-advisory
		message.addPart("advisory", lanePart);
	}

	// Secrets — UNIFIED surfacing (#131 Mode 3). gitleaks, trivy secret, and the
	// ast-grep hardcoded-secret rules can each flag the SAME line with different
	// rule ids, which the rule-keyed diagnostic dedup can't collapse. Collapse by
	// location so a committed/hardcoded secret is reported ONCE (with combined
	// provenance) — a blocker, since credentials need rotation before merge.
	//
	// #1892: both tiers are rendered by the secrets LANE
	// (`clients/turn-end/lanes/secrets.ts`), which owns every rule this block
	// used to state inline — the two stores' disposition anchors over BOTH
	// freshness arms (#1617/#1625/#1628), the location dedupe and ast-grep
	// provenance enrichment, the demoted tier's file+rule+source identity
	// (#1622 M1) and its own-tier placement (#1622 M2). The composer keeps only
	// what is not one lane's rule: the gated arms it hands over, the order the
	// tiers are pushed in, and the per-lane suppression counts that fold into
	// the one notice below.
	const secretsDelivery = allowProjectWideFindings
		? secretsLane.render(
				secretsLane.gate(
					{
						gitleaks: gitleaksGate,
						"trivy-secrets": trivySecretsGate,
					},
					laneCtx,
				),
				laneCtx,
			)
		: {};
	recordDispositionSuppressed(secretsDelivery.dispositionSuppressed);
	const secretBlockedLocations =
		secretsDelivery.deliveredLocationKeys ?? new Set<string>();
	for (const lanePart of secretsDelivery.blockers ?? []) {
		// @delivery-surface: runtime-turn:secrets-gitleaks,runtime-turn:secrets-trivy
		message.addPart("blocker", lanePart);
	}
	for (const lanePart of secretsDelivery.staleSecrets ?? []) {
		// @delivery-surface: runtime-turn:stale-secrets-tier
		message.addPart("stale-secret", lanePart);
	}

	// The trivy lane (`clients/turn-end/lanes/trivy.ts`) states each section's
	// age instead of taking part in the freshness pass (#1634). It is not
	// project-wide-gated: every session role is told.
	const trivyDelivery = renderTrivySections(cwd, trivyCacheEntry?.data);
	recordDispositionSuppressed(trivyDelivery.dispositionSuppressed);
	for (const lanePart of trivyDelivery.blockers ?? []) {
		// @delivery-surface: runtime-turn:trivy-critical-blocker
		message.addPart("blocker", lanePart);
	}
	for (const lanePart of trivyDelivery.advisories ?? []) {
		// @delivery-surface: runtime-turn:trivy-cve-advisory,runtime-turn:trivy-license-advisory
		message.addPart("advisory", lanePart);
	}

	// #1616 suppressed-bucket rule: surface the running disposition-drop total
	// as its own advisory line so a mark's effect is visible, not a silent
	// absence — trace, not a vanish.
	if (dispositionSuppressedTotal > 0) {
		// Review-round F4 (#1625): per-lane attribution, e.g.
		// "gitleaks 2, govulncheck 1" — not just a bare total.
		const byLane = Object.entries(dispositionSuppressedByLane)
			.map(([lane, count]) => `${lane} ${count}`)
			.join(", ");
		const suppressedNotice =
			`suppressed by disposition: ${dispositionSuppressedTotal} finding(s) ` +
			`dropped from this turn's gitleaks/govulncheck/trivy sections (${byLane}) ` +
			"(marked false-positive or won't-fix).";
		// @delivery-surface: runtime-turn:disposition-suppressed-notice
		message.addPart("advisory", {
			text: suppressedNotice,
			// #4617 population B: a count over this turn's own gate calls reports
			// no file's bytes, and the rows it counts were already read this turn,
			// so there is nothing about it a file stamp could confirm.
			speaksFor: { noFile: "this-turn" },
		});
	}

	await checkTurnEndCircularImports(
		scanTurn,
		deps.depChecker,
		turnStateSessionId,
		getFlag,
	);

	// --- Tests of this turn's edits: fired once, after all edits are done ---
	await startTurnEndTests(deps, { cwd, files, cascadeResults, admission });

	if (runtime.errorDebtBaseline && files.length > 0) {
		dbg("turn_end: marking error debt check for next session");
		cacheManager.writeCache(
			"errorDebt",
			{
				pendingCheck: true,
				baselineTestsPassed: runtime.errorDebtBaseline.testsPassed,
			},
			cwd,
		);
	}

	// Session summaries are intentionally suppressed at turn_end to avoid
	// distracting the agent with non-blocking telemetry.

	// Call-graph impact analysis — surface WillBreak/MayBreak callers for modified
	// symbols. MUST run BEFORE the writeProjectDiagnosticsDeltaReport serialization
	// below: it is a delta contributor (like the knip lane), pushing into
	// projectDiagnosticsDelta / projectDiagnosticsSources. If it ran after the
	// single write, a call-graph-only turn would persist nothing and a mixed turn
	// would drop the call-graph entries — so lens_diagnostics (which only reads the
	// persisted report) would never surface the findings (#179/#533).
	if (runtime.callGraph && files.length > 0) {
		const coverage = runtime.callGraph.coverage;
		if (!coverage || coverage.complete !== true) {
			// An incomplete graph can still contain useful edges, but emitting them
			// as ordinary impact findings would turn unsupported/partial extraction
			// into an authoritative-looking clean result for the rest of the file.
			// Keep the limitation visible and require a complete graph for this
			// user-facing impact surface (#1070).
			const incompleteGraphNotice =
				"Call-graph impact was not emitted because call-graph extraction coverage is incomplete; " +
				"the affected files may have unreported callers.";
			// @delivery-surface: runtime-turn:call-graph-advisory
			message.addPart("advisory", {
				text: incompleteGraphNotice,
				// #4617 population B: the notice reports the graph's own coverage,
				// not any file's bytes, computed from THIS turn's coverage value.
				speaksFor: { noFile: "this-turn" },
			});
		} else {
			const callGraphStart = Date.now();
			try {
				const { impact, formatImpact, parseSymbolKey } =
					await import("./call-graph.js");
				const { callGraphImpactToProjectDiagnostics } =
					await import("./project-diagnostics/runner-adapters/call-graph-impact.js");
				const impactLines: string[] = [];
				/** #3248: bounded per-turn, never per finding. */
				let callGraphDispositionSuppressed = 0;
				const impactFindings: {
					calleeKey: string;
					results: ReturnType<typeof impact>;
				}[] = [];
				// #3813: files whose impact lines the cap cut on the previous turn.
				// Impact is recomputed from the CURRENT graph, so a re-offer is as
				// fresh as any line; a file edited again this turn is simply fresh.
				const impactFiles = files.slice(0, 5);
				const impactKeys = new Set(
					impactFiles.map((file) => fromTurnStateKey(cwd, file).key),
				);
				const reOfferedImpactFiles = takeParked<string>(
					carryLane("call-graph"),
				).filter((f) => !impactKeys.has(fromTurnStateKey(cwd, f).key));
				/** Files that contributed a line to the part. */
				const shownImpactFiles: string[] = [];
				for (const filePath of [...impactFiles, ...reOfferedImpactFiles]) {
					const linesBefore = impactLines.length;
					// Turn-state files may be cwd-relative while graph keys are absolute,
					// and persisted graphs can contain either slash style/casing. Compare
					// through the shared normalized path seam; keep the original filePath
					// only for display and diagnostics.
					const changedFileKey = fromTurnStateKey(cwd, filePath).key;
					const fileCallerKeys = [...runtime.callGraph.callers.keys()].filter(
						(k) => {
							const at = parseSymbolKey(k).filePath;
							return fromTurnStateKey(cwd, at).key === changedFileKey;
						},
					);
					for (const calleeKey of fileCallerKeys.slice(0, 3)) {
						// #1080: drop KNOWN test-role callers BEFORE both the human advisory
						// (formatImpact below) and the persisted delta (impactFindings →
						// callGraphImpactToProjectDiagnostics) — the advisory is rendered
						// first, so the filter must reach the shared `results` set that feeds
						// both. A test caller supplied by an old/fixture/expanded graph must
						// appear in neither surface. Fail-open: an unparseable/unclassifiable
						// key is retained (the adapter re-applies the same predicate).
						const results = impact(runtime.callGraph, calleeKey).filter((r) => {
							const file = parseSymbolKey(r.symbolKey).filePath;
							return !file || !isTestRoleCollateral(turnStateFile(cwd, file));
						});
						if (results.length > 0) {
							impactFindings.push({ calleeKey, results });
							// #3248: the rendered line takes the stored-disposition
							// filter. A result is mapped to its diagnostic by the
							// lane's OWN adapter, ONE result at a time, so the
							// identity can never diverge from the one
							// `lens_diagnostics` surfaces and a mark anchors against
							// — and a result the adapter does not map (the Review
							// tier, an unattributable key, a test-role caller) is
							// kept unconditionally: it is not markable, so nothing
							// may suppress it. Re-rendered with `formatImpact`, the
							// same renderer, never a second one.
							// `flatMap` rather than a push-under-an-`if`: an entry the
							// adapter does not map simply yields nothing, so the array
							// is well-typed with no branch whose removal changes no
							// behaviour (there is nothing here to mutate).
							const markable = results.flatMap((result) =>
								callGraphImpactToProjectDiagnostics(cwd, [
									{ calleeKey, results: [result] },
								]).map((diagnostic) => ({ result, diagnostic })),
							);
							const filtered = filterFindingsByDisposition(
								markable,
								cwd,
								(entry) => entry.diagnostic,
							);
							callGraphDispositionSuppressed += filtered.suppressed;
							const keptEntries = new Set(filtered.kept);
							const dropped = new Set(
								markable
									.filter((entry) => !keptEntries.has(entry))
									.map((entry) => entry.result),
							);
							const survivors =
								dropped.size === 0
									? results
									: results.filter((r) => !dropped.has(r));
							const summary =
								survivors.length > 0 ? formatImpact(survivors, cwd) : "";
							if (summary)
								impactLines.push(
									`  ${parseSymbolKey(calleeKey).symbolName ?? calleeKey}: ${summary}`,
								);
						}
					}
					if (impactLines.length > linesBefore) shownImpactFiles.push(filePath);
				}
				if (impactLines.length > 0) {
					const impactPart = `📊 Call-graph impact (changed symbols have callers):\n${impactLines.join("\n")}`;
					// @delivery-surface: runtime-turn:call-graph-advisory
					message.addPart("advisory", {
						text: impactPart,
						// #4617: the lines name each caller file the impact was found in.
						speaksFor: { cites: shownImpactFiles },
						hold: cutAdvisoryHold(
							"call-graph",
							carryLane("call-graph"),
							shownImpactFiles,
							(file) => !impactFiles.includes(file),
						),
					});
				}
				if (impactFindings.length > 0) {
					const impactDiagnostics = callGraphImpactToProjectDiagnostics(
						cwd,
						impactFindings,
					);
					if (impactDiagnostics.length > 0) {
						projectDiagnosticsDelta.push(...impactDiagnostics);
						projectDiagnosticsSources.add("call-graph");
					}
				}
				// #3248: this lane wrote nothing per turn, so its delivery decision
				// — including how many callers a stored disposition dropped — was
				// unobservable. One bounded row per turn, only when the lane ran.
				if (impactFindings.length > 0 || callGraphDispositionSuppressed > 0) {
					logLatency({
						type: "phase",
						toolName: "turn_end",
						filePath: cwd,
						phase: "call_graph_impact",
						durationMs: Date.now() - callGraphStart,
						metadata: {
							callees: impactFindings.length,
							lines: impactLines.length,
							dispositionSuppressed: callGraphDispositionSuppressed,
						},
					});
				}
				// Non-fatal — call graph is best-effort
			} catch {
				// Non-fatal — call graph is best-effort
			}
		}
	}

	if (projectDiagnosticsDelta.length > 0) {
		writeProjectDiagnosticsDeltaReport(cwd, {
			version: PROJECT_DIAGNOSTICS_CACHE_VERSION,
			cwd,
			generatedAt: new Date().toISOString(),
			sessionId: runtime.telemetrySessionId,
			turnIndex: runtime.turnIndex,
			projectSeqStart: runtime.turnStartProjectSeq,
			projectSeqEnd: runtime.projectSeq,
			diagnostics: projectDiagnosticsDelta,
			sources: [...projectDiagnosticsSources].sort((a, b) =>
				a.localeCompare(b),
			),
		});
	}

	const t4 = Date.now();
	const modifiedRangesByFile: Map<PathKey, ModifiedRange[]> = new Map();
	const getFileSeq = (runtime as Partial<RuntimeCoordinator>).getFileSeq;
	const fileSeqByPath: Map<PathKey, number> = new Map();
	for (const [file, state] of Object.entries(turnState.files)) {
		const { key, disk } = fromTurnStateKey(cwd, file);
		modifiedRangesByFile.set(key, state.modifiedRanges);
		const at = diskPathForSyscall(disk);
		if (getFileSeq) fileSeqByPath.set(key, getFileSeq.call(runtime, at));
	}
	let reverify: PersistentReverifyResult | undefined;
	if (!storedLateOnly && getFlag("lens-actionable-warnings")) {
		// #3170: re-verify carried deferred findings before the advisory
		// assembles — a finding whose file is unchanged re-serves from the
		// persisted report without ever being re-observed; root-cause-fixed-
		// elsewhere findings converge here instead of repeating. Bounded in the
		// module (≤4 files, wall budget, abort signal). #3176 F1: the
		// replacement entries fold into THIS turn's single in-band publish
		// below — a separate replacement publish spends the carry marker and
		// this publish then drops the entries at the scope guard (the blocker
		// the review caught).
		const persistedReport = cacheManager.readCache<ActionableWarningsReport>(
			"actionable-warnings",
			cwd,
			Number.MAX_SAFE_INTEGER,
		)?.data;
		if (persistedReport?.files?.some((entry) => entry.origin === "deferred")) {
			const reverifyLspService = getLSPService();
			if (reverifyLspService) {
				// #2523: the hook-path await is bound-wrapped with the hook's own
				// budget and signal; the pass's internal deadline (3s) is the
				// tighter of the two.
				reverify = await bounded(
					(signal) =>
						runPersistentReverify({
							report: persistedReport,
							cwd,
							lspService: reverifyLspService,
							signal,
						}),
					{
						ms: HOOK_WALL_BUDGET_MS.turn_end,
						signal: getAmbientAbortSignal(),
						hook: "turn_end",
						label: "persistent_reverify",
					},
				);
			}
		}
		try {
			const report = await buildActionableWarningsReport({
				cwd,
				sessionId: runtime.telemetrySessionId,
				turnIndex: runtime.turnIndex,
				files,
				modifiedRangesByFile,
				dispatchWarnings: runtime.peekActionableWarnings(sessionId),
				includeLspCodeActions: !!getFlag("lens-actionable-warning-actions"),
				// #4323: the cold LSP read leaves a switched-off Opengrep unstarted.
				getFlag,
				projectSeqStart: runtime.turnStartProjectSeq,
				projectSeqEnd: runtime.projectSeq,
				// #3676: the quick fix credits its writes with this epoch.
				branchEpoch: runtime.readGuard.currentBranchEpoch,
				branchScope: runtime.readGuard.lineageKey,
				fileSeqByPath,
				deltaOnly: !getFlag("lens-actionable-warning-all"),
				dbg,
				// #2504: this call is AWAITED on the turn_end hook, so its cost is
				// terminal-blocking time. The file cap and wall budget are its
				// bounds; the abort signal is the second one AGENTS.md requires.
				signal: getAmbientAbortSignal(),
				// A cold-cache turn hands the fresh-pull loop back here, off the
				// hook — it lands in the same cache the in-band report goes to.
				onDeferredReport: (deferred) => {
					try {
						// #2504 review round 2 (F2): GUARDED. This callback fires up
						// to a minute after the turn that armed it, and the report
						// it carries is stamped with THAT turn's
						// turnIndex/projectSeq. Writing it unconditionally
						// overwrote a newer report, which `agent_end` then rejected
						// as `project_seq_mismatch` (silently skipping the autofix
						// pass) and `lens_diagnostics` re-served as a stale delta.
						// #2504 review round 4 (F1): guarded PER FILE, not per
						// report. The round-3 shape (publish, or discard whole
						// when something newer is persisted) composed with
						// incumbent-wins into "publish nothing" — every turn_end
						// with modified files persists an in-band report with a
						// strictly increasing turnIndex, and the decline fires
						// exactly when such a turn runs while a loop is in
						// flight, so a decline always implied a supersede. The
						// merge upserts the entries whose file has not moved and
						// drops only those that have.
						writeDeferredActionableWarningsReport({
							cacheManager,
							cwd,
							report: deferred,
							// The LIVE per-file sequence at WRITE time is the
							// baseline the merge judges each entry against. The
							// runtime is the only thing that knows it: a file
							// edited into cleanliness by a later turn is absent
							// from the persisted report entirely.
							getFileSeq: getFileSeq
								? (filePath: string) => getFileSeq.call(runtime, filePath)
								: undefined,
							dbg,
						});
					} catch (deferErr) {
						dbg(
							`turn_end: deferred actionable-warnings write failed — ${deferErr}`,
						);
					}
				},
			});
			// #2504 review round 5 (F1): THE publish choke point. This was a
			// blind `writeActionableWarningsReport` while the deferred callback
			// above read-modify-wrote the SAME cache key. The deferred merge can
			// land anywhere inside this handleTurnEnd -- the cascade settle,
			// knip, madge, the test batch, the in-band LSP enrichment are all
			// awaited between the moment it is armed and the moment we get
			// here -- and the blind write erased it 607 ms later in the
			// reviewer's trace. The publisher now always reads what is persisted
			// and merges per file, so the two writers cannot race. It carries
			// forward only entries a DEFERRAL produced, and only while their
			// file has not moved, so a `turn_delta` report does not accumulate
			// every prior turn's findings.
			// #3176 F1: the re-verify replacements fold into THIS report — one
			// in-band publish total, so the carry marker is spent exactly once and
			// the merged report cannot drop the entries behind the publish (the
			// blocker the review caught).
			if (reverify?.replacementFiles.length) {
				const replacementByPath = new Map(
					reverify.replacementFiles.map((file) => [
						normalizeMapKey(file.filePath),
						file,
					]),
				);
				const files = (report.files ?? []).map(
					(file) =>
						replacementByPath.get(normalizeMapKey(file.filePath)) ?? file,
				);
				for (const replacement of reverify.replacementFiles) {
					if (
						!files.some(
							(file) =>
								normalizeMapKey(file.filePath) ===
								normalizeMapKey(replacement.filePath),
						)
					) {
						files.push(replacement);
					}
				}
				report.files = files;
			}
			const publishResult = publishActionableWarningsReport(
				cacheManager,
				cwd,
				report,
				{
					origin: "in-band",
					getFileSeq: getFileSeq
						? (filePath: string) => getFileSeq.call(runtime, filePath)
						: undefined,
					dbg,
				},
			);
			// #2504 review round 6 (a): the advisory must read the MERGED report,
			// not the pre-merge `report` this turn assembled -- a rescued deferred
			// entry lives only on `publishResult.report`, and formatting the
			// pre-merge report silently dropped it from the turn_end advisory
			// even though it was correctly persisted to cache.
			// #2521: `cwd` is what resolves the store location the advisory
			// names -- it is the SAME cwd `publishActionableWarningsReport`
			// just wrote through, so the two cannot disagree.
			// #4617: the files the advisory reports, taken from the same per-file
			// rows the owner prints (its "... and N more file(s)" line stands for
			// the whole kept set, not only the five it names).
			let actionableNamedFiles: string[] = [];
			const advisory = formatActionableWarningsAdvisory(
				publishResult.report,
				cwd,
				host,
				(report): ActionableWarningsAdvisoryFilterResult => {
					let dispositionSuppressed = 0;
					const files = report.files
						.map((file) => {
							const policy = filterFindingsByDisposition(
								file.warnings,
								cwd,
								(warning) => {
									const { line, column, rule, code } = warning;
									return {
										filePath: warning.filePath,
										severity: warning.severity,
										semantic: "warning",
										tool: warning.tool,
										runner: warning.tool,
										message: warning.message,
										source: warning.origin === "lsp" ? "lsp" : "dispatch",
										...(line === undefined ? {} : { line: warning.line }),
										...(column === undefined ? {} : { column: warning.column }),
										...(rule === undefined ? {} : { rule: warning.rule }),
										...(code === undefined ? {} : { code }),
									};
								},
							);
							dispositionSuppressed += policy.suppressed;
							const kept = policy.kept.filter(
								(warning) =>
									!(
										isSecretWarning(warning) &&
										typeof warning.line === "number" &&
										secretBlockedLocations.has(
											secretLocationKey(warning.filePath, warning.line, cwd),
										)
									),
							);
							return kept.length > 0 ? { ...file, warnings: kept } : undefined;
						})
						.filter(
							(file): file is NonNullable<typeof file> => file !== undefined,
						);
					recordDispositionSuppressed({
						"actionable-warnings": dispositionSuppressed,
					});
					actionableNamedFiles = files.map((file) => file.filePath);
					return { files, suppressed: dispositionSuppressed };
				},
			);
			if (advisory) {
				// @delivery-surface: runtime-turn:actionable-warnings-advisory
				message.addPart("advisory", {
					text: advisory,
					speaksFor: { cites: actionableNamedFiles },
				});
			}
			logActionableWarningsEvent({
				event: advisory ? "advisory_injected" : "advisory_skipped",
				sessionId: runtime.telemetrySessionId,
				metadata: {
					turnIndex: runtime.turnIndex,
					// #2504 review round 7 (F2): the MERGED report, matching the
					// advisory text above it (round 6, a) -- a rescued deferred
					// entry lives only on `publishResult.report`, and the pre-merge
					// `report` this turn assembled undercounts it. This is the value
					// scripts/analyze-pi-lens-logs.mjs sums, so an undercount here is
					// a silent miscount there too.
					unsuppressed: publishResult.report.summary.unsuppressed,
				},
			});
			logLatency({
				type: "phase",
				toolName: "turn_end",
				filePath: cwd,
				phase: "actionable_warnings_report",
				durationMs: Date.now() - t4,
				metadata: report.summary,
			});
		} catch (err) {
			dbg(`turn_end: actionable warning report failed: ${err}`);
			logLatency({
				type: "phase",
				toolName: "turn_end",
				filePath: cwd,
				phase: "actionable_warnings_report",
				durationMs: Date.now() - t4,
				metadata: {
					failed: true,
					error: err instanceof Error ? err.message : String(err),
				},
			});
		}
	}

	const t5 = Date.now();
	try {
		// #3248: the code-quality records were filtered at DISPATCH time, before
		// any `lens_diagnostic_mark`. `lens_diagnostics mode=delta` re-applies
		// dispositions when it re-serves this same cache
		// (`tools/lens-diagnostics.ts`'s `visibleWarningFiles`), so without this
		// the turn-end advisory counted warnings the delta view had already
		// dropped — the two surfaces disagreed about the same records. Filtered
		// at the report INPUT so the advisory, the persisted report and the delta
		// view all agree; the delta view's own filter then re-applies to the same
		// set and is idempotent. Per file, because the anchor is content-bound.
		const { kept: qualityWarnings, suppressed: qualityDispositionSuppressed } =
			applyPushedFindingPolicyByFile(
				runtime.peekCodeQualityWarnings(sessionId),
				cwd,
			);
		const qualityReport = buildCodeQualityWarningsReport({
			cwd,
			sessionId: runtime.telemetrySessionId,
			turnIndex: runtime.turnIndex,
			warnings: qualityWarnings,
			projectSeqStart: runtime.turnStartProjectSeq,
			projectSeqEnd: runtime.projectSeq,
			fileSeqByPath,
		});
		writeCodeQualityWarningsReport(cacheManager, cwd, qualityReport);
		appendCodeQualityWarningsHistory(cwd, qualityReport);
		const advisory = formatCodeQualityWarningsAdvisory(
			qualityReport,
			host,
			!getFlag("no-delta"),
		);
		// #4617: the advisory counts warnings per file over this turn's kept set.
		if (advisory) {
			// @delivery-surface: runtime-turn:code-quality-warnings-advisory
			message.addPart("advisory", {
				text: advisory,
				speaksFor: {
					cites: qualityWarnings.map((warning) => warning.filePath),
				},
			});
		}
		logLatency({
			type: "phase",
			toolName: "turn_end",
			filePath: cwd,
			phase: "code_quality_warnings_report",
			durationMs: Date.now() - t5,
			metadata: {
				...qualityReport.summary,
				// #3248: bounded per-turn on this lane's own row.
				dispositionSuppressed: qualityDispositionSuppressed,
			},
		});
	} catch (err) {
		dbg(`turn_end: code quality warning report failed: ${err}`);
		logLatency({
			type: "phase",
			toolName: "turn_end",
			filePath: cwd,
			phase: "code_quality_warnings_report",
			durationMs: Date.now() - t5,
			metadata: {
				failed: true,
				error: err instanceof Error ? err.message : String(err),
			},
		});
	}

	cacheManager.incrementTurnCycle(cwd, currentOwner, turnStateSessionId);

	/**
	 * #6094 r13 (E8, Ez; Et): re-render this file's replay part from the live
	 * record, so this turn's message and persisted record say what the commit
	 * gate reads. A file left with no record is no longer listed, and its
	 * resolution notice rides this message. A record made stale since the
	 * snapshot keeps its place; one that already was is in the advisory tier.
	 */
	const refreshReplayPart = (filePath: string, shown?: Set<string>): void => {
		const at = message.removeBlockerReplay((partPath) =>
			pathsEqual(partPath, filePath),
		);
		const fresh = currentReplayPart({
			deps,
			cwd,
			host,
			filePath,
			keepStale: at >= 0,
			shown,
		});
		// The new part takes the old one's place: behind the cascade section
		// the message cap would cut it.
		if (fresh) addReplayPart(fresh, at < 0 ? undefined : at);
	};
	const late = takeLateAnswers({
		runtime,
		sessionId,
		signal: deps.signal,
		dbg,
		cwd,
		turnScope,
		holdScope,
		isSecondarySession,
		storedLateOnly,
		lateRequested,
		unresolvedBlockers,
		rows: message.rows,
		// #4617: each part is about its file, which a no-write turn did not edit.
		tellPart: (part, primary) => {
			if (primary) {
				// @delivery-surface: runtime-turn:late-primary-findings
				message.addPart("advisory", part);
			} else {
				// @delivery-surface: runtime-turn:late-auxiliary-findings
				message.addPart("advisory", part);
			}
		},
	});
	if (late.tell) await late.tell();

	// #6745: any reader can end an error while the scans and the drain run: this
	// turn end, a commit check, another cascade. So what the message and the
	// commit gate's record say of a held error is written here, from the stores,
	// with no await left before the message.
	// #4487: pending neighbour errors no run observed this turn. A
	// neighbour error the agent was shown stays pending until a fresh
	// observation lacks it; a turn whose cascade did not cover the neighbour
	// says so in one line per neighbour instead of going silent (which reads
	// as resolved). Blocker tier, like the section the errors came from;
	// derived from the record each turn, so a cut line needs no hold. Only
	// turns that reach this merge render it (a read-only turn with no runs
	// returns earlier).
	const pendingCandidates = listCascadePendingNeighbors().filter((entry) => {
		if (cascade.speaksFor(entry.filePath)) return false;
		return isUnderDir(entry.filePath, cwd);
	});
	// #4495 (review F1, round 3): each entry is a claim about the file's
	// content at `checkedAt`, the earliest moment it could have been read. The
	// shared freshness gate judges it against the file: gone (`dropped`), the
	// claim is moot and is forgotten silently; written after `checkedAt` by
	// something pi never saw (`stale`: git checkout, an external editor or
	// formatter), pi cannot tell a fix from a touch without a re-check, so the
	// line says once that it changed and was not re-checked, and the entry is
	// forgotten when that line is delivered; otherwise (`live`) the errors
	// stay unresolved. Quiet: the gate's own rows name a demotion, and this
	// store drops or announces, so it writes `cascade_pending_gated` instead.
	// An unreadable path fails open (live); the stat budget equals the
	// record's cap, so it cannot be spent here.
	const { "cascade-pending-neighbors": pendingGate } =
		gateFindingsByPathFreshness({
			cwd,
			quiet: true,
			sources: {
				"cascade-pending-neighbors": {
					findings: pendingCandidates,
					citedPath: (entry) => entry.filePath,
					scannedAtOf: (entry) => entry.checkedAt,
				},
			},
		});
	// #5344: a mark made AFTER the delivery that wrote the record must clear
	// the pending line too, or a false-positive the agent already dismissed
	// keeps gating at blocker tier until some later turn re-observes the
	// neighbour. The record keeps each error's disposition identity, so the
	// render re-judges the stored errors through the SAME seam the knip,
	// dead-code and security lanes use (`filterFindingsByDisposition`: the same
	// anchors, plus the `tool`-omitted spelling an agent marking from the
	// rendered cascade line carries) rather than a second filter. Only `live`
	// entries are re-judged: a `stale` entry's claim is about bytes pi never
	// saw, so its strict anchor cannot be re-derived from current content and
	// its line stays (fail open — the next observation settles it). The one
	// filtered list feeds both the text and the blocker tier, so a line hidden
	// from the agent cannot still gate, and a gate that counts it cannot hide
	// it. A policy drop never destroys the entry: a lifted mark returns the
	// line, and a fresh observation still labels the error by its first turn.
	type PendingNeighborEntry = (typeof pendingGate.live)[number];
	const livePendingErrors = pendingGate.live.flatMap((entry) => entry.errors);
	const pendingSurvivors = new Set(
		filterFindingsByDisposition(livePendingErrors, cwd, (stored) => stored)
			.kept,
	);
	const unresolvedPending: Array<{
		entry: PendingNeighborEntry;
		errors: number;
	}> = [];
	// Every entry with a dismissed error, fully or partly: the row names each
	// file the drop touched, so a partial drop is not attributed to no file.
	const disposedEntries: PendingNeighborEntry[] = [];
	let disposedPendingErrors = 0;
	for (const entry of pendingGate.live) {
		const errors = entry.errors.reduce(
			(count, stored) => (pendingSurvivors.has(stored) ? count + 1 : count),
			0,
		);
		disposedPendingErrors += entry.errors.length - errors;
		if (errors < entry.errors.length) disposedEntries.push(entry);
		if (errors > 0) unresolvedPending.push({ entry, errors });
	}
	// The rendered list stays the gate's own arm: the disposition check may
	// only drop entries from it, never re-order or replace them.
	const undisposedEntries = new Set(
		unresolvedPending.map((pending) => pending.entry),
	);
	const unresolvedNeighbors = pendingGate.live.flatMap((entry) =>
		undisposedEntries.has(entry) ? [entry] : [],
	);
	const changedNeighbors = pendingGate.stale;
	// The forget set is the gate's own verdict (gone or rewritten outside pi),
	// NOT the disposition-filtered list: a policy drop hides a line, it does
	// not retire the record (#5344), so an entry whose every error is marked
	// stays pending and comes back if the mark is lifted.
	const gateKept = new Set([...pendingGate.live, ...changedNeighbors]);
	const deletedNeighbors: typeof pendingCandidates = [];
	for (const entry of pendingCandidates) {
		if (gateKept.has(entry)) continue;
		deletedNeighbors.push(entry);
		forgetCascadePendingNeighbor(entry.filePath);
	}
	const maxShown = RUNTIME_CONFIG.pipeline.cascadeMaxFiles;
	const pendingAge = (checkedAt: number) =>
		formatCacheAgeLabel(checkedAt > 0 ? checkedAt : undefined);
	const pendingBlocks: string[] = [];
	let unresolvedShown = 0;
	if (unresolvedNeighbors.length > 0) {
		const lines = unresolvedPending
			.slice(-maxShown)
			.reverse()
			.map(
				(pending) =>
					`  • ${toDisplayPath(toRunnerDisplayPath(cwd, pending.entry.filePath))}: ${pending.errors} error(s) unresolved (${pendingAge(pending.entry.checkedAt)})`,
			);
		unresolvedShown = lines.length;
		const more = unresolvedNeighbors.length - lines.length;
		if (more > 0) lines.push(`  ... and ${more} more neighbor file(s)`);
		pendingBlocks.push(
			`📐 Cascade errors from an earlier turn, not re-checked this turn — still unresolved until a cascade or an edit shows them gone:\n${lines.join("\n")}`,
		);
	}
	// Only the named entries are forgotten on delivery; the rest stay changed
	// and are named on a later turn.
	const changedShown = changedNeighbors.slice(-maxShown).reverse();
	if (changedShown.length > 0) {
		const lines = changedShown.map(
			(entry) =>
				`  • ${toDisplayPath(toRunnerDisplayPath(cwd, entry.filePath))}: ${entry.errorCount} error(s) changed since checked (${pendingAge(entry.checkedAt)}), not re-checked`,
		);
		const more = changedNeighbors.length - changedShown.length;
		if (more > 0) lines.push(`  ... and ${more} more neighbor file(s)`);
		pendingBlocks.push(
			`📐 Cascade errors from an earlier turn whose file changed outside pi since they were checked — not re-checked, named this once:\n${lines.join("\n")}`,
		);
	}
	if (pendingBlocks.length > 0) {
		const pendingSection = pendingBlocks.join("\n");
		// @delivery-surface: runtime-turn:cascade-pending-errors
		message.addPart(
			"blocker",
			{
				text: pendingSection,
				// #4617: the lines name these neighbours, not an edited file.
				speaksFor: {
					cites: [
						...unresolvedNeighbors.slice(-maxShown).map((e) => e.filePath),
						...changedShown.map((entry) => entry.filePath),
					],
				},
				// Peek-then-commit: a cut line keeps its entries for the next turn.
				...(changedShown.length > 0 && {
					hold: {
						onDelivered: () => {
							for (const entry of changedShown) {
								forgetCascadePendingNeighbor(entry.filePath);
							}
						},
					},
				}),
			},
			pendingAt,
		);
		logCascade({
			phase: "cascade_pending_rendered",
			filePath: cascade.logFilePath,
			metadata: {
				neighbors: unresolvedNeighbors.length,
				shown: unresolvedShown,
				changed: changedShown.length,
			},
		});
	}
	if (
		changedNeighbors.length + deletedNeighbors.length + disposedPendingErrors >
		0
	) {
		logCascade({
			phase: "cascade_pending_gated",
			filePath: cascade.logFilePath,
			metadata: {
				changed: changedNeighbors.length,
				deleted: deletedNeighbors.length,
				// #5344: a pending error the project has marked is dropped from
				// the line, so the drop stays countable (#1616's suppressed
				// bucket: a finding must not vanish with no trace).
				disposed: disposedPendingErrors,
				changedPaths: changedNeighbors.slice(0, 10).map((e) => e.filePath),
				deletedPaths: deletedNeighbors.slice(0, 10).map((e) => e.filePath),
				disposedPaths: disposedEntries.slice(0, 10).map((e) => e.filePath),
			},
		});
	}

	const liveReplayPaths = message
		.texts("blocker")
		.flatMap((part) => message.replays().get(part)?.filePath ?? []);
	// A replaced session's records are gone from the store, not fixed.
	if (runtime.isCurrentSession(holdScope.scopeId))
		for (const filePath of new Set([...liveReplayPaths, ...late.reconciled]))
			refreshReplayPart(filePath);

	// #3218 criterion 2: consumed HERE, once, so a retire is delivered exactly
	// once. The lines ride FIRST in the message, sized to what the live blockers
	// leave.
	const retired = takeResolvedBlockerLines({
		runtime,
		cwd,
		sessionId,
		blockers: message.texts("blocker"),
		replays: message.replays(),
	});
	// #4962 r3: the lines name these files, so the part passes the stamp's
	// completeness check like every cited part.
	if (retired.lines.length > 0) {
		// @delivery-surface: runtime-turn:resolved-blockers
		message.addPart("resolved", {
			text: retired.lines.join("\n"),
			speaksFor: { cites: retired.files },
		});
	}

	// #6094: the replay parts leave out what this message's cascade section
	// shows too, in full (its line is `displayedMessage`'s cut); the records
	// keep it. Not when the cap cuts the resolved lines or the blockers: the
	// cut row could be the only one left.
	const carried = [
		...message.texts("resolved"),
		...message.texts("blocker"),
	].join("\n\n");
	if (capTurnEndMessage(carried) === carried) {
		for (const { filePath } of Array.from(message.replays().values())) {
			const shownResult = cascade.shownResultFor(filePath);
			if (!shownResult?.formatted) continue;
			const shown = new Set(
				shownResult.neighbors
					.filter((n) => pathsEqual(n.filePath, filePath))
					.flatMap((n) => n.diagnostics)
					.filter((d) => displayedMessage(d.message) === d.message)
					.map(lateFindingKey),
			);
			refreshReplayPart(filePath, shown);
		}
	}

	message.rankLateParts();
	// Every part is in: what follows reads the message.
	const fitted = fit(message, { runtime, olderBlockers: recorded.older });
	return deliver(fitted, {
		deps,
		worklist: { ...worklist, writtenFileSet },
		identity: {
			holdScope,
			turnScope,
			turnScopeFence,
			taken,
			sessionId: deliverySessionId,
			address: deliveryAddress,
		},
		cascade,
		recorded,
		late,
		row: {
			startedAt: turnEndStart,
			widgetDemotedFindingsRetired,
			resolvedFilesDropped: retired.dropped,
		},
	});
}
