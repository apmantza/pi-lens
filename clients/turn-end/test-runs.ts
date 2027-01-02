/**
 * The one owner of the tests a turn end runs (#6165).
 *
 * It decides which test files this turn's edits start, what happens to a target
 * the batch was cut out of, and what the finished batch stores. The composer
 * (`clients/runtime-turn.ts`) makes one call and reads nothing back: the batch
 * runs on after the turn end, and its result reaches the agent through the
 * test-run record and `test-runner-delivery.ts`, never through the message.
 *
 * In order: list the candidates, select the targets (last turn's cut ones
 * first), launch the batch, settle its outcome. Which rows of the persisted
 * lists survive a write is the record owner's rule (`commitTestRunRecord`).
 */

import {
	diskPathForSyscall,
	showPath,
	toolBaseDir,
	type PathKey,
} from "../path-types.js";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AdvisoryProvenance,
	snapshotAdvisoryProvenance,
} from "../advisory-provenance.js";
import { emitBounded } from "../bounded-telemetry.js";
import { type CacheManager, fromTurnStateKey } from "../cache-manager.js";
import type { CascadeResult } from "../cascade-types.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import {
	clearGitGuardTestFailure,
	mergeGitGuardTestFailure,
} from "../git-guard.js";
import { logLatency } from "../latency-logger.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { normalizeMapKey, resolveUnfolded } from "../path-utils.js";
import {
	type ProjectCodeAdmission,
	runInFileProject,
} from "../project-code-admission.js";
import type {
	DeferredTestTarget,
	TestRunnerFindingsCache,
	TestRunnerVerdict,
} from "../project-diagnostics/runner-adapters/runner-findings.js";
import { hasAmbientPythonEnvironment } from "../python-ambient-environment.js";
import { formatRunDurationMs } from "../run-duration.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import { getAmbientAbortSignal } from "../safe-spawn.js";
import type { SessionScope } from "../session-scope.js";
import {
	beginTurnDeferrals,
	commitTestRunRecord,
	type TurnDeferrals,
} from "../test-run-record.js";
import {
	isCompletedPassResult,
	isExcludedTestTarget,
	isRunnerErrorResult,
	RUNNERS,
	type TestResult,
	type TestRunnerClient,
	testRunKey,
} from "../test-runner-client.js";
import { createTurnEndTestRoots } from "../test-target-roots.js";

/**
 * #2504 — bounds on the per-turn test-runner fan-out.
 *
 * The reported turn fired 59 `vitest.cmd` spawns at once from a bare
 * `Promise.allSettled(targets.map(...))`. Each spawn carries its OWN 60 s
 * timeout (`test-runner-client.ts`), which bounds one target and says nothing
 * about the batch: 59 of them starved the event loop for the whole turn
 * (`cpuCoverageRatio 0.56`, 20 orphan-backstop escalations inside the storm).
 *
 * Three separate bounds, because they fail differently:
 *  - CONCURRENCY caps how much CPU the batch can hold at one instant;
 *  - TARGET COUNT caps how much work one turn may enqueue at all;
 *  - the WALL BUDGET caps how long the batch may keep spawning, and is raced
 *    against the ambient abort signal so a cancelled turn stops dispatching
 *    immediately rather than at the next natural boundary.
 *
 * #2522: the batch budget shipped at 90 s in #2509 — well over the turn
 * itself, so a slow/hung batch could still hold up the agent for most of a
 * turn before the bound even engaged. Reconciled down to 20 s (one constant,
 * not a second budget alongside it): well under the turn, and still an order
 * of magnitude below the PER-TARGET 60 s cap in `test-runner-client.ts`, so
 * the batch bound is the one that actually fires first for a stuck target.
 *
 * #2522 review round 2: lowering the budget on its own made things WORSE,
 * because the "deferred to the next turn" this comment used to claim did not
 * exist. `runTestTargetsBounded` returned a skipped COUNT and threw the
 * identity of the unrun targets away, so a target slower than the budget
 * produced no result, no cache record and no output — every turn, forever —
 * while a PARTIAL batch fell through to the clean branch and was reported as
 * "all tests passed". The deferral is now a real mechanism:
 *
 *  - the batch owns an `AbortController` that is handed to each target's spawn
 *    (`TestRunRequest.signal` → `safeSpawnAsync`), so reaching the bound KILLS
 *    what is in flight instead of leaving it to burn its own 60 s timeout and
 *    then mutate a results array the caller has already consumed;
 *  - the killed set plus the never-dispatched set is returned BY IDENTITY as
 *    `deferred`, persisted on the `test-runner-findings` record as
 *    `deferredTargets`, and dispatched FIRST on the next turn — ahead of
 *    failed-first/related/self — under the same `TEST_RUNNER_MAX_TARGETS` cap;
 *  - a batch whose `deferred` set is non-empty can never take the clean
 *    branch, so an unfinished run is never reported as a green one and never
 *    relaxes the `--lens-guard` commit gate.
 */
export const TEST_RUNNER_BATCH_CONCURRENCY = 4;
export const TEST_RUNNER_MAX_TARGETS = 12;
/** #3871: owning-checkout rows one `turn_end_test_selection` record carries; the rest are counted in `rootsOmitted`. */
const TURN_END_SELECTION_ROOT_ROWS = 8;
export const TEST_RUNNER_BATCH_BUDGET_MS = 20_000;
/**
 * How many consecutive turn-end batches a target may be cut out of before it
 * is retired from turn-end selection altogether.
 *
 * Without this the deferral is a LIVELOCK, and not hypothetically: this
 * repo's own `tests/index-integration.test.ts` — which turn-end resolves
 * through the `related` strategy whenever `clients/runtime-turn.ts` is
 * edited — takes 26.4 s, MORE than the entire 20 s batch budget on its own.
 * Deferring it puts it FIRST in the next batch, where it is cut again at
 * 20 s, and again, every turn, forever. A target that cannot fit the budget
 * is not a scheduling problem retrying can solve; it is reported once per
 * occurrence and dropped, so the turn stops paying 20 s for it.
 */
export const TEST_RUNNER_MAX_DEFERRALS = 2;

