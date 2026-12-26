/**
 * #5999 S1: the per-addressee turn-end delivery slots
 * (`clients/turn-end-deliveries.ts`) and how their readers
 * (`clients/runtime-context.ts`) combine them with the project's one record.
 *
 * The two-session defect itself is driven end to end in
 * `tests/index-two-session-blockers.test.ts`; these cells cover the states a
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
import {
	clearGitGuardTestFailure,
	mergeGitGuardTestFailure,
	retireSettledGitGuardRecord,
	syncGitGuardRecord,
	type TurnEndFindingsCache,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import {
	acknowledgeTurnEndFindings,
	consumeTurnEndFindings,
	peekTurnEndFindings,
	waitingTurnEnd,
} from "../../clients/runtime-context.js";
import { toPosix } from "../../clients/path-utils.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { _resetProcessSingletonsForTests } from "../../clients/process-singletons.js";
import {
	MAX_DELIVERY_SLOTS,
	readDeliverySlot,
	retireFromSlots,
	type StagedTurnEnd,
	updateDeliverySlot,
} from "../../clients/turn-end-deliveries.js";
import { installBusSinkReader } from "../support/bus-sink-reader.js";
import { setupTestEnvironment } from "./test-utils.js";

/** chmod does nothing on Windows, and root writes through it. */
const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

const { latencyRows } = installBusSinkReader();

let env: ReturnType<typeof setupTestEnvironment>;
let cache: CacheManager;

