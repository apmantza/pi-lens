/**
 * #6520 slice 1: a linter run that outlives its waiter keeps its answer, and a
 * linter whose own child times out gets one background retry.
 *
 * Recurrence (probes on 15011db275): `runRunner` threw away the finding of a
 * run that outlived the dispatcher's budget, and one child timeout made every
 * later dispatch skip that linter, so the file stayed unchecked for the rest
 * of the session.
 *
 * The REAL dispatcher, runner store, cooldown owner, `safeSpawnAsync` and
 * `handleTurnEnd` run; only `node:child_process` is faked (`fake-child.ts`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerResult } from "../../../clients/dispatch/types.js";
import { makeFakeChild } from "../../support/fake-child.js";

const spawnMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: (...args: unknown[]) => spawnMock(...args),
	// The Windows seam reads the console code page with a real spawnSync; the
	// file fakes every child it starts and must not start that one.
	spawnSync: () => ({ stdout: "", stderr: "", status: 0, error: undefined }),
}));

const { CacheManager } = await import("../../../clients/cache-manager.js");
const { noteCascadeWrite } = await import("../../../clients/cascade-format.js");
const { getDegradationSummary, resetDegradationLedger } =
	await import("../../../clients/degradation-ledger.js");
const { handleSessionStart } =
	await import("../../../clients/runtime-session.js");
const { setAmbientAbortSignal } =
	await import("../../../clients/safe-spawn.js");
const { withResidentBootstrap } =
	await import("../../support/bootstrap-access.js");
const { installLspServiceDouble } =
	await import("../../support/lsp-service-seam.js");
const { pinFixtureHome } = await import("../test-utils.js");
const { flightTail, resetObservedRunnerLatency, runnerFlightKey } =
	await import("../../../clients/dispatch/collect-later-tier.js");
const {
	clearCoverageNoticeState,
	createDispatchContext,
	deltaBaselineFactKey,
	dispatchForFile,
	RunnerRegistry,
} = await import("../../../clients/dispatch/dispatcher.js");
const { FactStore } = await import("../../../clients/dispatch/fact-store.js");
const {
	deferRunnerFindings,
	pendingRunnerFindingsSize,
	resetPendingRunnerFindings,
} = await import("../../../clients/dispatch/pending-runner-findings.js");
const { evaluateGitGuard } = await import("../../../clients/git-guard.js");
const { consumeTurnEndFindings } =
	await import("../../../clients/runtime-context.js");
const { RuntimeCoordinator } =
	await import("../../../clients/runtime-coordinator.js");
const { handleTurnEnd } = await import("../../../clients/runtime-turn.js");
const { readTranscript, toldRow, withToldTexts } =
	await import("../../../clients/transcript-delivery.js");
const { safeSpawnAsync } = await import("../../../clients/safe-spawn.js");
const { resetProjectTrust, setProjectTrustState } =
	await import("../../../clients/project-trust.js");
const {
	isInSpawnTimeoutCooldown,
	noteSpawnTimeout,
	reserveSpawnTimeoutRetry,
	resetSpawnTimeoutCooldowns,
	retargetSpawnTimeoutRetry,
	settleSpawnTimeoutRetry,
} = await import("../../../clients/spawn-timeout-cooldown.js");
const { asRunner } = await import("../../support/runner-double.js");
const { setupTestEnvironment } = await import("../test-utils.js");

const { hashContentBytes } = await import("../../../clients/content-stamp.js");
const { markDisposition } =
	await import("../../../clients/diagnostic-dispositions.js");
const { RUNTIME_CONFIG } = await import("../../../clients/runtime-config.js");

const SESSION = "s-6520";
const PENDING =
	"Timed out; one background retry is pending. This file is not checked.";
const EXHAUSTED =
	"Timed out again; skipping this runner for this session. This file is not checked.";
const RUNNER = "slow-lint";

let envs: Array<ReturnType<typeof setupTestEnvironment>>;
let runtime: InstanceType<typeof RuntimeCoordinator>;
let cacheManager: InstanceType<typeof CacheManager>;
let writeIndex: number;
/** What each spawned child does; the default hangs until it is killed. */
let children: Array<"hang" | "ok">;
/** Settles when the first runner child is spawned. */
let lintSpawned: Promise<void>;

beforeEach(() => {
	resetSpawnTimeoutCooldowns();
	resetDegradationLedger();
	resetObservedRunnerLatency();
	resetPendingRunnerFindings();
	clearCoverageNoticeState();
	envs = [];
	writeIndex = 0;
	children = [];
	runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	runtime.beginTurn();
	cacheManager = new CacheManager(false);
	let noteLint!: () => void;
	lintSpawned = new Promise<void>((resolve) => (noteLint = resolve));
	spawnMock.mockReset();
	spawnMock.mockImplementation((_command: unknown, args: unknown) => {
		const child = makeFakeChild();
		// Only the runner's own child follows the plan; a probe answers at once.
		const lint = Array.isArray(args) && args.includes("lint");
		const plan = lint ? (children.shift() ?? "hang") : "ok";
		if (lint) noteLint();
		const exit = (code: number | null, signal: string | null) => {
			child.emit("exit", code, signal);
			child.emit("close", code, signal);
		};
		child.kill = vi.fn(() => {
			setImmediate(() => exit(null, "SIGTERM"));
			return true;
		});
		if (plan === "ok") setImmediate(() => exit(0, null));
		return child;
	});
});

afterEach(() => {
	setAmbientAbortSignal(undefined);
	resetSpawnTimeoutCooldowns();
	resetObservedRunnerLatency();
	resetPendingRunnerFindings();
	for (const env of envs) env.cleanup();
});

function project(): string {
	const env = setupTestEnvironment("pi-lens-late-linter-6520-");
	envs.push(env);
	return env.tmpDir;
}

/** Move the file's mtime `offsetMs` from now. */
function stamp(file: string, offsetMs: number): void {
	const at = new Date(Date.now() + offsetMs);
	fs.utimesSync(file, at, at);
}

function write(dir: string, name = "a.ts"): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, "export const v = 1;\n");
	// Older than any run that starts after this write.
	stamp(file, -2_000);
	return file;
}

function finding(filePath: string) {
	return {
		id: "late-1",
		message: "late finding",
		filePath,
		line: 1,
		tool: RUNNER,
		severity: "warning" as const,
		semantic: "warning" as const,
	};
}

const CLEAN = {
	status: "succeeded" as const,
	diagnostics: [],
	semantic: "none" as const,
};

function found(file: string) {
	return {
		status: "succeeded" as const,
		diagnostics: [finding(file)],
		semantic: "warning" as const,
	};
}

async function dispatch(
	registry: InstanceType<typeof RunnerRegistry>,
	dir: string,
	file: string,
	postWrite = true,
	id = RUNNER,
	options: {
		ranges?: Array<{ start: number; end: number }>;
		facts?: InstanceType<typeof FactStore>;
		prepare?: (
			facts: InstanceType<typeof FactStore>,
			ctx: ReturnType<typeof createDispatchContext>,
		) => void;
	} = {},
) {
	writeIndex += 1;
	const facts = options.facts ?? new FactStore();
	const ctx = createDispatchContext(
		file,
		dir,
		{ getFlag: () => false },
		facts,
		false,
		options.ranges ?? (postWrite ? [{ start: 1, end: 1 }] : undefined),
		undefined,
		postWrite ? writeIndex : undefined,
		undefined,
		undefined,
		runtime.captureSessionGeneration(),
		SESSION,
	);
	facts.setFileFact(
		ctx.filePath,
		"file.content",
		fs.readFileSync(ctx.filePath, "utf8"),
	);
	options.prepare?.(facts, ctx);
	runtime.bumpFileSeq(file);
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		dir,
		SESSION,
	);
	noteCascadeWrite(file, ["lsp"]);
	return dispatchForFile(ctx, [{ mode: "all", runnerIds: [id] }], registry);
}

function turnEndDeps(cwd: string, transcript?: any) {
	return {
		ctxCwd: cwd,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
		...(transcript ? { transcript } : {}),
	} as any;
}

async function handleTurnEndOnly(cwd: string, transcript?: any): Promise<void> {
	await handleTurnEnd(turnEndDeps(cwd, transcript));
}

async function turnEnd(cwd: string, transcript?: any): Promise<string> {
	await handleTurnEndOnly(cwd, transcript);
	return (
		consumeTurnEndFindings(cacheManager, cwd, runtime)?.messages?.[0]
			?.content ?? ""
	);
}

/** Wait until no run of the runner is in flight or queued for the project. */
async function idle(dir: string, id = RUNNER): Promise<void> {
	const key = runnerFlightKey(dir, id);
	for (let tail = flightTail(key); tail; tail = flightTail(key)) await tail;
	await new Promise((resolve) => setImmediate(resolve));
}

/** A runner whose run parks until the test answers; its budget is 30 ms. */
function gated() {
	const state = { starts: 0, answers: [] as Array<(result: any) => void> };
	const registry = new RunnerRegistry();
	registry.register(
		asRunner({
			id: RUNNER,
			appliesTo: ["jsts"],
			priority: 1,
			timeoutMs: 30,
			run: async () => {
				state.starts += 1;
				return new Promise((resolve) => state.answers.push(resolve));
			},
		}),
	);
	return { state, registry };
}

/**
 * Start a dispatch whose timed-out run stays held until `release`, so the test
 * acts while the retry is queued behind it.
 */