export interface BoundedTestBatchOutcome<R, T> {
	/** One entry per target that was dispatched AND settled before the close. */
	results: PromiseSettledResult<R>[];
	/**
	 * The targets that produced no usable result — never dispatched, or in
	 * flight and killed when a bound fired. Returned BY IDENTITY, not as a
	 * count: this IS the deferral set the caller persists and re-runs first
	 * next turn (#2522 review round 2, F1). `deferred.length` is the count the
	 * pre-round-2 `skipped` field used to carry, so there is exactly one
	 * source of truth for "what didn't run".
	 *
	 * A target that FINISHED before the batch closed is not in here — the stamp
	 * that decides that is taken by the `.then` attached AT DISPATCH (see
	 * `settledBeforeClose` below), so it is never charged an attempt toward
	 * retirement (#2522 review round 3 F4, re-founded in round 4 on the stamp
	 * instead of a queue hop).
	 */
	deferred: T[];
	/** Which bound ended the batch early, if either did. */
	stopReason?: "budget" | "abort" | undefined;
}

/**
 * Run `run` over `targets` with a concurrency cap, a batch-wide wall budget
 * and an abort-signal race. Reuses `mapWithConcurrency` (the repo's existing
 * worker-pool shape) rather than hand-rolling a second pool.
 *
 * Both bounds are enforced twice on purpose: cooperatively, before each
 * dispatch, so no NEW work starts past the bound; and as a real race against
 * the pool, so an in-flight target cannot hold the batch past its budget.
 * Whatever has settled by then is returned — a partial batch of real results
 * is strictly better than none, and the caller reports the shortfall.
 */
