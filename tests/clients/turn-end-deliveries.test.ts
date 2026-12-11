/**
 * #5999 S1: the per-addressee turn-end delivery slots
 * (`clients/turn-end-deliveries.ts`) and how their readers
 * (`clients/runtime-context.ts`) combine them with the project's one record.
 *
 * The two-session defect itself is driven end to end in
 * `tests/index-5999-addressee-slots.test.ts`; these cells cover the states a
 * real pair of sessions reaches rarely: a released record, the cap, the age
 * window, a store that cannot be written, and the record's other writers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireBoundedPidFileLock } from "../../clients/bounded-pid-file-lock.js";
import {
	CacheManager,
	DEFAULT_MAX_AGE_MS,
} from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import {
	MAX_DELIVERY_SLOTS,
	readDeliverySlot,
	updateDeliverySlot,
} from "../../clients/turn-end-deliveries.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let cache: CacheManager;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-5999-slots-");
	cache = new CacheManager(false);
	resetDegradationLedger();
});

afterEach(() => {
	vi.useRealTimers();
	resetDegradationLedger();
	env.cleanup();
});

const storeFile = (): string =>
	path.join(getProjectDataDir(env.tmpDir), "cache", "turn-end-deliveries.json");

/** Every slot on disk, expired ones included (the reader hides those). */
const storedAddresses = (): string[] =>
	Object.keys(
		(
			JSON.parse(fs.readFileSync(storeFile(), "utf8")) as {
				slots: Record<string, unknown>;
			}
		).slots,
	);

const ask = (session?: string): string | undefined =>
	consumeTurnEndFindings(cache, env.tmpDir, undefined, session)?.messages[0]
		?.content;

const stage = (address: string, content: string): boolean =>
	updateDeliverySlot(env.tmpDir, address, { staged: { content } });

const lostSlots = (): Array<{ subject: string }> =>
	getDegradationSummary().find(
		(group) => group.kind === "turn-end-delivery-slot-lost",
	)?.latestReasons ?? [];

function holdStoreLock(): () => void {
	fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
	return acquireBoundedPidFileLock(`${storeFile()}.lock`, {
		waitMs: 1_000,
		retryMs: 5,
		timeoutMessage: "the test could not take the store lock",
	});
}

describe("#5999 S1: the project's one record beside the slots", () => {
	it("reads a 4.6.0 record as one message for its addressee, and spares another session's slot", () => {
		// RECURRENCE GUARDED: the mixed-version project. A 4.6.0 process writes
		// only the record, whole; its message must still reach its session once,
		// and its write must not take the message of a session on this release.
		const released = JSON.parse(
			fs.readFileSync(
				path.join(
					import.meta.dirname,
					"../fixtures/turn-end-findings/4.6.0-turn-end-findings.json",
				),
				"utf8",
			),
		) as {
			deliverTo: string;
			provenance: { files: Array<{ path: string }> };
		};
		expect(released.deliverTo).toBe("session-old");
		// This project stands in for the one the record was written in.
		const file = path.join(env.tmpDir, "a.ts");
		fs.writeFileSync(file, "debugger;\n");
		for (const stamped of released.provenance.files) stamped.path = file;
		stage("session-new", "NEW-SESSION-BLOCKER");
		cache.writeCache("turn-end-findings", released, env.tmpDir);

		expect(ask("session-new")).toContain("NEW-SESSION-BLOCKER");
		expect(ask("session-new")).toBeUndefined();
		expect(ask("session-old")).toContain("OLD-RECORD-BLOCKER");
		expect(ask("session-old")).toBeUndefined();
	});

	it("keeps a waiting message when a commit-gate writer deletes the record", () => {
		// RECURRENCE GUARDED: #5999 N3 by the record's other writers. Another
		// session's clean write or settled turn end clears the record whole.
		cache.writeCache(
			"turn-end-findings",
			{ content: "P-BLOCKER", deliverTo: "P" },
			env.tmpDir,
		);
		stage("P", "P-BLOCKER");
		cache.clearCache("turn-end-findings", env.tmpDir);
		expect(ask("P")).toContain("P-BLOCKER");
		expect(ask("P")).toBeUndefined();
	});

	it("takes the record's text over an older slot, and settles both", () => {
		// RECURRENCE GUARDED: a commit-gate write after the turn end rewrites the
		// record as the owner's current blockers. Read slot-first, the next
		// request got the superseded text and the one after it got it twice.
		stage("P", "AT-TURN-END");
		cache.writeCache(
			"turn-end-findings",
			{ content: "REWRITTEN-SINCE", sessionId: "P", hasBlockers: true },
			env.tmpDir,
		);
		expect(ask("P")).toContain("REWRITTEN-SINCE");
		expect(ask("P")).toBeUndefined();
	});
});

