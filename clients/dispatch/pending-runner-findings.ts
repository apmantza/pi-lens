/** Turn-end handoff for runners moved off the post-write critical path. */

import type { RunnerResult } from "./types.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import type { GenerationHandle } from "../generation-guard.js";
import { pathsEqual } from "../path-utils.js";

export interface PendingRunnerFindings {
	filePath: string;
	cwd: string;
	projectRoot: string;
	runnerId: string;
	markedAtMs: number;
	writeIndex?: number;
	result?: RunnerResult;
	/**
	 * #3758/#3813: the producer's captured handle, carried through the drain so
	 * a requeued, capacity-held answer stays fenced to the scope that owned it.
	 * `| undefined` so an explicit `session: handle | undefined` at a dispatch
	 * site stays assignable under `exactOptionalPropertyTypes`.
	 */
	session?: GenerationHandle | undefined;
	/** Stable activation identity; generation is only a late-write fence. */
	sessionId?: string;
	/**
	 * #4617: the last turn boundary at which this entry was still unanswered — a
	 * drain that re-queued it, or a delivery hold that cut its note
	 * (`requeueRunnerFindings`). A crash note re-rendered here reports evidence
	 * an EARLIER turn captured, so the composing turn stamps it carried (never
	 * current) whatever mechanism delayed it. Absent for a failure the current
	 * turn's own drain settled, which is this turn's news. The value is a
	 * process-monotone turn boundary (`nextOrderTurn`, which `resetForSession`
	 * never restarts), so a later turn end always compares strictly greater
	 * across a primary reset; the per-session restartable `turnKey` never
	 * touches this field (#6368 T4).
	 */
	carriedFromTurnKey?: number;
	/**
	 * Round 2 (#6146 thread 3): this entry is a delivery replay — its
	 * complete answer already folded into scan state at an earlier drain,
	 * and a message cap requeued only the part that was cut (a non-blocking
	 * subset, a failure note, a skip note). The next drain delivers it and
	 * must not fold it again as a complete runner result. Set only by the
	 * turn-end delivery holds in `clients/runtime-turn.ts`.
	 */
	deliveryReplay?: true | undefined;
	/**
	 * #6523 r11: the closing line a cap-held retry owed, carried verbatim so the
	 * replay says what it would have said then unless the file changed since.
	 * One field for every closing outcome; absent on a rows-only replay.
	 */
	retryNote?: string | undefined;
	/**
	 * #6523 r12: the retry's outcome was already delivered by its rows (a row
	 * printed, or a blocking row kept), so a conclusive replay never computes a
	 * closing line. Unset when the cap held every row and nothing was said.
	 */
	retryClosed?: true | undefined;
}

interface PendingRunnerPromise extends Omit<PendingRunnerFindings, "result"> {
	promise: Promise<RunnerResult>;
	settled: boolean;
	result?: RunnerResult;
	/** #3758: the dispatch's session; a drain after it retired drops the result. */
	session: GenerationHandle | undefined;
	sessionId?: string;
}

const pending: PendingRunnerPromise[] = [];

/**
 * #6523 r13: a delivery replay carries rows only and never decides anything
 * (no retirement, clean verdict, coverage, cooldown, or last-result record).
 * Only the first drain of the runner's full result is in the decision view;
 * every decision reader takes its entries through here.
 */
export function decisionRunnerFindings<
	T extends { deliveryReplay?: true | undefined },
>(entries: readonly T[]): T[] {
	return entries.filter((entry) => entry.deliveryReplay !== true);
}

/** The drain's and the commit gate's one view of a settled entry. */
function settledSnapshot(entry: PendingRunnerPromise): PendingRunnerFindings {
	return {
		filePath: entry.filePath,
		cwd: entry.cwd,
		projectRoot: entry.projectRoot,
		runnerId: entry.runnerId,
		markedAtMs: entry.markedAtMs,
		writeIndex: entry.writeIndex,
		// #3758/#3813: carry the producer's handle so a requeued snapshot keeps
		// the scope that owned it, and the gate's peek can fence with it.
		session: entry.session,
		sessionId: entry.sessionId,
		carriedFromTurnKey: entry.carriedFromTurnKey,
		deliveryReplay: entry.deliveryReplay,
		retryNote: entry.retryNote,
		retryClosed: entry.retryClosed,
		result: entry.result,
	};
}
const MAX_PENDING_RUNNER_FINDINGS = 50;