export async function runTestTargetsBounded<T, R>(args: {
	targets: T[];
	concurrency: number;
	budgetMs: number;
	signal?: AbortSignal | undefined;
	/**
	 * The batch's OWN abort signal is passed as the second argument: the runner
	 * must thread it into its spawn so a target that outlives the wall budget is
	 * killed, not merely abandoned (#2522 review round 2, F1).
	 */
	run: (target: T, signal: AbortSignal) => Promise<R>;
}): Promise<BoundedTestBatchOutcome<R, T>> {
	const results: PromiseSettledResult<R>[] = [];
	if (args.targets.length === 0) return { results, deferred: [] };

	let stopReason: "budget" | "abort" | undefined;
	// One controller for the whole batch. Aborting it tree-kills every child the
	// runner has in flight (`safeSpawnAsync` honours the signal it is handed),
	// which is what turns "the bound fired" into "the work actually stopped".
	const batchAbort = new AbortController();
	// Latched at the moment this call returns. Nothing may push into `results`
	// after that: the caller has already consumed the array, and a late push
	// would silently change a batch it has finished reasoning about.
	let closed = false;
	/**
	 * #2522 review round 4, I4: "was this target CUT, or did it FINISH?" is a
	 * semantic question, and this set is the answer — stamped by the `.then`
	 * attached to `run`'s promise AT DISPATCH, which is that promise's FIRST
	 * continuation. Nothing but a microtask can run between the promise settling
	 * and this stamp, and every path that closes the batch (`setTimeout`, the
	 * ambient signal's `abort` event, the pool settling after every mapper has
	 * returned) reaches `finish()` from a macrotask or later. So `closed` read
	 * here is exactly "the batch was already cut when this value existed".
	 *
	 * Round 3 read the same flag from the mapper's own `await` continuation,
	 * which is several continuations downstream of the settle — a macrotask CAN
	 * interleave there — and papered over the resulting misclassification with a
	 * `setImmediate` hop plus a `latchedOut` parking array. Both are gone: the
	 * hop made the answer depend on queue ordering, which is the thing that kept
	 * producing findings (a spawn aborted BEFORE it started resolves
	 * synchronously, so the hop folded it back in as a completed run — round 4
	 * P3c).
	 */
	const settledBeforeClose = new Set<number>();
	const budgetMs = Math.max(0, args.budgetMs);
	const deadline = Date.now() + budgetMs;
	const shouldStop = (): boolean => {
		if (stopReason !== undefined) return true;
		if (args.signal?.aborted) {
			stopReason = "abort";
			return true;
		}
		if (Date.now() >= deadline) {
			stopReason = "budget";
			return true;
		}
		return false;
	};

	const pool = mapWithConcurrency(
		args.targets.map((target, index) => ({ target, index })),
		Math.max(1, args.concurrency),
		async ({ target, index }) => {
			if (shouldStop()) return;
			const running = args.run(target, batchAbort.signal);
			// Attached HERE, at dispatch, so it is the promise's first
			// continuation — see `settledBeforeClose`. A value that only exists
			// because the batch was cut (a killed spawn's runner error, or
			// `safeSpawnAsync`'s synchronous "Spawn aborted before start") settles
			// strictly after the close and is therefore never recorded, so the
			// caller defers that target instead of reading it as a completed run.
			const stamp = running.then(
				(value) => {
					if (closed) return;
					settledBeforeClose.add(index);
					results.push({ status: "fulfilled", value });
				},
				(reason) => {
					if (closed) return;
					settledBeforeClose.add(index);
					results.push({ status: "rejected", reason });
				},
			);
			// The stamp swallows both settlements, so this only keeps the pool's
			// concurrency slot held for as long as the work actually runs.
			await stamp;
		},
	);
	// The pool's mapper swallows every throw from an async `run`; a `run` that throws
	// SYNCHRONOUSLY still rejects the pool and closes the whole batch (everything defers,
	// nothing publishes clean). Production runners are async, so this is fail-safe, not reachable.
	void pool.catch(() => {});

	await new Promise<void>((resolve) => {
		let settled = false;
		const finish = (reason?: "budget" | "abort"): void => {
			if (settled) return;
			settled = true;
			if (reason !== undefined) stopReason ??= reason;
			// Latch BEFORE resolving, so no continuation scheduled by the kill
			// below can slip a result in behind the caller's back.
			closed = true;
			// Kill whatever is still in flight. Without this the pool ran on past
			// the bound: a stuck vitest spawn kept a core busy to its own 60s
			// timeout, long after the turn had moved on.
			batchAbort.abort();
			clearTimeout(timer);
			args.signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		const onAbort = (): void => finish("abort");
		const timer = setTimeout(() => finish("budget"), budgetMs);
		// A pending batch timer must never hold the process open.
		timer.unref?.();
		if (args.signal?.aborted) finish("abort");
		else args.signal?.addEventListener("abort", onAbort, { once: true });
		void pool.then(
			() => finish(),
			() => finish(),
		);
	});

	return {
		results,
		deferred: args.targets.filter((_, index) => !settledBeforeClose.has(index)),
		stopReason,
	};
}

/** What the test runs need of the turn end's dependencies. */
export interface TestRunTurn {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	testRunnerClient: TestRunnerClient;
	getFlag: (name: string) => boolean | string | undefined;
	dbg: (message: string) => void;
	sessionId?: string;
	sessionScope?: SessionScope;
	/** Stage completed test results for the post-agent non-context surface. */
	onTestRunnerComplete?:
		| ((args: {
				cwd: string;
				sessionId: string;
				generation: number;
				targetCount: number;
				hasFindings: boolean;
		  }) => void)
		| undefined;
}

/** What this turn changed, and whose project code it may run. */
export interface TurnEdits {
	cwd: string;
	/** The edited files, as the turn state names them. */
	files: readonly string[];
	cascadeResults: readonly CascadeResult[];
	/** The turn end's own admission, which asks about each root once. */
	admission: ProjectCodeAdmission;
}

type ResolvedTestTarget = NonNullable<
	ReturnType<TestRunnerClient["getTestRunTarget"]>
>;

interface SelectedTarget extends Omit<ResolvedTestTarget, "strategy"> {
	/** `deferred` is no resolver strategy: a target of last turn's cut batch. */
	strategy: ResolvedTestTarget["strategy"] | "deferred";
	sourceFile: string;
	/**
	 * The checkout root this target is selected and run in (#3871): the session
	 * cwd, or the linked worktree that owns it. Not persisted; a carried target
	 * re-derives it from its path.
	 */
	testRoot: string;
	/** Cut-batch count carried in from the record, for the cap. */
	deferralAttempts?: number;
}

/** A file whose tests this turn may have broken. */
interface Candidate {
	display: string;
	abs: string;
	isNeighbor: boolean;
}

/** The targets chosen so far, and what both selection steps judge them by. */
interface Selection {
	turn: TestRunTurn;
	cwd: string;
	sessionId: string;
	admission: ProjectCodeAdmission;
	/** One resolver per turn, so both steps share its per-directory memo. */
	testRootFor: (absoluteFile: string) => string;
	deferrals: TurnDeferrals;
	/** Keys of the targets this session retired, carried and new. */
	retiredKeys: Set<string>;
	/** Keys of the targets already judged this turn. */
	seen: Set<string>;
	targets: SelectedTarget[];
	/** Targets left out because their root may not run its own code. */
	untrusted: number;
}

/** One launched batch: everything its outcome is judged and recorded by. */
interface TestBatch {
	turn: TestRunTurn;
	cwd: string;
	sessionId: string;
	deferrals: TurnDeferrals;
	targets: readonly SelectedTarget[];
	/** The targets each run answers for, by the test file its result names. */
	covered: Map<string, readonly SelectedTarget[]>;
	/** `getFileSeq` of each target's source at launch, by target. */
	launchSeqs: ReadonlyMap<SelectedTarget, number | undefined>;
	firedAtTurn: number;
	generation: number;
	/** The state of the batch's source and test files, read now. */
	readProvenance: () => AdvisoryProvenance;
	launchedFrom: AdvisoryProvenance;
}

/**
 * Start the tests of this turn's edits. Resolves once the batch is launched;
 * the batch itself is never awaited.
 */
export async function startTurnEndTests(
	turn: TestRunTurn,
	edits: TurnEdits,
): Promise<void> {
	const { cwd, files } = edits;
	if (turn.getFlag("no-tests") || files.length === 0) return;
	// The identity a cut target is stamped with and matched by (#2522).
	const sessionId = turn.sessionId ?? turn.runtime.telemetrySessionId;
	if (turn.sessionScope?.role === "secondary") {
		recordSecondarySkip(turn, cwd, sessionId, files.length);
		return;
	}
	const candidates = testCandidates(edits);
	const prior = readTestRunRecord(turn, cwd);
	const carried = prior?.deferredTargets ?? [];
	const deferrals = beginTurnDeferrals({
		cwd,
		sessionId,
		prior,
		dbg: turn.dbg,
	});
	const selection: Selection = {
		turn,
		cwd,
		sessionId,
		admission: edits.admission,
		testRootFor: createTurnEndTestRoots(cwd),
		deferrals,
		retiredKeys: new Set(deferrals.retired.map(deferrals.keyOf)),
		seen: new Set(),
		targets: [],
		untrusted: 0,
	};
	await selectCarriedTargets(selection, carried);
	await selectCandidateTargets(selection, candidates);
	if (selection.targets.length > 0) {
		launchBatch(selection, candidates, (prior?.testRunGeneration ?? 0) + 1);
	} else if (carried.length > 0) {
		// Nothing fired, so no outcome will write the list back, but this turn
		// still settled part of it (targets retired at the cap, or dropped because
		// their file is gone). Persist that rather than re-read dead paths on
		// every future turn.
		commitTestRunRecord(turn.cacheManager, cwd, {
			kind: "carry",
			turn: deferrals,
		});
	}
}

/**
 * #6208 (maintainer decision 2026-12-15): a secondary (subagent) session runs
 * no tests. The project keeps one test-run record, and a secondary's batch
 * raced the primary's on it: both could allocate the same next generation. One
 * selection row per primary turn says why its edits ran nothing.
 */
function recordSecondarySkip(
	{ runtime }: TestRunTurn,
	cwd: string,
	sessionId: string,
	candidates: number,
): void {
	emitBounded(
		"turn_end_test_selection",
		`${cwd}:secondary:${sessionId}`,
		{
			filePath: cwd,
			durationMs: 0,
			metadata: {
				sessionId,
				skipped: "secondary-session",
				candidates,
				selected: 0,
			},
		},
		{ capPerTurn: { limit: 1, turnIndex: runtime.turnIndex } },
	);
}

function readTestRunRecord(
	{ cacheManager }: TestRunTurn,
	cwd: string,
): TestRunnerFindingsCache | undefined {
	return cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	)?.data;
}

/**
 * The edited files, then the cascade neighbors (files that import an edited
 * file): a neighbor's own tests can break even though its source was not
 * touched (#628). The cascade's own budget already bounds the neighbor set.
 */
function testCandidates({
	cwd,
	files,
	cascadeResults,
}: TurnEdits): Candidate[] {
	const byKey: Map<PathKey, Candidate> = new Map();
	const add = (file: string, isNeighbor: boolean): void => {
		const { key, disk } = fromTurnStateKey(cwd, file);
		if (!byKey.has(key))
			byKey.set(key, {
				display: file,
				abs: diskPathForSyscall(disk),
				isNeighbor,
			});
	};
	for (const file of files) add(file, false);
	for (const { filePath } of cascadeResults.flatMap((r) => r.neighbors)) {
		add(filePath, true);
	}
	return [...byKey.values()];
}

