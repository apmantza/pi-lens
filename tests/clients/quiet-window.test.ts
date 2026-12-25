import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withPlatform } from "../support/platform-stub.js";
import { observeTimerRelease } from "../support/timer-release.js";
import { removeTempDirSync } from "./test-utils.js";
import {
	readInstanceRegistry,
	recordLspChild,
	registerInstance,
	updateHeartbeat,
} from "../../clients/instance-registry.js";
import { __resetCpuHistoryForTests } from "../../clients/resource-sampler.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	_resetBuiltinQuietWindowRegistrationForTests,
	_resetQuietWindowEnabledForTests,
	_resetQuietWindowTasksForTests,
	isQuietWindowEnabled,
	quietWindowWaitMs,
	registerBuiltinQuietWindowTasks,
	registerQuietWindowTask,
	runQuietWindow,
} from "../../clients/quiet-window.js";

/** When set, answers the sampler's `/proc/<pid>/stat` reads. */
let fakeCpuTicks: (() => number) | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: async (...args: Parameters<typeof actual.readFile>) => {
			const pid = /^\/proc\/(\d+)\/stat$/.exec(String(args[0]))?.[1];
			if (!fakeCpuTicks || !pid) return actual.readFile(...args);
			// Fields after `comm`: utime is the 12th, starttime the 20th, rss the 22nd.
			return `${pid} (server) S ${"0 ".repeat(10)}${fakeCpuTicks()} 0 0 0 0 0 0 0 100 0 2`;
		},
	};
});