describe("#5999 S1: what ends a slot", () => {
	it("drops the oldest slot past the cap, with one record when it held an unread message", () => {
		// RECURRENCE GUARDED: a map bounded on no axis grows with every session a
		// project ever had; a silent cap would lose a blocker with no trace.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		for (let index = 0; index <= MAX_DELIVERY_SLOTS + 1; index++) {
			vi.setSystemTime(start + index);
			// The first slot holds no message (it was taken), the rest do.
			if (index === 0)
				updateDeliverySlot(env.tmpDir, "s0", {
					last: { signature: "told", sessionId: "s0" },
				});
			else stage(`s${index}`, `MESSAGE-${index}`);
		}
		expect(storedAddresses()).toHaveLength(MAX_DELIVERY_SLOTS);
		// s0 went first and lost nothing; s1 went next, unread.
		expect(ask("s1")).toBeUndefined();
		expect(ask("s2")).toContain("MESSAGE-2");
		expect(lostSlots().map((row) => row.subject)).toEqual(["cap:s1"]);
	});

	it("stops serving a slot after the delivery window, and the next write removes it", () => {
		// RECURRENCE GUARDED: the record's reads refuse a message older than 30
		// minutes; a slot without that bound would serve a blocker from a session
		// resumed the next day, and stay on disk for good.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		updateDeliverySlot(env.tmpDir, "P", {
			staged: { content: "P-BLOCKER" },
			last: { signature: "told", sessionId: "P" },
		});
		vi.setSystemTime(start + DEFAULT_MAX_AGE_MS);
		expect(readDeliverySlot(env.tmpDir, "P").staged?.content).toBe("P-BLOCKER");
		vi.setSystemTime(start + DEFAULT_MAX_AGE_MS + 1);
		expect(readDeliverySlot(env.tmpDir, "P")).toEqual({});
		expect(ask("P")).toBeUndefined();
		stage("S", "S-BLOCKER");
		expect(storedAddresses()).toEqual(["S"]);
	});

	it("keeps the last delivery when the message is taken", () => {
		// RECURRENCE GUARDED: the duplicate check reads `last`. Emptied with the
		// message, every turn end would tell the agent its blockers as new.
		updateDeliverySlot(env.tmpDir, "P", {
			staged: { content: "P-BLOCKER" },
			last: { signature: "told", sessionId: "P" },
		});
		expect(ask("P")).toContain("P-BLOCKER");
		expect(readDeliverySlot(env.tmpDir, "P").last).toMatchObject({
			signature: "told",
			sessionId: "P",
		});
	});

	it("writes no store for a request or a session end that had no slot", () => {
		// RECURRENCE GUARDED: every request settles and every subagent leaves; a
		// lock and a write for each would put disk I/O on the request path.
		cache.writeCache(
			"turn-end-findings",
			{ content: "P-BLOCKER", deliverTo: "P" },
			env.tmpDir,
		);
		expect(ask("P")).toContain("P-BLOCKER");
		updateDeliverySlot(env.tmpDir, "P", { staged: undefined, last: undefined });
		expect(fs.existsSync(storeFile())).toBe(false);
	});
});

describe("#5999 S1: a store another process holds", () => {
	it("leaves the message waiting when its slot cannot be emptied, records it once, and delivers it once after", () => {
		// RECURRENCE GUARDED: delivered without being settled, the same blocker
		// would ride every request while the lock is held or the disk refuses.
		// The held lock is also the proof that a write takes it: without it, two
		// processes' read-modify-writes drop each other's slots.
		stage("P", "P-BLOCKER");
		const release = holdStoreLock();
		try {
			expect(ask("P")).toBeUndefined();
			expect(ask("P")).toBeUndefined();
			expect(stage("S", "S-BLOCKER")).toBe(false);
		} finally {
			release();
		}
		expect(lostSlots().map((row) => row.subject)).toEqual([
			"write:P",
			"write:S",
		]);
		expect(ask("P")).toContain("P-BLOCKER");
		expect(ask("P")).toBeUndefined();
	});

	it("still delivers the record's message when the slot cannot be emptied", () => {
		// RECURRENCE GUARDED: the record is settled on its own; a held slot store
		// must not cost the session a message the record holds.
		stage("P", "P-BLOCKER");
		cache.writeCache(
			"turn-end-findings",
			{ content: "P-BLOCKER", deliverTo: "P" },
			env.tmpDir,
		);
		const release = holdStoreLock();
		try {
			expect(ask("P")).toContain("P-BLOCKER");
		} finally {
			release();
		}
	});
});
