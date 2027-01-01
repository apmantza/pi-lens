/**
 * Tier 2 of the MCP path: drive pi-lens's *real* lifecycle handlers
 * (`handleSessionStart`, `handleTurnEnd`) instead of re-implementing the runners
 * they orchestrate. This is what exposes the layers the per-edit dispatch slice
 * doesn't — session-start warms the dominant-language LSP (so warm `analyze` is
 * LSP-complete), establishes the error-debt baseline + complexity baselines, and
 * kicks off knip/jscpd/type-coverage/dep/secrets scans; turn-end runs
 * knip incrementally, dep-circular, tests, cascade, and the
 * actionable/code-quality aggregation.
 *
 * The handlers don't return findings — they emit them through the same
 * cache/context bridge pi consumes (`consume*` from runtime-context). We drive
 * the handler, then consume that bridge and hand the text back as the tool result.
 *
 * The host coupling stays thin: a `getFlag` shim, no-op notify/dbg/log, a
 * persistent RuntimeCoordinator + CacheManager (so baselines/turn-state survive
 * across calls, like a real session), and the bootstrap client bundle.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { AstGrepClient } from "../ast-grep-client.js";
import { BoundedFifoMap, BoundedLruCache } from "../bounded-cache.js";
import {
	type BootstrapClients,
	loadBootstrapClients,
	residentBootstrapAccess,
} from "../bootstrap.js";
import {
	CacheManager,
	MCP_TURN_STATE_OWNER_ID,
	type TurnStateOwner,
} from "../cache-manager.js";
import {
	type ConfigSourceDigest,
	configSourcesFingerprint,
	resolvePiLensConfig,
} from "../config-resolve.js";
import { resetDispatchBaselines } from "../dispatch/integration.js";
import { getGlobalPiLensDir } from "../file-utils.js";
import { resetFormatService } from "../format-service.js";
import { getPiLensGlobalConfigPath } from "../lens-config.js";
import { getLSPService, resetLSPService } from "../lsp/capabilities.js";
import { normalizeMapKey, realpathOrResolve } from "../path-utils.js";
import { resolveHostToolPath } from "../host-tool-path.js";
import {
	acknowledgeTestFindings,
	acknowledgeTurnEndFindings,
	consumeSessionStartGuidance,
	consumeTestFindings,
	consumeTurnEndFindings,
	peekTestFindings,
	peekTurnEndFindings,
} from "../runtime-context.js";
import { RuntimeCoordinator } from "../runtime-coordinator.js";
import { handleSessionStart } from "../runtime-session.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import {
	getEffectiveLspIdleResetMs,
	handleTurnEnd,
	scheduleLSPIdleReset,
} from "../runtime-turn.js";
import { createMcpHost } from "./host-shim.js";
import { startSituationalToolTelemetrySession } from "../situational-tool-telemetry.js";
import { createGenerationSource } from "../generation-guard.js";
import { bounded } from "../deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import {
	logScopeTransition,
	retireScope,
	type SessionScope,
} from "../session-scope.js";

interface McpSessionContext {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	astGrepClient: AstGrepClient;
	clients: BootstrapClients;
}

let contextPromise: Promise<McpSessionContext> | undefined;
let resolvedRuntime: RuntimeCoordinator | undefined;
let pendingRuntime: RuntimeCoordinator | undefined;
const bootstrapGeneration = createGenerationSource("mcp-session-bootstrap");
const inspectedConfigFingerprints = new BoundedLruCache<string, string>(1024);
let lastGlobalConfigFingerprint: string | undefined;

function retireMcpScope(
	scope: SessionScope,
	reason: "mcp-session-reset" | "mcp-session-bootstrap-failed",
): void {
	const wasLive = scope.isLive();
	retireScope(scope, reason);
	if (wasLive) {
		logScopeTransition(scope, { transition: "end", reason });
	}
}

/**
 * Lazily build (once) the persistent session context shared across MCP
 * calls. A rejected build (e.g. `loadBootstrapClients` hitting a transient
 * fs error) must not poison every later MCP call for the rest of the
 * process — evict the memo on rejection so the next call retries (#1570).
 */