describe("quiet-window", () => {
	const originalEnabledEnv = process.env.PI_LENS_QUIET_WINDOW;
	const originalWaitEnv = process.env.PI_LENS_QUIET_WINDOW_WAIT_MS;
	let home: string;
	let previousHome: string | undefined;

	beforeEach(() => {
		// The heartbeat task writes the instance registry under this home.
		home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-quiet-"));
		previousHome = process.env.PI_LENS_HOME;
		process.env.PI_LENS_HOME = home;
		_resetQuietWindowTasksForTests();
		_resetQuietWindowEnabledForTests();
		_resetBuiltinQuietWindowRegistrationForTests();
		delete process.env.PI_LENS_QUIET_WINDOW;
		delete process.env.PI_LENS_QUIET_WINDOW_WAIT_MS;
	});

	afterEach(() => {
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
		removeTempDirSync(home);
		if (originalEnabledEnv === undefined) {
			delete process.env.PI_LENS_QUIET_WINDOW;
		} else {
			process.env.PI_LENS_QUIET_WINDOW = originalEnabledEnv;
		}
		if (originalWaitEnv === undefined) {
			delete process.env.PI_LENS_QUIET_WINDOW_WAIT_MS;
		} else {
			process.env.PI_LENS_QUIET_WINDOW_WAIT_MS = originalWaitEnv;
		}
		_resetQuietWindowTasksForTests();
		_resetQuietWindowEnabledForTests();
		_resetBuiltinQuietWindowRegistrationForTests();
	});

	it("runs registered tasks sequentially in registration order", async () => {
		const order: string[] = [];
		registerQuietWindowTask("first", async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			order.push("first");
		});
		registerQuietWindowTask("second", () => {
			order.push("second");
		});

		const dbg = vi.fn();
		await runQuietWindow({
			runtime: new RuntimeCoordinator(),
			dbg,
			cwd: "/tmp/proj",
		});

		expect(order).toEqual(["first", "second"]);
	});

	it("passes the settled session and activation owner to each task", async () => {
		const task = vi.fn();
		registerQuietWindowTask("owner-aware", task);
		const runtime = new RuntimeCoordinator();

		await runQuietWindow({
			runtime,
			dbg: vi.fn(),
			cwd: "/tmp/proj",
			sessionId: "session-a",
			ownerId: "activation-a",
		});

		expect(task).toHaveBeenCalledWith({
			runtime,
			cwd: "/tmp/proj",
			sessionId: "session-a",
			ownerId: "activation-a",
			// #3499: the current session's generation, captured when the task starts.
			sessionGeneration: expect.objectContaining({
				generation: runtime.sessionGeneration,
			}),
		});
	});

	it("skips re-entrantly when a run is already in progress, without queuing", async () => {
		let releaseFirst: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let secondTaskRan = false;

		registerQuietWindowTask("blocking", async () => {
			await gate;
		});

		const dbg = vi.fn();
		const runtime = new RuntimeCoordinator();

		const firstRun = runQuietWindow({ runtime, dbg });
		// Give the first run a tick to set the in-progress flag.
		await new Promise((resolve) => setImmediate(resolve));

		const secondRun = runQuietWindow({ runtime, dbg }).then(() => {
			secondTaskRan = true;
		});

		releaseFirst?.();
		await firstRun;
		await secondRun;

		expect(secondTaskRan).toBe(true);
		expect(
			dbg.mock.calls.some((call) =>
				String(call[0]).includes(
					"skipping — a previous run is still in progress",
				),
			),
		).toBe(true);
	});

	it("is a no-op under the kill switch PI_LENS_QUIET_WINDOW=0", async () => {
		process.env.PI_LENS_QUIET_WINDOW = "0";
		_resetQuietWindowEnabledForTests();
		expect(isQuietWindowEnabled()).toBe(false);

		const taskFn = vi.fn();
		registerQuietWindowTask("should-not-run", taskFn);

		await runQuietWindow({ runtime: new RuntimeCoordinator(), dbg: vi.fn() });

		expect(taskFn).not.toHaveBeenCalled();
	});

	it("isolates task failures — one throwing task does not prevent the rest from running", async () => {
		const order: string[] = [];
		registerQuietWindowTask("throws", () => {
			order.push("throws");
			throw new Error("boom");
		});
		registerQuietWindowTask("after", () => {
			order.push("after");
		});

		const dbg = vi.fn();
		await expect(
			runQuietWindow({ runtime: new RuntimeCoordinator(), dbg }),
		).resolves.toBeUndefined();

		expect(order).toEqual(["throws", "after"]);
		expect(
			dbg.mock.calls.some((call) =>
				String(call[0]).includes('task "throws" failed'),
			),
		).toBe(true);
	});

	describe("quietWindowWaitMs env parsing", () => {
		it("falls back to the 15000ms default when unset", () => {
			expect(quietWindowWaitMs()).toBe(15_000);
		});

		it("accepts a valid positive override", () => {
			process.env.PI_LENS_QUIET_WINDOW_WAIT_MS = "20000";
			expect(quietWindowWaitMs()).toBe(20_000);
		});

		it("rejects non-finite / non-positive values and falls back to the default", () => {
			for (const bad of ["not-a-number", "-5", "0", "NaN", "Infinity"]) {
				process.env.PI_LENS_QUIET_WINDOW_WAIT_MS = bad;
				expect(quietWindowWaitMs()).toBe(15_000);
			}
		});
	});

	it("logs a quiet_window phase entry shaped with per-task name/durationMs/ok", async () => {
		const latencyLogger = await import("../../clients/latency-logger.js");
		const spy = vi.spyOn(latencyLogger, "logLatency");

		registerQuietWindowTask("ok-task", () => {});
		registerQuietWindowTask("bad-task", () => {
			throw new Error("nope");
		});

		await runQuietWindow({ runtime: new RuntimeCoordinator(), dbg: vi.fn() });

		expect(spy).toHaveBeenCalledTimes(1);
		const entry = spy.mock.calls[0][0];
		expect(entry.phase).toBe("quiet_window");
		expect(typeof entry.durationMs).toBe("number");
		const tasks = (entry.metadata as { tasks?: Array<Record<string, unknown>> })
			?.tasks;
		expect(tasks).toEqual([
			{ name: "ok-task", durationMs: expect.any(Number), ok: true },
			{ name: "bad-task", durationMs: expect.any(Number), ok: false },
		]);

		spy.mockRestore();
	});

	describe("registerBuiltinQuietWindowTasks", () => {
		it("registers the cascade-settle and heartbeat tasks exactly once (idempotent)", async () => {
			const runtime = new RuntimeCoordinator();
			const settleSpy = vi.spyOn(runtime, "settleCascadeRuns");

			registerBuiltinQuietWindowTasks(() => runtime);
			registerBuiltinQuietWindowTasks(() => runtime); // second call must be a no-op

			await runQuietWindow({ runtime, dbg: vi.fn() });

			expect(settleSpy).toHaveBeenCalledTimes(1);
		});

		// Shape 4 (#1097): the heartbeat's resource sample is raced against a
		// 2000 ms budget (`HEARTBEAT_SAMPLE_TIMEOUT_MS`); a sample that lands first
		// must release that timer, or every quiet window leaves a REF'd 2 s tail
		// that keeps a one-shot `pi --print` process alive after `agent_settled`.
		it("releases the heartbeat sample's budget timer once the sample lands", async () => {
			const observer = observeTimerRelease(2000);
			try {
				const runtime = new RuntimeCoordinator();
				registerBuiltinQuietWindowTasks(() => runtime);
				await runQuietWindow({ runtime, dbg: vi.fn() });
				expect(observer.armed()).toHaveLength(1);
				expect(observer.unreleased()).toEqual([]);
			} finally {
				observer.restore();
			}
		});

		// #6156: a baseline-only row has no rate; writing its 0 would show a busy
		// server as idle.
		it("keeps the recorded CPU when the heartbeat only seeds a baseline, then records the next rate", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			__resetCpuHistoryForTests();
			let ticks = 100;
			fakeCpuTicks = () => ticks;
			try {
				await registerInstance(home);
				await recordLspChild({
					pid: 4001,
					serverId: "typescript",
					command: "tsserver",
				});
				await updateHeartbeat({
					cpuPercent: 20,
					childUsage: { 4001: { rssBytes: 1, cpuPercent: 8 } },
				});
				const runtime = new RuntimeCoordinator();
				registerBuiltinQuietWindowTasks(() => runtime);
				const heartbeat = async () => {
					await withPlatform("linux", () =>
						runQuietWindow({ runtime, dbg: vi.fn() }),
					);
					const [self] = await readInstanceRegistry();
					return { host: self.cpuPercent, child: self.lspChildren[0] };
				};

				const seeded = await heartbeat();
				expect(seeded.host).toBe(20);
				expect(seeded.child.cpuPercent).toBe(8);
				// The row's memory is real, so it is still recorded.
				expect(seeded.child.rssBytes).toBeGreaterThan(1);

				vi.setSystemTime(Date.now() + 1_000);
				ticks += 50;
				const rated = await heartbeat();
				expect(rated.host).toBeCloseTo(50);
				expect(rated.child.cpuPercent).toBeCloseTo(50);
			} finally {
				fakeCpuTicks = undefined;
				__resetCpuHistoryForTests();
				vi.useRealTimers();
			}
		});
	});
});