/**
 * #3758/#3813: true while the producer's captured scope still owns its settled
 * answer, so a reader on another session must not deliver or gate on it. An
 * entry with no captured handle (a deferral from a released writer) passes:
 * the fence narrows known-retired answers, it never drops an unanswered one.
 * `site` distinguishes which reader dropped it in the degradation row.
 */
function ownedByLiveSession(
	entry: PendingRunnerPromise,
	site: string,
): boolean {
	if (entry.session === undefined) return true;
	return (
		entry.session.guardedWrite(
			`${site}:${entry.runnerId}:${entry.filePath}`,
			() => true,
		) !== undefined
	);
}

export function deferRunnerFindings(
	entry: Omit<PendingRunnerFindings, "result"> & {
		promise: Promise<RunnerResult>;
		/**
		 * #3568: the dispatch's session. session_start clears this store in the
		 * same tick it bumps the generation, so an entry deferred after that is
		 * one the next session's turn end must not drain.
		 */
		session?: GenerationHandle;
		sessionId?: string;
	},
): void {
	const { session, sessionId, ...owned } = entry;
	if (
		session !== undefined &&
		session.guardedWrite(`${entry.runnerId}:${entry.filePath}`, () => true) ===
			undefined
	) {
		void entry.promise.catch(() => undefined);
		return;
	}
	const tracked: PendingRunnerPromise = {
		...owned,
		session,
		sessionId,
		settled: false,
	};
	// Attach exactly once at ownership time. Re-attaching at every turn end
	// accumulates handlers on a promise that may never settle (#2122 F8).
	void tracked.promise.then(
		(result) => {
			tracked.result = result;
			tracked.settled = true;
		},
		(error: unknown) => {
			tracked.result = {
				status: "failed",
				diagnostics: [],
				semantic: "warning",
				failureKind: "exception",
				failureMessage: String(error).slice(0, 200),
			};
			tracked.settled = true;
		},
	);
	track(tracked);
}

/**
 * #3813: hand a drained, settled result back for the next turn end because the
 * turn-end cap cut the part that carried it. It re-enters through the same
 * bounded store as a fresh deferral (same cap, same eviction record) and the
 * next drain re-gates it for freshness against its original `markedAtMs`. It
 * carries the producer's captured handle, so the next drain still fences it to
 * the scope that owned the result (#3758); a requeue after that scope retired
 * is dropped with its counted `generation-guard-stale-write` row.
 */
export function requeueRunnerFindings(
	entry: PendingRunnerFindings & { result: RunnerResult },
): void {
	const { result, ...owned } = entry;
	track({
		...owned,
		session: entry.session,
		sessionId: entry.sessionId,
		promise: Promise.resolve(result),
		settled: true,
		result,
	});
}

function track(tracked: PendingRunnerPromise): void {
	pending.push(tracked);
	if (pending.length > MAX_PENDING_RUNNER_FINDINGS) {
		const evicted = pending.shift();
		if (evicted) {
			incrementDegradationCount({
				kind: "runner-findings-evicted",
				subject: `${evicted.runnerId}:${evicted.filePath}`,
				reason: `pending runner cap ${MAX_PENDING_RUNNER_FINDINGS}`,
			});
		}
	}
}

/**
 * Resolve already-finished runner work for this turn. Unfinished work remains
 * owned by the store and is retried at the next turn boundary — and an entry
 * this drain could have delivered is stamped with the boundary that left it
 * waiting, so a later drain reads the note it renders as carried (#4617 review
 * F2).
 */
