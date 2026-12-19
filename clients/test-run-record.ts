/**
 * The one writer of the `test-runner-findings` record (#6208).
 *
 * The record is written by three actors: the turn end that launches a test
 * batch and the batch that publishes its outcome (`runtime-turn.ts`), the
 * idle delivery that marks a result eligible and re-queues stale verdicts
 * (`test-runner-delivery.ts`), and the consumer that retires a delivered
 * result (`runtime-context.ts`). Each used to spread the whole record itself,
 * so each restated which fields survive its write. They now name a
 * {@link TestRunChange} and {@link commitTestRunRecord} applies it: it reads
 * the live record, builds the next one for that change, and writes it, all in
 * one synchronous step. `tests/config/test-run-record-census.test.ts` refuses
 * a write of the record anywhere else.
 *
 * Readers still call `CacheManager.readCache` with the key; the census admits
 * that form and no other outside this file.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_MAX_AGE_MS, type CacheManager } from "./cache-manager.js";
import {
	boundDeferredTargets,
	mergeDeferredTargets,
	TEST_RUNNER_MAX_PERSISTED_TARGETS,
} from "./deferred-test-targets.js";
import { writeFileAtomic } from "./atomic-write.js";
import {
	commitDurableStore,
	DURABLE_STORE_SKIP,
	jsonObjectStore,
} from "./durable-store.js";
import { getProjectDataDir } from "./file-utils.js";
import { readOwnJson } from "./json-cache-read.js";
import { normalizeMapKey } from "./path-utils.js";
import type {
	DeferredTestTarget,
	TestRunnerFindingsCache,
} from "./project-diagnostics/runner-adapters/runner-findings.js";

const RECORD = "test-runner-findings";

/**
 * #5259: the generation whose batch wrote the record's `content`. A delivery
 * is current while this equals its own generation, and superseded once a newer
 * batch publishes. `testRunGeneration` is the launch high-water mark: the
 * turn_end pre-run write bumps it while the content stays the older batch's,
 * so delivery never reads it. Every publish stamps
 * `provenance.revision.generation`; a record without provenance predates that
 * stamp, and its `testRunGeneration` is the only generation it carries.
 */
export function contentGeneration(
	data: TestRunnerFindingsCache | undefined,
): number | undefined {
	const stamped = data?.provenance?.revision?.generation;
	return typeof stamped === "number" ? stamped : data?.testRunGeneration;
}

/**
 * What one turn end has settled about the persisted deferral lists. The
 * selection loop fills `held`, `resolvedKeys` and `retired`; every turn-end
 * change carries it, so the list rule below is applied the same way by every
 * write of that turn and its batch.
 */
export interface TurnDeferrals {
	/** #2522 R3 F5: a deferral row belongs to the session that cut it. */
	readonly isOwn: (entry: DeferredTestTarget) => boolean;
	readonly keyOf: (entry: DeferredTestTarget) => string;
	/** #2522 R4 I5: own rows this turn could not fit under the per-turn cap. */
	readonly held: DeferredTestTarget[];
	/** Own rows this turn dispatched, retired at the cap, or dropped as dead. */
	readonly resolvedKeys: Set<string>;
	/** #2522 R3 F1: this session's retired targets, carried and new. */
	readonly retired: DeferredTestTarget[];
	readonly dbg: (message: string) => void;
}

export function beginTurnDeferrals(args: {
	cwd: string;
	sessionId: string;
	prior: TestRunnerFindingsCache | undefined;
	dbg: (message: string) => void;
}): TurnDeferrals {
	const isOwn = (entry: DeferredTestTarget): boolean =>
		entry.sessionId === args.sessionId;
	return {
		isOwn,
		keyOf: (entry) => normalizeMapKey(path.resolve(args.cwd, entry.testFile)),
		held: [],
		resolvedKeys: new Set(),
		retired: (args.prior?.retiredTargets ?? []).filter(isOwn),
		dbg: args.dbg,
	};
}

/** The outcome fields a batch publishes; the lists are the owner's. */
type PublishedFields = Omit<
	TestRunnerFindingsCache,
	"deferredTargets" | "retiredTargets" | "deliveryEligible"
>;

/**
 * Every write the record admits.
 *
 * Turn-end changes (`launch`, `carry`, `hand-over`, `publish`,
 * `publish-clean`) carry the turn's {@link TurnDeferrals}; their deferral and
 * retired lists follow the rule in {@link withTurnLists}.
 */
