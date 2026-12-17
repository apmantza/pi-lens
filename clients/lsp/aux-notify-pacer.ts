/**
 * The auxiliary notify pacer (#6235, the first LSPService split).
 *
 * One instance per `LSPService` generation owns every per-server fact about
 * the notify writes the service hands a language server: the unacknowledged
 * backlog and its drain barrier (#1714), the one outstanding resync slot and
 * its wedge timer (#1459), the drain-latency EWMA that prices the wedge
 * window (#2358), the consecutive write-timeout streak (#743), and the
 * stall-demotion markers (#2356). The service calls it through a few entries
 * and owns none of that state.
 */
import { BoundedFifoMap } from "../bounded-cache.js";
import { emitBounded } from "../bounded-telemetry.js";
import { withDeadline } from "../deadline-utils.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../env-utils.js";
import { logLatency } from "../latency-logger.js";
import { normalizeMapKey } from "../path-utils.js";
import { sampleProcessTreeCpuPercent } from "../resource-sampler.js";
import type { LSPClientInfo } from "./client.js";
import {
	BROKEN_BASE_COOLDOWN_MS,
	type ClientRegistry,
	type SpawnedServer,
} from "./client-registry.js";
import type { LSPTouchClientScope } from "./index.js";
import { isAuxiliary, serverTraits } from "./server-traits.js";

// #743: a server whose per-server notify write (didOpen/didChange) times out
// this many times in a row is a persistently backpressured server; it is demoted
// into the `broken` cooldown map (evicted + cooled down) so subsequent sweeps
// stop re-paying its notify budget on every file. A single successful write
// resets the streak.
const NOTIFY_BACKPRESSURE_BROKEN_AFTER = 3;

// The notify write (didOpen/didChange) is normally instant, but it awaits a
// JSON-RPC send that BACKPRESSURES when the server's stdin isn't being drained
// (a wedged/CPU-bound server, e.g. TypeScript mid-recheck). Unbounded, that
// write parks every touchFile caller: the pre-dispatch sync, the dispatch LSP
// runner (which then rides to its 30s dispatcher timeout — the observed ~31s
// edits), and the workspace sweep. Bounding it here degrades a wedged server to
// "no fresh diagnostics" instead of hanging the edit, for ALL callers.
export function notifyWriteBudgetMs(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_NOTIFY_BUDGET_MS",
		2000,
		MAX_TIMER_DELAY_MS,
	);
}

// #1459: how long ONE auxiliary notify write may stay outstanding before the
// server counts as wedged rather than merely slow. A scanner whose per-file work
// exceeds the write budget is normal (opengrep routinely needs >2s on a large
// file) and must not be demoted for it — the gate defers the next write instead.
// A write still unaccepted after this window is a different animal: nothing is
// draining that stdin, so the server is demoted through the existing breaker.
// Expressed as a multiple of the write budget so tuning one moves both.
const NOTIFY_WEDGED_BUDGET_MULTIPLIER = 5;

function notifyWedgedMs(): number {
	return notifyWriteBudgetMs() * NOTIFY_WEDGED_BUDGET_MULTIPLIER;
}

// #2358: the wedge window's teardown decision gained a liveness discriminator.
// The fixed window above stays the FLOOR; a server whose drain history says it
// answers per-write in `ewmaMs` with `unacked` documents queued earns
// `k x ewmaMs x unacked` of patience instead — the issue's "a server that
// historically answers in 855 ms with 8 writes queued earns 15-20 s". The cap
// bounds the whole thing so a busy-but-never-draining server still respawns.
const NOTIFY_WEDGED_EWMA_MULTIPLIER = 2;
const NOTIFY_WEDGED_CAP_MS = 60_000;

function notifyWedgedCapMs(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_NOTIFY_WEDGED_CAP_MS",
		NOTIFY_WEDGED_CAP_MS,
		MAX_TIMER_DELAY_MS,
	);
}

// #2358: how long the CPU-liveness discriminator watches the server between
// two process-CPU samples before deciding "busy" vs "flat". Only ever spent
// on a server whose write is already past its patience window — never on the
// per-edit hot path.
function notifyStallCpuSampleMs(): number {
	return positiveIntEnv("PI_LENS_LSP_NOTIFY_STALL_CPU_SAMPLE_MS", 1200);
}

// A server burning more than this percent of one core across the sample
// window counts as BUSY (progressing), not flat (wedged). A single-threaded
// scanner under burst sits near 100; an idle or dead one near 0.
const NOTIFY_STALL_CPU_BUSY_FLOOR_PERCENT = 10;

/**
 * #2358: the reason a notify-stall teardown fired, naming WHICH discriminator
 * decided it. `demoteForNotifyStall` spreads this into the
 * `lsp_notify_backpressure_broken` record, so a production kill is classifiable
 * by its own log line.
 */
export type NotifyStallDemotionReason =
	| {
			consecutiveTimeouts: number;
			discriminator?: "consecutive-timeouts";
			cpuVerdict?: "flat" | "busy" | "unmeasured";
	  }
	| {
			outstandingMs: number;
			discriminator:
				| "budget-exceeded"
				| "budget-exceeded-cpu-flat"
				| "cap-exceeded";
			budgetMs?: number;
			ewmaInputMs?: number;
			unackedDepth?: number;
			cpuVerdict?: "flat" | "busy" | "unmeasured";
			cpuPercent?: number | null;
	  };

type OutstandingAuxNotifyWrite = {
	startedAt: number;
	client: LSPClientInfo;
	settled: Promise<void>;
	wedgeTimer: ReturnType<typeof setTimeout>;
	armedBudgetMs: number;
	resolveSettled: () => void;
};

/** What one paced notify write to one server came to (#6235). */
export type NotifyWriteOutcome =
	| {
			/** The resync slot stayed taken past the caller's queue budget; nothing was sent. */
			outcome: "deferred";
			outstandingMs: number;
	  }
	| {
			/**
			 * `landed`: the write settled `true` inside the budget. `superseded`:
			 * it settled `false` (the server does not hold this content).
			 * `timedOut`: it did not settle inside the budget. `rejected`: it
			 * threw or rejected, which is not a backpressure strike.
			 */
			outcome: "landed" | "superseded" | "timedOut" | "rejected";
	  };

export interface NotifyWriteRequest {
	/** "serverId:normalizedRoot"; undefined when the server's root did not resolve. */
	key: string | undefined;
	entry: SpawnedServer;
	filePath: string;
	/** What the drain barrier and the slot wait may spend together. */
	queueWaitMs: number;
	/** The write deadline (`notifyWriteBudgetMs()`). */
	budgetMs: number;
	context: { source: string; clientScope: LSPTouchClientScope };
}

