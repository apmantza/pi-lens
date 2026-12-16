/**
 * #6208: the turn-end test-run record, driven through the real `handleTurnEnd`.
 *
 * - A secondary (subagent) session's turn end runs no tests: it shared the
 *   project's one record with the primary, and two sessions could both
 *   allocate generation g+1 (maintainer decision 3, 2026-12-15).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

// The latency writer captures its path through these production imports.
// Own it before import, independently of the per-case project homes.
const logHome = await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const home = mkdtempSync(join(tmpdir(), "pi-lens-6208-log-"));
	vi.stubEnv("PI_LENS_HOME", home);
	return home;
});

import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { beginScope } from "../../clients/session-scope.js";
import { _resetTestRunnerDeliveryForTests } from "../../clients/test-runner-delivery.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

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

beforeEach(async () => {
	env = setupTestEnvironment("pi-lens-6208-");
	resetDegradationLedger();
	_resetTestRunnerDeliveryForTests();
	await flushLatencyLog();
	clearLatencyLog();
});

afterEach(() => {
	env.cleanup();
	resetDegradationLedger();
});

afterAll(async () => {
	await flushLatencyLog();
	vi.unstubAllEnvs();
	removeTempDirSync(logHome);
});

/** A project with one source and its test companion, edited by `sessionId`. */
function editedProject(
	cacheManager: CacheManager,
	sessionId: string,
	secondary: boolean,
): { source: string; testFile: string } {
	fs.mkdirSync(path.join(env.tmpDir, "src"), { recursive: true });
	const source = path.join(env.tmpDir, "src", "widget.ts");
	const testFile = path.join(env.tmpDir, "src", "widget.test.ts");
	fs.writeFileSync(source, "export const widget = 1;\n");
	fs.writeFileSync(testFile, "export {};\n");
	if (secondary)
		cacheManager.ensureSecondaryTurnStatePartition(env.tmpDir, sessionId);
	cacheManager.addModifiedRange(
		source,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		sessionId,
	);
	return { source, testFile };
}

describe("#6208 a secondary session's turn end runs no tests", () => {
	it("spawns nothing, writes no record, and says why in the selection row", async () => {
		// Recurrence: a subagent's turn end selected and ran the edit's tests
		// against the project's one record, beside the primary's batch.
		const runtime = new RuntimeCoordinator();
		const cacheManager = new CacheManager(false);
		const sessionId = "secondary-6208";
		const { source, testFile } = editedProject(cacheManager, sessionId, true);
		let spawned = 0;
		let resolved = 0;
		const testRunnerClient = {
			getTestRunTarget: () => {
				resolved++;
				return {
					testFile,
					runner: "vitest",
					config: undefined,
					strategy: "self",
				};
			},
			runTestFileAsync: async () => {
				spawned++;
				return {
					file: testFile,
					sourceFile: source,
					runner: "vitest",
					passed: 0,
					failed: 1,
				};
			},
			formatResult: () => "[Tests] FAIL widget",
		};

		// `logLatency` short-circuits under `isTestMode()`; the row is read
		// back with the opt-out the other latency-log tests use, into this
		// file's pre-import log home.
		const previousTestMode = process.env.PI_LENS_TEST_MODE;
		process.env.PI_LENS_TEST_MODE = "0";
		try {
			await handleTurnEnd({
				ctxCwd: env.tmpDir,
				getFlag: () => false,
				dbg: () => {},
				runtime,
				cacheManager,
				sessionId,
				sessionScope: beginScope({ role: "secondary" }),
				knipClient: {
					ensureAvailable: async () => false,
					analyze: async () => EMPTY_KNIP_RESULT,
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient,
				resetLSPService: () => {},
				resetFormatService: () => {},
				// biome-ignore lint/suspicious/noExplicitAny: minimal turn_end deps
			} as any);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await flushLatencyLog();
		} finally {
			if (previousTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
			else process.env.PI_LENS_TEST_MODE = previousTestMode;
		}

		expect({ resolved, spawned }).toEqual({ resolved: 0, spawned: 0 });
		expect(
			cacheManager.readCache("test-runner-findings", env.tmpDir),
		).toBeNull();
		const { rows, skipped } = readNdjsonRows<{
			phase?: string;
			metadata?: Record<string, unknown>;
		}>(getLatencyLogPath());
		expect(skipped).toBe(0);
		const selection = rows.filter(
			(row) => row.phase === "turn_end_test_selection",
		);
		expect(selection).toEqual([
			expect.objectContaining({
				metadata: expect.objectContaining({
					sessionId,
					skipped: "secondary-session",
					candidates: 1,
					selected: 0,
				}),
			}),
		]);
	});
});