export function getMcpSessionContext(): Promise<McpSessionContext> {
	if (contextPromise) return contextPromise;
	const generation = bootstrapGeneration.capture();
	const runtime = new RuntimeCoordinator();
	pendingRuntime = runtime;
	const promise = (async () => {
		const context: McpSessionContext = {
			runtime,
			cacheManager: new CacheManager(),
			astGrepClient: new AstGrepClient(),
			clients: await loadBootstrapClients(),
		};
		const published = generation.guardedWrite("bootstrap", () => {
			if (pendingRuntime === runtime) {
				pendingRuntime = undefined;
			}
			resolvedRuntime = context.runtime;
			return context;
		});
		if (!published) {
			// `resetMcpSessionContext()` already retired `pendingRuntime.sessionScope`
			// when bumping `bootstrapGeneration`; throw so the stale call fails fast.
			throw new Error("MCP session context reset during bootstrap");
		}
		return published;
	})().catch((err: unknown) => {
		if (pendingRuntime === runtime) {
			pendingRuntime = undefined;
		}
		if (contextPromise === promise) {
			contextPromise = undefined;
		}
		retireMcpScope(runtime.sessionScope, "mcp-session-bootstrap-failed");
		throw err;
	});
	contextPromise = promise;
	return promise;
}

/** Synchronous peek at the session runtime, for construction sites that cannot
 * await (e.g. the MCP server's tool wiring). Returns undefined until a session
 * context has actually been built — advisory validation then honestly skips
 * the session-identity check instead of comparing against a phantom session. */
export function peekMcpSessionRuntime(): RuntimeCoordinator | undefined {
	return resolvedRuntime;
}

/** Test hook — peek at the in-flight bootstrap runtime before it settles. */
export function _peekPendingMcpSessionRuntime():
	| RuntimeCoordinator
	| undefined {
	return pendingRuntime;
}

function resetMcpSessionContext(clearFingerprints = false): void {
	bootstrapGeneration.bump();
	const currentResolved = resolvedRuntime;
	const currentPending = pendingRuntime;
	contextPromise = undefined;
	resolvedRuntime = undefined;
	pendingRuntime = undefined;
	if (clearFingerprints) {
		inspectedConfigFingerprints.clear();
		lastGlobalConfigFingerprint = undefined;
	}
	if (currentResolved) {
		retireMcpScope(currentResolved.sessionScope, "mcp-session-reset");
	}
	if (currentPending && currentPending !== currentResolved) {
		retireMcpScope(currentPending.sessionScope, "mcp-session-reset");
	}
}

/**
 * A handle on the current MCP session generation: `isCurrent()` turns false
 * once `resetMcpSessionContext` runs, whoever ran it. A caller that must act
 * on a reset another entry point performed (the server's `ensureReady`)
 * holds one and re-captures after acting.
 */
export function captureMcpSessionGeneration(): ReturnType<
	typeof bootstrapGeneration.capture
> {
	return bootstrapGeneration.capture();
}

/**
 * Synchronously inspect config source digests for `cwd` and reset the cached
 * MCP session context if any inspected candidate changed since the last check.
 */