export class AuxNotifyPacer {
	/**
	 * #743: consecutive per-server notify-write timeout count, keyed by
	 * "serverId:normalizedRoot" — the SAME identity as {@link LSPState.broken}
	 * and {@link demonstratedReadyKeyFor}. A server that backpressures its stdin
	 * write {@link NOTIFY_BACKPRESSURE_BROKEN_AFTER} times in a row is demoted
	 * into the broken cooldown (see {@link recordNotifyWriteBackpressure}); any
	 * successful write clears its entry.
	 */
	private readonly notifyWriteBackpressureStreak = new Map<string, number>();
	/**
	 * #2358: EWMA of one auxiliary's per-document drain latency
	 * (ms per unacknowledged write), keyed by "serverId:normalizedRoot".
	 *
	 * Updated from DRAINED notify barriers only: the round-trip proves the
	 * server processed its `outstanding` backlog, and
	 * duration / outstanding is the per-write service time a single-threaded
	 * scanner actually achieves under load. The breaker grants a wedged write
	 * `k x ewma x unacked` of patience from it, so a slow-but-alive scanner is
	 * not killed at the fixed window by construction (#2358).
	 *
	 * Cleared by the service teardown (via `session_start`) like the rest of
	 * the breaker state; a stale throughput estimate from a previous session's
	 * client must not price the next one.
	 */
	private readonly auxNotifyDrainLatencyEwma = new Map<string, number>();
	/**
	 * #1714: unacknowledged auxiliary document notifies per server key
	 * ("serverId:normalizedRoot" — the same identity as every other gate here).
	 *
	 * `unacked` counts notifies ISSUED to this client that the server has not yet
	 * been proven to have PROCESSED. It rises with each write the sweep hands over
	 * and falls only when a drain barrier round-trips (see {@link paceAuxNotify}).
	 * `drain` holds the one in-flight barrier so a burst shares a single
	 * round-trip instead of each touch sending its own.
	 *
	 * `gateOpen` is the fail-open latch. A scanner that will not answer the
	 * barrier inside the caller's budget has stopped being a pacing problem and
	 * become a stall, which #743's write deadline, streak and wedge timer already
	 * own — and they own it by DEMOTING and respawning, which pacing can never do.
	 * Once latched, this gate steps aside for the rest of the client's life and
	 * every notify takes the pre-#1714 path. It re-arms on the only event that
	 * means the stall is over: a new client generation, which gets a new record.
	 *
	 * Cleared wholesale by the service teardown (`session_start` runs through it),
	 * by {@link demoteForNotifyStall}, and per key whenever the client identity
	 * changes, so no count can outlive the client it describes.
	 */
	private readonly auxNotifyInflight = new Map<
		string,
		{
			client: LSPClientInfo;
			unacked: number;
			drain?: Promise<boolean>;
			gateOpen?: boolean;
			/** One stalled record per barrier, however many waiters give up on it. */
			stallLogged?: boolean;
		}
	>();
	/**
	 * #1459: the ONE outstanding auxiliary notify write per server key
	 * ("serverId:normalizedRoot"). A `reopenOnResync` scanner re-parses the whole
	 * file on every `didOpen`, so a `clientScope: "all"` sweep that fans out
	 * across a neighbour set pushes N full re-scans at it inside a few
	 * milliseconds; its stdin stops draining and the #743 write deadline expires
	 * for each one, which walked the breaker open in three touches. The gate keeps
	 * a sweep to one in-flight resync per auxiliary: while one is outstanding the
	 * next touch DEFERS its write and reports the server as uncovered instead of
	 * adding to the flood. `startedAt` dates the outstanding write so a write that
	 * never lands is still demoted (see {@link demoteForNotifyStall}).
	 */
	private readonly outstandingAuxNotifyWrites = new Map<
		string,
		OutstandingAuxNotifyWrite
	>();
	/**
	 * #2356: auxiliary clients removed by the notify-stall breaker are a
	 * temporary absence, not a missing scanner. Keep the demotion identity after
	 * deleting the client so the turn-end late-coverage probe can re-arm the
	 * pending pair until a replacement is published (or its existing bounded
	 * re-arm ceiling is reached). A successful replacement removes the marker.
	 */
	private static readonly MAX_NOTIFY_STALL_DEMOTIONS = 50;
	private readonly notifyStallDemotions = new BoundedFifoMap<string, number>(
		AuxNotifyPacer.MAX_NOTIFY_STALL_DEMOTIONS,
	);

	constructor(private readonly registry: ClientRegistry) {}

