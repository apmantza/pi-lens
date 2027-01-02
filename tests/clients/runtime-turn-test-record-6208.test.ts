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
import "../support/trusted-project.js";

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

import { RUNNERS } from "../../clients/test-runner-client.js";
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
	deliverStagedTestRunnerFindings,
	stageTestRunnerDelivery,
} from "../../clients/test-runner-delivery.js";
import { takeStagedTestFindings } from "../support/staged-test-findings.js";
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
					config: RUNNERS.vitest,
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
	let markLaunched: () => void = () => {};
	const launched = new Promise<void>((resolve) => {
		markLaunched = resolve;
	});
	let runs = 0;
	let completions = 0;
	const completionWaiters = new Map<number, () => void>();
	const testRunnerClient = {
		getTestRunTarget: () => ({
			testFile,
			runner: "vitest",
			config: RUNNERS.vitest,
			strategy: "self",
		}),
		runTestFileAsync: async () => {
			runs += 1;
			if (runs > 1)
				await new Promise<void>((resolve) => {
					release = resolve;
					markLaunched();
				});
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
		// #6797: a zero-test result is rendered too, never as the failure.
		formatResult: (result: { failed: number }) =>
			result.failed > 0
				? "[Tests] FAIL generation-1 widget"
				: "[Tests] no test ran",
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
			) => {
				// Every publish path reports here after its record write.
				stageTestRunnerDelivery({ ...delivery, owner });
				completions += 1;
				completionWaiters.get(completions)?.();
			},
			// biome-ignore lint/suspicious/noExplicitAny: minimal turn_end deps
		} as any);
	};
	const record = () =>
		cacheManager.readCache<{ content: string; verdicts?: unknown[] }>(
			"test-runner-findings",
			cwd,
		)?.data;
	/** Resolves once `count` batches have published and reported back. */
	const waitSettled = (count: number): Promise<void> =>
		completions >= count
			? Promise.resolve()
			: new Promise<void>((resolve) => {
					completionWaiters.set(count, resolve);
				});

	await turnEnd();
	await waitSettled(1);
	await turnEnd();
	await launched;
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
			takeStagedTestFindings({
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

			// A zero-test batch leaves only its own note (#6797).
			const note = second === "completed pass" ? "" : "[Tests] no test ran";
			expect(turn.record()?.content).toBe(note);
			expect(
				peekTestFindings(turn.cacheManager, turn.cwd, turn.runtime) ?? "",
			).not.toContain("generation-1");
		});
	}

	it("the pilens_turn_end order: a result consumed right after the launch is not delivered twice", async () => {
		// `clients/mcp/session.ts` runs `handleTurnEnd` (which launches the next
		// batch) and then consumes the previous result in the same call, so the
		// retire lands inside the batch. That is the `pilens_turn_end` tool; the
		// Stop hook delivers once on master and does not reach this order.
		const turn = await twoGenerations("no completed result");
		const first = consumeTestFindings(
			turn.cacheManager,
			turn.cwd,
			turn.runtime,
		);
		expect(first?.messages[0]?.content).toContain("FAIL generation-1 widget");

		await turn.publishSecond();

		const next = consumeTestFindings(turn.cacheManager, turn.cwd, turn.runtime)
			?.messages[0]?.content;
		expect(next).toContain("no test ran");
		expect(next).not.toContain("generation-1");
	});

	it("a no-completed-result publish keeps content nobody delivered (#5257)", async () => {
		// The other direction of the same filter (shape 54): a batch that proved
		// nothing passed must not erase a finding the agent has not seen.
		const turn = await twoGenerations("no completed result");
		await turn.publishSecond();
		expect(turn.record()?.content).toContain("FAIL generation-1 widget");
	});

	it("a completed pass clears a finding nobody delivered (#5257)", async () => {
		// Recurrence: the publish-clean write set `content` to `undefined` on a
		// completed pass, so a green batch kept a failure nobody had seen. The 12
		// turn-end files (414 tests) stayed green: the completed-pass case above
		// consumes the finding before the publish, so the retire empties it, not
		// the clear.
		const turn = await twoGenerations("completed pass");
		await turn.publishSecond();
		expect(turn.record()?.content).toBe("");
		expect(
			peekTestFindings(turn.cacheManager, turn.cwd, turn.runtime),
		).toBeUndefined();
	});
});