export function invalidateMcpSessionIfConfigChanged(cwd: string): boolean {
	const resolvedCwd = realpathOrResolve(cwd);
	const cacheKey = normalizeMapKey(resolvedCwd);
	const resolution = resolvePiLensConfig({
		cwd: resolvedCwd,
		globalDir: getGlobalPiLensDir(),
		globalConfigPath: getPiLensGlobalConfigPath(),
	});
	const fingerprint = configSourcesFingerprint(
		resolution.inspectedConfigSources,
	);
	const globalSources: ConfigSourceDigest[] = [];
	for (const entry of resolution.inspectedConfigSources) {
		if (entry.tier === "global") globalSources.push(entry);
	}
	const globalFingerprint = configSourcesFingerprint(globalSources);
	const globalChanged =
		lastGlobalConfigFingerprint !== undefined &&
		lastGlobalConfigFingerprint !== globalFingerprint;
	const previous = inspectedConfigFingerprints.get(cacheKey);
	if (previous === undefined && !globalChanged) {
		inspectedConfigFingerprints.set(cacheKey, fingerprint);
		lastGlobalConfigFingerprint = globalFingerprint;
		return false;
	}
	if (previous === fingerprint && !globalChanged) {
		lastGlobalConfigFingerprint = globalFingerprint;
		return false;
	}
	resetMcpSessionContext();
	inspectedConfigFingerprints.set(cacheKey, fingerprint);
	lastGlobalConfigFingerprint = globalFingerprint;
	return true;
}

/** Test hook — drop the cached context so a fresh one is built next call. */
export function _resetMcpSessionContext(): void {
	resetMcpSessionContext(true);
}

const noop = (): void => {};

/**
 * #5700: run a unit of MCP LSP work inside the session idle window, so a
 * client that never sends `pilens_turn_end` still releases the language-server
 * fleet, including the five `resident` indexers (the per-client timer skips
 * them). The wrapper arms when the work starts (a call that begins in the
 * last seconds of the window is not reset under itself) and again when it
 * settles, from a `finally`, so a call that threw arms it too. Its entries are
 * `tools/call` and the warm `analyze` route in `mcp/server.ts`; the turn-end
 * route arms inside `handleTurnEnd`. It reuses the pi host's one idle-reset
 * timer: an arm replaces the pending one, so calls re-arm rather than stack.
 * The reset is not guarded by a session generation or a primary-session
 * check: the MCP host has one session and one service, and a service reset
 * while idle only costs a cold respawn. A reset that throws leaves one
 * `lsp-idle-reset-failed` row; the next call arms the timer again.
 */
function armMcpLspIdleReset(): void {
	scheduleLSPIdleReset(resetLSPService, getEffectiveLspIdleResetMs(), {
		onError: (err) =>
			recordDegradationOnce({
				kind: "lsp-idle-reset-failed",
				subject: "mcp-host",
				reason: `the idle reset threw; the servers stay up until the next call re-arms it: ${err instanceof Error ? err.message : String(err)}`,
			}),
	});
}

export async function withMcpLspIdleWindow<T>(
	work: () => Promise<T>,
): Promise<T> {
	armMcpLspIdleReset();
	try {
		return await work();
	} finally {
		armMcpLspIdleReset();
	}
}

/**
 * #4943: the address an MCP turn end stages its message to (`deliverTo`), the
 * same for every server process, so a restarted server still reads what the
 * last one staged. It is never a pi session id (a host uuid, or the
 * coordinator's `lens-<hex>-<n>`), so a pi session's staged message is not the
 * MCP host's and an MCP message is no pi session's.
 */
export const MCP_DELIVERY_ADDRESS = "mcp-host";

function joinMessages(
	consumed: { messages: Array<{ content: string }> } | undefined,
): string | undefined {
	if (!consumed?.messages?.length) return undefined;
	return consumed.messages.map((message) => message.content).join("\n\n");
}

export interface SessionStartOutcome {
	guidance?: string;
	errorDebtBaseline?: { testsPassed: boolean; buildPassed: boolean };
	aliveLspClients: number;
}

const degradedSessionStart: SessionStartOutcome = {
	aliveLspClients: 0,
};

/**
 * Run pi-lens's real session_start. Much of the work (scans, baseline, LSP warm)
 * runs in the background, so the immediate return carries the synchronous
 * guidance + whatever baseline/LSP state is ready; query `pilens_diagnostics` /
 * `pilens_health` afterwards for the scan results as they land.
 */