	/**
	 * #6235: send one document notify to one server, paced. The caller says
	 * what to send and how long it may wait; the order below is the pacer's.
	 *
	 * An auxiliary with a resolved key (#1459, #1714) first waits on the drain
	 * barrier, then for its one resync slot from what is left of
	 * `queueWaitMs`. A slot still taken past that is a deferral: nothing is
	 * sent and `lsp_notify_resync_deferred` names the blocking write's age. The
	 * write is then counted toward the backlog, the slot is released on the
	 * write's own settle, and a write that lands late but inside the wedge
	 * window retracts the timeout it was charged for. Every server (#743):
	 * a write that lands clears the write-timeout streak, and one that times
	 * out (not one that rejects) adds a strike.
	 *
	 * `send` is called inside the guard, so a synchronous throw reads as a
	 * rejected write rather than rejecting the caller.
	 */
	async write(
		request: NotifyWriteRequest,
		send: () => Promise<boolean>,
	): Promise<NotifyWriteOutcome> {
		const { key: clientKey, entry, filePath, queueWaitMs, context } = request;
		const budget = request.budgetMs;
		// #1459: one outstanding resync per auxiliary. Primaries are
		// untouched — they serve one file per touch and are not the fan-out
		// target a `clientScope: "all"` sweep floods.
		const gated = isAuxiliary(entry.info) && clientKey !== undefined;
		let slot: { release: () => void } | undefined;
		if (gated && clientKey) {
			// #1714: before taking the slot, make the server prove it
			// processed the notifies already sent. A sweep is sequential, so
			// the slot gate below is almost always free and cannot see a
			// backlog building. This never refuses the write — a scanner that
			// will not answer is latched past and left to #743's stall
			// machinery, which can demote and respawn it.
			const barrierStartedAt = Date.now();
			await this.paceAuxNotify(clientKey, entry, filePath, queueWaitMs, {
				source: context.source,
				clientScope: context.clientScope,
			});
			// The barrier spends from the SAME budget the caller granted, so
			// the slot wait gets only what is left. Otherwise a paced touch
			// could cost two full budgets.
			const slotWaitMs = Math.max(
				0,
				queueWaitMs - (Date.now() - barrierStartedAt),
			);
			const claim = await this.claimAuxNotifySlot(
				clientKey,
				entry,
				filePath,
				slotWaitMs,
			);
			if ("outstandingMs" in claim) {
				// Queued behind a write the scanner has not accepted inside our
				// budget. Pushing anyway is what floods it, so this touch reports
				// the scanner as uncovered instead. The wedge timer armed with the
				// blocking write is what demotes a dead input path.
				logLatency({
					type: "phase",
					phase: "lsp_notify_resync_deferred",
					filePath: normalizeMapKey(filePath),
					// The age of ANOTHER writer's outstanding write, not time this
					// caller spent (#5379).
					ageMs: claim.outstandingMs,
					metadata: {
						serverId: entry.info.id,
						source: context.source,
						clientScope: context.clientScope,
						reason: "outstanding_write",
						outstandingMs: claim.outstandingMs,
						queueWaitMs,
					},
				});
				return { outcome: "deferred", outstandingMs: claim.outstandingMs };
			}
			slot = claim;
		}
		let wrote: boolean | undefined;
		let rejected = false;
		try {
			const writeStartedAt = Date.now();
			// Constructed inside the try so a client double without `notify`
			// (or any synchronous throw) still reads as a rejected write rather
			// than rejecting the whole per-file `Promise.all`.
			const writePromise = send();
			// #1714: the document is now in this auxiliary's input queue,
			// whether or not the write settles inside our budget. Counted here
			// so the next file sees the real backlog.
			if (gated && clientKey) {
				this.noteAuxNotifyIssued(clientKey, entry.client);
			}
			if (slot && clientKey) {
				const client = entry.client;
				const release = slot.release;
				// Release the slot on the write's OWN settle, whatever the caller
				// below decided to wait for. The handle is identity-checked, so a
				// demotion (which clears the map) or a later claim cannot be
				// released by this one.
				void writePromise.then(() => {
					release();
					// The write landed, just not inside the caller's budget —
					// retract the timeout it was charged for. A write that landed
					// IN budget took the success path below, which clears the
					// streak outright, so only the late case retracts. A landing
					// past the WEDGE window keeps its strike: at that point the
					// stall was long enough that #743's demotion is the honest
					// verdict, not a latency artifact. #2358: the wedge window
					// is the adaptive one the timer itself arms with, so a
					// write a BUSY server would have been left alone for also
					// retracts its strike instead of accruing a ladder charge.
					const outstandingMs = Date.now() - writeStartedAt;
					if (
						outstandingMs > budget &&
						outstandingMs <= this.auxNotifyWedgeBudgetMs(clientKey)
					) {
						this.retractNotifyWriteBackpressure(
							clientKey,
							entry.info.id,
							filePath,
							outstandingMs,
							client,
						);
					}
				}, release);
			}
			wrote = await withDeadline(writePromise, {
				ms: budget,
				onTimeout: "undefined",
				onReject: "propagate",
			});
		} catch {
			// The write itself rejected (not backpressure): the content did
			// not land, so this server is inconclusive for the touch, but a
			// rejection is not a stdin-backpressure signal and must not count
			// toward the backpressure demotion streak.
			rejected = true;
			// A synchronous throw (a client double without `notify`) never
			// reached the settle handlers that release the slot — release it
			// here so one bad client cannot wedge the queue. Idempotent.
			slot?.release();
		}
		if (wrote === true) {
			// A clean write clears any accrued backpressure streak (#743).
			if (clientKey) this.forgetStreak(clientKey);
			return { outcome: "landed" };
		}
		if (wrote === false) return { outcome: "superseded" };
		if (rejected) return { outcome: "rejected" };
		this.recordNotifyWriteBackpressure(clientKey, entry, filePath);
		return { outcome: "timedOut" };
	}

	/**
	 * #6235: the workspace sweep's pre-open, which writes `didOpen` outside
	 * `write` and so meets neither the slot nor the drain barrier (#1714).
	 * An auxiliary already at its backlog ceiling is left out of the burst
	 * (`send` is not called); otherwise a write `send` reports as delivered
	 * (anything but `false`) is charged to the backlog. Pass `key` only for
	 * an auxiliary whose root resolved; any other server is sent uncounted.
	 */
	async preOpen(
		key: string | undefined,
		entry: SpawnedServer,
		send: () => Promise<boolean | void>,
	): Promise<void> {
		if (key && this.auxNotifyBacklogAtCeiling(key, entry)) return;
		const sent = await send();
		// #3585: a refused write (`false`) never reached the server's input
		// queue, so it is not part of the backlog.
		if (key && sent !== false) this.noteAuxNotifyIssued(key, entry.client);
	}

	/** The client registry's hook: a retired generation's outstanding write. */
	releaseWrite(key: string): void {
		this.releaseOutstandingAuxNotifyWrite(key);
	}

	/** Release every outstanding write (the service shutdown, before and after the clients go). */
	releaseWrites(): void {
		for (const [key, token] of this.outstandingAuxNotifyWrites) {
			this.releaseOutstandingAuxNotifyWrite(key, token);
		}
	}

	/** The client registry's hook: a retired generation's backlog and latency. */
	forgetBacklog(key: string): void {
		// #1714: the backlog count describes a process that no longer exists.
		this.auxNotifyInflight.delete(key);
		// #3585: a per-write latency estimate belongs to a client generation; a
		// replacement inheriting it would be priced by its predecessor's wedge window.
		this.auxNotifyDrainLatencyEwma.delete(key);
	}

	/** #3537: a retired client's consecutive-timeout streak (`forgetReadiness`). */
	forgetStreak(key: string): void {
		this.notifyWriteBackpressureStreak.delete(key);
	}

	/** When this key's client was demoted for a notify stall, if it still is. */
	stallDemotedAt(key: string): number | undefined {
		return this.notifyStallDemotions.get(key);
	}

	clearStallDemotion(key: string): void {
		this.notifyStallDemotions.delete(key);
	}