beforeEach(() => {
	// RECURRENCE GUARDED: CI "Changed tests shuffled", seed 202 (PR #6075). The
	// refused writes of an earlier case stay in the process-wide `unwrittenSlots`
	// singleton, and filled its cap of 16; a later case's refused write then
	// evicted one of them and recorded a `cap:` row as its own lost message.
	_resetProcessSingletonsForTests();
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

const stage = (address: string, content: string): void =>
	updateDeliverySlot(env.tmpDir, address, { staged: { content } });

/** The project's record, written as a turn end or a commit-gate writer does. */
const record = (content: string, deliverTo: string): void =>
	cache.writeCache("turn-end-findings", { content, deliverTo }, env.tmpDir);

/** Run `work` while another process holds the store's lock. */
function underHeldLock(work: () => void): void {
	const release = holdStoreLock();
	try {
		work();
	} finally {
		release();
	}
}

/** The rows the real sink holds for this kind, as their subjects. */
async function lostRows(): Promise<unknown[]> {
	return (await latencyRows()).flatMap((row) => {
		const metadata = row.metadata as
			| { kind?: string; subject?: string }
			| undefined;
		return row.phase === "degradation_ledger" &&
			metadata?.kind === "turn-end-delivery-slot-lost"
			? [metadata.subject]
			: [];
	});
}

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

	it("reads a 4.8.0 repeat, slot and record, as one message with one id", () => {
		// RECURRENCE GUARDED: #5905 dropped `repeat`, `repeatBodies` and
		// `displayPath`. An upgrade must still tell a blocker 4.8.0 left waiting,
		// once, and a second read before pi's answer must name the same entry.
		const fixture = (name: string) =>
			fs
				.readFileSync(
					path.join(
						import.meta.dirname,
						"../fixtures/turn-end-findings",
						`4.8.0-${name}.json`,
					),
					"utf8",
				)
				.replaceAll("/home/user/proj", toPosix(env.tmpDir));
		const file = path.join(env.tmpDir, "src", "a.ts");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "debugger;\n");
		const store = JSON.parse(fixture("turn-end-deliveries")) as {
			slots: Record<string, Record<string, { at: number }>>;
		};
		for (const part of Object.values(store.slots["session-old"] ?? {}))
			part.at = Date.now();
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(storeFile(), JSON.stringify(store));
		cache.writeCache(
			"turn-end-findings",
			JSON.parse(fixture("turn-end-findings")),
			env.tmpDir,
		);
		const waiting = () => waitingTurnEnd(cache, env.tmpDir, "session-old");
		expect(waiting()?.id).toBeTruthy();
		expect(waiting()?.id).toBe(waiting()?.id);
		expect(ask("session-old")).toContain("L3: Debugger statement");
		expect(ask("session-old")).toBeUndefined();
	});

	it("adds what a later record says to the slot's message, and settles both", () => {
		// RECURRENCE GUARDED: a commit-gate write after the turn end rewrites the
		// record as the owner's current blockers. Read from the slot alone, the
		// next request missed a blocker only the rewrite holds.
		stage("P", "AT-TURN-END\n\nIN-BOTH");
		cache.writeCache(
			"turn-end-findings",
			{
				content: "IN-BOTH\n\nREWRITTEN-SINCE",
				sessionId: "P",
				hasBlockers: true,
			},
			env.tmpDir,
		);
		expect(ask("P")).toMatch(/AT-TURN-END\n\nIN-BOTH\n\nREWRITTEN-SINCE$/);
		expect(ask("P")).toBeUndefined();
	});

	it("tells a slot staged after the record whole, and settles both", () => {
		// RECURRENCE GUARDED: a turn end that wrote its slot and not the record (a
		// crash between the two, a refused record write) leaves an older message
		// in the record. Read record-first, the newer one was dropped unread. The
		// older text, which no request took, follows it once.
		vi.useFakeTimers({ toFake: ["Date"] });
		record("OLDER-RECORD", "P");
		vi.setSystemTime(Date.now() + 1_000);
		stage("P", "NEWER-SLOT");
		expect(ask("P")).toMatch(/NEWER-SLOT\n\nOLDER-RECORD$/);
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
		expect(lostSlots().map((row) => row.subject)).toEqual([
			`cap:s1:${start + 1}`,
		]);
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

describe("#5999 S1: an unread message that is dropped leaves one row", () => {
	const WINDOW_OVER = DEFAULT_MAX_AGE_MS + 1;

	it("records a message its own session finds expired, once", async () => {
		// RECURRENCE GUARDED: PR #6075 review F4. The expired slot was hidden from
		// its reader with no trace, so a lost blocker read as "nothing to say".
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		stage("exp-own", "P-BLOCKER");
		vi.setSystemTime(start + WINDOW_OVER);
		expect(ask("exp-own")).toBeUndefined();
		expect(ask("exp-own")).toBeUndefined();
		expect(await lostRows()).toEqual([`expired:exp-own:${start}`]);
		expect(
			(await latencyRows())
				.filter((row) => row.phase === "degradation_ledger")
				.map((row) => (row.metadata as { kind: string }).kind),
		).toEqual(["turn-end-delivery-slot-lost"]);
	});

	it("records each message another address's write prunes, and none that was taken", async () => {
		// RECURRENCE GUARDED: PR #6075 review F4, the prune half. A taken slot
		// keeps only its last delivery, which is no loss when it expires.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		for (const address of ["prune-unread", "prune-taken"])
			updateDeliverySlot(env.tmpDir, address, {
				staged: { content: `${address}-BLOCKER` },
				last: { signature: "told", sessionId: address },
			});
		expect(ask("prune-taken")).toContain("prune-taken-BLOCKER");
		vi.setSystemTime(start + WINDOW_OVER);
		stage("S", "S-BLOCKER");
		expect(storedAddresses()).toEqual(["S"]);
		expect(ask("prune-unread")).toBeUndefined();
		expect(await lostRows()).toEqual([`expired:prune-unread:${start}`]);

		// A second loss of the same address is its own row.
		const again = Date.now();
		stage("prune-unread", "SECOND");
		vi.setSystemTime(again + WINDOW_OVER);
		stage("S", "S-BLOCKER");
		expect((await lostRows()).slice(1)).toEqual([
			`expired:S:${start + WINDOW_OVER}`,
			`expired:prune-unread:${again}`,
		]);
	});

	it("records an expired message only this process held, when the clear that ends its session cannot be written", () => {
		// RECURRENCE GUARDED: PR #6075 round 5 H. The failure branch returned for
		// an entry with nothing left to hold, before the loop that records what
		// the clear's own prune dropped, so the unread message left no row. A
		// session that ends with a message still inside the window loses none.
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(storeFile(), "{ broken");
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		stage("ended-expired", "UNREAD");
		vi.setSystemTime(start + WINDOW_OVER);
		stage("ended-fresh", "UNREAD");
		for (const address of ["ended-expired", "ended-fresh"])
			updateDeliverySlot(env.tmpDir, address, {
				staged: undefined,
				last: undefined,
			});
		expect(
			lostSlots()
				.map((row) => row.subject)
				.filter((subject) => subject.startsWith("expired:")),
		).toEqual(["expired:ended-expired:" + start]);
	});

	it("does not call a message lost that this process took while the store was held", async () => {
		// RECURRENCE GUARDED: the file still holds the taken message after a
		// failed write; pruned by this process later, it is no loss.
		stage("held-taken", "P-BLOCKER");
		// The real clock: the lock's bounded wait ends on it.
		underHeldLock(() => {
			expect(ask("held-taken")).toContain("P-BLOCKER");
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + WINDOW_OVER);
		stage("S", "S-BLOCKER");
		expect(storedAddresses()).toEqual(["S"]);
		expect(await lostRows()).toEqual(["write:held-taken"]);
	});
});

describe("#5999 S1: a store another process holds", () => {
	it("delivers a slot's message once while the lock is held, and not again after", () => {
		// RECURRENCE GUARDED: PR #6075 review F1. The take could not empty the
		// slot's file, so the same message would ride the next request too. The
		// held lock is also the proof that a write takes it: without it, two
		// processes' read-modify-writes drop each other's slots.
		stage("P", "P-BLOCKER");
		underHeldLock(() => {
			expect(ask("P")).toContain("P-BLOCKER");
			expect(ask("P")).toBeUndefined();
		});
		expect(lostSlots().map((row) => row.subject)).toEqual(["write:P"]);
		expect(ask("P")).toBeUndefined();
	});

	it("takes the record's text while the lock is held, never the older slot after", () => {
		// RECURRENCE GUARDED: PR #6075 review F1/B3. The record was settled and
		// the slot was not, so the request after the lock was released replayed
		// the superseded text.
		const runtime = new RuntimeCoordinator();
		runtime.setTelemetryIdentity({ sessionId: "P" });
		const file = path.join(env.tmpDir, "a.ts");
		fs.writeFileSync(file, "debugger;\n");
		runtime.blockers.recordInlineBlockers(
			file,
			"STOP",
			runtime.nextWriteIndex(),
		);
		const blockerDeliveries = [
			{ filePath: file, displayPath: "a.ts", shown: "full" as const },
		];
		updateDeliverySlot(env.tmpDir, "P", {
			staged: { content: "AT-TURN-END", blockerDeliveries },
		});
		cache.writeCache(
			"turn-end-findings",
			{ content: "REWRITTEN-SINCE", deliverTo: "P", blockerDeliveries },
			env.tmpDir,
		);
		const request = (): string | undefined =>
			consumeTurnEndFindings(cache, env.tmpDir, runtime, "P")?.messages[0]
				?.content;
		underHeldLock(() => {
			expect(request()).toContain("REWRITTEN-SINCE");
		});
		expect(request()).toBeUndefined();
	});

	it("holds an MCP acknowledge that could not empty the slot, and shows the next message", () => {
		// RECURRENCE GUARDED: PR #6075 review B1. The Stop hook had delivered the
		// message when its acknowledge failed on the held lock, so the next Stop
		// delivered it again.
		const peek = (): string | undefined =>
			peekTurnEndFindings(
				cache,
				env.tmpDir,
				undefined,
				false,
				"server-1",
				"mcp-host",
			)?.messages[0]?.content;
		stage("mcp-host", "FIRST");
		record("FIRST", "mcp-host");
		expect(peek()).toContain("FIRST");
		underHeldLock(() => {
			acknowledgeTurnEndFindings(cache, env.tmpDir, "server-1", "mcp-host");
		});
		expect(peek()).toBeUndefined();
		stage("mcp-host", "SECOND");
		expect(peek()).toContain("SECOND");
	});

	it("keeps a message staged while the lock is held, whoever replaces the record", () => {
		// RECURRENCE GUARDED: #5999 N3 behind a failed write. The record was the
		// message's only copy, and another session's turn end replaced it.
		stage("P", "SUPERSEDED");
		underHeldLock(() => {
			updateDeliverySlot(env.tmpDir, "P", {
				staged: { content: "P-BLOCKER" },
				last: { signature: "told", sessionId: "P" },
			});
		});
		record("S-BLOCKER", "S");
		expect(readDeliverySlot(env.tmpDir, "P").last?.signature).toBe("told");
		// Any later write of this process stores what it held back, and then the
		// file alone answers.
		stage("S", "S-BLOCKER");
		expect(fs.readFileSync(storeFile(), "utf8")).toContain("P-BLOCKER");
		updateDeliverySlot(env.tmpDir, "P", { last: undefined });
		expect(ask("P")).toContain("P-BLOCKER");
		expect(ask("P")).toBeUndefined();
	});

	it("holds a message back for its own project only", () => {
		// RECURRENCE GUARDED: an MCP host has one address in every project it
		// serves. A message held back for one must not be told in another, nor
		// dropped by that one's next write.
		const other = setupTestEnvironment("pi-lens-5999-slots-other-");
		try {
			const ask2 = (): string | undefined =>
				consumeTurnEndFindings(cache, other.tmpDir, undefined, "mcp-host")
					?.messages[0]?.content;
			underHeldLock(() => stage("mcp-host", "FIRST-PROJECT"));
			expect(ask2()).toBeUndefined();
			updateDeliverySlot(other.tmpDir, "mcp-host", {
				staged: { content: "OTHER-PROJECT" },
			});
			expect(ask2()).toContain("OTHER-PROJECT");
			expect(ask("mcp-host")).toContain("FIRST-PROJECT");
		} finally {
			other.cleanup();
		}
	});

	it("yields to a message another process staged for the same address since", () => {
		// RECURRENCE GUARDED: two MCP servers share one address. This server's
		// held-back take must not hide, or remove, what the other staged later.
		stage("mcp-host", "TAKEN");
		underHeldLock(() => {
			expect(ask("mcp-host")).toContain("TAKEN");
		});
		fs.writeFileSync(
			storeFile(),
			JSON.stringify({
				slots: {
					"mcp-host": { staged: { content: "THEIRS", at: Date.now() } },
				},
			}),
		);
		stage("S", "S-BLOCKER");
		expect(ask("mcp-host")).toContain("THEIRS");
	});

	it("repeats a taken message to the next process, and to no reload of this one", async () => {
		// RECURRENCE GUARDED: pi re-evaluates pi-lens in one process on /reload;
		// module state would forget the take there and replay the message. A
		// process that died with the slot unwritten may repeat it, never lose it.
		stage("P", "P-BLOCKER");
		underHeldLock(() => {
			expect(ask("P")).toContain("P-BLOCKER");
		});
		vi.resetModules();
		const reloaded = await import("../../clients/runtime-context.js");
		expect(reloaded.consumeTurnEndFindings).not.toBe(consumeTurnEndFindings);
		const next = (): string | undefined =>
			reloaded.consumeTurnEndFindings(cache, env.tmpDir, undefined, "P")
				?.messages[0]?.content;
		expect(next()).toBeUndefined();
		_resetProcessSingletonsForTests();
		expect(next()).toContain("P-BLOCKER");
		expect(next()).toBeUndefined();
	});

	it("loses with the process a message only it held, once the record is replaced", () => {
		// RECURRENCE GUARDED: PR #6075 round 4. The doc said a process that dies
		// first never loses a message. This is the one it can lose (the model's
		// `Open6075CrashForgets`); the failed write leaves its row.
		underHeldLock(() => stage("P", "P-BLOCKER"));
		record("P-BLOCKER", "P");
		_resetProcessSingletonsForTests();
		expect(ask("P")).toContain("P-BLOCKER");

		underHeldLock(() => stage("P", "P-BLOCKER"));
		record("S-BLOCKER", "S");
		_resetProcessSingletonsForTests();
		expect(ask("P")).toBeUndefined();
		expect(lostSlots().map((row) => row.subject)).toEqual(["write:P"]);
	});

	it.skipIf(!canChmod)(
		"holds a take through any number of sessions that end while the store is unwritable",
		() => {
			// RECURRENCE GUARDED: PR #6075 round 4. Each ended subagent kept an empty
			// entry in the process, and 16 of them pushed out P's take: the file
			// still held the message, so P was told it again.
			stage("P", "P-BLOCKER");
			// Readable and not writable, at once: a held lock costs each write 500 ms.
			fs.chmodSync(path.dirname(storeFile()), 0o555);
			expect(ask("P")).toContain("P-BLOCKER");
			for (let index = 0; index <= MAX_DELIVERY_SLOTS; index++) {
				stage(`sub-${index}`, "SUBAGENT");
				updateDeliverySlot(env.tmpDir, `sub-${index}`, {
					staged: undefined,
					last: undefined,
				});
			}
			const again = ask("P");
			fs.chmodSync(path.dirname(storeFile()), 0o755);
			expect(again).toBeUndefined();
		},
	);

	it("holds at most the store's own number of slots back, with a row for a dropped message", () => {
		// RECURRENCE GUARDED: shape 46. A store that stays unwritable must not
		// grow this process by one message per session it ever ran.
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(storeFile(), "{ broken");
		for (let index = 0; index < MAX_DELIVERY_SLOTS; index++)
			stage(`s${index}`, `MESSAGE-${index}`);
		// The session that stages again is the newest, so the next oldest goes.
		stage("s0", "AGAIN");
		stage("late", "LATE");
		expect(ask("s1")).toBeUndefined();
		expect(ask("s0")).toContain("AGAIN");
		expect(ask("s2")).toContain("MESSAGE-2");
		expect(
			lostSlots()
				.map((row) => row.subject.split(":").slice(0, 2).join(":"))
				.filter((subject) => subject.startsWith("cap:")),
		).toEqual(["cap:s1"]);
	});
});

describe("#5999 S1: a blocker that is gone leaves the waiting message", () => {
	const HEAD = (file: string): string =>
		`Unresolved from this turn — ${file}:\n🔴 STOP — 1 issue(s) must be fixed:\n  L1: ${file} is unsafe`;
	const REPORT = "🛡️ 1 critical CVE in left-pad";
	const ADVISORY =
		"ℹ️ Advisory — no action required this turn:\n2 unused exports";
	const FAILURE = "❌ 1 test failed\n  adds numbers";
	const join = (...parts: string[]): string => parts.join("\n\n");
	const coordinator = (sessionId: string): RuntimeCoordinator => {
		const runtime = new RuntimeCoordinator();
		runtime.setTelemetryIdentity({ sessionId });
		return runtime;
	};
	const told = (address = "P"): string | undefined =>
		readDeliverySlot(env.tmpDir, address).staged?.content;

	/** P's turn end: its slot, then the record the commit gate reads. */
	function turnEnd(
		content: string,
		fields: Partial<TurnEndFindingsCache> = {},
		staged: Partial<StagedTurnEnd> = {},
	): void {
		for (const file of ["a.ts", "b.ts"])
			fs.writeFileSync(path.join(env.tmpDir, file), "debugger;\n");
		updateDeliverySlot(env.tmpDir, "P", { staged: { content, ...staged } });
		writeGitGuardRecord(cache, coordinator("P"), env.tmpDir, {
			content,
			sessionId: "P",
			deliverTo: "P",
			hasBlockers: fields.blockerContent !== undefined,
			blockingFiles: ["a.ts", "b.ts"],
			affectedFiles: ["a.ts", "b.ts"],
			projectSeqStart: 0,
			projectSeqEnd: 0,
			fileSeqByPath: {},
			fileContentHashes: {},
			...fields,
		});
	}
	const settle = (sessionId: string): boolean =>
		retireSettledGitGuardRecord(coordinator(sessionId), cache, env.tmpDir);
	/** `session` writes `file`, and the check of the whole file is clean. */
	const recheck = (session: string, file: string): void =>
		syncGitGuardRecord(
			coordinator(session),
			cache,
			env.tmpDir,
			path.join(env.tmpDir, file),
			undefined,
			true,
		);

	// RECURRENCE GUARDED, every cell below: PR #6075 round 4. The gate's writers
	// changed the record alone, so a blocker that was fixed, marked or passed
	// since was still told from the slot.

	it("keeps only what is still true when the session's own turn end settles", () => {
		turnEnd(join(HEAD("a.ts"), REPORT, ADVISORY), {
			blockerContent: join(HEAD("a.ts"), REPORT),
		});
		expect(settle("P")).toBe(true);
		expect(told()).toBe(ADVISORY);
	});

	it("leaves another session's message alone when this one settles", () => {
		// The record leads with P's blocker and carries S's, a lane's report
		// included; P settles.
		const theirs = join(HEAD("a.ts"), REPORT);
		stage("S", theirs);
		turnEnd(HEAD("a.ts"), {
			blockerContent: HEAD("a.ts"),
			carriedBlockers: [
				{
					sessionId: "S",
					blockerContent: theirs,
					blockingFiles: ["a.ts"],
				},
			],
		});
		expect(settle("P")).toBe(false);
		expect(told()).toBeUndefined();
		expect(told("S")).toBe(theirs);
		expect(ask("S")).toContain(theirs);
	});

	it("drops a blocker whose file is gone when another session settles", () => {
		turnEnd(join(HEAD("a.ts"), ADVISORY), { blockerContent: HEAD("a.ts") });
		fs.rmSync(path.join(env.tmpDir, "a.ts"));
		expect(settle("S")).toBe(true);
		expect(told()).toBe(ADVISORY);
	});

	it("leaves the waiting messages alone when the record's blocker text is no text", () => {
		// A stored field is untrusted: the writer must still clear the record.
		turnEnd(ADVISORY, {
			blockerContent: ["not text"] as unknown as string,
		});
		expect(settle("P")).toBe(true);
		expect(told()).toBe(ADVISORY);
	});

	it("keeps a message with no blocker when a gate writer clears its record", () => {
		// #5999 N3 by the record's other writers: the message is still true.
		for (const clear of [
			() => settle("S"),
			() => recheck("S", "a.ts"),
		] as const) {
			turnEnd(ADVISORY);
			clear();
			expect(cache.readCache("turn-end-findings", env.tmpDir)).toBeNull();
			expect(ask("P")).toContain(ADVISORY);
		}
	});

	it("drops a file another session re-checked clean, and the message with its last one", () => {
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		turnEnd(join(both, ADVISORY), { blockerContent: both });
		recheck("S", "a.ts");
		// Whoever replaces the record now, P is told what is left.
		record("S-MESSAGE", "S");
		expect(told()).toBe(join(HEAD("b.ts"), ADVISORY));

		turnEnd(HEAD("a.ts"), { blockerContent: HEAD("a.ts") });
		recheck("S", "a.ts");
		expect(storedAddresses()).toEqual([]);
		expect(ask("P")).toBeUndefined();
	});

	it("edits the waiting slot before a gate record write that never completes", () => {
		// RECURRENCE GUARDED: PR #6075 F3. A crash between the gate's writes
		// must leave the edited slot and the unretired record, in that order.
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		turnEnd(both, { blockerContent: both });
		let slotBeforeWrite: string | undefined;
		const write = cache.writeCache.bind(cache);
		cache.writeCache = (scanner, data, cwd, meta) => {
			if (scanner === "turn-end-findings") {
				slotBeforeWrite ??= told();
				throw new Error("stop between the gate's writes");
			}
			return write(scanner, data, cwd, meta);
		};
		try {
			recheck("S", "a.ts");
		} finally {
			cache.writeCache = write;
		}
		expect(slotBeforeWrite).toBe(HEAD("b.ts"));
		expect(
			cache.readCache<TurnEndFindingsCache>("turn-end-findings", env.tmpDir)
				?.data.blockerContent,
		).toBe(both);
		record("OTHER-SESSION", "S");
		expect(ask("P")).toContain(HEAD("b.ts"));
	});

	it("tells a resolved blocker once more when the gate's edit of a file-backed slot is refused", () => {
		// RECURRENCE GUARDED: PR #6075 round 5 I (`docs/invariants/session-telemetry.md`).
		// An edit held for a slot another process may have taken could undo that
		// take, so the refused retirement is not held and leaves its row.
		// The same with the rewritten record still there: the slot owns the message.
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		for (const replaced of [true, false]) {
			resetDegradationLedger();
			turnEnd(both, { blockerContent: both });
			underHeldLock(() => recheck("S", "a.ts"));
			expect(lostSlots().map((row) => row.subject)).toEqual(["write:P"]);
			if (replaced) record("OTHER-SESSION", "S");
			expect(ask("P")).toContain(both);
			expect(ask("P")).toBeUndefined();
		}
	});

	it("tells the slot's whole message once the gate rewrote the record, and keeps the slot's time", () => {
		// This case asserted F9's loss until PR #6075 round 6: the rewrite, the
		// newest copy, was told without the advisory the slot still held. An edit
		// that renewed the slot's time would hold the message past its window.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		turnEnd(join(both, ADVISORY), { blockerContent: both });
		vi.setSystemTime(start + 1_000);
		recheck("S", "a.ts");
		expect(readDeliverySlot(env.tmpDir, "P").staged?.at).toBe(start);
		const told = ask("P");
		expect(told).toContain(join(HEAD("b.ts"), ADVISORY));
		// Once, though both copies hold it.
		expect(told?.split(HEAD("b.ts"))).toHaveLength(2);
		expect(told).not.toContain("a.ts");
		expect(ask("P")).toBeUndefined();
	});

	it("drops a test failure that passed from every waiting message", () => {
		const failing = {
			testFailures: true,
			testFailureContent: FAILURE,
			testFailureFiles: ["a.test.ts"],
			hasBlockers: true,
		};
		// Beside a live blocker the record is rewritten, alone it is cleared.
		for (const blockerContent of [HEAD("b.ts"), undefined]) {
			updateDeliverySlot(env.tmpDir, "S", {
				staged: { content: join(ADVISORY, FAILURE) },
				last: { signature: "told", sessionId: "S" },
			});
			turnEnd(join(HEAD("b.ts"), FAILURE), { ...failing, blockerContent });
			clearGitGuardTestFailure(cache, env.tmpDir, coordinator("P"), [
				path.join(env.tmpDir, "a.test.ts"),
			]);
			expect(told("P")).toBe(HEAD("b.ts"));
			expect(told("S")).toBe(ADVISORY);
		}
	});

	it("retires a replaced test failure from waiting slots without dropping live sections", () => {
		// RECURRENCE GUARDED: PR #6075 F7. A new failed run replaced the record's
		// text but another session's turn end uncovered the old failure in P's slot.
		turnEnd(join(HEAD("b.ts"), FAILURE, ADVISORY), {
			blockerContent: HEAD("b.ts"),
			testFailures: true,
			testFailureContent: FAILURE,
			testFailureFiles: ["a.test.ts"],
		});
		stage("S", join(FAILURE, ADVISORY));
		// A session whose message holds none of the replaced text is no concern of
		// the new run.
		stage("Q", REPORT);
		mergeGitGuardTestFailure(
			cache,
			env.tmpDir,
			coordinator("P"),
			"NEW_FAILURE",
			["a.test.ts"],
		);
		expect(
			cache.readCache<TurnEndFindingsCache>("turn-end-findings", env.tmpDir)
				?.data.content,
		).toContain("NEW_FAILURE");
		record("OTHER-SESSION", "T");
		expect(ask("P")).toContain(join(HEAD("b.ts"), ADVISORY));
		expect(told("S")).toBe(ADVISORY);
		expect(ask("S")).toContain(ADVISORY);
		expect(told("Q")).toBe(REPORT);
	});

	it("retires only the message it selected, not one its owner staged since", () => {
		// RECURRENCE GUARDED: PR #6075 round 5 G. The slot was chosen from an
		// unlocked read and edited by whatever waited under the lock, so a new
		// blocker for the same file, staged in between, went out with the old
		// verdict. Telling a resolved blocker once more is the safe direction.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		stage("P", HEAD("a.ts"));
		let judged = 0;
		retireFromSlots(env.tmpDir, "P", () => {
			judged += 1;
			if (judged === 1) {
				// The owner's turn end lands between the selection and the edit.
				vi.setSystemTime(start + 1_000);
				stage("P", join(HEAD("a.ts"), ADVISORY));
			}
			return undefined;
		});
		expect(told()).toBe(join(HEAD("a.ts"), ADVISORY));
		expect(readDeliverySlot(env.tmpDir, "P").staged).toMatchObject({
			at: start + 1_000,
		});
		// The message that was selected is still retired.
		stage("S", HEAD("b.ts"));
		retireFromSlots(env.tmpDir, "S", () => undefined);
		expect(told("S")).toBeUndefined();
	});

	it("finds an MCP host's slot by the session that last told it", () => {
		// The host's slot has one address for every server, so the record's
		// owner, a server's session id, never matches it.
		updateDeliverySlot(env.tmpDir, "mcp-host", {
			staged: { content: HEAD("a.ts") },
			last: { signature: "told", sessionId: "server-1" },
		});
		turnEnd(HEAD("a.ts"), {
			blockerContent: HEAD("a.ts"),
			sessionId: "server-1",
			deliverTo: "mcp-host",
		});
		recheck("S", "a.ts");
		expect(told("mcp-host")).toBeUndefined();
		// P's own slot names the same file, but P does not own the section.
		expect(told("P")).toBe(HEAD("a.ts"));
	});

	const delivery = (file: string, shown: "full" | "collapsed") => ({
		filePath: path.join(env.tmpDir, file),
		displayPath: file,
		shown,
	});

	it("edits a waiting message with its deliveries", () => {
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		turnEnd(
			both,
			{ blockerContent: both },
			{
				blockerDeliveries: [delivery("a.ts", "full"), delivery("b.ts", "full")],
			},
		);
		recheck("S", "a.ts");
		expect(readDeliverySlot(env.tmpDir, "P").staged).toMatchObject({
			content: HEAD("b.ts"),
			blockerDeliveries: [delivery("b.ts", "full")],
		});
		recheck("S", "b.ts");
		expect(told()).toBeUndefined();
	});

	it("keeps the time and the id of a message it edits", () => {
		// RECURRENCE GUARDED: #5905. pi's transcript is asked for this id; a new
		// one would tell a message it already holds again.
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		turnEnd(both, { blockerContent: both }, { deliveryId: "made-once" });
		const before = readDeliverySlot(env.tmpDir, "P").staged?.at;
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
		recheck("S", "a.ts");
		const after = readDeliverySlot(env.tmpDir, "P").staged;
		vi.useRealTimers();
		expect(after).toMatchObject({
			content: HEAD("b.ts"),
			at: before,
			deliveryId: "made-once",
		});
	});

	it("never brings back a message its session took, when the lock was held at the retire", () => {
		// Held like this process's own failed writes, the edit of P's slot would
		// go over the file at this process's next write, after P took it there.
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		updateDeliverySlot(env.tmpDir, "P", {
			last: { signature: "told", sessionId: "P" },
		});
		turnEnd(both, { blockerContent: both });
		underHeldLock(() => recheck("S", "a.ts"));
		expect(lostSlots().map((row) => row.subject)).toEqual(["write:P"]);
		const file = JSON.parse(fs.readFileSync(storeFile(), "utf8")) as {
			slots: { P: { staged?: unknown } };
		};
		delete file.slots.P.staged;
		fs.writeFileSync(storeFile(), JSON.stringify(file));
		stage("S", "S-MESSAGE");
		expect(told()).toBeUndefined();
	});

	it("edits a message only this process holds while the store cannot be written", () => {
		const both = join(HEAD("a.ts"), HEAD("b.ts"));
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(storeFile(), "{ broken");
		turnEnd(both, { blockerContent: both });
		recheck("S", "a.ts");
		expect(told()).toBe(HEAD("b.ts"));
	});

	it("keeps a newer held message when another process edits the older one in the file", () => {
		// The edit took the file's message out, so the slot's last write there is
		// older than the one the held message replaces.
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		updateDeliverySlot(env.tmpDir, "P", {
			last: { signature: "told", sessionId: "P" },
		});
		vi.setSystemTime(start + 1);
		stage("P", "OLDER");
		vi.useRealTimers();
		underHeldLock(() => stage("P", "HELD"));
		fs.writeFileSync(
			storeFile(),
			JSON.stringify({
				slots: {
					P: { last: { signature: "told", sessionId: "P", at: start } },
				},
			}),
		);
		expect(told()).toBe("HELD");
	});
});

describe("#5999 S1: a damaged store", () => {
	const faults = (): number =>
		getDegradationSummary().find(
			(group) => group.kind === "own-store-unreadable",
		)?.count ?? 0;
	const at = (): number => Date.now();
	const GOOD = { content: "SLOT-TEXT" };

	for (const [name, damaged] of [
		["a null slot", () => null],
		["a null message", () => ({ staged: null })],
		["a message that is a list", () => ({ staged: [] })],
		["a message with no time", () => ({ staged: GOOD })],
		["a message with no text", () => ({ staged: { at: at() } })],
		["an empty message", () => ({ staged: { content: "", at: at() } })],
		[
			"a message whose id is no text",
			() => ({ staged: { ...GOOD, at: at(), deliveryId: 7 } }),
		],
		[
			"a null resolved file",
			() => ({ staged: { ...GOOD, at: at(), resolvedFiles: [null] } }),
		],
		// #6623 F6: a reader dereferences each row, so one that is no object
		// would throw in the hook that delivers the message.
		[
			"a null late row",
			() => ({ staged: { ...GOOD, at: at(), rows: [null] } }),
		],
		[
			"a null blocker delivery",
			() => ({ staged: { ...GOOD, at: at(), blockerDeliveries: [null] } }),
		],
		[
			"a blocker delivery with no file",
			() => ({
				staged: {
					...GOOD,
					at: at(),
					blockerDeliveries: [{ displayPath: "a.ts" }],
				},
			}),
		],
		["a null last delivery", () => ({ last: null })],
		[
			"a last delivery with no key",
			() => ({ last: { sessionId: "P", at: at() } }),
		],
		[
			"a last delivery with no session",
			() => ({ last: { signature: "told", at: at() } }),
		],
		[
			"a last delivery with no time",
			() => ({ last: { signature: "told", sessionId: "P" } }),
		],
		[
			"a last delivery whose id is no text",
			() => ({
				last: { signature: "told", sessionId: "P", at: at(), deliveryId: 7 },
			}),
		],
	] as const) {
		it(`drops ${name} alone: the record is delivered and other slots work`, () => {
			// RECURRENCE GUARDED: PR #6075 review F2. `{staged: null}` threw out of
			// the request after the good record was already deleted, so the blocker
			// reached nobody, and every other address's write was refused.
			fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
			fs.writeFileSync(
				storeFile(),
				JSON.stringify({
					slots: {
						P: damaged(),
						S: { staged: { content: "S-BLOCKER", at: at() } },
					},
				}),
			);
			record("P-BLOCKER", "P");
			const runtime = new RuntimeCoordinator();
			const request = (session: string): string | undefined =>
				consumeTurnEndFindings(cache, env.tmpDir, runtime, session)?.messages[0]
					?.content;
			expect(request("P")).toContain("P-BLOCKER");
			expect(request("P")).toBeUndefined();
			expect(request("S")).toContain("S-BLOCKER");
			stage("T", "T-BLOCKER");
			expect(storedAddresses()).toEqual(["T"]);
			expect(lostSlots()).toEqual([]);
			expect(faults()).toBe(1);
		});
	}

	it("keeps the good part of a slot whose other part is damaged", () => {
		// RECURRENCE GUARDED: PR #6075 review F2. Dropped whole, the slot's damage
		// in one part would cost the session a message it still holds.
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(
			storeFile(),
			JSON.stringify({
				slots: { P: { staged: { ...GOOD, at: at() }, last: null } },
			}),
		);
		expect(ask("P")).toContain("SLOT-TEXT");
	});

	it("leaves a file it cannot read alone, and still delivers this process's messages", () => {
		// RECURRENCE GUARDED: PR #6075 review F2. With every write refused, a
		// project lost each replaced turn-end message until a human moved the
		// file aside.
		fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
		fs.writeFileSync(storeFile(), '{"slots":[]}');
		stage("P", "P-BLOCKER");
		record("S-BLOCKER", "S");
		expect(ask("P")).toContain("P-BLOCKER");
		expect(ask("P")).toBeUndefined();
		expect(ask("S")).toContain("S-BLOCKER");
		expect(fs.readFileSync(storeFile(), "utf8")).toBe('{"slots":[]}');
		expect(faults()).toBe(1);
	});
});
