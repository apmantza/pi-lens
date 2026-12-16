/**
 * #6208: the turn-end test-run record, driven through the real `handleTurnEnd`.
 *
 * - A secondary (subagent) session's turn end runs no tests: it shared the
 *   project's one record with the primary, and two sessions could both
 *   allocate generation g+1 (maintainer decision 3, 2026-12-15).
 * - A clean batch publishes over the LIVE record, not the one its turn end
 *   read before launching: a result the context hook delivered and retired
 *   while the batch ran stays retired (the H1 reproduction of the
 *   RUNTIME_TURN_AUDIT), and content nobody delivered is still kept (#5257).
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
import {
	consumeTestFindings,
	peekTestFindings,
} from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { beginScope } from "../../clients/session-scope.js";
import {
	_resetTestRunnerDeliveryForTests,
	consumeStagedTestRunnerFindings,
	deliverStagedTestRunnerFindings,
	stageTestRunnerDelivery,
} from "../../clients/test-runner-delivery.js";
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

type SecondOutcome = "no completed result" | "completed pass";

/**
 * Two turn ends of one primary session, wired as `index.ts` wires them: the
 * batch stages its delivery through `stageTestRunnerDelivery`, the quiet
 * window marks it eligible, and the context hook consumes it. Generation 1
 * publishes a failure; generation 2's batch waits on `release`.
 */
async function twoGenerations(second: SecondOutcome) {
	const runtime = new RuntimeCoordinator();
	const cacheManager = new CacheManager(false);
	const cwd = env.tmpDir;
	const sessionId = runtime.telemetrySessionId;
	const { source, testFile } = editedProject(cacheManager, sessionId, false);
	let idle = false;
	const ownerId = "owner-6208";
	const owner = {
		ownerId,
		cacheManager,
		runtime,
		getCtx: () => ({ cwd, isIdle: () => idle }),
	};
	let release: (() => void) | undefined;
	let runs = 0;
	let settled = 0;
	const testRunnerClient = {
		getTestRunTarget: () => ({
			testFile,
			runner: "vitest",
			config: undefined,
			strategy: "self",
		}),
		runTestFileAsync: async () => {
			runs += 1;
			if (runs > 1)
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			settled += 1;
			return runs === 1
				? {
						file: testFile,
						sourceFile: source,
						runner: "vitest",
						passed: 0,
						failed: 1,
					}
				: {
						file: testFile,
						sourceFile: source,
						runner: "vitest",
						passed: second === "completed pass" ? 1 : 0,
						failed: 0,
					};
		},
		formatResult: () => "[Tests] FAIL generation-1 widget",
	};
	const turnEnd = async (): Promise<void> => {
		cacheManager.addModifiedRange(
			source,
			{ start: 1, end: 1 },
			false,
			cwd,
			sessionId,
		);
		await handleTurnEnd({
			ctxCwd: cwd,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => EMPTY_KNIP_RESULT,
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient,
			resetLSPService: () => {},
			resetFormatService: () => {},
			onTestRunnerComplete: (
				delivery: Omit<Parameters<typeof stageTestRunnerDelivery>[0], "owner">,
			) => stageTestRunnerDelivery({ ...delivery, owner }),
			// biome-ignore lint/suspicious/noExplicitAny: minimal turn_end deps
		} as any);
	};
	const record = () =>
		cacheManager.readCache<{ content: string; verdicts?: unknown[] }>(
			"test-runner-findings",
			cwd,
		)?.data;
	/** Wait on the batch's own completion count, under a real-clock deadline. */
	const waitSettled = async (count: number): Promise<void> => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && settled < count)
			await new Promise((resolve) => setTimeout(resolve, 10));
		// The publish runs in the batch's `.then`, after the run settles.
		await new Promise((resolve) => setTimeout(resolve, 50));
	};
	const waitLaunched = async (): Promise<void> => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && release === undefined)
			await new Promise((resolve) => setTimeout(resolve, 10));
	};

	await turnEnd();
	await waitSettled(1);
	await turnEnd();
	await waitLaunched();
	return {
		runtime,
		cacheManager,
		cwd,
		record,
		/** agent_settled: the quiet-window task marks generation 1 eligible. */
		settle: () => {
			idle = true;
			deliverStagedTestRunnerFindings({ cwd, sessionId, ownerId });
		},
		/** The next prompt's context hook. */
		consume: () =>
			consumeStagedTestRunnerFindings({
				cwd,
				sessionId,
				ownerId,
				cacheManager,
				runtime,
			}),
		publishSecond: async () => {
			release?.();
			await waitSettled(2);
		},
	};
}

describe("#6208 a clean publish settles against the live record", () => {
	for (const second of ["no completed result", "completed pass"] as const) {
		it(`a result retired while the batch ran stays retired (${second})`, async () => {
			// Recurrence: the clean publish spread the record its turn end read
			// before the batch, so the retired content and verdicts came back,
			// framed as current under the newer generation's provenance.
			const turn = await twoGenerations(second);
			turn.settle();
			const delivered = turn.consume();
			expect(delivered?.messages[0]?.content).toContain(
				"FAIL generation-1 widget",
			);
			expect(turn.record()?.content).toBe("");

			await turn.publishSecond();

			expect(turn.record()).toMatchObject({ content: "" });
			expect(turn.record()?.verdicts).toBeUndefined();
			expect(
				peekTestFindings(turn.cacheManager, turn.cwd, turn.runtime),
			).toBeUndefined();
		});
	}

	it("the MCP Stop-hook order: a result consumed right after the launch is not delivered twice", async () => {
		// `clients/mcp/session.ts` runs `handleTurnEnd` (which launches the next
		// batch) and then consumes the previous result in the same call, so the
		// retire lands inside the batch on every Stop hook that has one.
		const turn = await twoGenerations("no completed result");
		const first = consumeTestFindings(
			turn.cacheManager,
			turn.cwd,
			turn.runtime,
		);
		expect(first?.messages[0]?.content).toContain("FAIL generation-1 widget");

		await turn.publishSecond();

		expect(
			consumeTestFindings(turn.cacheManager, turn.cwd, turn.runtime),
		).toBeUndefined();
	});

	it("a no-completed-result publish keeps content nobody delivered (#5257)", async () => {
		// The other direction of the same filter (shape 54): a batch that proved
		// nothing passed must not erase a finding the agent has not seen.
		const turn = await twoGenerations("no completed result");
		await turn.publishSecond();
		expect(turn.record()?.content).toContain("FAIL generation-1 widget");
	});
});