	/**
	 * The service shutdown, after every client is gone. The write-timeout
	 * streak is not cleared here; the registration drop (`forgetReadiness`)
	 * removes it, as before #6235.
	 */
	reset(): void {
		// #1459: every gated client is gone, so no outstanding-write record can
		// describe a live one. The gate's identity check already neutralises a stale
		// entry; clearing keeps the map honest rather than relying on that.
		this.releaseWrites();
		this.notifyStallDemotions.clear();
		// #2358: same reasoning — a per-write latency estimate belongs to a client
		// generation, and every client is gone. `session_start` reaches this
		// through the service reset, so the adaptive wedge window re-arms with
		// the session rather than being priced by a previous one's throughput.
		this.auxNotifyDrainLatencyEwma.clear();
		// #1714: same reasoning — a backlog count belongs to a client generation,
		// and every client is gone. `session_start` reaches this through the service
		// reset, so the pacing state re-arms with the session rather than living for
		// the process.
		this.auxNotifyInflight.clear();
	}

	/** Release a notify token and its timer when its client generation retires. */
	private releaseOutstandingAuxNotifyWrite(
		key: string,
		token?: OutstandingAuxNotifyWrite,
	): void {
		const current = this.outstandingAuxNotifyWrites.get(key);
		if (!current || (token !== undefined && current !== token)) return;
		clearTimeout(current.wedgeTimer);
		this.outstandingAuxNotifyWrites.delete(key);
		current.resolveSettled();
	}

	/**
	 * #743: record one notify-write timeout for a server and, once it has stalled
	 * {@link NOTIFY_BACKPRESSURE_BROKEN_AFTER} times in a row, demote it through
	 * the EXISTING broken-cooldown map so subsequent sweeps stop re-paying its
	 * notify budget on every file. The wedged client is also evicted: an alive
	 * client is reused before the broken check in {@link ensureClientForServer},
	 * so the cooldown only bites once the stale client is gone. `key` is
	 * "serverId:normalizedRoot" (the broken-map identity); undefined when the
	 * server's root could not be resolved, in which case there is nothing to key.
	 */
	private recordNotifyWriteBackpressure(
		key: string | undefined,
		entry: SpawnedServer,
		filePath: string,
	): void {
		if (!key) return;
		// #3537: generation-checked like the retract and the demotion. A
		// predecessor's timeout settling after its replacement registered is
		// not a strike against the replacement.
		if (this.registry.clients.get(key) !== entry.client) return;
		const streak = (this.notifyWriteBackpressureStreak.get(key) ?? 0) + 1;
		if (streak < NOTIFY_BACKPRESSURE_BROKEN_AFTER) {
			this.notifyWriteBackpressureStreak.set(key, streak);
			return;
		}
		this.notifyWriteBackpressureStreak.delete(key);
		// #2358: the consecutive-timeout ladder lands here too, and its verdict
		// must not kill a server that is demonstrably BUSY. The guarded demotion
		// samples the live process CPU and merely resets the ladder (the next
		// three timeouts re-try) when the server is progressing — the wedged-write
		// path's cap owns a busy-but-never-draining server, not this streak.
		void this.demoteNotifyStallCpuGuarded(key, entry, filePath, {
			consecutiveTimeouts: NOTIFY_BACKPRESSURE_BROKEN_AFTER,
		});
	}

	/**
	 * #2358: liveness-guarded teardown for the STREAK ladder.
	 *
	 * The wedged-write path ({@link decideNotifyStallTeardown}) keeps its own
	 * re-arm loop so a busy server's outstanding write stays un-torn-down; the
	 * streak ladder has no write to hold — it simply does not demote, and the
	 * next three timeouts re-attempt. Generation-guarded after the await so a
	 * client replaced mid-sample is never demoted for a verdict about its
	 * predecessor.
	 */
	private async demoteNotifyStallCpuGuarded(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		reason: { consecutiveTimeouts: number },
	): Promise<void> {
		if (this.registry.clients.get(key) !== entry.client) return;
		// The CPU verdict is asynchronous, but the streak has already committed to
		// this client's teardown path. Release the idle-eviction timer ownership
		// before sampling so another idle callback cannot target the same client
		// while the verdict is in flight. A BUSY verdict below re-arms a fresh timer.
		this.registry.clearIdleEvictionTimer(key);
		const verdict = await this.notifyStallCpuVerdict(entry);
		if (verdict.cpuVerdict === "busy") {
			if (this.registry.clients.get(key) === entry.client) {
				this.registry.scheduleIdleEviction(key, entry.info);
			}
			this.logNotifyStallCpuBusy(key, entry, filePath, 0, verdict);
			return;
		}
		if (this.registry.clients.get(key) !== entry.client) return;
		this.demoteForNotifyStall(key, entry, filePath, {
			...reason,
			discriminator: "consecutive-timeouts",
			cpuVerdict: verdict.cpuVerdict,
		});
	}

	/**
	 * #2358: classify a stalled server's live process CPU.
	 *
	 * A client with no process handle (a test/mock double, a legacy client)
	 * reports "unmeasured" — the caller keeps the pre-#2358 demote-at-budget
	 * behavior, because there is no liveness evidence to override it. A sampled
	 * process that burns a core is BUSY; anything else is FLAT, including a
	 * query that failed to resolve the pid — a server we cannot measure is not
	 * proven busy, and the replacement self-heal is cheap.
	 */
	private async notifyStallCpuVerdict(entry: SpawnedServer): Promise<{
		cpuVerdict: "busy" | "flat" | "unmeasured";
		cpuPercent: number | null;
	}> {
		const pid = entry.client.getProcessPid?.();
		if (pid === undefined || !(Number.isFinite(pid) && pid > 0)) {
			return { cpuVerdict: "unmeasured", cpuPercent: null };
		}
		const sample = await sampleProcessTreeCpuPercent(
			pid,
			notifyStallCpuSampleMs(),
			NOTIFY_STALL_CPU_BUSY_FLOOR_PERCENT,
		);
		if (!sample.measured) {
			return { cpuVerdict: "unmeasured", cpuPercent: null };
		}
		if (sample.busy) {
			return { cpuVerdict: "busy", cpuPercent: sample.cpuPercent };
		}
		return { cpuVerdict: "flat", cpuPercent: sample.cpuPercent };
	}

	/**
	 * #2358: one bounded row per busy defer. Not a failure record — the
	 * discrimination succeeded — so it is a plain latency phase; its volume is
	 * bounded by the re-arm cadence of one outstanding write (at most the wedge
	 * cap divided by the budget, ~6 fires at defaults).
	 */
	private logNotifyStallCpuBusy(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		outstandingMs: number,
		verdict: { cpuPercent: number | null },
		extra: { budgetMs?: number } = {},
	): void {
		emitBounded(
			"lsp_notify_stall_cpu_busy",
			`${key}:${normalizeMapKey(filePath)}`,
			{
				type: "phase",
				// A still-outstanding write's age at a stall sample (#5379).
				ageMs: outstandingMs,
				metadata: {
					serverId: entry.info.id,
					clientKey: key,
					outstandingMs,
					cpuPercent: verdict.cpuPercent ?? null,
					...extra,
				},
			},
			{
				ledgerKind: "lsp-notify-stall-cpu-busy",
				risingEdgePer: "identity",
			},
		);
	}

