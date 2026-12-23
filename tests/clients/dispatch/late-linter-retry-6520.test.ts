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
import { makeFakeChild } from "../../support/fake-child.js";

const spawnMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: (...args: unknown[]) => spawnMock(...args),
}));

const { CacheManager } = await import("../../../clients/cache-manager.js");
const { noteCascadeWrite } = await import("../../../clients/cascade-format.js");
const { getDegradationSummary, resetDegradationLedger } =
	await import("../../../clients/degradation-ledger.js");
const { flightTail, resetObservedRunnerLatency, runnerFlightKey } =
	await import("../../../clients/dispatch/collect-later-tier.js");
const {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} = await import("../../../clients/dispatch/dispatcher.js");
const { FactStore } = await import("../../../clients/dispatch/fact-store.js");
const { resetPendingRunnerFindings } =
	await import("../../../clients/dispatch/pending-runner-findings.js");
const { consumeTurnEndFindings } =
	await import("../../../clients/runtime-context.js");
const { RuntimeCoordinator } =
	await import("../../../clients/runtime-coordinator.js");
const { handleTurnEnd } = await import("../../../clients/runtime-turn.js");
const { safeSpawnAsync } = await import("../../../clients/safe-spawn.js");
const { isInSpawnTimeoutCooldown, resetSpawnTimeoutCooldowns } =
	await import("../../../clients/spawn-timeout-cooldown.js");
const { asRunner } = await import("../../support/runner-double.js");
const { setupTestEnvironment } = await import("../test-utils.js");

const { hashContentBytes } = await import("../../../clients/content-stamp.js");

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
	spawnMock.mockReset();
	spawnMock.mockImplementation(() => {
		const child = makeFakeChild();
		const plan = children.shift() ?? "hang";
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

const CLEAN = { status: "succeeded", diagnostics: [], semantic: "none" };

function found(file: string) {
	return {
		status: "succeeded",
		diagnostics: [finding(file)],
		semantic: "warning",
	};
}

async function dispatch(
	registry: InstanceType<typeof RunnerRegistry>,
	dir: string,
	file: string,
	postWrite = true,
) {
	const ctx = createDispatchContext(
		file,
		dir,
		{ getFlag: () => false },
		new FactStore(),
	);
	writeIndex += 1;
	if (postWrite)
		Object.defineProperty(ctx, "writeIndex", { value: writeIndex });
	Object.defineProperty(ctx, "sessionId", { value: SESSION });
	runtime.bumpFileSeq(file);
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		dir,
		SESSION,
	);
	noteCascadeWrite(file, ["lsp"]);
	return dispatchForFile(ctx, [{ mode: "all", runnerIds: [RUNNER] }], registry);
}

async function turnEnd(cwd: string): Promise<string> {
	await handleTurnEnd({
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
	} as any);
	return (
		consumeTurnEndFindings(cacheManager, cwd, runtime)?.messages?.[0]
			?.content ?? ""
	);
}

/** Wait until no run of the runner is in flight or queued for the project. */
async function idle(dir: string): Promise<void> {
	const key = runnerFlightKey(dir, RUNNER);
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
async function timedOutAndHeld(dir: string, file: string) {
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	let timedOut!: () => void;
	const spawnedOut = new Promise<void>((resolve) => (timedOut = resolve));
	const runner = spawning(() => {
		timedOut();
		return held;
	});
	const edit = dispatch(runner.registry, dir, file);
	await spawnedOut;
	return {
		...runner,
		release: async () => {
			release();
			await edit;
			await idle(dir);
		},
	};
}

/** A runner that runs a real `safeSpawnAsync` child with a 40 ms budget. */
function spawning(afterSpawn?: () => Promise<void>) {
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
				const spawned = await safeSpawnAsync(process.execPath, ["lint"], {
					timeout: 40,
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
		await dispatch(registry, dir, second);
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
		expect(await turnEnd(dir)).toContain("late finding");
		// The success cleared the negative verdict.
		expect(isInSpawnTimeoutCooldown(RUNNER)).toBe(false);
		expect(retryRows()).toEqual([
			"slow-lint:recovered",
			"slow-lint:reserved",
			"slow-lint:started",
		]);
	});

	it("ends after a second timeout: no third attempt, across project roots", async () => {
		const dir = project();
		const { state, registry } = spawning();
		await dispatch(registry, dir, write(dir));
		await idle(dir);
		expect(await turnEnd(dir)).toContain(EXHAUSTED);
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