/**
 * Why this test file gets no place in the batch, first reason first, or
 * `undefined` when it gets one.
 *
 * - `excluded` (#2522): the shared turn-end gate: integration and e2e targets,
 *   out-of-tree files and foreign Git checkouts. No project knob, and its
 *   boolean does not say which, so a log must not claim a cause.
 * - `missing` (#2504): a conventional target that is not on disk cost a full
 *   runner spawn that came back "Test file not found". One stat is cheaper than
 *   a vitest process by four orders of magnitude.
 * - `untrusted`: a test run is project code. Judged before the cap, so a target
 *   in a refused root takes no place from one that may run.
 */
async function refusalOf(
	{ admission, targets }: Selection,
	testFile: string,
	testRoot: string,
): Promise<"excluded" | "missing" | "untrusted" | "over-cap" | undefined> {
	if (isExcludedTestTarget(testFile, testRoot)) return "excluded";
	if (!fs.existsSync(testFile)) return "missing";
	if (await admission.refusal("tests", testRoot)) return "untrusted";
	return targets.length >= TEST_RUNNER_MAX_TARGETS ? "over-cap" : undefined;
}

/**
 * Give the last turn's unfinished targets the first places (#2522): ahead of
 * failed-first, related and self, under the same cap, so a batch that keeps
 * getting cut makes progress instead of re-running whatever this turn happened
 * to touch and dropping the remainder again.
 *
 * What this turn settles about each row goes into `deferrals`: `resolvedKeys`
 * for an own row that was dispatched, retired or dropped as unrunnable, `held`
 * for one that found no room.
 */
async function selectCarriedTargets(
	selection: Selection,
	carriedTargets: readonly DeferredTestTarget[],
): Promise<void> {
	if (carriedTargets.length === 0) return;
	const { turn, cwd, sessionId, deferrals, retiredKeys, seen } = selection;
	const count = {
		redispatched: 0,
		held: 0,
		retired: 0,
		dropped: 0,
		foreign: 0,
	};
	for (const carried of carriedTargets) {
		// Another session still owes this run: this turn may skip the row, and
		// the record owner never deletes it.
		if (!deferrals.isOwn(carried)) {
			count.foreign++;
			continue;
		}
		const testFile = resolveUnfolded(carried.testFile, cwd);
		const key = normalizeMapKey(testFile);
		if (seen.has(key)) {
			deferrals.resolvedKeys.add(key);
			continue;
		}
		const attempts = carried.attempts ?? 0;
		if (attempts >= TEST_RUNNER_MAX_DEFERRALS) {
			deferrals.resolvedKeys.add(key);
			if (!retiredKeys.has(key)) {
				count.retired++;
				retire(selection, carried.runner, testFile, attempts);
			}
			continue;
		}
		// A RunnerConfig carries functions, so the record stores the runner KEY
		// and the config is re-resolved from the one registry.
		const config = RUNNERS[carried.runner];
		const testRoot = selection.testRootFor(testFile);
		const refusal = config
			? await refusalOf(selection, testFile, testRoot)
			: "missing";
		if (!config || refusal === "excluded" || refusal === "missing") {
			deferrals.resolvedKeys.add(key);
			count.dropped++;
			continue;
		}
		if (refusal === "untrusted") {
			// Not settled: it did not run, so its row waits for a turn that may run
			// it. Settling goes by path and would also remove a row that another
			// batch queues while this turn's batch runs.
			seen.add(key);
			selection.untrusted++;
			continue;
		}
		const sourceFile = carried.sourceFile ?? testFile;
		if (refusal === "over-cap") {
			// Held, with `attempts` unchanged: it was never dispatched, so charging
			// it would retire a suite this turn simply had no room for.
			count.held++;
			deferrals.held.push({
				testFile,
				runner: carried.runner,
				sourceFile,
				attempts,
				sessionId,
			});
			continue;
		}
		deferrals.resolvedKeys.add(key);
		seen.add(key);
		count.redispatched++;
		selection.targets.push({
			testFile,
			sourceFile,
			runner: carried.runner,
			config,
			strategy: "deferred",
			testRoot,
			deferralAttempts: attempts,
		});
		turn.dbg(
			`turn_end: re-running deferred test target ${showPath(toolBaseDir(cwd), testFile)} (${carried.runner}) from the previous turn's cut batch`,
		);
	}
	if (count.dropped > 0) {
		turn.dbg(
			`turn_end: dropped ${count.dropped} deferred test target(s) that no longer resolve (missing file, excluded, or unknown runner)`,
		);
	}
	if (count.held > 0) {
		turn.dbg(
			`turn_end: held ${count.held} deferred test target(s) over the per-turn cap of ${TEST_RUNNER_MAX_TARGETS} — kept on the deferral list for the next turn, attempts unchanged`,
		);
	}
	if (count.foreign > 0) {
		turn.dbg(
			`turn_end: ignored ${count.foreign} deferred test target(s) belonging to another session — left on the record for the session that cut them`,
		);
	}
	// The one pushed record for this path: the MCP / Stop-hook route passes a
	// no-op `dbg`, so every line above is invisible there (#2522).
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: cwd,
		phase: "test_runner_deferral",
		durationMs: 0,
		metadata: {
			carried: carriedTargets.length,
			redispatched: count.redispatched,
			heldOverCap: count.held,
			retired: count.retired,
			dropped: count.dropped,
			foreignSession: count.foreign,
			sessionId,
		},
	});
}

/**
 * Take a target that was cut too often out of this session's turn ends. The
 * retirement is persisted: announced only, the candidate step resolved the same
 * file again in the same turn and ran it with a fresh attempt count (#2522).
 */
function retire(
	{ turn, cwd, sessionId, deferrals, retiredKeys }: Selection,
	runner: string,
	testFile: string,
	attempts: number,
): void {
	const shown = showPath(toolBaseDir(cwd), testFile).toString();
	retiredKeys.add(normalizeMapKey(testFile));
	deferrals.retired.push({ testFile, runner, attempts, sessionId });
	// Never silent, and counted rather than once-per-subject: this is the ledger
	// entry that names WHICH suite is too slow to belong in a per-turn batch.
	incrementDegradationCount({
		kind: "test-runner-batch-capped",
		subject: `${cwd}:deferral-exhausted`,
		reason: `test target was cut after ${attempts} turn(s) at the turn-end budget and is retired for this session — too slow for a per-turn batch; run it explicitly (target: ${shown})`,
	});
	turn.dbg(
		`turn_end: retiring deferred test target ${shown} after ${attempts} cut batch(es) — too slow for the turn-end budget, run it explicitly`,
	);
}

