/**
 * Unit tests for the #2001/#2002 collect-later pending store
 * (`clients/lsp/pending-aux-coverage.ts`).
 *
 * The store is the bounded hand-off between the aux-grace producer
 * (`clients/lsp/index.ts`) and the turn-end consumer
 * (`clients/runtime-turn.ts`). These tests pin its contract: bounded pair
 * count with oldest-eviction, freshness-baseline preservation across re-arm,
 * and path-key normalization so mixed-separator spellings of one file share
 * one entry (the #210 path-key class).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_LATE_AUX_REARM_TTL_MS,
	carryUntoldFindings,
	MAX_PENDING_AUX_ENTRIES,
	captureAuxPublicationBacklog,
	clearPendingAuxiliaryCoverage,
	hasNewerLatePublication,
	hasPendingAuxiliaryCoverage,
	isAuxBacklogPublished,
	drainPendingAuxCapEvictedCount,
	drainPendingAuxiliaryCoverage,
	giveUpPendingLatePrimaryPair,
	keepCutPair,
	isPendingAuxiliaryPastRearmTtl,
	pendingPairGivenUpReason,
	MAX_LATE_AUX_REARMS,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	markPendingLatePrimaryServed,
	owedOpenIntent,
	pendingPairServed,
	peekLatePrimaryPairsToSettle,
	peekPendingLatePrimaryCoverage,
	pendingAuxiliaryCoverageSize,
	readLateAuxRearmTtlMs,
	rearmPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
	isForeignDrainedPair,
	keepSettledPrimaryPair,
	dependentAnswered,
	oweDependentAnswer,
	questionAskedAt,
	settleDrainedPendingPair,
} from "../../../clients/lsp/pending-aux-coverage.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";

import { getRecentLoggedPhases } from "../../../clients/latency-logger.js";

beforeEach(() => {
	resetPendingAuxiliaryCoverage();
});

afterEach(() => {
	delete process.env.PI_LENS_LATE_AUX_REARM_TTL_MS;
});

describe("pending auxiliary coverage store (#2001/#2002)", () => {
	it("drains marked pairs and empties the store", () => {
		markPendingAuxiliaryCoverage("C:/proj/src/a.ts", ["opengrep"], 1000);
		markPendingAuxiliaryCoverage("C:/proj/src/a.ts", ["typos"], 2000);

		expect(pendingAuxiliaryCoverageSize()).toBe(2);
		const drained = drainPendingAuxiliaryCoverage();
		expect(pendingAuxiliaryCoverageSize()).toBe(0);
		expect(drained.map((e) => e.serverId).sort()).toEqual([
			"opengrep",
			"typos",
		]);
		// Original display spelling survives; only keys are normalized.
		expect(drained.every((e) => e.filePath === "C:/proj/src/a.ts")).toBe(true);
		expect(drained.find((e) => e.serverId === "opengrep")?.markedAtMs).toBe(
			1000,
		);
	});

	it("re-marking an existing pair BUMPS its markedAtMs (#2027 review)", () => {
		// #2027 round-1 P2-1: the baseline must advance when a newer touch
		// re-marks, so post-baseline mtimes don't falsely read as stale and
		// drop current-revision findings.
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 1111);
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 9999);

		const drained = drainPendingAuxiliaryCoverage();
		expect(drained).toHaveLength(1);
		expect(drained[0].markedAtMs).toBe(9999);
	});

	it("clearPendingAuxiliaryCoverage removes exactly one pair", () => {
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep", "typos"], 1000);
		clearPendingAuxiliaryCoverage("/w/a.ts", "opengrep");

		const drained = drainPendingAuxiliaryCoverage();
		expect(drained.map((e) => e.serverId)).toEqual(["typos"]);
	});

	// Recurrence (#6528 review F2): a mark with no session made a second pair
	// beside the conversation's own, and one finding was told twice.
	it("a mark with no session moves the held pairs and makes none", () => {
		const mark = (at: number, sessionId?: string, keys?: string[]) =>
			markPendingLatePrimaryCoverage(
				"/w/a.ts",
				["ts"],
				at,
				undefined,
				sessionId,
				false,
				keys && { publishedAtMs: at, keys },
			);
		mark(1000, "session-x", ["told"]);
		mark(1000, "session-y", []);
		mark(2000);
		const pairs = peekLatePrimaryPairsToSettle();
		expect(pairs.map((pair) => [pair.sessionId, pair.markedAtMs])).toEqual([
			["session-x", 2000],
			["session-y", 2000],
		]);
		expect(pairs[0]!.toldKeys).toEqual(new Set(["told"]));
		expect(pairs[0]!.deliveredAnswerAtMs).toBeUndefined();
		// An answer it received, and an older send, leave them as they are.
		mark(3000, undefined, ["other"]);
		mark(1500);
		expect(peekLatePrimaryPairsToSettle()).toEqual(pairs);
	});

	it("a new touch clears a pair's given-up reason without and with a session", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
		);
		giveUpPendingLatePrimaryPair(
			peekPendingLatePrimaryCoverage()[0]!,
			"late-primary-sync-limit",
		);
		expect(pendingPairGivenUpReason(peekPendingLatePrimaryCoverage()[0]!)).toBe(
			"late-primary-sync-limit",
		);
		markPendingLatePrimaryCoverage("/w/a.ts", ["ts"], 2000);
		expect(
			pendingPairGivenUpReason(peekPendingLatePrimaryCoverage()[0]!),
		).toBeUndefined();
		giveUpPendingLatePrimaryPair(
			peekPendingLatePrimaryCoverage()[0]!,
			"late-primary-document-declined",
		);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			3000,
			undefined,
			"session-x",
		);
		expect(
			pendingPairGivenUpReason(peekPendingLatePrimaryCoverage()[0]!),
		).toBeUndefined();
	});

	// #6645 r5 JLc9o: a status-only give-up must not replace the stored entry,
	// or a settle claim that holds the old object drops the pair with no gap.
	it("a given-up pair keeps the same stored object for a settle claim", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
		);
		const pair = peekLatePrimaryPairsToSettle()[0]!;
		giveUpPendingLatePrimaryPair(pair, "late-primary-sync-limit");
		expect(peekLatePrimaryPairsToSettle()[0]).toBe(pair);
	});

	it("every clone of a given-up pair keeps its reason while a new touch is fresh", () => {
		const reason = "late-primary-sync-limit";
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
		);
		giveUpPendingLatePrimaryPair(peekLatePrimaryPairsToSettle()[0]!, reason);
		// A re-arm mark of the same pair is a clone, not a new touch.
		markPendingAuxiliaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			2000,
			undefined,
			undefined,
			"primary",
			"session-x",
		);
		expect(pendingPairGivenUpReason(peekLatePrimaryPairsToSettle()[0]!)).toBe(
			reason,
		);
		let [drained] = drainPendingAuxiliaryCoverage();
		rearmPendingAuxiliaryCoverage(drained!, 3000);
		expect(pendingPairGivenUpReason(peekLatePrimaryPairsToSettle()[0]!)).toBe(
			reason,
		);
		[drained] = drainPendingAuxiliaryCoverage();
		keepCutPair(drained!, ["row"]);
		expect(pendingPairGivenUpReason(peekLatePrimaryPairsToSettle()[0]!)).toBe(
			reason,
		);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			4000,
			undefined,
			"session-x",
		);
		expect(
			pendingPairGivenUpReason(peekLatePrimaryPairsToSettle()[0]!),
		).toBeUndefined();
	});

	// #6645 r6: saved and silent combine while the document was never opened;
	// once the late open served it, a later touch starts from its own intent.
	it("unserved intents merge, and a served pair takes the later touch alone", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: true, silent: true },
		);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			2000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: false, silent: false },
		);
		const [merged] = peekLatePrimaryPairsToSettle();
		expect(merged?.intent).toEqual({ saved: true, silent: false });
		markPendingLatePrimaryServed([merged!]);
		expect(pendingPairServed(peekLatePrimaryPairsToSettle()[0]!)).toBe(true);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			3000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: false, silent: true },
		);
		const [served] = peekLatePrimaryPairsToSettle();
		expect(pendingPairServed(served!)).toBe(false);
		expect(served?.intent).toEqual({ saved: false, silent: true });
	});

	it("a re-arm mark preserves intent and silent stays only when both asked", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: false, silent: true },
			true,
		);
		markPendingAuxiliaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			2000,
			undefined,
			undefined,
			"primary",
			"session-x",
		);
		expect(peekLatePrimaryPairsToSettle()[0]?.intent).toEqual({
			saved: false,
			silent: true,
		});
		expect(pendingPairServed(peekLatePrimaryPairsToSettle()[0]!)).toBe(true);
	});

	it("a new touch sets served from its own argument instead of inheriting it", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: true, silent: false },
			true,
		);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			2000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: true, silent: false },
		);
		const [afterSecond] = peekLatePrimaryPairsToSettle();
		expect(pendingPairServed(afterSecond!)).toBe(false);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			3000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: false, silent: false },
		);
		expect(peekLatePrimaryPairsToSettle()[0]?.intent).toEqual({
			saved: true,
			silent: false,
		});
	});

	it("pairs with no recorded intent default to unsaved and not silent", () => {
		expect(
			owedOpenIntent([
				{ filePath: "/w/a.ts", serverId: "ts", markedAtMs: 1000 },
			]),
		).toEqual({ saved: false, silent: false });
	});

	it("a sessionless new touch resets served on a held pair", () => {
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			1000,
			undefined,
			"session-x",
			false,
			undefined,
			undefined,
			{ saved: true, silent: true },
			true,
		);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			2000,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			{ saved: false, silent: false },
		);
		const pair = peekLatePrimaryPairsToSettle().find(
			(candidate) => candidate.sessionId === "session-x",
		)!;
		expect(pendingPairServed(pair)).toBe(false);
		expect(pair.intent).toEqual({ saved: false, silent: false });
	});

	// Recurrence (#6528 V1): that touch moved the mark past an answer the session
	// was not told, or left a baseline that read as a delivery.
	it("an answer for a changed text, read with no session, stays owed", () => {
		const mark = (at: number, sessionId?: string, changedAt?: number) =>
			markPendingLatePrimaryCoverage(
				"/w/a.ts",
				["ts"],
				at,
				undefined,
				sessionId,
				false,
				sessionId ? undefined : { publishedAtMs: at + 20, keys: ["f"] },
				changedAt,
			);
		mark(1000, "session-x");
		mark(2000, undefined, 2010);
		mark(3000, undefined, 2010);
		const [pair] = peekPendingLatePrimaryCoverage();
		expect(pair?.markedAtMs).toBe(3000);
		expect(pair?.toldKeys).toBeUndefined();
		expect(hasNewerLatePublication(pair!, 2020)).toBe(true);
	});

	// Recurrence (#6471): settle stopped at the first part of a running check.
	it("a part told while its check runs is no delivered answer", () => {
		const mark = (at: number, publishedAtMs: number | undefined) =>
			markPendingLatePrimaryCoverage(
				"/w/a.ts",
				["ts"],
				at,
				undefined,
				"session-x",
				false,
				{ publishedAtMs, keys: ["part"] },
			);
		mark(1000, undefined);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(1);
		mark(2000, 2020);
		expect(peekPendingLatePrimaryCoverage()).toHaveLength(0);
	});

	it("the first session that marks a file takes over the pair of no session", () => {
		markPendingLatePrimaryCoverage("/w/a.ts", ["ts"], 1000);
		markPendingLatePrimaryCoverage(
			"/w/a.ts",
			["ts"],
			2000,
			undefined,
			"session-x",
		);
		expect(
			peekLatePrimaryPairsToSettle().map((pair) => pair.sessionId),
		).toEqual(["session-x"]);
	});

	it("partitions has and clear by session; a reader with no session sees any pair (#6427 HKOGK, #6094)", () => {
		markPendingAuxiliaryCoverage(
			"/w/a.ts",
			["ast-grep"],
			1000,
			undefined,
			undefined,
			undefined,
			"auxiliary",
			"session-x",
		);
		expect(
			hasPendingAuxiliaryCoverage("/w/a.ts", "ast-grep", "session-x"),
		).toBe(true);
		expect(hasPendingAuxiliaryCoverage("/w/a.ts", "ast-grep")).toBe(true);
		expect(
			hasPendingAuxiliaryCoverage("/w/a.ts", "ast-grep", "session-y"),
		).toBe(false);
		clearPendingAuxiliaryCoverage("/w/a.ts", "ast-grep");
		expect(
			hasPendingAuxiliaryCoverage("/w/a.ts", "ast-grep", "session-x"),
		).toBe(true);
		clearPendingAuxiliaryCoverage("/w/a.ts", "ast-grep", "session-x");
		expect(pendingAuxiliaryCoverageSize()).toBe(0);

		markPendingAuxiliaryCoverage("/w/b.ts", ["ast-grep"], 1000);
		expect(hasPendingAuxiliaryCoverage("/w/b.ts", "ast-grep")).toBe(true);
		expect(
			hasPendingAuxiliaryCoverage("/w/b.ts", "ast-grep", "session-x"),
		).toBe(false);
		clearPendingAuxiliaryCoverage("/w/b.ts", "ast-grep");
		expect(pendingAuxiliaryCoverageSize()).toBe(0);
	});

	it("mixed-separator spellings of one file share one pair per server", () => {
		// Same-case, cross-separator: the #210 path-key class. Keys fold through
		// normalizeEphemeralMapKey, so these two marks are ONE pair.
		markPendingAuxiliaryCoverage("C:\\proj\\src\\a.ts", ["opengrep"], 1000);
		markPendingAuxiliaryCoverage("C:/proj/src/a.ts", ["opengrep"], 2000);

		expect(pendingAuxiliaryCoverageSize()).toBe(1);
		const drained = drainPendingAuxiliaryCoverage();
		expect(drained[0].markedAtMs).toBe(2000); // newer mark bumps baseline
	});

	it("evicts the OLDEST pair beyond the cap (bounded store, shape 9)", () => {
		expect(MAX_PENDING_AUX_ENTRIES).toBeLessThanOrEqual(50);
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES + 5; i++) {
			markPendingAuxiliaryCoverage(`/w/file${i}.ts`, ["opengrep"], i);
		}
		expect(pendingAuxiliaryCoverageSize()).toBe(MAX_PENDING_AUX_ENTRIES);
		const drained = drainPendingAuxiliaryCoverage();
		// The first-marked pairs were evicted; the newest survive.
		expect(drained.some((e) => e.filePath === "/w/file0.ts")).toBe(false);
		expect(
			drained.some(
				(e) => e.filePath === `/w/file${MAX_PENDING_AUX_ENTRIES + 4}.ts`,
			),
		).toBe(true);
	});

	it("counts a cap eviction (#2168) and drains it exactly once", () => {
		// Mark 51 pairs against the 50-pair cap: the 51st mark evicts the
		// single oldest pair, which retires with no other telemetry — the
		// dedicated counter is the only record of it.
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES + 1; i++) {
			markPendingAuxiliaryCoverage(`/w/file${i}.ts`, ["opengrep"], i);
		}
		expect(pendingAuxiliaryCoverageSize()).toBe(MAX_PENDING_AUX_ENTRIES);
		expect(drainPendingAuxCapEvictedCount()).toBe(1);
		// Draining resets the count so a later drain never double-counts it.
		expect(drainPendingAuxCapEvictedCount()).toBe(0);
	});

	it("counts one eviction per pair beyond the cap in a single mark call", () => {
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES; i++) {
			markPendingAuxiliaryCoverage(`/w/file${i}.ts`, ["opengrep"], i);
		}
		// One call marking three NEW server ids for one file pushes the store
		// three pairs over the cap in one shot.
		markPendingAuxiliaryCoverage(
			"/w/overflow.ts",
			["opengrep", "typos", "biome"],
			10_000,
		);
		expect(pendingAuxiliaryCoverageSize()).toBe(MAX_PENDING_AUX_ENTRIES);
		expect(drainPendingAuxCapEvictedCount()).toBe(3);
	});

	it("resetPendingAuxiliaryCoverage also clears the cap-eviction count", () => {
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES + 1; i++) {
			markPendingAuxiliaryCoverage(`/w/file${i}.ts`, ["opengrep"], i);
		}
		resetPendingAuxiliaryCoverage();
		expect(drainPendingAuxCapEvictedCount()).toBe(0);
	});

	it("re-arming a pair refreshes eviction recency without moving the baseline", () => {
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES; i++) {
			markPendingAuxiliaryCoverage(`/w/file${i}.ts`, ["opengrep"], i);
		}
		// Re-mark the OLDEST entry: it must jump to the back of the eviction
		// order AND keep its original timestamp.
		markPendingAuxiliaryCoverage("/w/file0.ts", ["opengrep"], 0);
		// One more insert forces one eviction — of file1, not the re-armed file0.
		markPendingAuxiliaryCoverage("/w/overflow.ts", ["opengrep"], 10_000);
		expect(pendingAuxiliaryCoverageSize()).toBe(MAX_PENDING_AUX_ENTRIES);

		const drained = drainPendingAuxiliaryCoverage();
		expect(drained.some((e) => e.filePath === "/w/file0.ts")).toBe(true);
		expect(drained.some((e) => e.filePath === "/w/file1.ts")).toBe(false);
		const file0 = drained.find((e) => e.filePath === "/w/file0.ts");
		expect(file0?.markedAtMs).toBe(0);
	});

	it("a re-arm that lands after a producer re-mark keeps the re-mark's baseline AND backlog (#3482)", () => {
		// The turn-end drain awaits between draining a pair and re-arming it; a
		// touch that re-marks in that window owns the baseline, and the backlog
		// must be the one captured WITH that baseline, not the drained pair's.
		const older = {
			unpublished: 1,
			publishedAtMark: 0,
			readPublished: () => 0,
		};
		const newer = {
			unpublished: 2,
			publishedAtMark: 0,
			readPublished: () => 0,
		};
		markPendingAuxiliaryCoverage(
			"/w/a.ts",
			["opengrep"],
			1000,
			undefined,
			undefined,
			older,
		);
		const [drainedPair] = drainPendingAuxiliaryCoverage();
		markPendingAuxiliaryCoverage(
			"/w/a.ts",
			["opengrep"],
			9000,
			undefined,
			undefined,
			newer,
		);
		rearmPendingAuxiliaryCoverage(drainedPair, 9500);

		const [pair] = drainPendingAuxiliaryCoverage();
		expect(pair.markedAtMs).toBe(9000);
		expect(pair.backlog).toBe(newer);
	});

	it("a dead notified client reads as no binding instead of wedging the pair (#3482 r1 F4)", () => {
		let alive = true;
		const client = {
			isAlive: () => alive,
			getPublicationCountsForPath: () => ({ sent: 2, published: 0 }),
		};
		const backlog = captureAuxPublicationBacklog(client, "/w/a.ts");
		const pair = {
			filePath: "/w/a.ts",
			serverId: "opengrep",
			markedAtMs: 0,
			backlog,
		};
		expect(isAuxBacklogPublished(pair)).toBe(false);
		// Respawned away: the frozen count no longer describes the live client.
		alive = false;
		expect(backlog?.readPublished()).toBeUndefined();
		expect(isAuxBacklogPublished(pair)).toBe(true);
	});

	it("never records a negative backlog from a surplus count (#3482 r1 F4)", () => {
		const backlog = captureAuxPublicationBacklog(
			{ getPublicationCountsForPath: () => ({ sent: 1, published: 3 }) },
			"/w/a.ts",
		);
		expect(backlog).toMatchObject({ unpublished: 0, publishedAtMark: 3 });
	});

	it("re-arming stamps lastRearmedAtMs without moving the baseline", () => {
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 1000);
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 1000, 5000);

		const drained = drainPendingAuxiliaryCoverage();
		expect(drained).toHaveLength(1);
		// The freshness baseline is immutable under re-arm...
		expect(drained[0].markedAtMs).toBe(1000);
		// ...while the TTL anchor advances to the re-arm instant.
		expect(drained[0].lastRearmedAtMs).toBe(5000);
	});

	it("a producer re-mark after a re-arm resets the TTL anchor to its own mark", () => {
		// A newer touch marks a NEWER revision; the stale re-arm stamp from the
		// previous revision's probes must not shorten (anchor older than mark)
		// or silently extend the NEW pair's window.
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 1000);
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 1000, 5000);
		markPendingAuxiliaryCoverage("/w/a.ts", ["opengrep"], 9000);

		const drained = drainPendingAuxiliaryCoverage();
		expect(drained[0].markedAtMs).toBe(9000);
		expect(drained[0].lastRearmedAtMs).toBeUndefined();
	});

	it("rearmTtl expiry anchors on the re-arm stamp, not the original mark", () => {
		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "5000";
		const now = 1_000_000;
		const pair = {
			filePath: "/w/a.ts",
			serverId: "opengrep",
			markedAtMs: now - 10_000, // far past a 5s TTL from the mark
		};
		expect(isPendingAuxiliaryPastRearmTtl(pair, now)).toBe(true);

		// The same pair re-armed recently stays IN window despite its old mark.
		const rearmed = { ...pair, lastRearmedAtMs: now - 1_000 };
		expect(isPendingAuxiliaryPastRearmTtl(rearmed, now)).toBe(false);

		// But it expires again once the re-arm itself ages past the TTL.
		const aged = { ...pair, lastRearmedAtMs: now - 6_000 };
		expect(isPendingAuxiliaryPastRearmTtl(aged, now)).toBe(true);
	});

	it("exposes a positive default re-arm TTL (a zero TTL would drop every slow scanner)", () => {
		delete process.env.PI_LENS_LATE_AUX_REARM_TTL_MS;
		expect(DEFAULT_LATE_AUX_REARM_TTL_MS).toBeGreaterThan(60_000);
		expect(readLateAuxRearmTtlMs()).toBe(DEFAULT_LATE_AUX_REARM_TTL_MS);
	});

	it("reads PI_LENS_LATE_AUX_REARM_TTL_MS at call time and rejects invalid values", () => {
		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "120000";
		expect(readLateAuxRearmTtlMs()).toBe(120_000);

		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "not-a-number";
		expect(readLateAuxRearmTtlMs()).toBe(DEFAULT_LATE_AUX_REARM_TTL_MS);

		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "-5";
		expect(readLateAuxRearmTtlMs()).toBe(DEFAULT_LATE_AUX_REARM_TTL_MS);
	});
});

// #6206: the store's one post-drain write. Recurrence: the turn-end drain
// repeated this order in five branches and one copy (#6174 r7 ETUrf, the
// probe-failure branch) skipped the foreign step, spending another
// session's retry budget. Each cell reads the live store after the call.
describe("settleDrainedPendingPair owns the post-drain order (#6206)", () => {
	const FILE = "/proj/src/main.rs";

	function drainOne() {
		const [pair] = drainPendingAuxiliaryCoverage();
		if (!pair) throw new Error("nothing drained");
		return pair;
	}

	it("puts another session's pair back verbatim, even at its ceiling", () => {
		markPendingAuxiliaryCoverage(
			FILE,
			["rust"],
			1000,
			2000,
			MAX_LATE_AUX_REARMS,
			undefined,
			"primary",
			"session-a",
		);
		const pair = drainOne();
		expect(
			settleDrainedPendingPair(pair, { drainSessionId: "session-b" }),
		).toBe("restored");
		const [back] = peekLatePrimaryPairsToSettle();
		expect(back).toBe(pair);
		expect(back?.rearmCount).toBe(MAX_LATE_AUX_REARMS);
	});

	it("leaves a replacement marked during the await alone", () => {
		markPendingLatePrimaryCoverage(
			FILE,
			["rust"],
			1000,
			undefined,
			"session-a",
		);
		const pair = drainOne();
		markPendingLatePrimaryCoverage(
			FILE,
			["rust"],
			5000,
			undefined,
			"session-a",
		);
		const [replacement] = peekLatePrimaryPairsToSettle();
		expect(
			settleDrainedPendingPair(pair, {
				drainSessionId: "session-a",
				nowMs: 6000,
			}),
		).toBe("superseded");
		const [live] = peekLatePrimaryPairsToSettle();
		expect(live).toBe(replacement);
		expect(live?.rearmCount).toBeUndefined();
	});

	it("writes nothing when the caller's guard refuses, and says so", () => {
		markPendingLatePrimaryCoverage(
			FILE,
			["rust"],
			1000,
			undefined,
			"session-a",
		);
		const pair = drainOne();
		expect(
			settleDrainedPendingPair(pair, {
				drainSessionId: "session-a",
				guard: () => undefined,
				nowMs: 2000,
			}),
		).toBe("stale-scope");
		expect(pendingAuxiliaryCoverageSize()).toBe(0);
	});

	it("keeps a delivered blocker's pair with its watermark and baseline", () => {
		markPendingLatePrimaryCoverage(
			FILE,
			["rust"],
			1000,
			undefined,
			"session-a",
		);
		const pair = drainOne();
		expect(
			settleDrainedPendingPair(pair, {
				drainSessionId: "session-a",
				delivered: { publishedAtMs: 3000, keys: ["k"] },
				nowMs: 4000,
			}),
		).toBe("kept");
		const [kept] = peekLatePrimaryPairsToSettle();
		expect(kept?.markedAtMs).toBe(1000);
		expect(kept?.deliveredAnswerAtMs).toBe(3000);
		expect([...(kept?.toldKeys ?? [])]).toEqual(["k"]);
		expect(kept?.rearmCount).toBe(1);
	});

	// The watermark is what stops a kept pair from reading the answer it
	// already delivered as new (and re-delivering its warnings each turn).
	it("reads only a publication newer than the mark and the delivered answer as new", () => {
		const pending = { filePath: FILE, serverId: "rust", markedAtMs: 1000 };
		expect(hasNewerLatePublication(pending, undefined)).toBe(false);
		expect(hasNewerLatePublication(pending, 1000)).toBe(false);
		expect(hasNewerLatePublication(pending, 1001)).toBe(true);
		const kept = { ...pending, deliveredAnswerAtMs: 3000 };
		expect(hasNewerLatePublication(kept, 2000)).toBe(false);
		expect(hasNewerLatePublication(kept, 3000)).toBe(false);
		expect(hasNewerLatePublication(kept, 3001)).toBe(true);
	});

	it("stores frozen entries, so a peek cannot change the record", () => {
		markPendingLatePrimaryCoverage(
			FILE,
			["rust"],
			1000,
			undefined,
			"session-a",
		);
		const [entry] = peekLatePrimaryPairsToSettle();
		expect(() => {
			(entry as { markedAtMs: number }).markedAtMs = 9999;
		}).toThrow(TypeError);
		expect(peekLatePrimaryPairsToSettle()[0]?.markedAtMs).toBe(1000);
	});
	it("restores another session's auxiliary pair verbatim without delivering it (C3.1)", () => {
		markPendingAuxiliaryCoverage(
			FILE,
			["opengrep"],
			1000,
			undefined,
			undefined,
			undefined,
			"auxiliary",
			"session-a",
		);
		const pair = drainOne();
		expect(isForeignDrainedPair(pair, "session-b")).toBe(true);
		expect(
			settleDrainedPendingPair(pair, { drainSessionId: "session-b" }),
		).toBe("restored");
		const [back] = drainPendingAuxiliaryCoverage();
		expect(back).toBe(pair);
		expect(back?.sessionId).toBe("session-a");
		expect(back?.markedAtMs).toBe(1000);
	});
});

describe("the pair cap with a mark for every primary (#6094)", () => {
	const owed = () =>
		getDegradationSummary().find(
			(group) => group.kind === "late-primary-pair-evicted",
		)?.count ?? 0;

	// Recurrence: silent-clean marks on a sweep pushing out pairs that still
	// owe an answer, with nothing saying so.
	it("evicts silent-clean pairs first, and counts an owed one", () => {
		resetDegradationLedger();
		markPendingLatePrimaryCoverage("/p/owed.ts", ["python"], 1);
		markPendingLatePrimaryCoverage(
			"/p/clean.md",
			["marksman"],
			2,
			undefined,
			undefined,
			true,
		);
		for (let i = 0; i < MAX_PENDING_AUX_ENTRIES - 1; i += 1)
			markPendingLatePrimaryCoverage(`/p/f${i}.ts`, ["python"], 3 + i);
		const held = () => peekLatePrimaryPairsToSettle().map((p) => p.filePath);
		expect(held().some((f) => f.endsWith("owed.ts"))).toBe(true);
		expect(held().some((f) => f.endsWith("clean.md"))).toBe(false);
		expect(owed()).toBe(0);
		markPendingLatePrimaryCoverage("/p/last.ts", ["python"], 100);
		expect(held().some((f) => f.endsWith("owed.ts"))).toBe(false);
		expect(owed()).toBe(1);
	});

	// Recurrence (#6094): every edit now leaves a pair, so clean files would
	// push out a pair that holds a finding nobody was told.
	it("evicts pairs that told an empty answer first, and counts a carried finding", () => {
		resetDegradationLedger();
		const mark = (file: string, at: number, told: boolean) =>
			markPendingLatePrimaryCoverage(
				file,
				["marksman"],
				at,
				undefined,
				undefined,
				!told,
				told ? { publishedAtMs: at, keys: [] } : undefined,
			);
		mark("/p/untold.md", 1, false);
		carryUntoldFindings(
			"/p/untold.md",
			"marksman",
			[
				{
					message: "untold",
					severity: 1,
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			],
			2,
		);
		markPendingLatePrimaryCoverage("/p/owed.md", ["marksman"], 3);
		mark("/p/clean.md", 4, true);
		const held = () => peekLatePrimaryPairsToSettle().map((p) => p.filePath);
		const fill = (from: number, to: number) => {
			for (let i = from; i < to; i += 1)
				markPendingLatePrimaryCoverage(`/p/f${i}.md`, ["marksman"], 10 + i);
		};
		fill(0, MAX_PENDING_AUX_ENTRIES - 2);
		expect(held().some((f) => f.endsWith("clean.md"))).toBe(false);
		expect(held().some((f) => f.endsWith("untold.md"))).toBe(true);
		expect(held().some((f) => f.endsWith("owed.md"))).toBe(true);
		expect(owed()).toBe(0);
		fill(100, 101);
		expect(held().some((f) => f.endsWith("untold.md"))).toBe(false);
		expect(owed()).toBe(1);
	});
});

describe("the answer a dependent's server owes (#6745)", () => {
	const DEPENDENT = "/p/user.go";
	const pairs = () => peekLatePrimaryPairsToSettle();

	// Recurrence (#6769 review F4): the pair behind a live blocker went first,
	// and the server's clean answer no longer released the commit.
	it("evicts a pair that told an error after those that told and owe nothing", () => {
		const files = () => pairs().map((pair) => pair.filePath);
		const tell = (file: string) => {
			oweDependentAnswer(file, "gopls", 100, "s1", 50);
			keepSettledPrimaryPair(pairs().at(-1)!, {
				publishedAtMs: 200,
				keys: ["k"],
			});
		};
		tell("/p/told-0.go");
		for (let i = 1; i <= MAX_PENDING_AUX_ENTRIES; i += 1)
			oweDependentAnswer(`/p/owed-${i}.go`, "gopls", 100, "s1", 50);
		expect(files()).toContain("/p/told-0.go");
		expect(files()).not.toContain("/p/owed-1.go");
		for (let i = 1; i <= MAX_PENDING_AUX_ENTRIES; i += 1)
			tell(`/p/told-${i}.go`);
		expect(files()).toHaveLength(MAX_PENDING_AUX_ENTRIES);
		expect(files()).not.toContain("/p/told-0.go");
		expect(files()).toContain("/p/told-1.go");
	});

	it("keeps the first question's mark, and starts its time limit again", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 900, "s1", 50);
		expect(pairs()).toMatchObject([
			{ markedAtMs: 100, lastRearmedAtMs: 900, rearmCount: 0 },
		]);
	});

	// Recurrence (#6769 review F2): a mark for newer text kept the older second
	// question, so an error about that text read as older than the text.
	it("a newer mark is the question, not an older second question", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 900, "s1", 50);
		expect(questionAskedAt(pairs()[0]!, 500)).toBe(100);
		expect(questionAskedAt(pairs()[0]!, 950)).toBe(900);
		markPendingLatePrimaryCoverage(DEPENDENT, ["gopls"], 2_000);
		expect(pairs()).toHaveLength(1);
		expect(questionAskedAt(pairs()[0]!, 2_500)).toBe(2_000);
		expect(questionAskedAt(pairs()[0]!)).toBe(2_000);
	});

	// Recurrence (#6769 review F2): an edit whose cascade was answered in time
	// left the pair at the older question.
	it("an answer in time moves the question of this session's pair only", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s2", 50);
		dependentAnswered(DEPENDENT, 900, "s1");
		// A slower cascade of an earlier edit ends after it.
		dependentAnswered(DEPENDENT, 500, "s1");
		dependentAnswered("/p/none.go", 900, "s1");
		const asked = pairs().map((pair) => [
			pair.sessionId,
			questionAskedAt(pair),
		]);
		expect(new Map(asked as [string, number][])).toEqual(
			new Map([
				["s1", 900],
				["s2", 100],
			]),
		);
	});

	// Recurrence (#6745 r3): the older of two cascades ended last, and the
	// question, or the time limit a turn end had moved, went back.
	it.each([
		["the same text", 50],
		["text changed after the mark", 500_000],
	])("an older question never moves the pair back (%s)", (_name, changedAt) => {
		oweDependentAnswer(DEPENDENT, "gopls", 100_000, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 300_000, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 200_000, "s1", changedAt);
		expect(questionAskedAt(pairs()[0]!)).toBe(300_000);
		oweDependentAnswer(DEPENDENT, "gopls", 300_000, "s1", changedAt);
		expect(questionAskedAt(pairs()[0]!)).toBe(300_000);
	});

	it("a newer question asked before a turn end's re-arm keeps the later time limit", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		expect(rearmPendingAuxiliaryCoverage(pairs()[0]!, 900)).toBe(true);
		// The same question once more is no new wait.
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		expect(pairs()).toMatchObject([{ rearmCount: 1 }]);
		oweDependentAnswer(DEPENDENT, "gopls", 500, "s1", 50);
		expect(questionAskedAt(pairs()[0]!)).toBe(500);
		expect(pairs()).toMatchObject([{ lastRearmedAtMs: 900, rearmCount: 0 }]);
	});

	it("asks anew once the dependent's own text changed", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100_000, "s1", 50);
		oweDependentAnswer(DEPENDENT, "gopls", 900_000, "s1", 500_000);
		expect(pairs()).toMatchObject([{ markedAtMs: 900_000, noAnswerDue: true }]);
	});

	it("takes over the pair the cascade's own touch left with no session", () => {
		markPendingLatePrimaryCoverage(DEPENDENT, ["gopls"], 100);
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		expect(pairs().map((pair) => pair.sessionId)).toEqual(["s1"]);
		// A question that names no session makes no second pair.
		oweDependentAnswer(DEPENDENT, "gopls", 200, undefined, 50);
		expect(pairs().map((pair) => pair.sessionId)).toEqual(["s1"]);
	});

	it("records at a session reset how many answers were still owed", () => {
		oweDependentAnswer(DEPENDENT, "gopls", 100, "s1", 50);
		oweDependentAnswer("/p/told.go", "gopls", 100, "s1", 50);
		const told = pairs().find((pair) => pair.filePath.endsWith("told.go"));
		keepSettledPrimaryPair(told!, { publishedAtMs: 200, keys: ["k"] });
		// A second file was told one answer, and an edit took its untold one.
		oweDependentAnswer("/p/carried.go", "gopls", 100, "s1", 50);
		const carried = pairs().find((pair) =>
			pair.filePath.endsWith("carried.go"),
		);
		keepSettledPrimaryPair(carried!, { publishedAtMs: 200, keys: ["k"] });
		const start = { line: 0, character: 0 };
		carryUntoldFindings(
			"/p/carried.go",
			"gopls",
			[{ message: "untold", severity: 1, range: { start, end: start } }],
			300,
		);
		resetPendingAuxiliaryCoverage();
		const [row] = getRecentLoggedPhases(1);
		expect(row).toMatchObject({
			phase: "late_primary_pairs_dropped",
			metadata: { count: 2 },
		});
		// Nothing owed, nothing recorded.
		resetPendingAuxiliaryCoverage();
		expect(getRecentLoggedPhases(1)[0]).toBe(row);
	});
});