	/**
	 * #2358: the patience window a wedged auxiliary write earns.
	 *
	 * max(fixed floor, k x EWMA per-write latency x unacked depth), capped so a
	 * busy-but-never-draining server still respawns within the cap. The EWMA
	 * comes from DRAINED notify barriers (see {@link noteAuxNotifyDrainLatency});
	 * with no history the fixed floor (the pre-#2358 window) stands.
	 */
	private auxNotifyWedgeBudgetMs(key: string): number {
		let budgetMs = notifyWedgedMs();
		const ewma = this.auxNotifyDrainLatencyEwma.get(key);
		if (ewma !== undefined && ewma > 0) {
			const unacked = this.auxNotifyInflight.get(key)?.unacked ?? 0;
			budgetMs = Math.max(
				budgetMs,
				NOTIFY_WEDGED_EWMA_MULTIPLIER * ewma * unacked,
			);
		}
		return Math.min(budgetMs, notifyWedgedCapMs());
	}

	/**
	 * The demotion itself, shared by the #743 consecutive-timeout streak and the
	 * #1459 wedged-write rule. Both mean the same thing — this client's input path
	 * is not moving — and both need the same teardown.
	 */
	private demoteForNotifyStall(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		reason: NotifyStallDemotionReason,
	): void {
		// An async verdict belongs to one client generation. Never let a
		// predecessor's decision delete or cool down its replacement.
		if (this.registry.clients.get(key) !== entry.client) return;
		// #1714: retireClient also drops the backlog count; leaving it would make
		// the replacement start at the ceiling and pay a barrier on its first file.
		this.registry.coolDown(key, BROKEN_BASE_COOLDOWN_MS);
		this.notifyStallDemotions.set(key, Date.now());
		void entry.client.shutdown().catch(() => {});
		this.registry.retireClient(key);
		logLatency({
			type: "phase",
			phase: "lsp_notify_backpressure_broken",
			filePath: normalizeMapKey(filePath),
			durationMs: 0,
			metadata: {
				serverId: entry.info.id,
				cooldownMs: BROKEN_BASE_COOLDOWN_MS,
				...reason,
			},
		});
	}

	/**
	 * #1459: the caller's write deadline is a LATENCY bound, not a health verdict.
	 * A scanner whose `didOpen` lands a second after we stopped waiting is slow,
	 * not broken, so its late success retracts the timeout it was charged for.
	 * Without this, three slow-but-healthy scans in a row opened the breaker and
	 * blacked out the security lane for 15 s.
	 */
	private retractNotifyWriteBackpressure(
		key: string,
		serverId: string,
		filePath: string,
		outstandingMs: number,
		client: LSPClientInfo,
	): void {
		// Generation-checked, exactly like the gate: a predecessor's late landing
		// must not decrement its SUCCESSOR's streak and mask a real stall.
		if (this.registry.clients.get(key) !== client) return;
		const streak = this.notifyWriteBackpressureStreak.get(key);
		if (!streak) return;
		const streakAfter = streak - 1;
		if (streakAfter <= 0) this.notifyWriteBackpressureStreak.delete(key);
		else this.notifyWriteBackpressureStreak.set(key, streakAfter);
		logLatency({
			type: "phase",
			phase: "lsp_notify_write_late_landed",
			filePath: normalizeMapKey(filePath),
			durationMs: outstandingMs,
			metadata: { serverId, outstandingMs, streakAfter },
		});
	}

	/**
	 * #1714: record that one more document notify went to this auxiliary.
	 *
	 * Counted at ISSUE time, not on the write's settle: the backlog the sweep
	 * builds is what the server still has to read, and a write that has not landed
	 * yet is part of it. A client-identity change resets the count, because a
	 * respawned server carries none of its predecessor's backlog.
	 */
	private noteAuxNotifyIssued(key: string, client: LSPClientInfo): void {
		const record = this.auxNotifyInflight.get(key);
		if (record && record.client === client) {
			record.unacked += 1;
			return;
		}
		this.auxNotifyInflight.set(key, { client, unacked: 1 });
	}

	/**
	 * #2358: fold one DRAINED notify barrier's per-write latency into the
	 * per-key EWMA. A drained round-trip proves the server processed its
	 * `outstanding` backlog after the ping; duration / outstanding is the
	 * per-document service time the single-threaded scanner actually achieves
	 * under load, which is exactly what a busy-server patience window must be
	 * priced from (#2358's evidence: an 855 ms per-answer server with an
	 * 8-write backlog, able to drain in 10-20 s while healthy).
	 */
	private noteAuxNotifyDrainLatency(
		key: string,
		durationMs: number,
		outstanding: number,
		record?: { client: LSPClientInfo },
	): void {
		if (!(outstanding > 0 && durationMs > 0)) return;
		if (record && this.auxNotifyInflight.get(key) !== record) return;
		const perWriteMs = durationMs / outstanding;
		const prev = this.auxNotifyDrainLatencyEwma.get(key);
		this.auxNotifyDrainLatencyEwma.set(
			key,
			prev === undefined ? perWriteMs : 0.5 * perWriteMs + 0.5 * prev,
		);
	}