async function timedOutAndHeld(dir: string, file: string, id = RUNNER) {
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	let timedOut!: () => void;
	const spawnedOut = new Promise<void>((resolve) => (timedOut = resolve));
	const runner = spawning(
		() => {
			timedOut();
			return held;
		},
		40,
		id,
	);
	const edit = dispatch(runner.registry, dir, file, true, id);
	await spawnedOut;
	return {
		...runner,
		release: async () => {
			release();
			await edit;
			await idle(dir, id);
		},
	};
}

/** A runner that runs a real `safeSpawnAsync` child with a 40 ms budget. */
function spawning(afterSpawn?: () => Promise<void>, timeout = 40, id = RUNNER) {
	const state = { starts: 0, files: [] as string[] };
	const registry = new RunnerRegistry();
	registry.register(
		asRunner({
			id,
			appliesTo: ["jsts"],
			priority: 1,
			run: async (ctx) => {
				state.starts += 1;
				state.files.push(path.basename(ctx.filePath));
				const spawned = await safeSpawnAsync(process.execPath, ["lint"], {
					timeout,
				});
				await afterSpawn?.();
				if (spawned.failure)
					return { status: "skipped", diagnostics: [], semantic: "none" };
				return {
					status: "succeeded",
					diagnostics: [finding(ctx.filePath)],
					semantic: "warning",
				};
			},
		}),
	);
	return { state, registry };
}

/** A runner that answers clean even though its own child timed out. */
function answering(afterSpawn?: () => Promise<void>, timeoutMs?: number) {
	const state = { starts: 0 };
	const registry = new RunnerRegistry();
	registry.register(
		asRunner({
			id: RUNNER,
			appliesTo: ["jsts"],
			priority: 1,
			...(timeoutMs && { timeoutMs }),
			run: async () => {
				state.starts += 1;
				await safeSpawnAsync(process.execPath, ["lint"], { timeout: 40 });
				await afterSpawn?.();
				return { status: "succeeded", diagnostics: [], semantic: "none" };
			},
		}),
	);
	return { state, registry };
}

const retryRows = () =>
	getDegradationSummary()
		.filter((group) => group.kind === "runner-timeout-retry")
		.flatMap((group) => group.latestReasons.map((row) => row.subject))
		.sort((a, b) => Number(a > b) - Number(a < b));

describe("a run that outlives the dispatcher budget (#6520)", () => {
	it("delivers its late finding at turn end", async () => {
		const dir = project();
		const file = write(dir);
		const { state, registry } = gated();
		const edit = await dispatch(registry, dir, file);
		expect(edit.diagnostics).toEqual([]);
		state.answers[0]?.(found(file));
		await idle(dir);
		expect(await turnEnd(dir)).toContain("late finding");
	});

	// Recurrence: only an announced retry owes a clean line; an ordinary late
	// run that found nothing stays silent.
	it("says nothing for a clean late run that was no retry", async () => {
		const dir = project();
		const { state, registry } = gated();
		await dispatch(registry, dir, write(dir));
		state.answers[0]?.(CLEAN);
		await idle(dir);
		expect(await turnEnd(dir)).toBe("");
	});

	it("starts no second run while the first still lives", async () => {
		const dir = project();
		const { state, registry } = gated();
		await dispatch(registry, dir, write(dir));
		await dispatch(registry, dir, write(dir));
		expect(state.starts).toBe(1);
		for (const answer of state.answers) answer(CLEAN);
	});

	it("drops a late finding after a newer edit", async () => {
		const dir = project();
		const file = write(dir);
		const { state, registry } = gated();
		await dispatch(registry, dir, file);
		stamp(file, 2_000);
		state.answers[0]?.(found(file));
		await idle(dir);
		expect(await turnEnd(dir)).not.toContain("late finding");
	});

	it("retires no blocker recorded after the late run started", async () => {
		const dir = project();
		const file = write(dir);
		const { state, registry } = gated();
		await dispatch(registry, dir, file);
		// An on-time clean result of this run would have preceded this record.
		const bytes = fs.readFileSync(file);
		runtime.blockers.recordInlineBlockers(
			file,
			"STOP",
			undefined,
			["slow-lint"],
			[1],
			{ size: bytes.length, sha256: hashContentBytes(bytes) },
			[
				{
					...finding(file),
					runnerId: RUNNER,
					severity: "error",
					semantic: "blocking",
				},
			],
			undefined,
			// Recorded after the run above started.
			Date.now() + 1,
		);
		state.answers[0]?.(CLEAN);
		await idle(dir);
		await turnEnd(dir);
		expect(runtime.blockers.getInlineBlockerDiagnostics(file)).toHaveLength(1);
	});

	it("delivers nothing for a late run that reached no result", async () => {
		const dir = project();
		const { state, registry } = gated();
		await dispatch(registry, dir, write(dir));
		state.answers[0]?.({
			status: "failed",
			failureKind: "exception",
			diagnostics: [],
			semantic: "none",
		});
		await idle(dir);
		expect(await turnEnd(dir)).not.toContain(RUNNER);
	});

	it("delivers the late finding of a collect-later run too", async () => {
		const dir = project();
		const { state, registry } = gated();
		await dispatch(registry, dir, write(dir));
		state.answers[0]?.(CLEAN);
		await idle(dir);
		await turnEnd(dir);
		runtime.beginTurn();
		// The first run lapsed its budget, so this write is collect-later.
		const second = write(dir, "b.ts");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await dispatch(registry, dir, second, true, RUNNER, {
			ranges: [{ start: 1, end: 1 }],
		});
		await vi.advanceTimersByTimeAsync(80);
		vi.useRealTimers();
		state.answers[1]?.(found(second));
		await idle(dir);
		expect(await turnEnd(dir)).toContain("late finding");
	});
});

describe("a runner whose own child times out (#6520)", () => {
	it("says a retry is pending, never clean, and the retry recovers", async () => {
		children = ["hang", "ok"];
		const dir = project();
		const { state, registry } = spawning();
		const edit = await dispatch(registry, dir, write(dir));
		expect(edit.output).toContain(PENDING);
		expect(edit.output).not.toContain("✓");
		await idle(dir);
		expect(state.starts).toBe(2);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("late finding");
		// Recurrence: findings are the retry's one message.
		expect(delivered).not.toContain("checked clean");
		// The success cleared the negative verdict.
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(false);
		expect(retryRows()).toEqual([
			"slow-lint:recovered",
			"slow-lint:reserved",
			"slow-lint:started",
		]);
		expect(getDegradationSummary().map((group) => group.kind)).toContain(
			"runner-timeout-retry",
		);
	});

	it("ends after a second timeout: no third attempt, across project roots", async () => {
		const dir = project();
		const { state, registry } = spawning();
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		// The one message, not wrapped in the generic "did not finish" words.
		expect(await turnEnd(dir)).toContain(`a.ts: ${EXHAUSTED}`);
		const other = project();
		await dispatch(registry, other, write(other));
		await idle(other);
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(state.starts).toBe(2);
		expect(retryRows()).toContain("slow-lint:exhausted");
	});

	it("does not call a retry that faulted a second timeout", async () => {
		children = ["hang", "ok"];
		const dir = project();
		let runs = 0;
		const { registry } = spawning(async () => {
			runs += 1;
			if (runs === 2) throw new Error("retry crashed");
		});
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("retry crashed");
		expect(delivered).not.toContain(EXHAUSTED);
		expect(retryRows()).toContain("slow-lint:exhausted");
	});

	it("reserves nothing for a dispatch with no turn end to answer", async () => {
		const dir = project();
		const { state, registry } = spawning();
		await dispatch(registry, dir, write(dir), false);
		await idle(dir);
		expect(state.starts).toBe(1);
		expect(retryRows()).toEqual([]);
	});

	it("a success does not refill the allowance", async () => {
		children = ["hang", "ok", "hang", "ok"];
		const dir = project();
		const { state, registry } = spawning();
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		const edit = await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(edit.output).not.toContain(PENDING);
		expect(state.starts).toBe(3);
	});

	it("retries the latest file the cooldown skipped while pending", async () => {
		children = ["hang", "ok"];
		const dir = project();
		const { state, registry } = spawning();
		const first = dispatch(registry, dir, write(dir));
		const second = dispatch(registry, dir, write(dir, "b.ts"));
		await Promise.all([first, second]);
		await idle(dir);
		expect(state.files).toEqual(["a.ts", "b.ts"]);
	});

	it("a session reset cancels the queued retry", async () => {
		const dir = project();
		const held = await timedOutAndHeld(dir, write(dir));
		// The queued retry hangs off this tail, which the reset forgets.
		const queued = flightTail(runnerFlightKey(dir, RUNNER));
		resetObservedRunnerLatency();
		resetPendingRunnerFindings();
		resetSpawnTimeoutCooldowns();
		await held.release();
		await queued;
		await idle(dir);
		expect(held.state.starts).toBe(1);
	});

	it("records a gap instead of checking a file changed by no observed write", async () => {
		const dir = project();
		const file = write(dir);
		const held = await timedOutAndHeld(dir, file);
		stamp(file, 2_000);
		await held.release();
		expect(held.state.starts).toBe(1);
		expect(await turnEnd(dir)).toContain("changed before the retry");
	});
});

