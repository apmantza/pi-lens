/**
 * #5987: one project worklist (`turn-state.json`), two live owners.
 *
 * The defect: the envelope had one live owner. A second live session's write
 * was refused (`addModifiedRange` returned on `foreign-live`) and its whole
 * turn end returned early with no record, so a second MCP server answered
 * `Turn-end over 0 file(s) ... result ok` and a pi session beside an MCP
 * holder got no turn-end findings. Now a writer that meets a live foreign
 * envelope keeps its worklist in its own `sessions[<id>]` partition, its turn
 * end reads and clears only that partition, and the envelope owner's clear
 * leaves every partition alone.
 *
 * The foreign owner is a REAL live process that is not this one
 * (`process.ppid`, the worker's parent), and the ended owner a pid above any
 * kernel's pid range, so `isTurnStateOwnerStale` answers through the real
 * `process.kill(pid, 0)` probe with no double. Signal 0 delivers nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setupTestEnvironment } from "./test-utils.js";

/** A live process other than this one. */
const LIVE_FOREIGN_PID = process.ppid;
/** Above every kernel's pid range: `process.kill(pid, 0)` answers ESRCH. */
const DEAD_PID = 2_147_483_000;

const EMPTY_KNIP_RESULT = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

let env: { tmpDir: string; cleanup: () => void };

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-5987-foreign-owner-");
});

afterEach(() => {
	vi.unstubAllEnvs();
	env.cleanup();
});

function source(name: string): string {
	const file = path.join(env.tmpDir, "src", name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "export const x = 1;\n");
	return file;
}

/** The envelope as another process left it: `owner` names that process. */
function holdEnvelope(cache: CacheManager, file: string, pid: number): void {
	cache.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		`mcp-${pid}`,
		"mcp",
	);
	const state = cache.readTurnState(env.tmpDir);
	state.owner!.pid = pid;
	cache.writeTurnState(state, env.tmpDir);
}

function rawTurnState(): {
	files: Record<string, unknown>;
	owner?: { id: string };
	sessions?: Record<string, { files: Record<string, unknown> }>;
} {
	return JSON.parse(
		fs.readFileSync(
			path.join(getProjectDataDir(env.tmpDir), "turn-state.json"),
			"utf8",
		),
	);
}

function mcpTurnEndDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	ownerId: string,
	dbgLines: string[],
) {
	return {
		ctxCwd: env.tmpDir,
		getFlag: () => false,
		dbg: (line: string) => dbgLines.push(line),
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => EMPTY_KNIP_RESULT,
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
		host: "mcp",
		owner: {
			kind: "mcp",
			id: ownerId,
			pid: process.pid,
			lastSeen: new Date().toISOString(),
		},
	} as unknown as Parameters<typeof handleTurnEnd>[0];
}