	/**
	 * #2358: decide whether a wedged notify write's teardown really fires.
	 *
	 * Before #2358 the breaker killed a server whose write stayed outstanding
	 * past a FIXED window, conflating a dead input path with a busy scanner
	 * draining a burst — the live opengrep kill at #2358's head. The decision
	 * now has two guards, and the record names which one fired:
	 *
	 * - the window is ADAPTIVE — max(fixed floor, k x EWMA per-write latency x
	 *   unacked depth), capped at {@link notifyWedgedCapMs} — so a server that
	 *   historically answers in 855 ms with 8 writes queued earns 13.7 s (k=2),
	 *   not 10 s;
	 * - past the window, the server's process CPU is sampled twice; a BUSY
	 *   server is left alone (the write stays outstanding and the caller re-arms
	 *   this timer), a FLAT or unmeasured one is torn down.
	 *
	 * The hard cap still kills: a busy server that cannot drain inside it is
	 * damaged, and the replacement is the self-heal the breaker exists to
	 * provide.
	 */
	private async decideNotifyStallTeardown(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		token: OutstandingAuxNotifyWrite,
	): Promise<
		| { action: "demote"; reason: NotifyStallDemotionReason }
		| { action: "rearm"; budgetMs: number }
	> {
		if (
			this.registry.clients.get(key) !== entry.client ||
			this.outstandingAuxNotifyWrites.get(key) !== token
		) {
			throw new Error("stale notify generation");
		}
		const outstandingMs = Date.now() - token.startedAt;
		const armedBudgetMs = token.armedBudgetMs;
		if (outstandingMs >= notifyWedgedCapMs()) {
			return {
				action: "demote",
				reason: {
					outstandingMs,
					discriminator: "cap-exceeded",
					budgetMs: armedBudgetMs,
				},
			};
		}
		const verdict = await this.notifyStallCpuVerdict(entry);
		if (
			this.registry.clients.get(key) !== entry.client ||
			this.outstandingAuxNotifyWrites.get(key) !== token
		) {
			throw new Error("stale notify generation");
		}
		if (verdict.cpuVerdict === "busy") {
			this.logNotifyStallCpuBusy(key, entry, filePath, outstandingMs, verdict, {
				budgetMs: armedBudgetMs,
			});
			return { action: "rearm", budgetMs: this.auxNotifyWedgeBudgetMs(key) };
		}
		return {
			action: "demote",
			reason: {
				outstandingMs,
				discriminator:
					verdict.cpuVerdict === "unmeasured"
						? "budget-exceeded"
						: "budget-exceeded-cpu-flat",
				budgetMs: armedBudgetMs,
				ewmaInputMs: this.auxNotifyDrainLatencyEwma.get(key),
				unackedDepth: this.auxNotifyInflight.get(key)?.unacked ?? 0,
				cpuVerdict: verdict.cpuVerdict,
				cpuPercent: verdict.cpuPercent ?? null,
			},
		};
	}

	/**
	 * #1714: is this auxiliary already holding as many documents as it may?
	 *
	 * Read by the sweep's PRE-OPEN pass, which writes `didOpen` directly instead
	 * of going through `touchFile` and so meets neither the #1459 slot gate nor
	 * the drain barrier. Pre-opening is explicitly best-effort — the file's own
	 * `touchFile` opens it a moment later, through the barrier — so a backlogged
	 * scanner is simply left out of the warm-up burst rather than handed a second
	 * copy of every file in the chunk.
	 */
	private auxNotifyBacklogAtCeiling(
		key: string,
		entry: SpawnedServer,
	): boolean {
		const record = this.auxNotifyInflight.get(key);
		if (!record || record.client !== entry.client) return false;
		// Latched open: this scanner is a stall, not a pacing problem, and the
		// breaker owns it. Step aside here too rather than half-throttling it.
		if (record.gateOpen) return false;
		return record.unacked >= serverTraits(entry.info).notifyInflightLimit;
	}

	/**
	 * #1714: hold the next notify until this auxiliary has proven it PROCESSED the
	 * ones already sent. Returns when the caller may write — it never refuses.
	 *
	 * Under the limit there is nothing to prove, so the common case returns without
	 * awaiting anything and the sweep runs at full speed. At the limit the gate
	 * sends ONE request round-trip (`pingLiveness`, #1277,
	 * clients/lsp/client.ts:2577).
	 *
	 * WHY A REPLY PROVES PROCESSING, measured rather than assumed, and declared
	 * as the `replyOrdering: "single-task-ordered"` trait on the row that was
	 * measured (#1722, #1756 stage 1). ast-grep-lsp is tower-lsp-server and
	 * drains its message stream in order on one task, so a request written after
	 * N `didOpen`s is answered after those N are scanned. Live probe against the
	 * real binary, 30 real repository files:
	 *
	 *   idle `workspace/symbol` reply        0 ms
	 *   after 30 didOpens                 2263 ms, 29 of 30 publishes already in
	 *   all 30 processed                  2330 ms
	 *
	 *   idle `textDocument/hover` reply      1 ms
	 *   after 30 didOpens                 2086 ms, 29 of 30 publishes already in
	 *
	 * Idle-zero to loaded-seconds, landing within one document of the whole
	 * backlog, is the ordering property this gate needs; one document of slack is
	 * immaterial against a ceiling of 4 to 8.
	 *
	 * A server that answered requests off a SEPARATE task would not give this
	 * proof, and one that declares `replyOrdering: "threaded"` is therefore
	 * stepped over below rather than round-tripped. What kept such a server safe
	 * BEFORE the trait existed is NOT the fail-open latch: the latch never arms
	 * for it. It answered the barrier instantly, `unacked` reset, and the gate
	 * stayed inert for the whole sweep. Safety comes from the outcome that
	 * inertness produces — the notify sequence is exactly the pre-#1714 one, and
	 * #743's write deadline, backpressure streak and wedge timer own the stall
	 * the same way they did before this change. The throttle buys such a server
	 * nothing; it also costs it nothing. Declaring the trait reaches that same
	 * end state without spending the round-trip, and `unmeasured` — the default,
	 * and every server that has not been probed — keeps the barrier armed
	 * exactly as before, so an unmeasured server is never granted a pacing
	 * change by omission.
	 *
	 * The wait is bounded by the CALLER's remaining budget, never by a schedule of
	 * its own: every waiter gives the shared round-trip only `waitMs`, so a caller
	 * that asked for a 1 s touch still gets one.
	 *
	 * A waiter whose budget runs out does NOT defer the file. It latches the gate
	 * open and falls through to the write. Pacing exists to stop a healthy-but-slow
	 * scanner drowning; a scanner that will not answer at all is a stall, and #743's
	 * write deadline, backpressure streak and wedge timer already own that case —
	 * they demote and respawn it, which is the self-heal that recovered the live
	 * session. Deferring instead withheld the write, accrued no strike, and left
	 * the sweep with no exit.
	 *
	 * Fails OPEN for a client with no liveness round-trip: unmeasurable is not the
	 * same as backlogged, and the codebase already reads this capability as
	 * `pingLiveness?.() ?? true` (clients/lsp/client.ts:281). Every real client
	 * provides it.
	 */
	private async paceAuxNotify(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		waitMs: number,
		context: { source: string; clientScope: LSPTouchClientScope },
	): Promise<void> {
		const record = this.auxNotifyInflight.get(key);
		if (!record) return;
		if (record.client !== entry.client) {
			// A previous generation's backlog says nothing about this client.
			this.auxNotifyInflight.delete(key);
			return;
		}
		// Already handed to the breaker: no barrier, no wait, no extra cost per
		// file. This is what stops a stalled scanner turning every remaining file
		// into a fresh full-budget wait.
		if (record.gateOpen) return;
		const traits = serverTraits(entry.info);
		const limit = traits.notifyInflightLimit;
		if (record.unacked < limit) return;
		// #1756 stage 1: a server that declares `"threaded"` answers requests off
		// a separate task, so its reply is NOT evidence that the backlog was
		// processed. It therefore has no usable liveness proof, and takes the same
		// fail-open path as a client with no round-trip at all — reaching by
		// declaration the inert state such a server used to reach only by
		// measurement, without spending the round-trip.
		const ping =
			traits.replyOrdering === "threaded"
				? undefined
				: entry.client.pingLiveness;
		if (!ping) {
			record.unacked = 0;
			return;
		}
		if (waitMs <= 0) {
			this.openAuxNotifyGate(key, entry, filePath, context, {
				unacked: record.unacked,
				limit,
				waitMs,
				durationMs: 0,
			});
			return;
		}
		if (!record.drain) {
			const startedAt = Date.now();
			const outstanding = record.unacked;
			const client = entry.client;
			const barrier = (async (): Promise<boolean> => {
				let drained = false;
				try {
					drained = await ping.call(client, waitMs);
				} catch {
					// A ping that throws proves nothing about the backlog; treat it as
					// undrained rather than waving the next write through.
					drained = false;
				}
				const current = this.auxNotifyInflight.get(key);
				if (current === record && current.client === client) {
					current.drain = undefined;
					// Subtract the snapshot rather than zeroing: a concurrent touch may
					// have issued a write after this round-trip was sent, and that write
					// is still unacknowledged.
					if (drained)
						current.unacked = Math.max(0, current.unacked - outstanding);
					// Deliberately no `else` latch here. A barrier is only ever created
					// by a call that goes on to await it, so a negative result always
					// reaches a waiter — as `false`, or as that waiter's own timeout —
					// and the waiter is what latches. A second latch here would be
					// unreachable, and no test could hold it honest.
				}
				// #2358: a DRAINED round-trip is a per-write latency measurement —
				// the server really processed its backlog — so it feeds the EWMA
				// the adaptive wedge window is priced from.
				const durationMs = Date.now() - startedAt;
				if (drained)
					this.noteAuxNotifyDrainLatency(key, durationMs, outstanding, record);
				this.noteDrainBarrierOutcome(key, entry, filePath, context, {
					unacked: outstanding,
					limit,
					waitMs,
					durationMs,
					outcome: drained ? "drained" : "stalled",
				});
				return drained;
			})();
			barrier.catch(() => {});
			record.drain = barrier;
			record.stallLogged = false;
		}
		// Each waiter spends only its OWN remaining budget on the shared barrier.
		const waitStartedAt = Date.now();
		const drained = await withDeadline(record.drain, {
			ms: waitMs,
			onTimeout: "undefined",
			onReject: "undefined",
		});
		if (drained !== true) {
			// The waiter gave up before the round-trip answered. Latch open and let
			// the caller write: a barrier whose ping never answers would otherwise
			// tax every remaining file a full budget for nothing.
			this.openAuxNotifyGate(key, entry, filePath, context, {
				unacked: record.unacked,
				limit,
				waitMs,
				durationMs: Date.now() - waitStartedAt,
			});
		}
	}