/** The real session boundary, on the real coordinator. */
async function startSession(cwd: string): Promise<void> {
	const absent = {
		isAvailable: () => false,
		ensureAvailable: async () => false,
	};
	await handleSessionStart(
		withResidentBootstrap({
			ctxCwd: cwd,
			getFlag: () => false,
			notify: () => {},
			dbg: () => {},
			log: () => {},
			runtime,
			cacheManager,
			todoScanner: { scanDirectory: () => ({ items: [] }) },
			astGrepClient: { ...absent, scanExports: async () => new Map() },
			biomeClient: absent,
			ruffClient: absent,
			knipClient: absent,
			jscpdClient: absent,
			depChecker: absent,
			testRunnerClient: { detectRunner: () => null },
			goClient: { isGoAvailableAsync: async () => false },
			rustClient: { isAvailableAsync: async () => false },
			ensureTool: async () => null,
			cleanStaleTsBuildInfo: () => [],
			resetDispatchBaselines: () => {},
			resetLSPService: () => {},
		}) as any,
	);
}

describe("every announced retry ends with one message (#6520)", () => {
	// Recurrence (review F4): a retry that found nothing said nothing.
	it.each([
		["untouched", 0, "a.ts: checked clean"],
		["edited", 2_000, "a.ts: the file changed, so it is not checked"],
	])("reports a clean retry of an %s file once", async (_, later, words) => {
		children = ["hang", "ok"];
		const dir = project();
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async () => {
					const spawned = await safeSpawnAsync(process.execPath, ["lint"], {
						timeout: 40,
					});
					return spawned.failure
						? { status: "skipped", diagnostics: [], semantic: "none" }
						: { status: "succeeded", diagnostics: [], semantic: "none" };
				},
			}),
		);
		const file = write(dir);
		const edit = await dispatch(registry, dir, file);
		expect(edit.output).toContain(PENDING);
		await idle(dir);
		if (later) stamp(file, later);
		const delivered = await turnEnd(dir);
		expect(delivered.split(words)).toHaveLength(2);
		expect(await turnEnd(dir)).not.toContain(words);
	});

	it("says not checked when an edit lands after the retry answered", async () => {
		children = ["hang", "ok"];
		const dir = project();
		const file = write(dir);
		const { registry } = spawning();
		await dispatch(registry, dir, file);
		await idle(dir);
		stamp(file, 2_000);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("late finding");
		expect(delivered).toContain("the file changed, so it is not checked");
	});

	// Recurrence (CodeRabbit 2741): a stat that threw ended the retry silently.
	// A real EACCES; Windows has no directory mode that refuses a stat.
	it.skipIf(process.platform === "win32")(
		"reports a retry that cannot start",
		async () => {
			const dir = project();
			const sub = path.join(dir, "locked");
			fs.mkdirSync(sub);
			const held = await timedOutAndHeld(dir, write(sub));
			fs.chmodSync(sub, 0o000);
			try {
				await held.release();
			} finally {
				fs.chmodSync(sub, 0o755);
			}
			expect(held.state.starts).toBe(1);
			expect(await turnEnd(dir)).toContain(
				"a.ts: The retry could not start: Error: EACCES",
			);
			expect(retryRows()).toContain("slow-lint:exhausted");
			expect(retryRows()).toContain(`${RUNNER}:errored`);
		},
	);

	it("reports a file deleted before the retry", async () => {
		const dir = project();
		const file = write(dir);
		const held = await timedOutAndHeld(dir, file);
		fs.rmSync(file);
		await held.release();
		expect(held.state.starts).toBe(1);
		expect(await turnEnd(dir)).toContain(
			"a.ts: Timed out; the file was deleted",
		);
	});

	// Recurrence (review F5): the first file's promised answer never came.
	it("tells the first file when the retry moved to a newer one", async () => {
		children = ["hang", "ok"];
		const dir = project();
		const { registry } = spawning();
		await Promise.all([
			dispatch(registry, dir, write(dir)),
			dispatch(registry, dir, write(dir, "b.ts")),
		]);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain(
			"a.ts: Timed out; the retry moved to b.ts. This file is not checked.",
		);
		expect(delivered).toContain("late finding");
	});

	// Recurrence (F10): two files of one name read "index.ts moved to index.ts".
	it("names both files of one basename by their project path", async () => {
		children = ["hang", "ok"];
		const dir = project();
		for (const sub of ["x", "y"]) fs.mkdirSync(path.join(dir, sub));
		const { registry } = spawning();
		await Promise.all([
			dispatch(registry, dir, write(dir, "x/index.ts")),
			dispatch(registry, dir, write(dir, "y/index.ts")),
		]);
		await idle(dir);
		expect(await turnEnd(dir)).toContain(
			"x/index.ts: Timed out; the retry moved to y/index.ts.",
		);
	});

	// Recurrence (F11): a run that answered despite its child's timeout still
	// retried, and the agent later read "checked clean" for no announced retry.
	it("queues no retry for a run that answered after its child timed out", async () => {
		const dir = project();
		const { state, registry } = answering();
		const edit = await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(edit.output).not.toContain(PENDING);
		expect(state.starts).toBe(1);
		expect(retryRows()).toEqual([]);
		expect(await turnEnd(dir)).not.toContain("checked clean");
	});

	it("still retries an announced run that answers after its budget", async () => {
		const dir = project();
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		const { state, registry } = answering(() => held, 400);
		const edit = await dispatch(registry, dir, write(dir));
		expect(edit.output).toContain(PENDING);
		release();
		await idle(dir);
		expect(state.starts).toBe(2);
		expect(await turnEnd(dir)).toContain("a.ts: checked clean");
	});

	// Recurrence (F9): a dispatch with no turn end must not take over the retry.
	it("keeps the post-write file when a later scan is skipped", async () => {
		const dir = project();
		const held = await timedOutAndHeld(dir, write(dir));
		await dispatch(held.registry, dir, write(dir, "b.ts"), false);
		await held.release();
		expect(held.state.files).toEqual(["a.ts", "a.ts"]);
	});

	// Recurrence (review F3): another turn's abort read as a bare "skipped".
	it("says another turn's abort stopped the retry", async () => {
		const dir = project();
		const held = await timedOutAndHeld(dir, write(dir));
		const abort = new AbortController();
		abort.abort();
		setAmbientAbortSignal(abort.signal);
		await held.release();
		setAmbientAbortSignal(undefined);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain(
			"Deferred runner slow-lint retry, a.ts: The retry did not finish: it was aborted. This file is not checked.",
		);
		expect(delivered).not.toContain("failed (timeout)");
		expect(delivered).not.toContain("Deferred runner slow-lint skipped");
	});

	// Recurrence (review F2): a runner disabled meanwhile still ran.
	it("runs no retry for a runner disabled meanwhile", async () => {
		const dir = project();
		const held = await timedOutAndHeld(dir, write(dir));
		fs.writeFileSync(
			path.join(dir, ".pi-lens.json"),
			JSON.stringify({ dispatch: { disabledRunners: [RUNNER] } }),
		);
		await held.release();
		expect(held.state.starts).toBe(1);
		expect(await turnEnd(dir)).toContain("disabled by configuration");
	});

	it("runs no retry for a linter the language config now leaves out", async () => {
		const dir = project();
		const held = await timedOutAndHeld(dir, write(dir), "oxlint");
		fs.writeFileSync(
			path.join(dir, ".pi-lens.json"),
			JSON.stringify({
				languages: { typescript: { lint: { tools: ["eslint"] } } },
			}),
		);
		await held.release();
		expect(held.state.starts).toBe(1);
		expect(await turnEnd(dir)).toContain("another linter is configured");
	});

	it("does not call an inconclusive retry checked", async () => {
		const dir = project();
		let runs = 0;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async () => {
					runs += 1;
					if (runs === 1) {
						await safeSpawnAsync(process.execPath, ["lint"], { timeout: 40 });
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return {
						status: "succeeded",
						diagnostics: [],
						semantic: "none",
						inconclusive: true,
					};
				},
			}),
		);
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("did not finish: it reached no verdict");
		expect(delivered).not.toContain("checked clean");
	});

	it("releases the stored target once the retry is spent", () => {
		const retry = reserveSpawnTimeoutRetry(SESSION, "spent-runner", {
			file: "a.ts",
		});
		settleSpawnTimeoutRetry(retry!, false);
		retargetSpawnTimeoutRetry(SESSION, "spent-runner", () => ({
			file: "b.ts",
		}));
		expect(retry!.target).toBeUndefined();
	});

	it("says why a runner refused the retry on trust", async () => {
		const dir = project();
		let runs = 0;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async () => {
					runs += 1;
					if (runs === 1)
						await safeSpawnAsync(process.execPath, ["lint"], { timeout: 40 });
					return {
						status: "skipped",
						diagnostics: [],
						semantic: "none",
						...(runs > 1 && { skipReason: "trust-refused" }),
					};
				},
			}),
		);
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(await turnEnd(dir)).toMatch(/did not finish: .*trust/);
	});
});

describe("a retry checks the present before it starts (#6520)", () => {
	// Recurrence (review P1): a retired session's child reserved a retry and
	// ran a second child in the new session.
	it("reserves nothing when session start lands before the child timeout", async () => {
		pinFixtureHome("late-linter-retry-6520");
		await installLspServiceDouble();
		const dir = project();
		const { state, registry } = spawning(undefined, 2_000);
		const edit = dispatch(registry, dir, write(dir));
		await lintSpawned;
		await startSession(dir);
		runtime.setTelemetryIdentity({ sessionId: SESSION });
		await edit;
		await idle(dir);
		expect(state.starts).toBe(1);
		expect(retryRows()).toEqual([]);
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(false);
	}, 30_000);

	// Recurrence (review P8): same session id, and the new session got no retry.
	it("keeps the new session's own retry under the same session id", async () => {
		pinFixtureHome("late-linter-retry-6520");
		await installLspServiceDouble();
		children = ["hang", "hang", "ok"];
		const dir = project();
		const { state, registry } = spawning(undefined, 2_000);
		const old = dispatch(registry, dir, write(dir));
		await lintSpawned;
		await startSession(dir);
		runtime.setTelemetryIdentity({ sessionId: SESSION });
		await old;
		await idle(dir);
		const next = await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(next.output).toContain(PENDING);
		expect(state.starts).toBe(3);
	}, 30_000);
});

