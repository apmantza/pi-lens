/**
 * The owner of a turn end's test runs (`clients/turn-end/test-runs.ts`, #6165).
 *
 * The turn-end suites (`runtime-turn-test-*`, `runtime-turn-session`) cover the
 * common paths through `handleTurnEnd`. These cases hold the branches that no
 * case there reached: each guard here was neutered in the built module with
 * those suites green. Only the runner client, a process boundary, is faked.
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
	const home = mkdtempSync(join(tmpdir(), "pi-lens-test-runs-log-"));
	vi.stubEnv("PI_LENS_HOME", home);
	return home;
});

import { RUNNERS } from "../../clients/test-runner-client.js";
import { CacheManager } from "../../clients/cache-manager.js";
import type { CascadeResult } from "../../clients/cascade-types.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { projectCodeAdmission } from "../../clients/project-code-admission.js";
import type { TestRunnerFindingsCache } from "../../clients/project-diagnostics/runner-adapters/runner-findings.js";
import {
	getProjectTrustState,
	resetProjectTrust,
	setHostProjectTrustLoader,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setAmbientAbortSignal } from "../../clients/safe-spawn.js";
import { beginScope } from "../../clients/session-scope.js";
import type { TestResult } from "../../clients/test-runner-client.js";
import {
	startTurnEndTests,
	TEST_RUNNER_MAX_TARGETS,
	type TestRunTurn,
} from "../../clients/turn-end/test-runs.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let cwd: string;

beforeEach(async () => {
	env = setupTestEnvironment("pi-lens-test-runs-");
	cwd = env.tmpDir;
	resetDegradationLedger();
	await flushLatencyLog();
	clearLatencyLog();
	// `logLatency` writes nothing in test mode; these cases read its rows back.
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
});

afterEach(async () => {
	setAmbientAbortSignal(undefined);
	setHostProjectTrustLoader(undefined);
	resetProjectTrust();
	await flushLatencyLog();
	vi.stubEnv("PI_LENS_TEST_MODE", "1");
	env.cleanup();
	resetDegradationLedger();
});

afterAll(async () => {
	await flushLatencyLog();
	vi.unstubAllEnvs();
	removeTempDirSync(logHome);
});

const testOf = (source: string): string => source.replace(/\.ts$/, ".test.ts");

/** A source file and its test companion. */
function sourceWithTest(name: string, dir = cwd): string {
	const source = path.join(dir, name + ".ts");
	fs.writeFileSync(source, "export {};\n");
	fs.writeFileSync(testOf(source), "export {};\n");
	return source;
}

const passes = { passed: 1, failed: 0 };
const fails = { passed: 0, failed: 1 };

type Run = (
	testFile: string,
	signal: AbortSignal,
) => Promise<Partial<TestResult>>;

/** The turn's dependencies, with one promise for the batch's last log line. */
function primaryTurn(run: Run = async () => passes, flags: string[] = []) {
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = cwd;
	const cacheManager = new CacheManager(false);
	const lines: string[] = [];
	const ran: string[] = [];
	let stored: () => void = () => {};
	const batchStored = new Promise<void>((resolve) => {
		stored = resolve;
	});
	const testRunnerClient = {
		getTestRunTarget: (file: string) => ({
			testFile: testOf(file),
			runner: "vitest",
			config: RUNNERS.vitest,
			strategy: "self",
		}),
		runTestFileAsync: async (
			testFile: string,
			_root: string,
			{ signal }: { signal: AbortSignal },
		) => {
			ran.push(path.basename(testFile));
			return {
				file: testFile,
				runner: "vitest",
				...(await run(testFile, signal)),
			};
		},
		formatResult: (result: TestResult) =>
			`[Tests] ${path.basename(result.file)} ${result.error ?? "failed"}`,
	};
	const turn: TestRunTurn = {
		runtime,
		cacheManager,
		testRunnerClient:
			testRunnerClient as unknown as TestRunTurn["testRunnerClient"],
		getFlag: (name) => flags.includes(name),
		dbg: (line) => {
			lines.push(line);
			if (
				/all tests passed|no completed test result|test failure\(s\) cached|partial test batch/.test(
					line,
				)
			)
				stored();
		},
	};
	return {
		turn,
		ran,
		lines,
		batchStored,
		end: (files: string[], cascadeResults: CascadeResult[] = []) =>
			startTurnEndTests(turn, {
				cwd,
				files,
				cascadeResults,
				admission: projectCodeAdmission(cwd),
			}),
		record: () =>
			cacheManager.readCache<TestRunnerFindingsCache>(
				"test-runner-findings",
				cwd,
			)?.data,
		gate: () =>
			cacheManager.readCache<{
				hasBlockers?: boolean;
				testFailureFiles?: string[];
			}>("turn-end-findings", cwd)?.data,
		owe: (testFile: string, times = 1, runner = "vitest") =>
			cacheManager.writeCache(
				"test-runner-findings",
				{
					content: "",
					deferredTargets: Array.from({ length: times }, () => ({
						testFile,
						runner,
						attempts: 1,
						sessionId: runtime.telemetrySessionId,
					})),
				},
				cwd,
			),
	};
}