/** Give the tests of this turn's candidates the places that are left. */
async function selectCandidateTargets(
	selection: Selection,
	candidates: readonly Candidate[],
): Promise<void> {
	const { turn, cwd, seen, targets } = selection;
	const count = {
		noTestFile: 0,
		excluded: 0,
		missing: 0,
		overCap: 0,
		retired: 0,
	};
	const candidatesByRoot = new Map<string, number>();
	for (const { display, abs, isNeighbor } of candidates) {
		// #3871: select in the checkout that owns the edit.
		const testRoot = selection.testRootFor(abs);
		candidatesByRoot.set(testRoot, (candidatesByRoot.get(testRoot) ?? 0) + 1);
		const target = turn.testRunnerClient.getTestRunTarget(
			abs,
			testRoot,
			turn.runtime.turnIndex,
		);
		if (!target) {
			count.noTestFile++;
			turn.dbg(
				`turn_end: ${display} → no test file found${isNeighbor ? " (cascade-neighbor)" : ""}`,
			);
			continue;
		}
		const key = normalizeMapKey(target.testFile);
		if (seen.has(key)) continue;
		seen.add(key);
		const shown = showPath(toolBaseDir(cwd), target.testFile).toString();
		// #2522: THE gate that makes the deferral cap a cap. Whichever strategy
		// produced it, a target retired this session is not fired again.
		if (selection.retiredKeys.has(key)) {
			count.retired++;
			turn.dbg(
				`turn_end: ${display} → test target retired earlier this session (outran the turn-end batch budget), skipping spawn (${shown})`,
			);
			continue;
		}
		switch (await refusalOf(selection, target.testFile, testRoot)) {
			case "excluded":
				count.excluded++;
				turn.dbg(
					`turn_end: ${display} → test target excluded by the built-in turn-end policy, skipping spawn (${shown})`,
				);
				break;
			case "missing":
				count.missing++;
				turn.dbg(
					`turn_end: ${display} → test file missing, skipping spawn (${shown})`,
				);
				break;
			case "untrusted":
				selection.untrusted++;
				break;
			case "over-cap":
				count.overCap++;
				break;
			case undefined:
				targets.push({ ...target, sourceFile: abs, testRoot });
				turn.dbg(
					`turn_end: ${display} → test ${target.runner} ${shown} (${target.strategy}${isNeighbor ? ", cascade-neighbor" : ""})`,
				);
		}
	}
	if (count.excluded > 0) {
		turn.dbg(
			`turn_end: excluded ${count.excluded} test target(s) by the built-in turn-end policy`,
		);
	}
	if (count.retired > 0) {
		turn.dbg(
			`turn_end: skipped ${count.retired} test target(s) retired earlier this session for outrunning the turn-end batch budget`,
		);
	}
	if (count.missing > 0) {
		turn.dbg(
			`turn_end: skipped ${count.missing} test target(s) whose file no longer exists`,
		);
	}
	if (count.overCap > 0) {
		// Never silent: the agent is told that some of this turn's tests were not
		// run, rather than reading an all-green batch that covered part of the
		// edit set.
		recordDegradationOnce({
			kind: "test-runner-batch-capped",
			subject: cwd,
			reason: `turn touched more test targets than one turn may fire; ran ${TEST_RUNNER_MAX_TARGETS}, skipped ${count.overCap} — re-run the remainder with lens_diagnostics or edit them in a smaller batch`,
		});
		turn.dbg(
			`turn_end: test target count capped at ${TEST_RUNNER_MAX_TARGETS}, ${count.overCap} skipped`,
		);
	}
	recordSelection(selection, candidates.length, candidatesByRoot, count);
}

/**
 * #3871: ONE record per turn, pushed (the MCP / Stop-hook route's `dbg` is a
 * no-op), so a turn that ran 0 tests says which checkout owned each edit and
 * why nothing was selected.
 */
function recordSelection(
	{ turn, cwd, sessionId, targets, untrusted }: Selection,
	candidates: number,
	candidatesByRoot: ReadonlyMap<string, number>,
	count: {
		noTestFile: number;
		excluded: number;
		missing: number;
		overCap: number;
		retired: number;
	},
): void {
	const roots = [...candidatesByRoot].map(([root, candidateCount]) => ({
		root: root === cwd ? "." : toRunnerDisplayPath(cwd, root),
		candidates: candidateCount,
		selected: targets.filter((target) => target.testRoot === root).length,
	}));
	emitBounded(
		"turn_end_test_selection",
		`${cwd}:turn:${turn.runtime.turnIndex}`,
		{
			filePath: cwd,
			durationMs: 0,
			metadata: {
				sessionId,
				candidates,
				selected: targets.length,
				...count,
				...(untrusted > 0 && { untrusted }),
				roots: roots.slice(0, TURN_END_SELECTION_ROOT_ROWS),
				rootsOmitted: Math.max(0, roots.length - TURN_END_SELECTION_ROOT_ROWS),
			},
		},
	);
}