	/**
	 * #1714: stop pacing this client and hand it to the breaker.
	 *
	 * Latched, not cooled down — a timer here would be a schedule of this gate's
	 * own, and it would race the caller's cadence. The latch clears only when the
	 * record does: a demotion ({@link demoteForNotifyStall}), a client-identity
	 * change, or the service teardown. Every one of those means a new server
	 * process, which is the only event that makes the old backlog meaningless.
	 */
	private openAuxNotifyGate(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		context: { source: string; clientScope: LSPTouchClientScope },
		detail: {
			unacked: number;
			limit: number;
			waitMs: number;
			durationMs: number;
		},
	): void {
		const record = this.auxNotifyInflight.get(key);
		if (record && record.client === entry.client) {
			// `drain` is deliberately left alone. Once the gate is open nothing
			// reads it again — `paceAuxNotify` returns above the barrier — and the
			// round-trip's own settle handler clears it when it finally answers.
			// Clearing it here would be a write no test could hold honest.
			record.gateOpen = true;
		}
		this.noteDrainBarrierOutcome(key, entry, filePath, context, {
			...detail,
			outcome: "stalled",
		});
	}

	/**
	 * #1714: emit at most ONE record per barrier. A stalled barrier can be
	 * abandoned by every file left in the sweep, and one row per file would turn a
	 * single stuck scanner into hundreds of identical records.
	 */
	private noteDrainBarrierOutcome(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		context: { source: string; clientScope: LSPTouchClientScope },
		detail: {
			unacked: number;
			limit: number;
			waitMs: number;
			durationMs: number;
			outcome: "drained" | "stalled";
		},
	): void {
		const record = this.auxNotifyInflight.get(key);
		if (detail.outcome === "stalled" && record) {
			if (record.stallLogged) return;
			record.stallLogged = true;
		}
		this.logDrainBarrier(key, entry, filePath, context, detail);
	}

	/**
	 * #1714: one row per barrier, not per waiter — a burst of N notifies produces
	 * at most one round-trip and one record, so the volume is bounded by the sweep
	 * divided by the limit. Names the server and the file that hit the ceiling, so
	 * "which scanner is falling behind" survives aggregation.
	 */
	private logDrainBarrier(
		key: string,
		entry: SpawnedServer,
		filePath: string,
		context: { source: string; clientScope: LSPTouchClientScope },
		detail: {
			unacked: number;
			limit: number;
			waitMs: number;
			durationMs: number;
			outcome: "drained" | "stalled";
		},
	): void {
		if (detail.outcome === "stalled") {
			incrementDegradationCount({
				kind: "lsp-notify-inflight-stall",
				subject: `${entry.info.id}:${normalizeMapKey(filePath)}`,
				reason: `notify barrier stalled with ${detail.unacked} unacknowledged writes`,
			});
		}
		logLatency({
			type: "phase",
			phase: "lsp_notify_inflight_barrier",
			filePath: normalizeMapKey(filePath),
			durationMs: detail.durationMs,
			metadata: {
				serverId: entry.info.id,
				clientKey: key,
				source: context.source,
				clientScope: context.clientScope,
				...detail,
			},
		});
	}