const rowOf = (
	file: string,
	message: string,
	severity: "error" | "warning" = "warning",
	line = 1,
	semantic: "warning" | "blocking" = "warning",
) => ({
	id: message,
	rule: message,
	message,
	filePath: file,
	line,
	column: 1,
	tool: RUNNER,
	severity,
	semantic,
});

describe("a late linter result follows the delta rule (#6625, #6520)", () => {
	it("leaves an old warning out, and shows errors and a warning new in the edit", async () => {
		const dir = project();
		const file = write(dir);
		const { state, registry } = gated();
		await dispatch(registry, dir, file, true, RUNNER, {
			ranges: [{ start: 1, end: 1 }],
			prepare(facts, ctx) {
				facts.setBoundedSessionFact(deltaBaselineFactKey(ctx.filePath), [
					rowOf(ctx.filePath, "OLDWARNMARK"),
					rowOf(ctx.filePath, "OLDERRMARK", "error"),
				]);
			},
		});
		const ctxPath = path.resolve(file);
		state.answers[0]?.({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				rowOf(ctxPath, "OLDWARNMARK"),
				rowOf(ctxPath, "OLDERRMARK", "error"),
				rowOf(ctxPath, "NEWWARNMARK"),
				rowOf(ctxPath, "NEWERRMARK", "error"),
			],
		});
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("NEWWARNMARK");
		expect(delivered).toContain("NEWERRMARK");
		expect(delivered).toContain("OLDERRMARK");
		expect(delivered).not.toContain("OLDWARNMARK");
	});

	it("pins the baseline to the run that started, not a newer edit", async () => {
		const dir = project();
		const file = write(dir);
		let facts!: InstanceType<typeof FactStore>;
		const { state, registry } = gated();
		await dispatch(registry, dir, file, true, RUNNER, {
			ranges: [{ start: 1, end: 1 }],
			prepare(f, ctx) {
				facts = f;
				f.setBoundedSessionFact(deltaBaselineFactKey(ctx.filePath), [
					rowOf(ctx.filePath, "OLDWARNMARK"),
				]);
			},
		});
		const ctxPath = path.resolve(file);
		// A newer edit replaces the snapshot before the late answer lands.
		facts.setBoundedSessionFact(deltaBaselineFactKey(ctxPath), []);
		state.answers[0]?.({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctxPath, "OLDWARNMARK")],
		});
		await idle(dir);
		expect(await turnEnd(dir)).not.toContain("OLDWARNMARK");
	});
});

describe("a late result of an attribute-generated file (#6647, #6520)", () => {
	it("keeps only its secret finding", async () => {
		const dir = project();
		const file = write(dir);
		const facts = new FactStore();
		const ctx = createDispatchContext(
			file,
			dir,
			{ getFlag: () => false },
			facts,
			false,
			undefined,
			undefined,
			++writeIndex,
			undefined,
			undefined,
			runtime.captureSessionGeneration(),
			SESSION,
		);
		facts.setFileFact(
			ctx.filePath,
			"file.content",
			fs.readFileSync(ctx.filePath, "utf8"),
		);
		const generatedCtx = {
			...ctx,
			fileRole: "generated" as const,
			generatedEvidence: "attribute" as const,
		};
		let answer!: (result: RunnerResult) => void;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "ast-grep-napi",
				appliesTo: ["jsts"],
				priority: 1,
				timeoutMs: 30,
				run: () => new Promise<RunnerResult>((resolve) => (answer = resolve)),
			}),
		);
		const edit = dispatchForFile(
			generatedCtx,
			[{ mode: "all", runnerIds: ["ast-grep-napi"] }],
			registry,
		);
		await edit;
		const ctxPath = path.resolve(file);
		answer({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				{
					...rowOf(ctxPath, "FINDSECRET", "error"),
					defectClass: "secrets" as const,
				},
				rowOf(ctxPath, "PLAINMARK", "error"),
			],
		});
		await idle(dir, "ast-grep-napi");
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("FINDSECRET");
		expect(delivered).not.toContain("PLAINMARK");
	});
});

describe("a refused late answer (#6520)", () => {
	it("publishes a trust refusal, never a clean late answer", async () => {
		setProjectTrustState("untrusted");
		try {
			const dir = project();
			const file = write(dir);
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			const registry = new RunnerRegistry();
			registry.register(
				asRunner({
					id: RUNNER,
					appliesTo: ["jsts"],
					priority: 1,
					timeoutMs: 30,
					run: async () => {
						await safeSpawnAsync(process.execPath, ["lint"], { timeout: 40 });
						await held;
						return CLEAN;
					},
				}),
			);
			await dispatch(registry, dir, file);
			release();
			await idle(dir);
			const delivered = await turnEnd(dir);
			expect(delivered).toContain("Deferred runner slow-lint skipped");
			expect(delivered).toContain("pi has not trusted the project");
			expect(delivered).not.toContain("checked clean");
		} finally {
			resetProjectTrust();
		}
	});
});

describe("a finding is told once (#6520)", () => {
	it("tells a late finding once when the first answer and its retry both carry it", async () => {
		const dir = project();
		const file = write(dir);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		const state = { starts: 0 };
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				timeoutMs: 100,
				run: async () => {
					state.starts += 1;
					await safeSpawnAsync(process.execPath, ["lint"], { timeout: 40 });
					if (state.starts === 1) await held;
					return found(path.resolve(file));
				},
			}),
		);
		await dispatch(registry, dir, file);
		release();
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered.split("late finding")).toHaveLength(2);
	});

	it.each(["in time", "late", "idle message"] as const)(
		"does not tell a finding already told by the %s",
		async (source) => {
			const dir = project();
			const file = write(dir);
			const { state, registry } = gated();
			const tell = rowOf(path.resolve(file), "TOLDONCEMARK", "error");
			const told = toldRow(tell, "a.ts", path.resolve(file));
			const transcript =
				source === "in time"
					? (() => {
							const text = "told in time";
							const details = withToldTexts({}, [{ text, rows: [told] }]);
							const entry = {
								type: "message",
								message: {
									role: "toolResult",
									content: [{ type: "text", text }],
									details,
								},
							};
							return readTranscript({
								getBranch: () => [entry],
								buildContextEntries: () => [entry],
							} as any);
						})()
					: (() => {
							const entry = {
								type: "custom_message",
								customType:
									source === "late"
										? "pilens:finding"
										: "late-auxiliary-findings",
								details: {
									deliveries: [{ id: "told", source: "late-findings" }],
									rows: [told],
								},
							};
							return readTranscript({
								getBranch: () => [entry],
								buildContextEntries: () => [entry],
							} as any);
						})();
			await dispatch(registry, dir, file);
			state.answers[0]?.({
				status: "succeeded",
				semantic: "warning",
				diagnostics: [tell],
			});
			await idle(dir);
			expect(await turnEnd(dir, transcript)).not.toContain("TOLDONCEMARK");
		},
	);
});