/** Record the launch and fire the batch. Its outcome settles on its own. */
function launchBatch(
	{ turn, cwd, sessionId, deferrals, targets }: Selection,
	candidates: readonly Candidate[],
	generation: number,
): void {
	const { runtime, testRunnerClient } = turn;
	const launchSeqs = new Map(
		targets.map((target) => [target, runtime.getFileSeq(target.sourceFile)]),
	);
	turn.dbg(
		`turn_end: firing ${targets.length} test target(s) async (non-blocking, max ${TEST_RUNNER_BATCH_CONCURRENCY} concurrent)`,
	);
	const firedAtTurn = runtime.turnIndex;
	const files = [
		...candidates.map(({ abs }) => ({ path: abs, role: "source" as const })),
		...targets.map(({ testFile }) => ({
			path: testFile,
			role: "test" as const,
		})),
	];
	const readProvenance = (): AdvisoryProvenance =>
		snapshotAdvisoryProvenance({ cwd, runtime, generation, files });
	// #6797: one run per command and folder. Two `dotnet test` runs of one
	// project build over each other's output.
	const runs = new Map<string, [SelectedTarget, ...SelectedTarget[]]>();
	for (const target of targets) {
		const key = testRunKey(target);
		const run = runs.get(key);
		if (run) run.push(target);
		else runs.set(key, [target]);
	}
	const batch: TestBatch = {
		turn,
		cwd,
		sessionId,
		deferrals,
		targets,
		covered: new Map(),
		launchSeqs,
		firedAtTurn,
		generation,
		readProvenance,
		launchedFrom: readProvenance(),
	};
	commitTestRunRecord(turn.cacheManager, cwd, {
		kind: "launch",
		turn: deferrals,
		generation,
	});
	runTestTargetsBounded({
		targets: [...runs.values()],
		concurrency: TEST_RUNNER_BATCH_CONCURRENCY,
		budgetMs: TEST_RUNNER_BATCH_BUDGET_MS,
		// Both bounds, per AGENTS.md: a wall budget AND the ambient abort signal
		// the rest of the spawn layer already honours.
		signal: getAmbientAbortSignal(),
		run: (group, batchSignal) => {
			// A file deleted while its group waited for a slot names no run and
			// answers for nothing; the run belongs to the files still there.
			const live = group.filter(({ testFile }) => fs.existsSync(testFile));
			const target = live[0] ?? group[0];
			const covered = (live.length > 0 ? live : group).slice(1);
			batch.covered.set(target.testFile, [target, ...covered]);
			return runInFileProject(target.testFile, cwd, () =>
				testRunnerClient.runTestFileAsync(target.testFile, target.testRoot, {
					runner: target.runner,
					config: target.config,
					turnIndex: firedAtTurn,
					alsoCovers: covered.map((other) => other.testFile),
					// The BATCH's signal, so spending the wall budget kills this spawn
					// rather than letting it run out its own 60s timeout behind a batch
					// that has already returned.
					signal: batchSignal,
					// #3871 r2: a failure in a linked worktree reads relative to the
					// session checkout (`.worktrees/x/tests/a.test.ts:12`), which may
					// hold a file at the worktree-relative path.
					displayRoot: cwd,
					// A worktree root without its own runner install is skipped, not run
					// through `npx` (a network fetch) or a bare interpreter.
					requireOwnInstall: target.testRoot !== cwd,
				}),
			);
		},
	})
		.then((outcome) =>
			settleBatch(batch, { ...outcome, deferred: outcome.deferred.flat() }),
		)
		.catch(() => {});
}

type BatchResult = PromiseSettledResult<TestResult>;

/** What a finished batch proved, as every way to store it reads it. */
interface BatchVerdict {
	/** Settled runs, a rejected one included, without the refused ones. */
	settledCount: number;
	results: TestResult[];
	verdicts: TestRunnerVerdict[];
	failures: string[];
	/** #6797: runs that ran no test. Told to the agent, never as a failure. */
	notes: string[];
	/**
	 * Whether ANY reported item is a genuine failing test, as opposed to the
	 * runner itself never completing (#2522). A batch made up ENTIRELY of runner
	 * errors is not something the agent introduced, so it must not read as "fix
	 * before continuing" and must not block a commit.
	 */
	hasRealFailure: boolean;
	/** The targets the batch was cut out of, one attempt more on each. */
	cut: DeferredTestTarget[];
	/**
	 * The turn advanced while the tests ran. A late result is still real
	 * information about what is broken now, so it is stored, tagged (#628).
	 */
	stale: boolean;
	provenance: Pick<
		TestRunnerFindingsCache,
		| "testRunGeneration"
		| "launchedFrom"
		| "publishedAgainst"
		| "provenance"
		| "superseded"
	>;
}

/** Judge a finished batch and store it one way: failed, partial or clean. */
function settleBatch(
	batch: TestBatch,
	outcome: BoundedTestBatchOutcome<TestResult, SelectedTarget>,
): void {
	const results = withoutRefusedRuns(batch, outcome.results);
	const verdicts = verdictsOf(batch, results);
	const cut = cutTargets(batch, outcome);
	const provenance = publishProvenance(batch);
	const stale = batch.turn.runtime.turnIndex !== batch.firedAtTurn;
	const verdict: BatchVerdict = {
		settledCount: results.length,
		verdicts,
		cut,
		provenance,
		stale,
		...readResults(batch, results, stale),
	};
	if (verdict.failures.length > 0) publishFailures(batch, verdict);
	else if (cut.length > 0) publishPartial(batch, verdict);
	else if (results.length > 0) publishClean(batch, verdict);
}

const targetOf = (batch: TestBatch, file: string): SelectedTarget | undefined =>
	batch.targets.find((target) => target.testFile === file);

/** The test files the run that names `file` speaks for. */
const coveredFiles = (batch: TestBatch, file: string): string[] =>
	batch.covered.get(file)?.map((target) => target.testFile) ?? [file];

/**
 * #3871 r2: a target the client refused to start is neither a pass nor a
 * failure. Counted here, then taken out of everything below, so a batch of
 * refusals never publishes a clean run.
 */
function withoutRefusedRuns(
	batch: TestBatch,
	settled: readonly BatchResult[],
): BatchResult[] {
	const { cwd } = batch;
	return settled.filter((result) => {
		if (result.status === "rejected" || !result.value.notRun) return true;
		const { file, runner, notRun } = result.value;
		const root = showPath(
			toolBaseDir(cwd),
			targetOf(batch, file)?.testRoot ?? cwd,
		).toString();
		// #3871: name the refused borrow only when the shell actually set an
		// ambient Python environment.
		const ambientNote =
			runner === "pytest" && hasAmbientPythonEnvironment()
				? "; ambient Python environments outside this checkout were not borrowed"
				: "";
		incrementDegradationCount({
			kind: "turn-end-test-root-skipped",
			subject: notRun,
			reason: `${root} has no ${runner} install of its own${ambientNote}; its tests were skipped rather than fetched through npx or run in another environment`,
		});
		batch.turn.dbg(
			`turn_end: skipped ${showPath(toolBaseDir(cwd), file)}: ${notRun} in ${root}`,
		);
		return false;
	});
}

/** Which source file, at which edit, each run speaks for. */
function verdictsOf(
	batch: TestBatch,
	results: readonly BatchResult[],
): TestRunnerVerdict[] {
	return results.flatMap((result) => {
		if (result.status === "rejected") return [];
		return (batch.covered.get(result.value.file) ?? []).map((target) => {
			const seq = batch.launchSeqs.get(target);
			return {
				file: target.testFile,
				sourceFile: target.sourceFile,
				runner: target.runner,
				fileSeq:
					seq === undefined
						? { state: "unknown", reason: "sequence-unavailable" }
						: { state: "known", value: seq },
			};
		});
	});
}