async function runSessionStartImpl(cwd: string): Promise<SessionStartOutcome> {
	startSituationalToolTelemetrySession("mcp");
	invalidateMcpSessionIfConfigChanged(cwd);
	const generation = captureMcpSessionGeneration();
	const ctx = await getMcpSessionContext();
	if (!generation.isCurrent()) {
		throw new Error("MCP session context reset before session_start");
	}
	const host = createMcpHost(undefined, cwd);

	await bounded(
		handleSessionStart({
			ctxCwd: cwd,
			// The MCP server has no TUI keystroke latency to protect, so the
			// first-call-quick heuristic must not apply. Force "full" mode so
			// the dominant-language LSP pre-warm, scans, and error-debt baseline
			// all run on the first (and only) session_start of the process.
			// An explicit PI_LENS_STARTUP_MODE env var still wins (handled in
			// handleSessionStart — the override is only checked when the env var
			// is unset).
			startupModeOverride: "full",
			getFlag: host.getFlag,
			notify: noop,
			// #6568: this run may be automatic or cut by its wall, so the
			// explicit `pilens_session_start` reply claims the notice itself.
			tellOnce: null,
			dbg: noop,
			log: noop,
			runtime: ctx.runtime,
			cacheManager: ctx.cacheManager,
			astGrepClient: ctx.astGrepClient,
			// The MCP server has already loaded the analyzer graph (an MCP call has
			// nothing to defer to), so it hands the handler the same one-shape seam
			// every other caller uses rather than a second, field-by-field shape.
			bootstrap: residentBootstrapAccess(ctx.clients),
			ensureTool: async (name: string) =>
				(await import("../installer/index.js")).ensureTool(name),
			cleanStaleTsBuildInfo: () => [],
			resetDispatchBaselines: (cwdArg?: string) =>
				resetDispatchBaselines(cwdArg ?? cwd),
			resetLSPService,
		}),
		{
			ms: HOOK_WALL_BUDGET_MS.session_start,
			signal: undefined,
			hook: "session_start",
			label: "handleSessionStart",
		},
	);

	const baseline = ctx.runtime.errorDebtBaseline;
	const consumed = joinMessages(
		consumeSessionStartGuidance(
			ctx.cacheManager,
			cwd,
			{
				sessionId: ctx.runtime.telemetrySessionId,
				coordinatorId: ctx.runtime.telemetrySessionId,
			},
			"mcp",
		),
	);
	return {
		guidance: consumed,
		errorDebtBaseline: baseline
			? { testsPassed: baseline.testsPassed, buildPassed: baseline.buildPassed }
			: undefined,
		aliveLspClients: getLSPService().getAliveClientCount(),
	};
}

export function runSessionStart(cwd: string): Promise<SessionStartOutcome> {
	return bounded(runSessionStartImpl(cwd), {
		ms: HOOK_WALL_BUDGET_MS.session_start,
		signal: undefined,
		hook: "session_start",
		label: "mcp-session-start",
	}).then((outcome) => outcome ?? degradedSessionStart);
}

export interface TurnEndOutcome {
	turnEnd?: string;
	tests?: string;
	filesRegistered: number;
	/**
	 * #5987: the files of this server's own worklist the turn end ran over, the
	 * `files` argument's and those the server registered itself. The count the
	 * tool reports.
	 */
	filesCovered: number;
	/**
	 * #5987: the turn-end wall cut the pass before it answered. The pass keeps
	 * running; `filesNotCovered` is the worklist this reply did not cover.
	 */
	cut?: { budgetMs: number; filesNotCovered: number };
}

/** The line for a turn end without an advisory; covering nothing is not clean. */
function quietTurnEnd({ cut, filesCovered, tests }: TurnEndOutcome): string {
	return cut === undefined && filesCovered === 0 && !tests
		? "Nothing was checked: no file is on the turn-end list. Pass `files` with the paths you edited."
		: "No turn-end advisory.";
}

/**
 * The `pilens_turn_end` tool's reply for one outcome (#5987). A pass the wall
 * cut is an error reply that says so, never a clean `Turn-end over 0 file(s)`.
 */