const neighborOf = (...filePaths: string[]): CascadeResult[] => [
	{
		neighbors: filePaths.map((filePath) => ({ filePath, diagnostics: [] })),
	} as unknown as CascadeResult,
];

async function selectionRows(): Promise<Record<string, unknown>[]> {
	await flushLatencyLog();
	return readNdjsonRows<{
		phase?: string;
		metadata?: Record<string, unknown>;
	}>(getLatencyLogPath())
		.rows.filter((row) => row.phase === "turn_end_test_selection")
		.map((row) => row.metadata ?? {});
}

const degraded = (kind: string): string[] =>
	getDegradationSummary()
		.filter((group) => group.kind === kind)
		.flatMap((group) => group.latestReasons.map((entry) => entry.reason ?? ""));

describe("which turn ends start tests", () => {
	it("starts none under --no-tests", async () => {
		const turn = primaryTurn(undefined, ["no-tests"]);
		await turn.end([sourceWithTest("a")]);
		expect(turn.ran).toEqual([]);
		expect(turn.record()).toBeUndefined();
	});

	it("starts none for a turn that edited no file, cascade neighbors or not", async () => {
		const turn = primaryTurn();
		await turn.end([], neighborOf(sourceWithTest("neighbor")));
		expect(turn.ran).toEqual([]);
		expect(turn.record()).toBeUndefined();
	});

	it("says once per turn that a secondary session runs none", async () => {
		const { turn, end } = primaryTurn();
		turn.sessionScope = beginScope({ role: "secondary" });
		const source = sourceWithTest("a");
		await end([source]);
		await end([source]);
		expect(await selectionRows()).toEqual([
			expect.objectContaining({ skipped: "secondary-session" }),
		]);
	});
});

describe("selection judges each file and each target once", () => {
	it("an edited file that is also a cascade neighbor is one candidate", async () => {
		const turn = primaryTurn();
		const source = sourceWithTest("a");
		await turn.end([source], neighborOf(source));
		await turn.batchStored;
		expect(await selectionRows()).toEqual([
			expect.objectContaining({ candidates: 1, selected: 1 }),
		]);
	});

	it("a target owed twice, and edited again, runs once and is settled", async () => {
		const turn = primaryTurn();
		const source = sourceWithTest("a");
		turn.owe(testOf(source), 2);
		await turn.end([source]);
		await turn.batchStored;
		expect(turn.ran).toEqual(["a.test.ts"]);
		expect(turn.record()?.deferredTargets ?? []).toEqual([]);
	});

	it("two edits that resolve to one test file run it once", async () => {
		const turn = primaryTurn();
		const source = sourceWithTest("a");
		const other = sourceWithTest("b");
		turn.turn.testRunnerClient.getTestRunTarget = () =>
			({
				testFile: testOf(source),
				runner: "vitest",
				config: RUNNERS.vitest,
				strategy: "related",
			}) as unknown as ReturnType<
				TestRunTurn["testRunnerClient"]["getTestRunTarget"]
			>;
		await turn.end([source, other]);
		await turn.batchStored;
		expect(turn.ran).toEqual(["a.test.ts"]);
	});

	it.each([
		["whose file is gone", "gone.test.ts", "vitest"],
		["of an unknown runner", "a.test.ts", "no-such-runner"],
	])("an owed target %s leaves the record", async (_why, name, runner) => {
		const turn = primaryTurn();
		sourceWithTest("a");
		const edited = sourceWithTest("edited");
		turn.owe(path.join(cwd, name), 1, runner);
		await turn.end([edited]);
		await turn.batchStored;
		expect(turn.ran).toEqual(["edited.test.ts"]);
		expect(turn.record()?.deferredTargets ?? []).toEqual([]);
	});

	it("a refused target that is both owed and edited counts once", async () => {
		setProjectTrustState("untrusted");
		const turn = primaryTurn();
		const source = sourceWithTest("a");
		turn.owe(testOf(source));
		await turn.end([source]);
		expect(turn.ran).toEqual([]);
		expect(await selectionRows()).toEqual([
			expect.objectContaining({ selected: 0, untrusted: 1 }),
		]);
	});

	it("names the edits it had no place for", async () => {
		const turn = primaryTurn();
		await turn.end(
			Array.from({ length: TEST_RUNNER_MAX_TARGETS + 2 }, (_, i) =>
				sourceWithTest("f" + i),
			),
		);
		await turn.batchStored;
		expect(turn.ran).toHaveLength(TEST_RUNNER_MAX_TARGETS);
		expect(degraded("test-runner-batch-capped")).toEqual([
			expect.stringContaining("skipped 2"),
		]);
	});
});