// Recurrence (F12, #6520): a retry with no cached probe verdict (here: it moved
// to a file under another config root) read the cooldown its own first run had
// armed, so a linter resolved from PATH was never started again.
describe("the retry's closing line is decided after the filters (#6523)", () => {
	function retryAnswers(
		answer: (
			ctx: ReturnType<typeof createDispatchContext>,
			run: number,
		) => RunnerResult | Promise<RunnerResult>,
	) {
		const state = { starts: 0, files: [] as string[] };
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async (ctx) => {
					state.starts += 1;
					state.files.push(path.basename(ctx.filePath));
					if (state.starts === 1) {
						await safeSpawnAsync(process.execPath, ["lint"], {
							timeout: 40,
						});
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return answer(ctx, state.starts);
				},
			}),
		);
		return { state, registry };
	}

	it("shows a new error as the one message", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "NEWERRMARK", "error")],
		}));
		const edit = await dispatch(registry, dir, file);
		expect(edit.output).toContain(PENDING);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered.split("NEWERRMARK")).toHaveLength(3);
		expect(delivered).not.toContain("checked clean");
		expect(delivered).not.toContain("no new findings");
	});

	it("shows an old error as the one message", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "OLDERRMARK", "error")],
		}));
		await dispatch(registry, dir, file, true, RUNNER, {
			prepare(facts, ctx) {
				facts.setBoundedSessionFact(deltaBaselineFactKey(ctx.filePath), [
					rowOf(ctx.filePath, "OLDERRMARK", "error"),
				]);
			},
		});
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered.split("OLDERRMARK")).toHaveLength(3);
		expect(delivered).not.toContain("checked clean");
		expect(delivered).not.toContain("no new findings");
	});

	it("says no new findings when only old warnings remain", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "OLDWARNMARK")],
		}));
		await dispatch(registry, dir, file, true, RUNNER, {
			prepare(facts, ctx) {
				facts.setBoundedSessionFact(deltaBaselineFactKey(ctx.filePath), [
					rowOf(ctx.filePath, "OLDWARNMARK"),
				]);
			},
		});
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("a.ts: no new findings");
		expect(delivered).not.toContain("OLDWARNMARK");
		expect(delivered).not.toContain("checked clean");
	});

	it("says the suppressed count when every retry finding is suppressed", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "SUPPRESSMARK")],
		}));
		markDisposition(
			dir,
			{
				cwd: dir,
				filePath: path.resolve(file),
				tool: RUNNER,
				rule: "SUPPRESSMARK",
				message: "SUPPRESSMARK",
				line: 1,
				content: fs.readFileSync(file, "utf8"),
			},
			"suppress",
		);
		await dispatch(registry, dir, file);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("1 finding suppressed");
		expect(delivered).not.toContain("checked clean");
	});

	it("keeps the findings of an inconclusive retry beside did not finish", async () => {
		const dir = project();
		const file = write(dir);
		const { state, registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			inconclusive: true,
			diagnostics: [rowOf(ctx.filePath, "INCONCLUSIVEFIND", "error")],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("INCONCLUSIVEFIND");
		expect(delivered).toContain("did not finish");
		expect(delivered.split("did not finish")).toHaveLength(2);
		expect(delivered).toContain(
			"Deferred runner slow-lint retry, a.ts: The retry did not finish",
		);
		expect(delivered).not.toContain("failed (timeout)");
		expect(delivered).not.toContain("checked clean");
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(true);
		expect(retryRows()).toContain(`${RUNNER}:exhausted`);
		await dispatch(registry, dir, write(dir, "b.ts"));
		await idle(dir);
		expect(state.starts).toBe(2);
	});

	it("keeps the findings of a failed retry beside did not finish", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "failed",
			failureKind: "parser_error",
			failureMessage: "exited 1",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "FAILEDPARTIAL", "error")],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("FAILEDPARTIAL");
		expect(delivered).toContain("did not finish");
		expect(delivered).not.toContain("checked clean");
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(true);
	});

	it("judges a retargeted file against the baseline before the skipping dispatch rewrote it", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let afterSpawn!: () => void;
		const spawned = new Promise<void>((resolve) => (afterSpawn = resolve));
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async (ctx) => {
					if (path.basename(ctx.filePath) === "a.ts") {
						await safeSpawnAsync(process.execPath, ["lint"], {
							timeout: 40,
						});
						afterSpawn();
						await held;
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return {
						status: "succeeded",
						semantic: "warning",
						diagnostics: [
							rowOf(path.resolve(ctx.filePath), "B-OLD-WARN"),
							rowOf(path.resolve(ctx.filePath), "B-NEW-WARN"),
						],
					};
				},
			}),
		);
		const facts = new FactStore();
		const first = await dispatch(registry, dir, b, true, RUNNER, { facts });
		expect(first.diagnostics.map((d) => d.message)).toEqual([
			"B-OLD-WARN",
			"B-NEW-WARN",
		]);
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).not.toContain("B-NEW-WARN");
		expect(delivered).toContain("b.ts: no new findings");
	});

	it("shows a blocking-only retry error and no closing line", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "BLOCKMARK", "error", 1, "blocking")],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("BLOCKMARK");
		expect(delivered).not.toContain("checked clean");
		expect(delivered).not.toContain("no new findings");
		expect(delivered).not.toContain("Deferred runner slow-lint retry");
	});

	it("keeps another lane's cooldown record when the retry recovers", async () => {
		children = ["hang", "ok"];
		const dir = project();
		const file = write(dir);
		let runs = 0;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async () => {
					runs += 1;
					const spawned = await safeSpawnAsync(process.execPath, ["lint"], {
						timeout: 40,
					});
					if (runs === 2)
						noteSpawnTimeout({
							tool: RUNNER,
							command: "Slow-Lint.cmd",
							phase: "autofix",
						});
					return spawned.failure
						? { status: "skipped", diagnostics: [], semantic: "none" }
						: { status: "succeeded", diagnostics: [], semantic: "none" };
				},
			}),
		);
		await dispatch(registry, dir, file);
		await idle(dir);
		expect(runs).toBe(2);
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(true);
	});

	it("binds the clean retry line to the checked file across a read-only turn", async () => {
		const dir = project();
		const file = write(dir);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let afterSpawn!: () => void;
		const spawned = new Promise<void>((resolve) => (afterSpawn = resolve));
		const state = { starts: 0 };
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				timeoutMs: 160,
				run: async () => {
					state.starts += 1;
					if (state.starts === 1) {
						await safeSpawnAsync(process.execPath, ["lint"], {
							timeout: 30,
						});
						afterSpawn();
						await held;
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return { status: "succeeded", diagnostics: [], semantic: "none" };
				},
			}),
		);
		const edit = await dispatch(registry, dir, file);
		expect(edit.output).toContain(PENDING);
		await spawned;
		await handleTurnEndOnly(dir);
		runtime.beginTurn();
		release();
		await idle(dir);
		expect(state.starts).toBe(2);
		await handleTurnEndOnly(dir);
		fs.writeFileSync(file, "export const v = 2;\n");
		const delivered =
			consumeTurnEndFindings(cacheManager, dir, runtime)?.messages?.[0]
				?.content ?? "";
		expect(delivered).toContain("checked clean");
		expect(delivered).toContain("Historical finding");
	});
});