export type TestRunChange =
	/** Bump the launch high-water mark before a batch runs; content stays. */
	| { kind: "launch"; turn: TurnDeferrals; generation: number }
	/** Nothing fired; persist what the selection settled about the lists. */
	| { kind: "carry"; turn: TurnDeferrals }
	/** A batch a newer generation superseded hands its cut targets over. */
	| { kind: "hand-over"; turn: TurnDeferrals; cut: DeferredTestTarget[] }
	/** A batch with failures, or a partial batch: a fresh record. */
	| {
			kind: "publish";
			turn: TurnDeferrals;
			cut: DeferredTestTarget[];
			fields: PublishedFields;
	  }
	/**
	 * A batch that cut nothing and failed nothing. It keeps every field of the
	 * LIVE record that `fields` does not set, and an absent `fields.content`
	 * keeps the live content (#5257: a batch that proved no pass erases
	 * nothing). #6208: never the record its turn end read before the batch
	 * awaited; a delivery that retired that record meanwhile stays retired.
	 */
	| {
			kind: "publish-clean";
			turn: TurnDeferrals;
			fields: Omit<PublishedFields, "content"> & {
				content?: string | undefined;
			};
	  }
	/** #2542: prefix the stale-verdict notice and queue the re-runs. */
	| {
			kind: "requeue-stale";
			sessionId: string;
			notice: string;
			rerun: DeferredTestTarget[];
	  }
	/** #5259: a host-confirmed idle window made this generation's result eligible. */
	| {
			kind: "mark-eligible";
			sessionId: string;
			generation: number;
			eligibleAt: number;
	  }
	/** A delivered result: blank the content, keep what a delivery does not settle. */
	| { kind: "retire" };

/**
 * #2522 R4, the list rule every turn-end write follows:
 *  - I1: the LIVE lists are merged into, never replaced. A row belonging to
 *    another session is untouchable: this turn may ignore it, never delete it.
 *  - I2: an own row leaves only if this turn settled it and this write does
 *    not re-assert it (a cut target comes straight back with `attempts + 1`).
 *  - both lists are bounded to `TEST_RUNNER_MAX_PERSISTED_TARGETS` with own
 *    rows ordered last, so the bound sheds foreign rows first.
 */
function withTurnLists(
	base: TestRunnerFindingsCache,
	live: TestRunnerFindingsCache | undefined,
	turn: TurnDeferrals,
	ownCut: readonly DeferredTestTarget[],
): TestRunnerFindingsCache {
	const own = mergeDeferredTargets(turn.held, ownCut);
	const ownKeys = new Set(own.map(turn.keyOf));
	const merged = mergeDeferredTargets(live?.deferredTargets ?? [], own).filter(
		(entry) => {
			if (!turn.isOwn(entry)) return true;
			const key = turn.keyOf(entry);
			return !turn.resolvedKeys.has(key) || ownKeys.has(key);
		},
	);
	const bound = (
		entries: DeferredTestTarget[],
		label: string,
	): DeferredTestTarget[] => {
		const capped = boundDeferredTargets(
			entries,
			TEST_RUNNER_MAX_PERSISTED_TARGETS,
			turn.isOwn,
		);
		if (capped.length !== entries.length) {
			turn.dbg(
				`turn_end: ${label} test target list held ${entries.length} entries, bounded to the newest ${TEST_RUNNER_MAX_PERSISTED_TARGETS} (oldest foreign-session rows dropped)`,
			);
		}
		return capped;
	};
	return {
		...base,
		deferredTargets: bound(merged, "deferred"),
		retiredTargets: bound(
			mergeDeferredTargets(live?.retiredTargets ?? [], turn.retired),
			"retired",
		),
	};
}