export function turnEndReply(outcome: TurnEndOutcome): {
	text: string;
	isError: boolean;
} {
	const lead =
		outcome.cut === undefined
			? `Turn-end over ${outcome.filesCovered} file(s).`
			: `Turn-end cut by its ${outcome.cut.budgetMs / 1000} s wall before it covered ${outcome.cut.filesNotCovered} file(s); the pass keeps running in the background.`;
	const parts = [
		lead,
		outcome.turnEnd ?? quietTurnEnd(outcome),
		outcome.tests ? `\nTests:\n${outcome.tests}` : "",
	];
	return {
		text: parts.filter(Boolean).join("\n"),
		isError: outcome.cut !== undefined,
	};
}

export interface TurnEndDelivery {
	outcome: TurnEndOutcome;
	/** Capability required by a separate one-shot ack request. */
	deliveryId?: string;
}

interface TurnEndTransaction {
	outcome: TurnEndOutcome;
	commit: () => void;
}

/** #5987: the wall's answer, naming the worklist the reply did not cover. */
function degradedTurnEnd(filesNotCovered: number): TurnEndTransaction {
	return {
		outcome: {
			filesRegistered: 0,
			filesCovered: 0,
			cut: { budgetMs: HOOK_WALL_BUDGET_MS.turn_end, filesNotCovered },
		},
		commit: () => {},
	};
}

interface PendingTurnEndDelivery {
	cwd: string;
	transaction: TurnEndTransaction;
	createdAt: number;
}

/**
 * #1274: the delivery map used to be unbounded — every timed-out client and
 * every distinct raw-cwd alias left an entry for the life of the process.
 * Both bounds drop entries WITHOUT committing, which re-arms the findings in
 * the cache: the safe direction, since an un-consumed finding is re-reported on
 * a later Stop while a wrongly-consumed one is gone for good. The TTL is
 * generous next to Claude Code's 60 s hook budget — it exists to bound the map,
 * not to police clients.
 */
const TURN_END_DELIVERY_TTL_MS = 10 * 60_000;
const TURN_END_DELIVERY_MAX = 8;

const TURN_END_QUEUE_WAIT_MS = 5_000;

interface QueueItem<T> {
	work: () => Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * A bounded, cancellable serial queue. A turn_end mutates shared runtime and
 * cache state, so concurrent passes are unsafe; a disconnected/hung pass must
 * nevertheless not accumulate an unbounded tail of Stop requests.
 */
class TurnEndQueue {
	private running = false;
	private pending: QueueItem<unknown>[] = [];

	enqueue<T>(
		work: () => Promise<T>,
		waitMs = TURN_END_QUEUE_WAIT_MS,
	): Promise<T> {
		if (this.pending.length >= 1) {
			return Promise.reject(new Error("turn_end queue is busy"));
		}
		return new Promise<T>((resolve, reject) => {
			const item: QueueItem<T> = {
				work,
				resolve,
				reject,
				timer: setTimeout(() => {
					const index = this.pending.indexOf(item as QueueItem<unknown>);
					if (index === -1) return;
					this.pending.splice(index, 1);
					reject(new Error("turn_end queue wait timed out"));
				}, waitMs),
			};
			item.timer.unref();
			this.pending.push(item as QueueItem<unknown>);
			this.drain();
		});
	}

	private drain(): void {
		if (this.running) return;
		const item = this.pending.shift();
		if (!item) return;
		clearTimeout(item.timer);
		this.running = true;
		void item
			.work()
			.then(item.resolve, item.reject)
			.finally(() => {
				this.running = false;
				this.drain();
			});
	}