describe("a retry keeps the first baseline pinned per file (#6523 F8)", () => {
	type PinnedRow =
		| string
		| { message: string; line?: number; severity?: "error" | "warning" };
	const rowMessage = (one: PinnedRow) =>
		typeof one === "string" ? one : one.message;
	const rowLine = (one: PinnedRow) =>
		typeof one === "string" ? 1 : (one.line ?? 1);
	const rowSeverity = (one: PinnedRow) =>
		typeof one === "string" ? "warning" : (one.severity ?? "warning");
	/** One retry is pending after a.ts times out; b.ts/c.ts answer `rows`. */
	function pinnedSetup(initialRows: PinnedRow[]) {
		let rows = initialRows;
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let afterSpawn!: () => void;
		const spawned = new Promise<void>((resolve) => (afterSpawn = resolve));
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async (ctx) => {
					if (path.basename(ctx.filePath) === "a.ts") {
						await safeSpawnAsync(process.execPath, ["lint"], {
							timeout: 40,
						});
						afterSpawn();
						await held;
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return {
						status: "succeeded",
						semantic: "warning",
						diagnostics: rows.map((one) =>
							rowOf(
								path.resolve(ctx.filePath),
								rowMessage(one),
								rowSeverity(one),
								rowLine(one),
							),
						),
					};
				},
			}),
		);
		return {
			registry,
			release,
			spawned,
			setRows: (next: PinnedRow[]) => {
				rows = next;
			},
		};
	}

	it("keeps b's pin across a second skipped write of b", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const facts = new FactStore();
		const { registry, release, spawned } = pinnedSetup([
			"B-OLD-WARN",
			"B-NEW-WARN",
		]);
		const first = await dispatch(registry, dir, b, true, RUNNER, { facts });
		expect(first.diagnostics.map((d) => d.message)).toEqual([
			"B-OLD-WARN",
			"B-NEW-WARN",
		]);
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		fs.writeFileSync(b, "export const v = 2;\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).not.toContain("B-NEW-WARN");
		expect(delivered).toContain("b.ts: no new findings");
	});

	it("keeps b's pin when a skipped write to c intervenes", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const c = write(dir, "c.ts");
		const facts = new FactStore();
		const { registry, release, spawned } = pinnedSetup([
			"B-OLD-WARN",
			"B-NEW-WARN",
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		// The three skipped writes run inline in dispatch order, as they did
		// across roots before #6523 r12 refused a cross-root retarget.
		resetObservedRunnerLatency();
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		await dispatch(registry, dir, c, true, RUNNER, { facts });
		fs.writeFileSync(b, "export const v = 2;\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).not.toContain("B-NEW-WARN");
		expect(delivered).toContain("b.ts: no new findings");
	});

	it("hides b's pinned old warning and shows a new warning added meanwhile", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup(["B-OLD-WARN"]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		setRows(["B-OLD-WARN", "B-NEW-WARN"]);
		fs.writeFileSync(b, "export const v = 2;\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).toContain("B-NEW-WARN");
	});

	it("keeps b's pin when b is deleted and recreated while the retry is pending", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const facts = new FactStore();
		const { registry, release, spawned } = pinnedSetup(["B-OLD-WARN"]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		fs.unlinkSync(b);
		write(dir, "b.ts");
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).toContain("b.ts: no new findings");
	});

	it("shows a new warning on a line only a later skipped write edited", async () => {
		// Recurrence (#6523 F13): the pin kept the first skip's whole closure,
		// so a line changed only by a later waiting write was unprovable and
		// the new warning there was left out as unknown.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "B-OLD-WARN", line: 1 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		setRows([
			{ message: "B-OLD-WARN", line: 1 },
			{ message: "B-LATER-WARN", line: 5 },
		]);
		fs.writeFileSync(
			b,
			"export const v = 2;\nexport const w = 2;\nexport const x = 2;\nexport const y = 2;\nexport const z = 2;\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 5, end: 5 }],
		});
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).toContain("B-LATER-WARN");
	});

	it("shows new warnings on both the first and a later skipped write's lines", async () => {
		// Taking only the newest write's ranges would lose the first write's
		// line, which this pin still holds.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		fs.writeFileSync(
			b,
			"export const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n",
		);
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "B-OLD-WARN", line: 1 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		fs.writeFileSync(
			b,
			"export const a = 2;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 1, end: 1 }],
		});
		setRows([
			{ message: "B-OLD-WARN", line: 1 },
			{ message: "B-FIRST-WARN", line: 1 },
			{ message: "B-LATER-WARN", line: 5 },
		]);
		fs.writeFileSync(
			b,
			"export const a = 2;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 2;\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 5, end: 5 }],
		});
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).toContain("B-FIRST-WARN");
		expect(delivered).toContain("B-LATER-WARN");
	});

	it("leaves a same-rule row on a changed line unknown when its old occurrence is gone", async () => {
		// Recurrence (#6523 F14): a changed-line fallback marked a row old from
		// identity and changed-line overlap alone, hiding a new occurrence
		// without a word.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		const base = Array.from(
			{ length: 8 },
			(_, i) => `const l${i + 1} = ${i + 1};`,
		);
		base[2] = "const dup = 1;";
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "DUP-RULE", line: 3 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		fs.writeFileSync(
			b,
			base.map((s, i) => (i === 2 ? "const fixed = 1;" : s)).join("\n") + "\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 3, end: 3 }],
		});
		fs.writeFileSync(
			b,
			base
				.map((s, i) =>
					i === 2 ? "const fixed = 1;" : i === 4 ? "const dup = 2;" : s,
				)
				.join("\n") + "\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 5, end: 5 }],
		});
		setRows([{ message: "DUP-RULE", line: 5 }]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("DUP-RULE");
		expect(delivered).not.toContain("no new findings");
		expect(delivered).toContain("cannot tell whether 1 note is new");
	});

	it("lists a second same-rule row on a changed line when the old occurrence is still reported", async () => {
		// Recurrence (#6523 F14): a known row matched by place is used up and
		// vouches for no second row.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		const base = Array.from(
			{ length: 8 },
			(_, i) => `const l${i + 1} = ${i + 1};`,
		);
		base[2] = "const dup = 1;";
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "DUP-RULE", line: 3 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 3, end: 3 }],
		});
		fs.writeFileSync(
			b,
			base.map((s, i) => (i === 4 ? "const dup = 2;" : s)).join("\n") + "\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 5, end: 5 }],
		});
		setRows([
			{ message: "DUP-RULE", line: 3 },
			{ message: "DUP-RULE", line: 5 },
		]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("b.ts:3");
		expect(delivered).toContain("b.ts:5:1 [DUP-RULE] DUP-RULE");
	});

	it("does not let a placed row stand in for another unmatched old row", async () => {
		// Recurrence (#6523 F14): an observed row matched by place is used up
		// too, so a second old occurrence stays unmatched and its same-rule
		// row on a changed line is unknown, not new.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		const base = [
			"}",
			"const l2 = 2;",
			"}",
			"const l4 = 4;",
			"}",
			"const l6 = 6;",
			"const l7 = 7;",
			"const l8 = 8;",
		];
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "DUP-RULE", line: 3 },
			{ message: "DUP-RULE", line: 5 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		fs.writeFileSync(
			b,
			base.map((s, i) => (i === 4 ? "const fixed = 1;" : s)).join("\n") + "\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 5, end: 5 }],
		});
		fs.writeFileSync(
			b,
			base
				.map((s, i) =>
					i === 4 ? "const fixed = 1;" : i === 6 ? "const dup = 2;" : s,
				)
				.join("\n") + "\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 7, end: 7 }],
		});
		setRows([
			{ message: "DUP-RULE", line: 3 },
			{ message: "DUP-RULE", line: 7 },
		]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("b.ts:3");
		expect(delivered).not.toContain("b.ts:7");
		expect(delivered).toContain("cannot tell whether 1 note is new");
	});

	it("follows a first skipped write's line through a later move and keeps a moved old row old", async () => {
		// Recurrence (#6523 F13, F14): lines moved between waiting writes; the
		// first write's changed line and the old rows must follow, an old row on
		// a line a waiting write changed must not turn new, and one whose line
		// text changed is disclosed as unknown.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = write(dir, "b.ts");
		const base = Array.from(
			{ length: 8 },
			(_, i) => `const l${i + 1} = ${i + 1};`,
		);
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "B-OLD-F", line: 3 },
			{ message: "B-OLD-U", line: 7 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		const first = base.map((s, i) => (i === 2 ? "const l3 = 30;" : s));
		fs.writeFileSync(b, first.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 3, end: 3 }],
		});
		setRows([
			{ message: "B-OLD-F", line: 7 },
			{ message: "B-NEW-F", line: 7 },
			{ message: "B-OLD-U", line: 11 },
			{ message: "B-NEW-L", line: 9 },
			{ message: "B-NEW-U", line: 11 },
		]);
		const moved = [
			"const ins1 = 1;",
			"const ins2 = 2;",
			"const ins3 = 3;",
			"const ins4 = 4;",
			...first.map((s, i) => (i === 4 ? "const l5 = 50;" : s)),
		];
		fs.writeFileSync(b, moved.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [
				{ start: 1, end: 4 },
				{ start: 9, end: 9 },
			],
		});
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-F");
		expect(delivered).not.toContain("B-OLD-U");
		expect(delivered).toContain("B-NEW-F");
		expect(delivered).toContain("B-NEW-L");
		expect(delivered).not.toContain("B-NEW-U");
		expect(delivered).toContain("cannot tell whether 2 more notes are new");
	});

	it("keeps a whole-file skipped write from marking every unseen line new", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		fs.writeFileSync(
			b,
			"export const a = 1;\nexport const b = 1;\nexport const c = 1;\n",
		);
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([
			{ message: "B-OLD-WARN", line: 1 },
		]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		fs.writeFileSync(
			b,
			"export const a = 2;\nexport const b = 2;\nexport const c = 2;\n",
		);
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 1, end: 4 }],
		});
		setRows([
			{ message: "B-OLD-WARN", line: 1 },
			{ message: "B-UNSEEN-WARN", line: 2 },
		]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-OLD-WARN");
		expect(delivered).not.toContain("B-UNSEEN-WARN");
		expect(delivered).toContain("cannot tell whether 1 note is new");
	});

	it("drops a carried changed line when the later write is too large to align", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		const base = Array.from(
			{ length: 1005 },
			(_, i) => `const l${i + 1} = ${i + 1};`,
		);
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		const first = base.map((s, i) => (i === 2 ? "const l3 = 30;" : s));
		fs.writeFileSync(b, first.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 3, end: 3 }],
		});
		const later = first.map((s, i) =>
			i >= 9 && i <= 1009 ? `const changed${i + 1} = ${i + 1};` : s,
		);
		fs.writeFileSync(b, later.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 10, end: 1010 }],
		});
		setRows([
			{ message: "B-FIRST-WARN", line: 3 },
			{ message: "B-LATER-WARN", line: 10 },
		]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-FIRST-WARN");
		expect(delivered).toContain("B-LATER-WARN");
		expect(delivered).toContain("cannot tell whether 1 more note is new");
	});

	it("does not mark an untouched warning new at a dropped line when alignment fails", async () => {
		// Recurrence (CodeRabbit 14aff1ee2): alignment gives up after the later
		// write inserts a line and rewrites more than 500; the old changed line 3
		// now holds the unchanged former line 2, so using the old number would
		// list that untouched warning as new.
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		const base = Array.from(
			{ length: 1005 },
			(_, i) => `const l${i + 1} = ${i + 1};`,
		);
		fs.writeFileSync(b, base.join("\n") + "\n");
		stamp(b, -2_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([]);
		await dispatch(registry, dir, b, true, RUNNER, { facts });
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		const first = base.map((s, i) => (i === 2 ? "const l3 = 30;" : s));
		fs.writeFileSync(b, first.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 3, end: 3 }],
		});
		const later = [
			"const inserted = 0;",
			...first.map((s, i) =>
				i >= 9 ? `const changed${i + 1} = ${i + 1};` : s,
			),
		];
		fs.writeFileSync(b, later.join("\n") + "\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [
				{ start: 1, end: 1 },
				{ start: 11, end: 1006 },
			],
		});
		setRows([{ message: "B-UNTOUCHED-WARN", line: 3 }]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).not.toContain("B-UNTOUCHED-WARN");
		expect(delivered).not.toContain("no new findings");
		expect(delivered).toContain("cannot tell whether 1 note is new");
	});

	it("keeps a file created by the first skipped write new across a later write", async () => {
		const dir = project();
		const a = write(dir, "a.ts");
		const b = path.join(dir, "b.ts");
		fs.writeFileSync(b, "export const v = 1;\n");
		stamp(b, -1_000);
		const facts = new FactStore();
		const { registry, release, spawned, setRows } = pinnedSetup([]);
		const { preEditAbsentFactKey } =
			await import("../../../clients/dispatch/pre-edit-seed.js");
		const { normalizeMapKey } = await import("../../../clients/path-utils.js");
		facts.setBoundedSessionFact(
			preEditAbsentFactKey(normalizeMapKey(path.resolve(dir, "b.ts"))),
			true,
		);
		const edit = dispatch(registry, dir, a, true, RUNNER, { facts });
		await spawned;
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 1, end: 1 }],
		});
		fs.writeFileSync(b, "export const v = 2;\nexport const w = 2;\n");
		stamp(b, -1_000);
		await dispatch(registry, dir, b, true, RUNNER, {
			facts,
			ranges: [{ start: 2, end: 2 }],
		});
		setRows([{ message: "B-CREATED-WARN", line: 1 }]);
		release();
		await edit;
		await idle(dir);
		const delivered = await turnEnd(dir);
		expect(delivered).toContain("B-CREATED-WARN");
	});
});