/** The rows that make the next turn run this batch's unfinished targets. */
function cutTargets(
	{ turn, cwd, sessionId }: TestBatch,
	{
		deferred,
		stopReason: bound,
	}: BoundedTestBatchOutcome<TestResult, SelectedTarget>,
): DeferredTestTarget[] {
	if (deferred.length > 0) {
		const stopReason = bound ?? "incomplete";
		// Counted, not once-per-subject: at a 20s budget this RECURS, and a
		// once-only entry reports the tenth cut batch of a session exactly like
		// the first (#2522).
		incrementDegradationCount({
			kind: "test-runner-batch-capped",
			subject: `${cwd}:${stopReason}`,
			reason: `test batch stopped early (${stopReason}); ${deferred.length} target(s) killed or never dispatched, deferred to the next turn`,
		});
		turn.dbg(
			`turn_end: test batch stopped early (${stopReason}), ${deferred.length} target(s) deferred to the next turn`,
		);
	}
	return deferred.map((target) => ({
		testFile: target.testFile,
		sourceFile: target.sourceFile,
		runner: target.runner,
		// One more cut batch for this target; `selectCarriedTargets` retires it at
		// TEST_RUNNER_MAX_DEFERRALS rather than carrying it forever.
		attempts: (target.deferralAttempts ?? 0) + 1,
		// Stamped with the session that cut it, so the next session re-arms this
		// target instead of inheriting an attempt count measured under a load it
		// never saw (#2522).
		sessionId,
	}));
}

/** Which bytes the batch ran on, and whether they changed while it ran. */
function publishProvenance(batch: TestBatch): BatchVerdict["provenance"] {
	const { launchedFrom, generation } = batch;
	const publishedAgainst = batch.readProvenance();
	const superseded =
		launchedFrom.revision.sessionId !== publishedAgainst.revision.sessionId ||
		launchedFrom.revision.projectSeq !== publishedAgainst.revision.projectSeq ||
		launchedFrom.revision.turnIndex !== publishedAgainst.revision.turnIndex ||
		launchedFrom.files.some(
			(file, index) =>
				publishedAgainst.files[index]?.sha256 !== file.sha256 ||
				publishedAgainst.files[index]?.path !== file.path,
		);
	return {
		testRunGeneration: generation,
		launchedFrom,
		publishedAgainst,
		provenance: publishedAgainst,
		superseded,
	};
}

/** Log every run, and render the ones the agent must hear about. */
function readResults(
	batch: TestBatch,
	settled: readonly BatchResult[],
	stale: boolean,
): Pick<BatchVerdict, "results" | "failures" | "notes" | "hasRealFailure"> {
	const { turn } = batch;
	const failures: string[] = [];
	const notes: string[] = [];
	const results: TestResult[] = [];
	let hasRealFailure = false;
	for (const run of settled) {
		if (run.status === "rejected") {
			recordDelivery(batch, "rejected", {
				outcome: "runner-promise-rejected",
				ledgerReason: "test runner promise rejected",
				reason: String(run.reason).slice(0, 500),
			});
			turn.dbg(`turn_end: test run rejected — ${run.reason}`);
			continue;
		}
		const { value } = run;
		results.push(value);
		if (value.failed > 0) hasRealFailure = true;
		turn.dbg(
			`turn_end: ${stale ? "[stale] " : ""}test ${value.runner} ${path.basename(value.file)} → ${runSummary(value)}`,
		);
		// #1524: also on `error` alone. A runner error (the suite never started,
		// or was interrupted before finishing) can arrive with `failed === 0`;
		// dropped, it sent this result down the clean branch and cleared a prior
		// real test-failure blocker.
		if (isCompletedPassResult(value)) continue;
		// #2028: a conventional test path without an actual file is an expected
		// skip, not an actionable failure.
		if (value.error && String(value.error).includes("Test file not found"))
			continue;
		const formatted = turn.testRunnerClient.formatResult(value);
		if (!formatted) continue;
		(value.failed === 0 && !value.error ? notes : failures).push(formatted);
	}
	const rejected = settled.length - results.length;
	if (rejected > 0) {
		failures.push(
			`Test runner rejected ${rejected} promise(s) before producing a structured result.`,
		);
	}
	return { results, failures, notes, hasRealFailure };
}

/**
 * One run on one log line. A runner error is never a clean "PASS Np/0f" line,
 * tests that passed before it included (#2532), and a duration nobody measured
 * is not `(0ms)` (#1479).
 */
function runSummary(result: TestResult): string {
	const { passed, failed, duration, error } = result;
	if (isRunnerErrorResult(result))
		return passed > 0
			? `error: ${error} (${passed} passed before)`
			: `error: ${error}`;
	const verdict = failed > 0 ? "FAIL" : passed > 0 ? "PASS" : "NONE";
	return `${verdict} ${passed}p/${failed}f (${formatRunDurationMs(duration)})`;
}

/** One bounded row for a batch whose result was demoted. */
function recordDelivery(
	{ cwd, sessionId, generation, targets, firedAtTurn }: TestBatch,
	event: string,
	what: { outcome: string; ledgerReason: string; reason?: string },
): void {
	emitBounded(
		"test_runner_delivery",
		`${cwd}:generation:${generation}:${event}`,
		{
			filePath: cwd,
			durationMs: 0,
			metadata: {
				outcome: what.outcome,
				sessionId,
				generation,
				targetCount: targets.length,
				droppedDetailCount: 0,
				...(what.reason !== undefined && { reason: what.reason }),
			},
		},
		{
			ledgerKind: "test-runner-delivery",
			reason: what.ledgerReason,
			capPerTurn: { limit: 8, turnIndex: firedAtTurn },
		},
	);
}

/**
 * A newer batch has already launched for this project: this one's results are
 * old by construction and must not overwrite it. Its cut targets are handed
 * over, because the newer batch never saw them, and dropping them here meant
 * the suite they belong to simply never ran again (#2522).
 */
function yieldsToNewerBatch(
	{ turn, cwd, deferrals, generation }: TestBatch,
	cut: DeferredTestTarget[],
	label: string,
): boolean {
	const currentGeneration = readTestRunRecord(turn, cwd)?.testRunGeneration;
	if (currentGeneration === undefined || currentGeneration <= generation)
		return false;
	turn.dbg(
		`turn_end: ${label}test generation ${generation} superseded by ${currentGeneration}`,
	);
	if (cut.length > 0) {
		commitTestRunRecord(turn.cacheManager, cwd, {
			kind: "hand-over",
			turn: deferrals,
			cut,
		});
		turn.dbg(
			`turn_end: ${label}carried ${cut.length} cut target(s) into the newer generation's deferral set`,
		);
	}
	return true;
}