describe("#5987: a session beside a live foreign worklist owner", () => {
	// RECURRENCE GUARDED: #5987. The second writer's file was dropped.
	it("keeps the second writer's edit in its own partition", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		const mine = cache.addModifiedRange(
			source("mine.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"mcp-b",
			"mcp",
		);
		expect(Object.keys(mine.files)).toEqual(["src/mine.ts"]);
		const raw = rawTurnState();
		expect(Object.keys(raw.files)).toEqual(["src/held.ts"]);
		expect(raw.owner?.id).toBe(`mcp-${LIVE_FOREIGN_PID}`);
		expect(Object.keys(raw.sessions?.["mcp-b"]?.files ?? {})).toEqual([
			"src/mine.ts",
		]);
	});

	// RECURRENCE GUARDED: #5987. The turn end returned before any work, so the
	// MCP tool answered `Turn-end over 0 file(s)` and pi delivered nothing.
	it("runs its own turn end over its partition and leaves the envelope", async () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("mine.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"mcp-b",
			"mcp",
		);
		const runtime = new RuntimeCoordinator();
		runtime.setTelemetryIdentity({ sessionId: "lens-b" });
		const dbgLines: string[] = [];
		// The latency sink is silent in test mode; this case reads its row.
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		clearLatencyLog();
		await flushLatencyLog();

		await handleTurnEnd(mcpTurnEndDeps(runtime, cache, "mcp-b", dbgLines));
		await flushLatencyLog();

		expect(
			dbgLines.some((line) => line.startsWith("turn_end: 1 file(s) modified")),
		).toBe(true);
		const raw = rawTurnState();
		expect(raw.sessions?.["mcp-b"]).toBeUndefined();
		expect(Object.keys(raw.files)).toEqual(["src/held.ts"]);
		expect(raw.owner?.id).toBe(`mcp-${LIVE_FOREIGN_PID}`);
		const { rows, skipped } = readNdjsonRows(getLatencyLogPath());
		expect(skipped).toBe(0);
		const partitionRows = rows.filter(
			(row) => row.phase === "turn_state_own_partition",
		);
		expect(partitionRows).toHaveLength(1);
		expect(partitionRows[0]?.metadata).toMatchObject({
			owner: "mcp:mcp-b",
			envelopeOwner: `mcp:mcp-${LIVE_FOREIGN_PID}`,
			files: 1,
		});
	});

	// RECURRENCE GUARDED: #5987. The envelope owner's clear rebuilt the file
	// without `sessions`, so the other session's pending edit vanished between
	// its write and its own turn end.
	it("keeps another session's partition through the envelope owner's clear", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("mine.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"mcp-b",
			"mcp",
		);

		expect(
			cache.clearTurnState(env.tmpDir, {
				kind: "mcp",
				id: `mcp-${LIVE_FOREIGN_PID}`,
			}),
		).toBe(true);

		const raw = rawTurnState();
		expect(raw.files).toEqual({});
		expect(Object.keys(raw.sessions?.["mcp-b"]?.files ?? {})).toEqual([
			"src/mine.ts",
		]);
	});

	// RECURRENCE GUARDED: #5987. Once the envelope empties, a partition holder
	// must not split its worklist: its next write and its turn end stay on
	// the partition.
	it("keeps one worklist per session after the envelope frees", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("first.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"mcp-b",
			"mcp",
		);
		const state = cache.readTurnState(env.tmpDir);
		state.files = {};
		cache.writeTurnState(state, env.tmpDir);

		cache.addModifiedRange(
			source("second.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"mcp-b",
			"mcp",
		);

		expect(
			cache.selectTurnStateWorklist(env.tmpDir, { kind: "mcp", id: "mcp-b" })
				.partition,
		).toBe("mcp-b");
		expect(
			Object.keys(cache.readTurnState(env.tmpDir, "mcp-b").files).sort(),
		).toEqual(["src/first.ts", "src/second.ts"]);
		expect(rawTurnState().files).toEqual({});
	});

	// RECURRENCE GUARDED: #5987 (ended owner, and the cold hook's dead pid).
	// Claiming an envelope whose owner had exited kept that owner's files, so
	// the claimer's turn end ran another session's edits as its own.
	it("does not adopt an ended owner's files on the next write", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("ended.ts"), DEAD_PID);
		cache.addModifiedRange(
			source("mine.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-session",
			"pi",
		);
		const raw = rawTurnState();
		expect(Object.keys(raw.files)).toEqual(["src/mine.ts"]);
		expect(raw.owner?.id).toBe("pi-session");
	});

	// RECURRENCE GUARDED: #5987 r2 (F1). The TTL counted from the partition's
	// FIRST edit, so a live writer whose turn ran past 30 minutes lost every
	// earlier edit on its next write (t+0 a, t+20 b, t+31 c left only c).
	it("keeps a live writer's partition past 30 minutes of edits", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const t0 = Date.parse("2026-12-09T10:00:00.000Z");
			vi.setSystemTime(t0);
			const cache = new CacheManager(false);
			holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
			for (const [minute, name] of [
				[0, "a.ts"],
				[20, "b.ts"],
				[31, "c.ts"],
			] as const) {
				vi.setSystemTime(t0 + minute * 60_000);
				cache.addModifiedRange(
					source(name),
					{ start: 1, end: 1 },
					false,
					env.tmpDir,
					"mcp-b",
					"mcp",
				);
			}
			expect(
				Object.keys(rawTurnState().sessions?.["mcp-b"]?.files ?? {}).sort(),
			).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
			// A read 29 minutes after the last write (60 after the first) keeps it:
			// the stamp is the last write, not the first (#5994 Greptile thread).
			vi.setSystemTime(t0 + 60 * 60_000);
			expect(
				Object.keys(cache.readTurnState(env.tmpDir, "mcp-b").files).sort(),
			).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
		} finally {
			vi.useRealTimers();
		}
	});

	// RECURRENCE GUARDED: #5994 Greptile PRRT_kwDORt8rec7B93u6. A partition
	// write left the partition's own stamp at its creation, so an owner that
	// ended 5 minutes after its last write (40 minutes after its first) lost
	// the partition its resume would read.
	it("ages an ended owner's partition from its last write", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const t0 = Date.parse("2026-12-09T10:00:00.000Z");
			vi.setSystemTime(t0);
			const cache = new CacheManager(false);
			holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
			for (const [minute, name] of [
				[0, "a.ts"],
				[40, "b.ts"],
			] as const) {
				vi.setSystemTime(t0 + minute * 60_000);
				cache.addModifiedRange(
					source(name),
					{ start: 1, end: 1 },
					false,
					env.tmpDir,
					"mcp-b",
					"mcp",
				);
			}
			// The owner's process ends.
			const raw = rawTurnState() as unknown as {
				sessions: Record<string, { owner: { pid: number } }>;
			};
			raw.sessions["mcp-b"]!.owner.pid = DEAD_PID;
			fs.writeFileSync(
				path.join(getProjectDataDir(env.tmpDir), "turn-state.json"),
				JSON.stringify(raw),
			);
			vi.setSystemTime(t0 + 45 * 60_000);
			cache.readTurnState(env.tmpDir);
			expect(
				Object.keys(rawTurnState().sessions?.["mcp-b"]?.files ?? {}).sort(),
			).toEqual(["src/a.ts", "src/b.ts"]);
		} finally {
			vi.useRealTimers();
		}
	});

	// RECURRENCE GUARDED: #5994 r2 verify V2. The prune judged an owner of
	// this process by its `lastSeen`, which only a write refreshes, so a live
	// pi session beside a foreign holder whose last edit was 31 minutes before
	// its own turn end selected an empty worklist.
	it("keeps a live same-process pi owner's partition through an idle gap", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const t0 = Date.parse("2026-12-09T10:00:00.000Z");
			vi.setSystemTime(t0);
			const cache = new CacheManager(false);
			holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
			cache.addModifiedRange(
				source("a.ts"),
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"pi-s",
				"pi",
			);
			vi.setSystemTime(t0 + 31 * 60_000);
			const selection = cache.selectTurnStateWorklist(env.tmpDir, {
				kind: "pi",
				id: "pi-s",
			});
			expect(selection.partition).toBe("pi-s");
			expect(Object.keys(selection.worklist.files)).toEqual(["src/a.ts"]);
		} finally {
			vi.useRealTimers();
		}
	});

	// RECURRENCE GUARDED: #5994 r2 verify V4. `departed` outlived its owner's
	// next write, so after a same-id resume and an edit, a primary's claim in
	// the process took the live session's files, the new edit included.
	it("drops the departed marker on its owner's next write", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("a.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-s",
			"pi",
		);
		cache.departTurnStatePartition(env.tmpDir, "pi-s");
		cache.addModifiedRange(
			source("b.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-s",
			"pi",
		);

		expect(cache.claimPrimaryTurnState(env.tmpDir, "pi-r")).toBeUndefined();
		const partition = rawTurnState().sessions?.["pi-s"] as
			| { files: Record<string, unknown>; departed?: true }
			| undefined;
		expect(partition?.departed).toBeUndefined();
		expect(Object.keys(partition?.files ?? {}).sort()).toEqual([
			"src/a.ts",
			"src/b.ts",
		]);
	});

	// RECURRENCE GUARDED: #5987 r2 (F1). The prune drops a partition only when
	// its owner has ended AND its last write is past the TTL: a live owner's
	// idle partition is still owed, and an ended owner's recent one waits for
	// a resume under the same id.
	it("prunes only an ended owner's partition past the TTL", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		const old = new Date(Date.now() - 31 * 60_000).toISOString();
		const recent = new Date().toISOString();
		const partition = (
			pid: number,
			at: string,
			kind: "mcp" | "pi" = "mcp",
		) => ({
			files: {
				"src/x.ts": {
					modifiedRanges: [{ start: 1, end: 1 }],
					importsChanged: false,
					lastEdit: at,
				},
			},
			turnCycles: 0,
			maxCycles: 3,
			lastUpdated: at,
			sessionId: "p-" + pid,
			owner: { kind, id: "p-" + pid, pid, lastSeen: at },
		});
		const raw = rawTurnState();
		fs.writeFileSync(
			path.join(getProjectDataDir(env.tmpDir), "turn-state.json"),
			JSON.stringify({
				...raw,
				sessions: {
					"ended-old": partition(DEAD_PID, old),
					"ended-recent": partition(DEAD_PID, recent),
					"live-old": partition(LIVE_FOREIGN_PID, old),
					// #5994 r2 V2: an owner of this process lives with it, whatever
					// its kind and however long since its last write.
					"self-pi-old": partition(process.pid, old, "pi"),
					"self-mcp-old": partition(process.pid, old),
				},
			}),
		);
		cache.readTurnState(env.tmpDir);
		expect(Object.keys(rawTurnState().sessions ?? {}).sort()).toEqual([
			"ended-recent",
			"live-old",
			"self-mcp-old",
			"self-pi-old",
		]);
	});

	// RECURRENCE GUARDED: #5994 Greptile PRRT_kwDORt8rec7B93vF. A primary that
	// wrote beside a live holder kept its files in its own partition; it left
	// with them pending, and its in-process successor's claim checked only the
	// envelope, so its turn end read an empty partition and the files were
	// never replayed.
	it("hands a departed primary's partition to its in-process successor", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("a.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-a",
			"pi",
		);
		cache.departTurnStatePartition(env.tmpDir, "pi-a");

		expect(cache.claimPrimaryTurnState(env.tmpDir, "pi-b")).toEqual({
			from: "pi-a",
			arm: "partition",
			filesKept: 1,
		});
		const selection = cache.selectTurnStateWorklist(env.tmpDir, {
			kind: "pi",
			id: "pi-b",
		});
		expect(selection.partition).toBe("pi-b");
		expect(Object.keys(selection.worklist.files)).toEqual(["src/a.ts"]);
		const raw = rawTurnState();
		expect(Object.keys(raw.files)).toEqual(["src/held.ts"]);
		expect(raw.owner?.id).toBe("mcp-" + LIVE_FOREIGN_PID);
		expect(raw.sessions?.["pi-a"]).toBeUndefined();
	});

	// RECURRENCE GUARDED: #5994 r2. The successor takes only a DEPARTED
	// primary's partition: a live concurrent secondary of the same process
	// keeps its own worklist.
	it("leaves a live same-process secondary's partition to that secondary", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("s.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-s",
			"pi",
		);

		expect(cache.claimPrimaryTurnState(env.tmpDir, "pi-b")).toBeUndefined();
		expect(Object.keys(rawTurnState().sessions?.["pi-s"]?.files ?? {})).toEqual(
			["src/s.ts"],
		);
	});

	// RECURRENCE GUARDED: #5994 r3 T-CB5yt (CodeRabbit). A session resumed
	// in a new process claimed that process's envelope while its partition
	// from the exited process was still on file. Its later writes went to
	// that partition and its turn end read and cleared the envelope, so
	// nothing it edited after the resume was covered.
	it("folds a resumed session's partition into the envelope it claims", () => {
		const cache = new CacheManager(false);
		// Process 1: S writes beside a live holder and leaves, then both exit.
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		cache.addModifiedRange(
			source("old.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-s",
			"pi",
		);
		cache.departTurnStatePartition(env.tmpDir, "pi-s");
		const exited = rawTurnState() as unknown as {
			owner: { pid: number };
			sessions: Record<string, { owner: { pid: number } }>;
		};
		exited.owner.pid = DEAD_PID;
		exited.sessions["pi-s"]!.owner.pid = DEAD_PID;
		fs.writeFileSync(
			path.join(getProjectDataDir(env.tmpDir), "turn-state.json"),
			JSON.stringify(exited),
		);
		// Process 2 (this one): R holds the envelope beside a concurrent
		// secondary C, then the user resumes S.
		cache.addModifiedRange(
			source("r.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-r",
			"pi",
		);
		cache.ensureSecondaryTurnStatePartition(env.tmpDir, "pi-c");
		cache.addModifiedRange(
			source("c.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-c",
			"pi",
		);
		expect(cache.claimPrimaryTurnState(env.tmpDir, "pi-s")).toEqual({
			from: "pi-r",
			arm: "predecessor",
			filesKept: 1,
		});
		cache.addModifiedRange(
			source("new.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"pi-s",
			"pi",
		);

		const owner = { kind: "pi", id: "pi-s" } as const;
		const selection = cache.selectTurnStateWorklist(env.tmpDir, owner);
		expect(Object.keys(selection.worklist.files).sort()).toEqual([
			"src/new.ts",
			"src/old.ts",
			"src/r.ts",
		]);
		cache.clearTurnState(env.tmpDir, owner, selection.partition);
		const raw = rawTurnState();
		expect(raw.files).toEqual({});
		expect(raw.sessions?.["pi-s"]).toBeUndefined();
		// The fold takes only the claimant's partition.
		expect(Object.keys(raw.sessions?.["pi-c"]?.files ?? {})).toEqual([
			"src/c.ts",
		]);
	});

	// RECURRENCE GUARDED: #5994 r3 T-CB5ya (CodeRabbit). The claim spread the
	// successor's own partition over the departed one's files, so a path both
	// held kept only the successor's ranges and import flag, and the turn end
	// skipped the import-graph pass the departed edit needed.
	it("merges a path both partitions hold when the successor adopts it", () => {
		const cache = new CacheManager(false);
		holdEnvelope(cache, source("held.ts"), LIVE_FOREIGN_PID);
		const shared = source("a.ts");
		const plain = source("b.ts");
		for (const [file, imports] of [
			[shared, true],
			[plain, false],
		] as const)
			cache.addModifiedRange(
				file,
				{ start: 20, end: 20 },
				imports,
				env.tmpDir,
				"pi-p",
				"pi",
			);
		cache.departTurnStatePartition(env.tmpDir, "pi-p");
		for (const file of [shared, plain])
			cache.addModifiedRange(
				file,
				{ start: 10, end: 10 },
				false,
				env.tmpDir,
				"pi-n",
				"pi",
			);

		expect(cache.claimPrimaryTurnState(env.tmpDir, "pi-n")).toMatchObject({
			from: "pi-p",
			arm: "partition",
		});
		const files = cache.readTurnState(env.tmpDir, "pi-n").files;
		expect(files["src/a.ts"]).toMatchObject({
			modifiedRanges: [
				{ start: 10, end: 10 },
				{ start: 20, end: 20 },
			],
			importsChanged: true,
		});
		// Neither side changed b.ts's imports, so the merge does not either.
		expect(files["src/b.ts"]?.importsChanged).toBe(false);
	});

	it("selects the worklist owner from the locked envelope, not a stale read", () => {
		// RECURRENCE GUARDED: GhuSI. A read an empty envelope before B published
		// its first edit. A's merge then stamped A as owner and absorbed B's
		// file, so B's turn end selected no worklist at all.
		const cacheA = new CacheManager(false);
		const cacheB = new CacheManager(false);
		const emptyEnvelope = {
			files: {},
			turnCycles: 0,
			maxCycles: 3,
			lastUpdated: new Date().toISOString(),
		};
		(
			cacheA as unknown as {
				readTurnStateEnvelope: () => typeof emptyEnvelope;
			}
		).readTurnStateEnvelope = () => structuredClone(emptyEnvelope);
		cacheB.addModifiedRange(
			source("b.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"session-B",
			"pi",
		);
		const aState = cacheA.addModifiedRange(
			source("a.ts"),
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			"session-A",
			"pi",
		);

		const raw = rawTurnState();
		expect(raw.owner?.id).toBe("session-B");
		expect(Object.keys(raw.files)).toEqual(["src/b.ts"]);
		expect(Object.keys(raw.sessions?.["session-A"]?.files ?? {})).toEqual([
			"src/a.ts",
		]);
		expect(Object.keys(aState.files)).toEqual(["src/a.ts"]);
		const selectionB = cacheB.selectTurnStateWorklist(env.tmpDir, {
			kind: "pi",
			id: "session-B",
		});
		expect(selectionB.partition).toBeUndefined();
		expect(Object.keys(selectionB.worklist.files)).toEqual(["src/b.ts"]);
	});
});