export async function drainPendingRunnerFindings(
	maxWaitMs = 2_000,
	currentSession?: GenerationHandle,
	currentSessionId?: string,
	/**
	 * #4617 / #6368 T4: the process-monotone turn boundary value this drain
	 * draws (`nextOrderTurn`), stamped on every entry it leaves waiting so a
	 * later turn end on the same clock reads it as carried.
	 */
	turnKey?: number,
): Promise<PendingRunnerFindings[]> {
	if (pending.length === 0) return [];
	const current = pending.splice(0, pending.length);
	const results: PendingRunnerFindings[] = [];
	// Give already-resolved promises one microtask turn without introducing a
	// wall-clock wait. This observes completed work while preserving the F5
	// zero-budget contract for in-flight runners.
	if (maxWaitMs === 0) await Promise.resolve();
	if (maxWaitMs > 0 && current.some((entry) => !entry.settled)) {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, maxWaitMs);
			timer.unref?.();
		});
	}
	for (const entry of current) {
		// #3758: a turn end of another session (a concurrent secondary's, in
		// the gap before the next session_start clears this store) must not
		// deliver a retired session's result; the drop leaves the handle's row.
		if (!ownedByLiveSession(entry, "turn-end")) continue;
		if (
			currentSessionId !== undefined &&
			entry.sessionId !== undefined &&
			entry.sessionId !== currentSessionId
		) {
			pending.push(entry);
			continue;
		}
		if (
			currentSession !== undefined &&
			entry.session !== undefined &&
			entry.session.generation !== currentSession.generation
		) {
			pending.push(entry);
			continue;
		}
		if (entry.settled && entry.result) {
			results.push(settledSnapshot(entry));
		} else {
			// #4617 review F2/V1: only a drain that could have delivered this entry
			// stamps it, on its own session's clock; the two branches above keep
			// another session's or scope's entry unstamped, because their boundary is
			// not one the owner crossed. Mutated in place, never spread: the
			// producer's own `promise` handler settles `settled`/`result` on THIS
			// object, so a copy would stay `settled: false` forever. The first
			// boundary wins, so the stamp stays the earliest turn it reports about.
			if (turnKey !== undefined && entry.carriedFromTurnKey === undefined)
				entry.carriedFromTurnKey = turnKey;
			pending.push(entry);
		}
	}
	return results;
}

/**
 * #3814: the answers that have settled, WITHOUT removing them: the turn-end
 * drain still owns delivery, so a non-blocking answer the commit gate looked at
 * is not lost. The store keeps no per-entry state for the gate, so a fault while
 * judging one answer cannot leave it unjudged for later attempts (r1 L2). An
 * in-flight run is not returned: it has said nothing yet, and the store still
 * owns it for the turn-end drain.
 *
 * #3758: it admits only answers whose producer scope is still live, the same
 * owned-admission the drain applies. A commit gate in the gap before the next
 * session_start clears this store must not block on a retired session's answer.
 *
 * #6523 r13: it is the decision view, so it omits delivery replays; a replay
 * carries rows only and never decides anything.
 */
export function peekSettledRunnerFindings(): PendingRunnerFindings[] {
	return decisionRunnerFindings(
		pending.flatMap((entry) => {
			if (!entry.settled || !entry.result) return [];
			if (!ownedByLiveSession(entry, "commit-gate")) return [];
			return [settledSnapshot(entry)];
		}),
	);
}

/**
 * #6146 r6 (F6): whether a collect-later re-check for this file and runner is
 * still queued (deferred, not yet settled). This store owns the queue, so it
 * owns the answer; a widget row stamped `recheckRunning` at carry time is a
 * copy that goes stale the moment the queue drains.
 */
export function isRunnerRecheckQueued(
	filePath: string,
	runnerId: string,
): boolean {
	return pending.some(
		(entry) =>
			!entry.settled &&
			entry.runnerId === runnerId &&
			pathsEqual(entry.filePath, filePath),
	);
}

/**
 * #6560: resolves once the store's answers for `runs` have settled. The store
 * attached its own handler first, so a drain after this finds them settled.
 */
export async function whenRunnersSettle(
	runs: readonly { filePath: string; runnerId: string }[],
): Promise<void> {
	await Promise.allSettled(
		pending.flatMap((entry) =>
			runs.some(
				(run) =>
					run.runnerId === entry.runnerId &&
					pathsEqual(run.filePath, entry.filePath),
			)
				? [entry.promise]
				: [],
		),
	);
}

/** Drop a stale answer and record the lost re-run coverage. */
export function dropStaleRunnerFindings(entry: PendingRunnerFindings): void {
	if (!entry.result) return;
	incrementDegradationCount({
		kind: "runner-findings-stale",
		subject: `${entry.runnerId}:${entry.filePath}`,
		reason: "completed result was older than the latest file edit",
	});
}

export function resetPendingRunnerFindings(): void {
	pending.length = 0;
}

export function pendingRunnerFindingsSize(): number {
	return pending.length;
}

/**
 * Test seam (#4484 review F5): resolves once every run in the store has
 * settled. The store attached its own handler first, so each entry's
 * `settled` view is current when this resolves; a test joins a collect-later
 * run on its promise instead of polling.
 */
export async function settlePendingRunnerFindingsForTests(): Promise<void> {
	await Promise.allSettled(pending.map((entry) => entry.promise));
}