/** The next record for `change` over `live`, or `undefined` to write nothing. */
function nextRecord(
	live: TestRunnerFindingsCache | undefined,
	change: TestRunChange,
): TestRunnerFindingsCache | undefined {
	switch (change.kind) {
		case "launch":
			return withTurnLists(
				{ ...(live ?? { content: "" }), testRunGeneration: change.generation },
				live,
				change.turn,
				[],
			);
		case "carry":
			return withTurnLists(
				{ ...(live ?? { content: "" }) },
				live,
				change.turn,
				[],
			);
		case "hand-over":
			return withTurnLists(
				{ ...(live ?? { content: "" }) },
				live,
				change.turn,
				change.cut,
			);
		case "publish":
			return withTurnLists({ ...change.fields }, live, change.turn, change.cut);
		case "publish-clean": {
			const base = live ?? { content: "" };
			return withTurnLists(
				{
					...base,
					...change.fields,
					content: change.fields.content ?? base.content ?? "",
				},
				live,
				change.turn,
				[],
			);
		}
		case "requeue-stale":
			if (!live) return undefined;
			return {
				...live,
				content: `${change.notice}\n${live.content}`,
				deferredTargets: boundDeferredTargets(
					mergeDeferredTargets(live.deferredTargets ?? [], change.rerun),
					TEST_RUNNER_MAX_PERSISTED_TARGETS,
					(entry) => entry.sessionId === change.sessionId,
				),
			};
		case "mark-eligible":
			if (!live?.content || contentGeneration(live) !== change.generation)
				return undefined;
			return {
				...live,
				deliveryEligible: {
					sessionId: change.sessionId,
					generation: change.generation,
					eligibleAt: change.eligibleAt,
				},
			};
		case "retire":
			/*
			 * What survives, and why:
			 *  - `testRunGeneration`: nulling it would let a still-in-flight OLDER
			 *    batch read `undefined`, pass the strictly-greater suppression
			 *    check, and resurrect a consumed one-shot advisory.
			 *  - `deferredTargets`: delivering the advisory says the agent has
			 *    SEEN the deferral, not that those targets ran (#2522 R3 F2).
			 *  - `retiredTargets`: the session-scoped deferral cap; dropping it
			 *    re-arms a suite already measured as too slow for the batch.
			 * An empty-content record peeks as undelivered.
			 */
			return {
				content: "",
				...(live?.testRunGeneration === undefined
					? {}
					: { testRunGeneration: live.testRunGeneration }),
				...(live?.deferredTargets === undefined
					? {}
					: { deferredTargets: live.deferredTargets }),
				...(live?.retiredTargets === undefined
					? {}
					: { retiredTargets: live.retiredTargets }),
			};
		default: {
			const unhandled: never = change;
			throw new TypeError(`unknown test-run change ${String(unhandled)}`);
		}
	}
}

/**
 * Apply one change to the project's test-run record: read the live record,
 * build the next one, write it. Returns the written record, or `undefined`
 * when the change declined (`requeue-stale` over no record, `mark-eligible`
 * over no content or another generation's content).
 */
export function commitTestRunRecord(
	_cacheManager: CacheManager,
	cwd: string,
	change: TestRunChange,
): TestRunnerFindingsCache | undefined {
	let next: TestRunnerFindingsCache | undefined;
	const dataPath = path.join(getProjectDataDir(cwd), "cache", `${RECORD}.json`);
	const metaPath = path.join(
		getProjectDataDir(cwd),
		"cache",
		`${RECORD}.meta.json`,
	);
	fs.mkdirSync(path.dirname(dataPath), { recursive: true });
	// The cache expiry rule lives in the meta sidecar; check it under the lock
	// so an expired record is treated as absent here as it is by readCache.
	const liveUnderLock = (): boolean => {
		const meta = readOwnJson<{ timestamp: string }>(
			metaPath,
			(parsed) =>
				typeof (parsed as { timestamp?: unknown } | null)?.timestamp ===
				"string"
					? (parsed as { timestamp: string })
					: undefined,
			"the test-run record is treated as expired",
		);
		if (meta.kind !== "ok") return false;
		const stamp = new Date(meta.value.timestamp).getTime();
		return Number.isFinite(stamp) && Date.now() - stamp <= DEFAULT_MAX_AGE_MS;
	};
	commitDurableStore<TestRunnerFindingsCache>({
		path: dataPath,
		shape: {
			// SAFETY: commitDurableStore hands `empty()` only to `merge`, which
			// reads it as an absent record before building the new value.
			empty: () => undefined as unknown as TestRunnerFindingsCache,
			validate: jsonObjectStore<TestRunnerFindingsCache>([]).validate,
			recoverFaults: ["unparseable", "wrong-shape"],
		},
		merge: (current) => {
			const live =
				current && Object.keys(current).length > 0 && liveUnderLock()
					? current
					: undefined;
			next = nextRecord(live, change);
			return next ?? DURABLE_STORE_SKIP;
		},
		serialize: (value) => JSON.stringify(value, null, 2),
		waitMs: 2_000,
		retryMs: 10,
		timeoutMessage: "timed out acquiring test-run record lock",
		onContention: "throw",
		afterWriteLocked: () => {
			writeFileAtomic(
				metaPath,
				JSON.stringify({ timestamp: new Date().toISOString() }, null, 2),
				{ bestEffort: false },
			);
		},
	});
	return next;
}