	/**
	 * #1459: take this auxiliary's resync slot, waiting up to `budgetMs` for it.
	 *
	 * The gate is a QUEUE, not a drop: a healthy scanner accepts a `didOpen` in
	 * milliseconds, so a sweep's neighbours take their turns one after another and
	 * every file still gets scanned — what the gate prevents is N simultaneous
	 * full re-scans flooding one stdin. Only a scanner that cannot accept a write
	 * inside the budget makes a waiter give up, and giving up is reported as a
	 * coverage gap rather than pushed anyway.
	 *
	 * The slot is CLAIMED SYNCHRONOUSLY: the check and the insert sit in one
	 * uninterrupted run of statements, and the returned handle owns the entry. A
	 * version that returned "the slot looks free, go write" and let the caller
	 * insert its own record after an `await` was not a gate at all — when the
	 * holder's write landed, every waiter woke in the same microtask batch, each
	 * read an empty map, and all of them wrote at once (measured: one write at t=0,
	 * then a five-wide flood at t=50 for six touches). That is #1459's own root
	 * cause rebuilt inside the fix for it.
	 *
	 * Returns a handle with `release()` (call on the write's settle, idempotent), or
	 * a verdict naming how long the blocking write has been outstanding.
	 */
	private async claimAuxNotifySlot(
		clientKey: string,
		entry: SpawnedServer,
		filePath: string,
		budgetMs: number,
	): Promise<{ release: () => void } | { outstandingMs: number }> {
		const deadline = Date.now() + budgetMs;
		for (;;) {
			const outstanding = this.outstandingAuxNotifyWrites.get(clientKey);
			// A record left behind by a PREVIOUS client generation (evicted,
			// respawned) says nothing about this client's stdin — drop it, so a stale
			// entry can never starve a healthy server.
			if (outstanding && outstanding.client !== entry.client) {
				this.releaseOutstandingAuxNotifyWrite(clientKey, outstanding);
			} else if (outstanding) {
				const outstandingMs = Date.now() - outstanding.startedAt;
				const remainingMs = deadline - Date.now();
				if (remainingMs <= 0) return { outstandingMs };
				// `settled` never rejects, so this only resolves or times out.
				await withDeadline(outstanding.settled, {
					ms: remainingMs,
					onTimeout: "undefined",
					onReject: "undefined",
				});
				continue;
			}
			// This client was evicted or replaced while we queued — writing to it
			// would target a retired generation. Report the gap instead.
			//
			// `!== entry.client` covers BOTH shapes, and the missing-entry one is the
			// dangerous half: eviction (idle, capacity, a #743 demotion) DELETES the
			// registry entry, so an `undefined`-exempting guard would wave the waiter
			// through to a corpse whose write resolves `true` — and `markTouched` would
			// then record this content as delivered, which is exactly the #1253
			// laundering the debounce entry must never do.
			const current = this.registry.clients.get(clientKey);
			if (current !== entry.client) {
				return { outstandingMs: 0 };
			}
			// ---- No `await` from here to the `set` below: the claim is atomic. ----
			let resolveSettled: (() => void) | undefined;
			const settled = new Promise<void>((resolve) => {
				resolveSettled = resolve;
			});
			const token = {
				startedAt: Date.now(),
				client: entry.client,
				settled,
				armedBudgetMs: 0,
				// SAFETY: the handle is a torn-initialized placeholder. It is armed
				// a beat later in this same atomic claim (no await in between) and
				// thereafter only ever written by this token's own fire/release
				// closures, so the placeholder value is never read by anyone.
				wedgeTimer: undefined as unknown as ReturnType<typeof setTimeout>,
				resolveSettled: (): void => resolveSettled?.(),
			};
			// A write nothing accepts for the whole wedge window is a dead input
			// path, not a slow scan. Armed HERE rather than checked by the next
			// waiter: inside a burst every waiter arrives within one budget, so a
			// waiter-side check could never see the wedge window elapse and a
			// wedged scanner was never demoted. Unref'd so it cannot hold a
			// one-shot host alive, and cleared on release.
			//
			// #2358: the window itself is now ADAPTIVE (issue's `max(fixed,
			// k x EWMA per-answer latency x unacked depth)`, capped), and when it
			// fires the server's process CPU is sampled before the kill — a busy
			// server is left alone and the timer re-arms, so a scanner draining a
			// burst is never killed by construction. Every fire re-checks the
			// token identity after its awaits, so a release or a concurrent
			// demotion that lands mid-sample aborts the decision.
			const fireWedge = async (): Promise<void> => {
				if (
					this.outstandingAuxNotifyWrites.get(clientKey) !== token ||
					this.registry.clients.get(clientKey) !== entry.client
				) {
					this.releaseOutstandingAuxNotifyWrite(clientKey, token);
					return;
				}
				let decision:
					| { action: "demote"; reason: NotifyStallDemotionReason }
					| { action: "rearm"; budgetMs: number };
				try {
					decision = await this.decideNotifyStallTeardown(
						clientKey,
						entry,
						filePath,
						token,
					);
				} catch {
					// A failed decision must not strand the outstanding write or the
					// waiter: fall back to the pre-#2358 demote-at-budget teardown.
					decision = {
						action: "demote",
						reason: {
							outstandingMs: Date.now() - token.startedAt,
							discriminator: "budget-exceeded",
							budgetMs: token.armedBudgetMs,
						},
					};
				}
				if (
					this.outstandingAuxNotifyWrites.get(clientKey) !== token ||
					this.registry.clients.get(clientKey) !== entry.client
				) {
					this.releaseOutstandingAuxNotifyWrite(clientKey, token);
					return;
				}
				if (decision.action === "demote") {
					this.demoteForNotifyStall(
						clientKey,
						entry,
						filePath,
						decision.reason,
					);
					resolveSettled?.();
					return;
				}
				token.wedgeTimer = setTimeout(
					() => void fireWedge(),
					decision.budgetMs,
				);
				token.wedgeTimer.unref?.();
			};
			token.armedBudgetMs = this.auxNotifyWedgeBudgetMs(clientKey);
			token.wedgeTimer = setTimeout(
				() => void fireWedge(),
				token.armedBudgetMs,
			);
			token.wedgeTimer.unref?.();
			this.outstandingAuxNotifyWrites.set(clientKey, token);
			return {
				release: (): void => {
					this.releaseOutstandingAuxNotifyWrite(clientKey, token);
				},
			};
		}
	}
}