	reset(): void {
		for (const item of this.pending.splice(0)) {
			clearTimeout(item.timer);
			item.reject(new Error("turn_end queue reset"));
		}
		this.running = false;
	}
}

const turnEndQueue = new TurnEndQueue();
const pendingTurnEndDeliveries = new BoundedFifoMap<
	string,
	PendingTurnEndDelivery
>(TURN_END_DELIVERY_MAX);
/** In-flight Stop-hook passes, keyed by cwd — see `runTurnEndForIpc` (#1274). */
const inFlightIpcTurnEnds = new Map<string, Promise<TurnEndDelivery>>();

/**
 * #6368 B1/B2: acknowledge a Stop delivery's turn-end notice only when the
 * reply actually carried it (a deleted-file peek omits it), and commit the
 * skip causes the reply carried even if the waiting notice is gone by ack time.
 * Test-finding acknowledgement stays independent of the turn-end notice.
 */
function commitStopDelivery(
	ctx: McpSessionContext,
	cwd: string,
	reader: string,
	outcome: TurnEndOutcome,
	deliveredSkipCauses?: readonly string[],
): void {
	if (outcome.turnEnd !== undefined)
		acknowledgeTurnEndFindings(
			ctx.cacheManager,
			cwd,
			reader,
			MCP_DELIVERY_ADDRESS,
			ctx.runtime,
			deliveredSkipCauses,
		);
	acknowledgeTestFindings(ctx.cacheManager, cwd);
}

/**
 * Put files a caller named, not edits, on the next turn end's worklist, whole
 * and with their imports changed. Returns how many the worklist now holds. No
 * change-log row: a named file has not changed (#6776).
 */
export function addWholeFilesToWorklist(
	cwd: string,
	files: readonly string[],
	cacheManager = new CacheManager(),
): number {
	let registered = 0;
	for (const file of files) {
		// Shape 74: `file` is a tool argument (`~`, `file://`).
		const abs = resolveHostToolPath(file, cwd);
		let lineCount = 1;
		try {
			lineCount = fs.readFileSync(abs, "utf8").split("\n").length;
		} catch {
			continue; // unreadable / deleted — skip
		}
		const worklist = cacheManager.addModifiedRange(
			abs,
			{ start: 1, end: lineCount },
			true,
			cwd,
			MCP_TURN_STATE_OWNER_ID,
			"mcp",
		);
		// The worklist declines a file outside the project (#2504) or under a
		// live foreign owner, so only a file it now holds counts as registered.
		if (worklist.files[cacheManager.toTurnStateKey(abs, cwd)]) registered++;
	}
	return registered;
}

/**
 * Run pi-lens's real turn_end over the files edited this "turn". The handler
 * reads edited files from turn-state, so we register the caller-supplied files
 * first (a full-file range, importsChanged=true so dep/knip re-check broadly).
 */
async function runTurnEndNowImpl(
	cwd: string,
	files: string[],
	deferredDelivery: boolean,
	progress: { worklist: number },
): Promise<TurnEndTransaction> {
	invalidateMcpSessionIfConfigChanged(cwd);
	const ctx = await getMcpSessionContext();
	const host = createMcpHost(undefined, cwd);

	const registered = addWholeFilesToWorklist(cwd, files, ctx.cacheManager);

	const owner: TurnStateOwner = {
		kind: "mcp",
		id: MCP_TURN_STATE_OWNER_ID,
		pid: process.pid,
		lastSeen: new Date().toISOString(),
	};
	// #5987: the worklist this turn end runs over, as handleTurnEnd selects it.
	// An ended owner's envelope is evicted there, not covered; this server's
	// own partition is covered whatever the envelope's access (#5994 r2 V3).
	const selection = ctx.cacheManager.selectTurnStateWorklist(cwd, owner);
	const covered =
		selection.access === "available" && selection.partition === undefined
			? 0
			: Object.keys(selection.worklist.files).length;
	progress.worklist = covered;

	await handleTurnEnd({
		signal: undefined,
		ctxCwd: cwd,
		getFlag: host.getFlag,
		dbg: noop,
		runtime: ctx.runtime,
		cacheManager: ctx.cacheManager,
		knipClient: ctx.clients.knipClient,
		deadCodeClients: ctx.clients.deadCodeClients,
		depChecker: ctx.clients.depChecker,
		testRunnerClient: ctx.clients.testRunnerClient,
		host: "mcp",
		owner,
		resetLSPService,
		resetFormatService,
		deliveryAddress: MCP_DELIVERY_ADDRESS,
	});
	const reader = ctx.runtime.telemetrySessionId;

	const peekedTurnEnd = deferredDelivery
		? peekTurnEndFindings(
				ctx.cacheManager,
				cwd,
				ctx.runtime,
				true,
				reader,
				MCP_DELIVERY_ADDRESS,
			)
		: undefined;
	const outcome: TurnEndOutcome = deferredDelivery
		? {
				turnEnd: joinMessages(peekedTurnEnd),
				tests: joinMessages(
					peekTestFindings(ctx.cacheManager, cwd, ctx.runtime, true),
				),
				filesRegistered: registered,
				filesCovered: covered,
			}
		: {
				turnEnd: joinMessages(
					consumeTurnEndFindings(
						ctx.cacheManager,
						cwd,
						ctx.runtime,
						reader,
						MCP_DELIVERY_ADDRESS,
					),
				),
				tests: joinMessages(
					consumeTestFindings(ctx.cacheManager, cwd, ctx.runtime),
				),
				filesRegistered: registered,
				filesCovered: covered,
			};

	return {
		outcome,
		commit: () => {
			if (!deferredDelivery) return;
			commitStopDelivery(ctx, cwd, reader, outcome, peekedTurnEnd?.skipCauses);
		},
	};
}

function runTurnEndNow(
	cwd: string,
	files: string[] = [],
	deferredDelivery = false,
): Promise<TurnEndTransaction> {
	// Until the pass selects its worklist, the files it was handed are the
	// least it owes.
	const progress = { worklist: files.length };
	return bounded(runTurnEndNowImpl(cwd, files, deferredDelivery, progress), {
		ms: HOOK_WALL_BUDGET_MS.turn_end,
		signal: undefined,
		hook: "turn_end",
		label: "mcp-turn-end",
	}).then((transaction) => transaction ?? degradedTurnEnd(progress.worklist));
}

/**
 * Run a normal MCP turn_end. Its caller owns the tool response, so the
 * historical consume-on-return behavior remains unchanged.
 */
export function runTurnEnd(
	cwd: string,
	files: string[] = [],
): Promise<TurnEndOutcome> {
	return turnEndQueue.enqueue(
		async () => (await runTurnEndNow(cwd, files)).outcome,
	);
}

/** A result with no findings needs no durable delivery transaction. */
function hasTurnEndFindings(outcome: TurnEndOutcome): boolean {
	return Boolean(outcome.turnEnd || outcome.tests);
}

/** Drop expired deliveries. The count cap lives in the map's own `set` (#4570). */
function prunePendingTurnEndDeliveries(now = Date.now()): void {
	for (const [deliveryId, delivery] of pendingTurnEndDeliveries) {
		if (now - delivery.createdAt >= TURN_END_DELIVERY_TTL_MS) {
			pendingTurnEndDeliveries.delete(deliveryId);
		}
	}
}

function pendingForCwd(
	cwd: string,
): [string, PendingTurnEndDelivery] | undefined {
	for (const [deliveryId, delivery] of pendingTurnEndDeliveries) {
		if (delivery.cwd === cwd) return [deliveryId, delivery];
	}
	return undefined;
}

/**
 * Run the Stop-hook pass as a durable delivery transaction. The result is
 * acknowledged through a separate one-shot IPC request. Until that request
 * arrives, the findings cache is deliberately left unconsumed; a client
 * timeout, socket close, or server restart therefore leaves the result for a
 * later Stop request instead of losing it between execution and reply.
 */
export function runTurnEndForIpc(cwd: string): Promise<TurnEndDelivery> {
	// #1274: the Stop-hook request carries no files and no sessionId, so two
	// overlapping ones are byte-identical and a second pass would be pure waste
	// — worse, the queue only holds ONE waiter, so a third Stop is rejected
	// outright. Identical in-flight requests share the one pass and one
	// deliveryId; the ack is idempotent-by-capability, so the loser of the race
	// simply finds the delivery already committed.
	const inFlight = inFlightIpcTurnEnds.get(cwd);
	if (inFlight) return inFlight;
	// Identity-guarded release (#1968's pattern): delete only if THIS run is
	// still the registered one. A bare delete-by-key lets a late-settling run
	// evict a live successor a second writer registered under the same cwd
	// mid-flight, after which the next caller starts a duplicate Stop-hook pass.
	const run = runTurnEndForIpcNow(cwd).finally(() => {
		if (inFlightIpcTurnEnds.get(cwd) === run) inFlightIpcTurnEnds.delete(cwd);
	});
	inFlightIpcTurnEnds.set(cwd, run);
	return run;
}

function runTurnEndForIpcNow(cwd: string): Promise<TurnEndDelivery> {
	return turnEndQueue.enqueue(async () => {
		prunePendingTurnEndDeliveries();
		const pending = pendingForCwd(cwd);
		if (pending) {
			return {
				outcome: pending[1].transaction.outcome,
				deliveryId: pending[0],
			};
		}

		invalidateMcpSessionIfConfigChanged(cwd);
		const ctx = await getMcpSessionContext();
		const reader = ctx.runtime.telemetrySessionId;
		const peekedTurnEnd = peekTurnEndFindings(
			ctx.cacheManager,
			cwd,
			ctx.runtime,
			true,
			reader,
			MCP_DELIVERY_ADDRESS,
		);
		const cachedOutcome: TurnEndOutcome = {
			turnEnd: joinMessages(peekedTurnEnd),
			tests: joinMessages(
				peekTestFindings(ctx.cacheManager, cwd, ctx.runtime, true),
			),
			filesRegistered: 0,
			filesCovered: 0,
		};
		const transaction = hasTurnEndFindings(cachedOutcome)
			? {
					outcome: cachedOutcome,
					commit: () => {
						commitStopDelivery(
							ctx,
							cwd,
							reader,
							cachedOutcome,
							peekedTurnEnd?.skipCauses,
						);
					},
				}
			: await runTurnEndNow(cwd, [], true);

		if (!hasTurnEndFindings(transaction.outcome)) {
			return { outcome: transaction.outcome };
		}

		const deliveryId = crypto.randomUUID();
		pendingTurnEndDeliveries.set(deliveryId, {
			cwd,
			transaction,
			createdAt: Date.now(),
		});
		prunePendingTurnEndDeliveries();
		return { outcome: transaction.outcome, deliveryId };
	});
}

/** Commit exactly one admitted delivery capability. */
export function acknowledgeTurnEnd(cwd: string, deliveryId: string): boolean {
	prunePendingTurnEndDeliveries();
	const delivery = pendingTurnEndDeliveries.get(deliveryId);
	if (!delivery || delivery.cwd !== cwd) return false;
	// #1274: commit BEFORE dropping the capability. Deleting first meant a
	// throwing consume destroyed the only handle to the findings — precisely the
	// loss this two-phase protocol exists to prevent, reintroduced on the error
	// path. Leaving the entry in place on a throw keeps the delivery re-fetchable
	// by a later Stop.
	delivery.transaction.commit();
	pendingTurnEndDeliveries.delete(deliveryId);
	return true;
}

/** Test hook — drop pending requests so one failed test cannot wedge the rest. */
export function _resetTurnEndChain(): void {
	turnEndQueue.reset();
	pendingTurnEndDeliveries.clear();
	inFlightIpcTurnEnds.clear();
}

/**
 * Test hook — read the `runTurnEndForIpc` in-flight map directly (#1968's
 * ABA regression: a second writer replacing an entry mid-flight, then a
 * late-settling first run evicting it with a bare delete-by-key).
 */
export function _peekInFlightIpcTurnEnds(): Map<
	string,
	Promise<TurnEndDelivery>
> {
	return inFlightIpcTurnEnds;
}