describe("the retry of a PATH-resolved linter (#6520 F12)", () => {
	const savedPath = process.env.PATH;
	afterEach(() => {
		process.env.PATH = savedPath;
		vi.useRealTimers();
	});

	const LINTERS = [
		{
			id: "phpstan",
			command: "phpstan",
			file: "a.php",
			config: ["phpstan.neon", "parameters:\n\tlevel: 1\n"],
			marker: "composer.json",
			clean: '{"totals":{"errors":0},"files":[],"errors":[]}',
			isLint: (args: string[]) => args.includes("analyse"),
			load: () => import("../../../clients/dispatch/runners/phpstan.js"),
		},
		{
			id: "credo",
			command: "mix",
			file: "a.ex",
			config: ["mix.exs", "defmodule A.MixProject do\n  # :credo\nend\n"],
			clean: '{"issues":[]}',
			isLint: (args: string[]) => args.includes("--strict"),
			load: () => import("../../../clients/dispatch/runners/credo.js"),
		},
		{
			id: "shellcheck",
			command: "shellcheck",
			file: "a.sh",
			config: [".shellcheckrc", ""],
			clean: "[]",
			isLint: (args: string[]) => args.some((arg) => arg.endsWith("a.sh")),
			load: () => import("../../../clients/dispatch/runners/shellcheck.js"),
		},
	];

	/** The real runner, held after its first run so a later edit can land. */
	async function arrange(linter: (typeof LINTERS)[number]) {
		pinFixtureHome("late-linter-retry-6520-path");
		const dir = project();
		const bin = path.join(dir, "bin");
		fs.mkdirSync(bin);
		fs.writeFileSync(path.join(bin, linter.command), "#!/bin/sh\n", {
			mode: 0o755,
		});
		process.env.PATH = [bin, savedPath].join(path.delimiter);
		const root = (name: string) => {
			const at = path.join(dir, name);
			fs.mkdirSync(at);
			fs.writeFileSync(path.join(at, linter.config[0]), linter.config[1]);
			if (linter.marker) fs.writeFileSync(path.join(at, linter.marker), "{}");
			return write(at, linter.file);
		};
		const real = (await linter.load()).default;
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let noteAnswered!: () => void;
		const answered = new Promise<void>((resolve) => (noteAnswered = resolve));
		let runs = 0;
		const registry = new RunnerRegistry();
		registry.register({
			...real,
			run: async (ctx) => {
				const result = await real.run(ctx);
				if (++runs === 1) {
					noteAnswered();
					await held;
				}
				return result;
			},
		});
		let lintStarts = 0;
		let noteFirst!: () => void;
		const first = new Promise<void>((resolve) => (noteFirst = resolve));
		spawnMock.mockImplementation((_command: unknown, args: string[]) => {
			const child = makeFakeChild();
			const lint = linter.isLint(args);
			if (lint) lintStarts += 1;
			const exit = (code: number | null, signal: string | null) => {
				child.emit("exit", code, signal);
				child.emit("close", code, signal);
			};
			child.kill = vi.fn(() => {
				setImmediate(() => exit(null, "SIGTERM"));
				return true;
			});
			if (lint && lintStarts === 1) noteFirst();
			else
				setImmediate(() => {
					if (lint) child.stdout.emit("data", Buffer.from(linter.clean));
					// #6741: credo's second question, before it says clean.
					if (args[1] === "info")
						child.stdout.emit(
							"data",
							Buffer.from('{"config":{"files":["a.ex"]}}'),
						);
					exit(0, null);
				});
			return child;
		});
		/** Time out the first child, edit under another root, then let go. */
		const retried = async (between?: () => void) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const edit = dispatch(registry, dir, root("one"), true, linter.id);
			await first;
			await vi.advanceTimersByTimeAsync(31_000);
			await answered;
			await dispatch(registry, dir, root("two"), true, linter.id);
			between?.();
			release();
			await edit;
			await idle(dir, linter.id);
			return lintStarts;
		};
		return { retried };
	}

	it.skipIf(process.platform === "win32").each(LINTERS)(
		"starts $id once more after its own child timed out",
		async (linter) => {
			const run = await arrange(linter);
			expect(await run.retried()).toBe(2);
			expect(retryRows()).toContain([linter.id, "recovered"].join(":"));
		},
	);

	it.skipIf(process.platform === "win32")(
		"starts nothing after another run's timeout cooled the linter down",
		async () => {
			const run = await arrange(LINTERS[0]);
			const another = () =>
				noteSpawnTimeout({
					tool: "phpstan",
					command: "phpstan",
					phase: "autofix",
				});
			expect(await run.retried(another)).toBe(1);
			expect(retryRows()).toContain("phpstan:exhausted");
		},
	);
});