/** Tell the delivery seam that this batch's result is on the record. */
function announce(batch: TestBatch, hasFindings: boolean): void {
	const { turn, cwd, sessionId, generation, targets } = batch;
	try {
		turn.onTestRunnerComplete?.({
			cwd,
			sessionId,
			generation,
			targetCount: targets.length,
			hasFindings,
		});
	} catch (deliveryErr) {
		turn.dbg(`turn_end: test delivery staging failed — ${deliveryErr}`);
	}
}

/**
 * Store something the agent must read. `runnerErrorOnly` makes
 * `peekTestFindings` frame it as advisory: nothing in it is a failure the agent
 * introduced.
 */
function publishFindings(
	batch: TestBatch,
	verdict: BatchVerdict,
	content: string,
	runnerErrorOnly: boolean,
): void {
	commitTestRunRecord(batch.turn.cacheManager, batch.cwd, {
		kind: "publish",
		turn: batch.deferrals,
		cut: verdict.cut,
		fields: {
			content,
			stale: verdict.stale,
			results: verdict.results,
			verdicts: verdict.verdicts,
			...verdict.provenance,
			runnerErrorOnly,
		},
	});
	announce(batch, true);
}

function cutNote(cwd: string, cut: readonly DeferredTestTarget[]): string {
	if (cut.length === 0) return "";
	const names = cut.map((target) =>
		showPath(toolBaseDir(cwd), target.testFile).toString(),
	);
	return `${cut.length} test target(s) did not finish within the turn-end batch budget and are deferred to the next turn (they run first): ${names.join(", ")}`;
}

/** Whether this batch's result may move the commit gate of the live session. */
function movesCommitGate({ turn, sessionId }: TestBatch): boolean {
	return (
		Boolean(turn.getFlag("lens-guard")) &&
		sessionId === turn.runtime.telemetrySessionId
	);
}

const completedFiles = (
	batch: TestBatch,
	results: readonly TestResult[],
): string[] =>
	results
		.filter(isCompletedPassResult)
		.flatMap((result) => coveredFiles(batch, result.file));

/**
 * Lift the commit block of the files whose tests passed. Only a completed pass
 * is evidence: a runner error or a zero-test run is not (#1524, #5257). With no
 * such file the call is skipped, because `clearGitGuardTestFailure` reads an
 * empty list as "clear every blocked file".
 */
function liftCommitBlock({ turn, cwd }: TestBatch, passed: string[]): void {
	if (passed.length === 0) return;
	clearGitGuardTestFailure(turn.cacheManager, cwd, turn.runtime, passed);
}

function publishFailures(batch: TestBatch, verdict: BatchVerdict): void {
	const { turn, cwd } = batch;
	const { failures, results, stale } = verdict;
	if (yieldsToNewerBatch(batch, verdict.cut, "")) return;
	const content = [
		stale
			? "[from a prior turn — the edit that triggered this run had already been superseded by the time results came back]"
			: "",
		[...failures, ...verdict.notes].join("\n\n"),
		// A batch can BOTH find a real failure and be cut short. The agent needs
		// to see both, or it reads a partial list as the full one.
		cutNote(cwd, verdict.cut),
	]
		.filter(Boolean)
		.join("\n\n");
	publishFindings(batch, verdict, content, !verdict.hasRealFailure);
	if (movesCommitGate(batch)) {
		liftCommitBlock(batch, completedFiles(batch, results));
		if (verdict.hasRealFailure) {
			mergeGitGuardTestFailure(
				turn.cacheManager,
				cwd,
				turn.runtime,
				content,
				results
					.filter((result) => result.failed > 0)
					.flatMap((result) => coveredFiles(batch, result.file)),
			);
		} else {
			// #2532: merged, an all-runner-error batch blocked the commit with an
			// EMPTY failed-files list, for the event the message calls advisory.
			// The skip is recorded; otherwise nothing says it was deliberate.
			recordDelivery(batch, "runner-error-only", {
				outcome: "runner-error-only-not-blocking",
				ledgerReason:
					"runner-error-only batch kept off the --lens-guard blocker",
			});
		}
	}
	turn.dbg(
		`turn_end: ${failures.length} test failure(s) cached for pull diagnostics and post-agent delivery${stale ? " (stale — turn advanced while tests ran)" : ""}`,
	);
}

/**
 * A PARTIAL batch is not a clean batch (#2522). The record names the cut
 * targets, and the commit gate stays as it was, because nothing here proves
 * anything passed that was not already proven.
 */
function publishPartial(batch: TestBatch, verdict: BatchVerdict): void {
	const { cut, settledCount } = verdict;
	if (yieldsToNewerBatch(batch, cut, "deferred ")) return;
	const content = [cutNote(batch.cwd, cut), ...verdict.notes].join("\n\n");
	publishFindings(batch, verdict, content, true);
	batch.turn.dbg(
		`turn_end: partial test batch — ${settledCount} target(s) settled, ${cut.length} deferred to the next turn; NOT recorded as a clean run`,
	);
}

/**
 * Nothing failed and nothing was cut. Only a run that counted a passing test
 * and reported no error is evidence of a pass (#5257): with none, the live
 * content stays, no blocker is lifted, and a delivery that retired the content
 * while the batch ran is not undone (#6208).
 */
function publishClean(batch: TestBatch, verdict: BatchVerdict): void {
	const { turn, cwd } = batch;
	if (yieldsToNewerBatch(batch, verdict.cut, "clean ")) return;
	const passed = completedFiles(batch, verdict.results);
	const note = verdict.notes.join("\n\n");
	// #6797: never over a finding nobody has read (#5257).
	if (note && (passed.length > 0 || !readTestRunRecord(turn, cwd)?.content))
		publishFindings(batch, verdict, note, true);
	else {
		commitTestRunRecord(turn.cacheManager, cwd, {
			kind: "publish-clean",
			turn: batch.deferrals,
			fields: {
				content: passed.length > 0 ? "" : undefined,
				stale: false,
				results: verdict.results,
				...verdict.provenance,
			},
		});
		announce(batch, false);
	}
	// The flag read throws once pi has replaced the extension context, so only a
	// pass asks for it.
	if (passed.length > 0 && movesCommitGate(batch))
		liftCommitBlock(batch, passed);
	if (passed.length === 0) {
		recordDegradationOnce({
			kind: "test-run-no-completed-result",
			subject: cwd,
			reason:
				"no test target completed with a parsed passing result; the test-failure blocker was left in place",
		});
	}
	turn.dbg(
		passed.length > 0
			? `turn_end: all tests passed${verdict.stale ? " (stale — turn advanced while tests ran)" : ""}`
			: "turn_end: no completed test result — NOT recorded as a clean run; the test-failure blocker is untouched",
	);
}
