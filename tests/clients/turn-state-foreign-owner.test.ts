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
			cache.ownTurnStatePartition(env.tmpDir, { kind: "mcp", id: "mcp-b" }),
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
});