describe("a cap-held retry replay keeps what it said (#6523 r11)", () => {
	function filler(dir: string, chars = 300): string {
		const file = path.join(dir, "filler.ts");
		fs.writeFileSync(file, "export const f = 1;\n");
		const prefix = "Unresolved from this turn — filler.ts:\n";
		const header = "🔴 STOP — filler blocker";
		const lines: string[] = [];
		let remaining = chars - prefix.length - header.length;
		while (remaining > 1) {
			const n = Math.min(100, remaining - 1);
			lines.push("x".repeat(n));
			remaining -= n + 1;
		}
		const summary = [
			header + "x".repeat(Math.max(0, remaining)),
			...lines,
		].join("\n");
		runtime.blockers.recordInlineBlockers(
			file,
			summary,
			runtime.nextWriteIndex(),
			["eslint"],
			[1],
		);
		return file;
	}

	function retryAnswers(
		answer: (
			ctx: ReturnType<typeof createDispatchContext>,
			run: number,
		) => RunnerResult | Promise<RunnerResult>,
		timeoutMs?: number,
	) {
		const state = { starts: 0 };
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				...(timeoutMs && { timeoutMs }),
				run: async (ctx) => {
					state.starts += 1;
					if (state.starts === 1) {
						await safeSpawnAsync(process.execPath, ["lint"], {
							timeout: 40,
						});
						return { status: "skipped", diagnostics: [], semantic: "none" };
					}
					return answer(ctx, state.starts);
				},
			}),
		);
		return { state, registry };
	}

	it("keeps a cap-held partial retry a gap with its reason and older blocker", async () => {
		const dir = project();
		const file = write(dir);
		const bytes = fs.readFileSync(file);
		const oldBlocker = {
			...rowOf(file, "OLD-BLOCK", "error", 1, "blocking"),
			runnerId: RUNNER,
		};
		runtime.blockers.recordInlineBlockers(
			file,
			"OLD-BLOCK",
			undefined,
			[RUNNER],
			[1],
			{ size: bytes.length, sha256: hashContentBytes(bytes) },
			[oldBlocker],
			undefined,
			Date.now() - 10_000,
			SESSION,
		);
		const { registry } = retryAnswers((ctx) => ({
			status: "failed",
			failureKind: "parser_error",
			failureMessage: "exited 1",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "R11-PART")],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 330;
		try {
			await handleTurnEndOnly(dir);
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			cap.maxChars = saved;
			const delivered = await turnEnd(dir);
			expect(delivered).toContain(
				"Deferred runner slow-lint retry, a.ts: The retry did not finish: exited 1. This file is not checked.",
			);
			expect(delivered).toContain("R11-PART");
			expect(delivered).not.toContain("retry, undefined");
			expect(delivered).not.toContain("checked clean");
			expect(delivered.match(/Deferred runner slow-lint retry/g)).toHaveLength(
				1,
			);
			expect(runtime.blockers.getInlineBlockerDiagnostics(file)).toHaveLength(
				1,
			);
		} finally {
			cap.maxChars = saved;
		}
	});

	it("keeps a cap-held no-new-findings closing line", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "R11-OLD")],
		}));
		await dispatch(registry, dir, file, true, RUNNER, {
			prepare(facts, ctx) {
				facts.setBoundedSessionFact(deltaBaselineFactKey(ctx.filePath), [
					rowOf(ctx.filePath, "R11-OLD"),
				]);
			},
		});
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 330;
		try {
			await handleTurnEndOnly(dir);
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			const delivered = await turnEnd(dir);
			expect(delivered).toContain("a.ts: no new findings");
			expect(delivered).not.toContain("checked clean");
		} finally {
			cap.maxChars = saved;
		}
	});

	it("keeps a cap-held closing line through two holds", async () => {
		const dir = project();
		const file = write(dir);
		markDisposition(
			dir,
			{
				cwd: dir,
				filePath: path.resolve(file),
				tool: RUNNER,
				rule: "R11-SUPP",
				message: "R11-SUPP",
				line: 1,
				content: fs.readFileSync(file, "utf8"),
			},
			"suppress",
		);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "R11-SUPP")],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 330;
		try {
			await handleTurnEndOnly(dir);
			runtime.beginTurn();
			await handleTurnEndOnly(dir);
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			const delivered = await turnEnd(dir);
			expect(delivered).toContain("1 finding suppressed by your marks");
			expect(delivered).not.toContain("checked clean");
		} finally {
			cap.maxChars = saved;
		}
	});

	it("says no second closing line when a printed row already closed the retry", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				rowOf(ctx.filePath, "R12-ROW1", "warning", 1),
				rowOf(ctx.filePath, "R12-ROW2", "warning", 2),
			],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 430;
		try {
			await handleTurnEndOnly(dir);
			const first =
				consumeTurnEndFindings(cacheManager, dir, runtime)?.messages?.[0]
					?.content ?? "";
			expect(first).toContain("R12-ROW1");
			expect(first).not.toContain("R12-ROW2");
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			cap.maxChars = saved;
			stamp(file, 2_000);
			const delivered = await turnEnd(dir);
			expect(delivered).not.toContain("Deferred runner slow-lint retry");
			expect(delivered).not.toContain("the file changed, so it is not checked");
		} finally {
			cap.maxChars = saved;
		}
	});

	it("still says the owed closing line when the cap held every row", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [rowOf(ctx.filePath, "R12-HELD", "warning", 1)],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 330;
		try {
			await handleTurnEndOnly(dir);
			const first =
				consumeTurnEndFindings(cacheManager, dir, runtime)?.messages?.[0]
					?.content ?? "";
			expect(first).not.toContain("R12-HELD");
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			cap.maxChars = saved;
			stamp(file, 2_000);
			const delivered = await turnEnd(dir);
			expect(delivered).toContain(
				"a.ts: the file changed, so it is not checked",
			);
		} finally {
			cap.maxChars = saved;
		}
	});

	it("keeps the retry closed through another held replay", async () => {
		const dir = project();
		const file = write(dir);
		const { registry } = retryAnswers((ctx) => ({
			status: "succeeded",
			semantic: "warning",
			diagnostics: [
				rowOf(ctx.filePath, "R12-KEEP1", "warning", 1),
				rowOf(ctx.filePath, "R12-KEEP2", "warning", 2),
			],
		}));
		await dispatch(registry, dir, file);
		await idle(dir);
		const fillerFile = filler(dir, 300);
		const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
		const saved = cap.maxChars;
		cap.maxChars = 430;
		try {
			await handleTurnEndOnly(dir);
			const first =
				consumeTurnEndFindings(cacheManager, dir, runtime)?.messages?.[0]
					?.content ?? "";
			expect(first).toContain("R12-KEEP1");
			runtime.beginTurn();
			cap.maxChars = 330;
			await handleTurnEndOnly(dir);
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			cap.maxChars = saved;
			stamp(file, 2_000);
			const delivered = await turnEnd(dir);
			expect(delivered).not.toContain("Deferred runner slow-lint retry");
			expect(delivered).not.toContain("the file changed, so it is not checked");
		} finally {
			cap.maxChars = saved;
		}
	});

	it.each([10, 90])(
		"keeps a partial retry's findings when it settles %ims around the dispatcher deadline",
		async (delayMs) => {
			const dir = project();
			const file = write(dir);
			const { registry } = retryAnswers(async (ctx) => {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				return {
					status: "failed",
					failureKind: "parser_error",
					failureMessage: "exited 1",
					semantic: "warning",
					diagnostics: [rowOf(ctx.filePath, "R11-LATE-PART")],
				};
			}, 60);
			await dispatch(registry, dir, file);
			await idle(dir);
			const delivered = await turnEnd(dir);
			expect(delivered).toContain("R11-LATE-PART");
			expect(delivered).toContain(
				"Deferred runner slow-lint retry, a.ts: The retry did not finish: exited 1. This file is not checked.",
			);
			expect(delivered).not.toContain("timed out after");
			expect(delivered).not.toContain("checked clean");
		},
	);

	describe("a replay never decides a retry's blocker (#6523 r13)", () => {
		const BLOCK = "R13-BLOCK";
		const ADV = "R13-ADV";

		async function retryWithHeldAdvisory() {
			const dir = project();
			const file = write(dir);
			const { registry } = retryAnswers((ctx) => ({
				status: "succeeded",
				semantic: "blocking",
				diagnostics: [
					rowOf(ctx.filePath, BLOCK, "error", 1, "blocking"),
					rowOf(ctx.filePath, ADV, "warning", 2),
				],
			}));
			await dispatch(registry, dir, file);
			await idle(dir);
			const fillerFile = filler(dir, 300);
			const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
			const saved = cap.maxChars;
			cap.maxChars = 330;
			try {
				await handleTurnEndOnly(dir);
				consumeTurnEndFindings(cacheManager, dir, runtime);
			} finally {
				cap.maxChars = saved;
			}
			return { dir, file, fillerFile, registry };
		}

		it("does not retire the retry's blocker when the commit gate peeks at a held advisory replay", async () => {
			const { dir, file } = await retryWithHeldAdvisory();
			expect(pendingRunnerFindingsSize()).toBe(1);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain(BLOCK);
			const gate = evaluateGitGuard(runtime, cacheManager, dir);
			expect(gate.block).toBe(true);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain(BLOCK);
		});

		it("does not retire the retry's blocker at the next turn end when only the held advisory replays", async () => {
			const { dir, file, fillerFile } = await retryWithHeldAdvisory();
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			await turnEnd(dir);
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain(BLOCK);
			expect(evaluateGitGuard(runtime, cacheManager, dir).block).toBe(true);
		});

		it("does not retire a collect-later blocker when only the held advisory replays", async () => {
			const dir = project();
			const file = write(dir);
			const fillerFile = filler(dir, 300);
			const blocker = rowOf(file, "R13-COLLECT-BLOCK", "error", 1, "blocking");
			const advisory = rowOf(file, "R13-COLLECT-ADV", "warning", 2);
			deferRunnerFindings({
				filePath: file,
				cwd: dir,
				projectRoot: dir,
				runnerId: RUNNER,
				markedAtMs: Date.now(),
				promise: Promise.resolve({
					status: "succeeded",
					semantic: "blocking",
					diagnostics: [blocker, advisory],
				}),
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			const cap = RUNTIME_CONFIG.turnEnd as { maxChars: number };
			const saved = cap.maxChars;
			cap.maxChars = 330;
			try {
				await handleTurnEndOnly(dir);
				consumeTurnEndFindings(cacheManager, dir, runtime);
			} finally {
				cap.maxChars = saved;
			}
			expect(pendingRunnerFindingsSize()).toBe(1);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain("R13-COLLECT-BLOCK");
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			expect(evaluateGitGuard(runtime, cacheManager, dir).block).toBe(true);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain("R13-COLLECT-BLOCK");
			await turnEnd(dir);
			expect(pendingRunnerFindingsSize()).toBe(0);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain("R13-COLLECT-BLOCK");
		});

		it("still retires the blocker when the next full run no longer reports it", async () => {
			const { dir, file, fillerFile } = await retryWithHeldAdvisory();
			runtime.beginTurn();
			runtime.blockers.clearInlineBlockers(
				fillerFile,
				runtime.nextWriteIndex(),
			);
			await turnEnd(dir);
			expect(
				runtime.blockers
					.getInlineBlockerDiagnostics(file)
					?.map((d) => d.message),
			).toContain(BLOCK);
			deferRunnerFindings({
				filePath: file,
				cwd: dir,
				projectRoot: dir,
				runnerId: RUNNER,
				markedAtMs: Date.now(),
				promise: Promise.resolve({
					status: "succeeded",
					diagnostics: [],
					semantic: "none",
				}),
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			await turnEnd(dir);
			expect(
				runtime.blockers.getInlineBlockerDiagnostics(file),
			).toBeUndefined();
		});
	});
});

describe("a reserved retry keeps the root that announced it (#6523 r12)", () => {
	it("runs no second child in the destination root while the retry waits on the first root's queue", async () => {
		const dirA = project();
		const dirB = project();
		const a1 = write(dirA, "a1.ts");
		const b1 = write(dirB, "b1.ts");
		const b2 = write(dirB, "b2.ts");
		const active = { b: 0, maxB: 0, runs: [] as string[] };
		let b1Started!: () => void;
		const b1Spawned = new Promise<void>((resolve) => (b1Started = resolve));
		let a1TimedOut!: () => void;
		const a1Timed = new Promise<void>((resolve) => (a1TimedOut = resolve));
		let releaseA1!: () => void;
		const a1Gate = new Promise<void>((resolve) => (releaseA1 = resolve));
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: RUNNER,
				appliesTo: ["jsts"],
				priority: 1,
				run: async (ctx) => {
					const base = path.basename(ctx.filePath);
					active.runs.push(base);
					const inB = path
						.resolve(ctx.filePath)
						.startsWith(path.resolve(dirB) + path.sep);
					if (inB) {
						active.b += 1;
						active.maxB = Math.max(active.maxB, active.b);
					}
					const timeout = base === "b1.ts" ? 700 : 40;
					if (base === "b1.ts") b1Started();
					try {
						await safeSpawnAsync(process.execPath, ["lint"], { timeout });
					} finally {
						if (inB) active.b -= 1;
					}
					if (base === "a1.ts") {
						a1TimedOut();
						await a1Gate;
					}
					return { status: "skipped", diagnostics: [], semantic: "none" };
				},
			}),
		);
		const pB1 = dispatch(registry, dirB, b1);
		await b1Spawned;
		const pA1 = dispatch(registry, dirA, a1);
		await a1Timed;
		await dispatch(registry, dirB, b2);
		releaseA1();
		await pA1;
		await idle(dirA);
		await pB1;
		expect(active.maxB).toBe(1);
		expect(active.runs.filter((name) => name === "a1.ts")).toHaveLength(2);
		expect(retryRows()).toContain(`${RUNNER}:kept-root`);
	}, 15_000);
});