describe("each run keeps the trust of its own project", () => {
	it("a nested project pi refused runs as an untrusted one", async () => {
		const nested = path.join(cwd, "nested");
		fs.mkdirSync(path.join(nested, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(nested, "package.json"), "{}\n");
		const agent = path.join(cwd, "agent");
		fs.mkdirSync(agent);
		fs.writeFileSync(
			path.join(agent, "trust.json"),
			JSON.stringify({ [nested]: false }),
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		// The fixture answers for its own folders only, not for the machine's.
		setHostProjectTrustLoader(async () => ({
			...((await import("@earendil-works/pi-coding-agent")) as object),
			hasTrustRequiringProjectResources: (root: string) =>
				fs.existsSync(path.join(root, ".pi")),
		}));
		const seen: string[] = [];
		const turn = primaryTurn(async () => {
			seen.push(getProjectTrustState());
			return passes;
		});
		await turn.end([sourceWithTest("a", nested)]);
		await turn.batchStored;
		expect(seen).toEqual(["untrusted"]);
	});
});

describe("what a finished batch stores", () => {
	it("a missing test file is no finding, and proves no pass", async () => {
		const turn = primaryTurn(async () => ({
			passed: 0,
			failed: 0,
			error: "Test file not found",
		}));
		await turn.end([sourceWithTest("a")]);
		await turn.batchStored;
		expect(turn.record()?.content ?? "").toBe("");
		expect(degraded("test-run-no-completed-result")).toHaveLength(1);
	});

	// Recurrence (#6165): the first cut of this module read the flag for every
	// batch, so a reload in the middle of one lost the record below.
	it("a run without a result is recorded, though the flags are gone by then", async () => {
		const turn = primaryTurn(async () => {
			turn.turn.getFlag = () => {
				throw new Error("the extension context is stale");
			};
			return { passed: 0, failed: 0, error: "Test file not found" };
		});
		await turn.end([sourceWithTest("a")]);
		await turn.batchStored;
		expect(degraded("test-run-no-completed-result")).toHaveLength(1);
	});

	it("a rejected run is reported, never dropped", async () => {
		const turn = primaryTurn(async () => {
			throw new Error("spawn broke");
		});
		await turn.end([sourceWithTest("a")]);
		await turn.batchStored;
		expect(turn.record()?.content).toContain(
			"Test runner rejected 1 promise(s)",
		);
	});

	/** `a` settles as given; `b` is in flight when the turn is aborted. */
	const cutAfter = async (first: Partial<TestResult>) => {
		const abort = new AbortController();
		setAmbientAbortSignal(abort.signal);
		const turn = primaryTurn(async (testFile, signal) => {
			if (testFile.endsWith("a.test.ts")) {
				// A macrotask, so `a` is settled before the batch closes.
				setImmediate(() => abort.abort());
				return first;
			}
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return { passed: 0, failed: 0, error: "killed" };
		});
		await turn.end([sourceWithTest("a"), sourceWithTest("b")]);
		await turn.batchStored;
		return turn;
	};

	it("a cut batch is advisory, counted, and names what it owes", async () => {
		const { record } = await cutAfter(passes);
		expect(record()).toMatchObject({
			runnerErrorOnly: true,
			content: expect.stringMatching(
				/1 test target\(s\) did not finish.*b\.test\.ts/,
			),
		});
		expect(degraded("test-runner-batch-capped")).toEqual([
			expect.stringContaining("stopped early (abort); 1 target(s)"),
		]);
	});

	it("a cut batch with a failure shows both", async () => {
		const { record } = await cutAfter(fails);
		expect(record()?.content).toContain("[Tests] a.test.ts failed");
		expect(record()?.content).toMatch(/did not finish.*b\.test\.ts/);
	});
});

describe("the commit gate moves only for the live session, under --lens-guard", () => {
	const mixed: Run = async (testFile) =>
		testFile.endsWith("a.test.ts") ? fails : passes;
	const endMixed = async (
		flags: string[],
		change: (turn: TestRunTurn) => void = () => {},
	) => {
		const turn = primaryTurn(mixed, flags);
		change(turn.turn);
		await turn.end([sourceWithTest("a"), sourceWithTest("b")]);
		await turn.batchStored;
		return turn;
	};

	it("blocks on the failing file alone, though the delivery callback throws", async () => {
		const { gate, lines } = await endMixed(["lens-guard"], (turn) => {
			turn.onTestRunnerComplete = () => {
				throw new Error("staging broke");
			};
		});
		expect(gate()?.hasBlockers).toBe(true);
		expect(gate()?.testFailureFiles?.map((f) => path.basename(f))).toEqual([
			"a.test.ts",
		]);
		expect(lines.join("\n")).toContain("test delivery staging failed");
	});

	it("does not move without the flag", async () => {
		expect((await endMixed([])).gate()).toBeUndefined();
	});

	it("does not move for another session's batch", async () => {
		const { gate } = await endMixed(["lens-guard"], (turn) => {
			turn.sessionId = "another-session";
		});
		expect(gate()).toBeUndefined();
	});
});

// Recurrence (#6797): one `dotnet test` per edited test file, side by side,
// built one project twice and ran its tests twice.
describe("targets that would start the same command share one run", () => {
	const dotnetTurn = (run: Run, flags = ["lens-guard"]) => {
		const turn = primaryTurn(run, flags);
		turn.turn.testRunnerClient.getTestRunTarget = (file: string) =>
			({
				testFile: file,
				runner: "dotnet",
				config: RUNNERS.dotnet,
				strategy: "self",
			}) as ReturnType<TestRunTurn["testRunnerClient"]["getTestRunTarget"]>;
		return turn;
	};
	const project = (name: string, ...tests: string[]): string[] => {
		const dir = path.join(cwd, name);
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, name + ".csproj"), "<Project />\n");
		return tests.map((test) => {
			const file = path.join(dir, test + ".cs");
			fs.writeFileSync(file, "\n");
			return file;
		});
	};
	const names = (files: string[] = []) =>
		files.map((file) => path.basename(file)).sort();

	it("gives one failing answer to every file it covers", async () => {
		const turn = dotnetTurn(async () => fails);
		await turn.end(project("one", "ATests", "BTests"));
		await turn.batchStored;
		expect(turn.ran).toHaveLength(1);
		expect(names(turn.record()?.verdicts?.map((v) => v.sourceFile))).toEqual([
			"ATests.cs",
			"BTests.cs",
		]);
		expect(names(turn.record()?.verdicts?.map((v) => v.file))).toEqual([
			"ATests.cs",
			"BTests.cs",
		]);
		expect(turn.record()?.content.split("[Tests]")).toHaveLength(2);
		expect(names(turn.gate()?.testFailureFiles)).toEqual([
			"ATests.cs",
			"BTests.cs",
		]);
	});

	it("lifts the block of every file it covers when it passes", async () => {
		let outcome = fails;
		const turn = dotnetTurn(async () => outcome);
		const files = project("one", "ATests", "BTests");
		await turn.end(files);
		await turn.batchStored;
		outcome = passes;
		const { dbg } = turn.turn;
		const again = new Promise<void>((resolve) => {
			turn.turn.dbg = (line) => {
				dbg(line);
				if (line.includes("all tests passed")) resolve();
			};
		});
		await turn.end(files);
		await again;
		expect(turn.gate()?.hasBlockers).toBeFalsy();
		expect(turn.ran).toHaveLength(2);
	});

	it("defers every file it covers when the batch is cut", async () => {
		const abort = new AbortController();
		setAmbientAbortSignal(abort.signal);
		const turn = dotnetTurn(async (_file, signal) => {
			setImmediate(() => abort.abort());
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return { passed: 0, failed: 0, error: "killed" };
		});
		await turn.end(project("one", "ATests", "BTests"));
		await turn.batchStored;
		const owed = turn.record()?.deferredTargets ?? [];
		expect(names(owed.map((target) => target.testFile))).toEqual([
			"ATests.cs",
			"BTests.cs",
		]);
		expect(owed.map((target) => target.attempts)).toEqual([1, 1]);
		expect(turn.record()?.content).toContain("2 test target(s)");
	});

	// CodeRabbit on #6827: the group's first file named the run, so deleting it
	// while the group waited for a slot dropped the run of the files beside it.
	it("runs from a file that is still there", async () => {
		const [gone, kept] = project("last", "ATests", "BTests");
		const turn = dotnetTurn(async () => {
			fs.rmSync(gone, { force: true });
			return fails;
		});
		const busy = ["a", "b", "c", "d"].flatMap((name) => project(name, "T"));
		await turn.end([...busy, gone, kept]);
		await turn.batchStored;
		expect(turn.ran).toHaveLength(5);
		expect(turn.ran).toContain("BTests.cs");
		const held = names(turn.gate()?.testFailureFiles);
		expect(held).toContain("BTests.cs");
		expect(held).not.toContain("ATests.cs");
	});

	it("starts one run for each project folder", async () => {
		const turn = dotnetTurn(async () => passes);
		await turn.end([...project("one", "ATests"), ...project("two", "ATests")]);
		await turn.batchStored;
		expect(turn.ran).toHaveLength(2);
	});
});
