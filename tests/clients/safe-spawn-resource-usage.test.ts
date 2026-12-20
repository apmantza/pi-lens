/**
 * #620 — `safeSpawnAsync` brackets every spawn with a CPU/RSS poll
 * (`startSpawnUsageSampler`, started right after `spawn()`, stopped in the
 * "close"/"error" handlers) and logs the resulting peak/average usage into
 * the existing per-runner latency.log phase entries.
 *
 * The sampling internals (peak/average math, descendant-pid BFS, pidusage
 * batching) are unit-tested in isolation in
 * tests/clients/resource-sampler.test.ts. This file tests the WIRING only:
 * that safeSpawnAsync starts the sampler at the right moment, stops it
 * exactly once per spawn, surfaces `resourceUsage` on the resolved
 * `SpawnResult`, and logs it — via a fully mocked resource-sampler (so this
 * test never touches real pidusage/process tables) while still exercising a
 * real, tiny `node -e` child process end to end.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

const stopMock = vi.fn();
const startSpawnUsageSamplerMock = vi.fn(
	(
		_pid: number | undefined,
		_intervalMs?: number,
		_lifetimeCapMs?: number,
	) => ({
		stop: stopMock,
	}),
);
vi.mock("../../clients/resource-sampler.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/resource-sampler.js")>();
	return {
		...actual,
		startSpawnUsageSampler: (
			pid: number | undefined,
			intervalMs?: number,
			lifetimeCapMs?: number,
		) => startSpawnUsageSamplerMock(pid, intervalMs, lifetimeCapMs),
	};
});

const logLatencyMock = vi.fn();
vi.mock("../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal()),
	logLatency: (...args: unknown[]) => logLatencyMock(...args),
}));

const { safeSpawnAsync } = await import("../../clients/safe-spawn.js");

const NODE = process.execPath;
const EXIT_OK = ["-e", "process.exit(0)"];

describe("safeSpawnAsync resource-usage bracketing (#620)", () => {
	beforeEach(() => {
		startSpawnUsageSamplerMock.mockClear();
		stopMock.mockReset();
		logLatencyMock.mockClear();
		resetDegradationLedger();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("starts the sampler right after spawn, with the child's pid and a cap from THIS spawn's deadline (#2968)", async () => {
		// #2968 recurrence: the sampler's only stop was the child's own settle,
		// so a child that never exits (a hung `.cmd` shim that survives
		// `taskkill /F /T`) polled for hours — 234 live powershell/taskkill
		// processes in the report. The polling bound has to come from the
		// deadline safe-spawn actually computed for THIS spawn, not from a
		// constant that knows nothing about the caller's timeout.
		//
		// The cap assertion rides on this spawn rather than its own: every real
		// child in this file is one more `real-process-spawn` hit against
		// tests/support/flake-shape-baseline.json, and a fix does not widen that
		// baseline for a test it wrote.
		stopMock.mockReturnValue(null);
		const result = await safeSpawnAsync(NODE, EXIT_OK, { timeout: 12_000 });

		expect(startSpawnUsageSamplerMock).toHaveBeenCalledTimes(1);
		const [pidArg, intervalMsArg, lifetimeCapMsArg] =
			startSpawnUsageSamplerMock.mock.calls[0];
		expect(typeof pidArg).toBe("number");
		// The cadence stays the sampler's own default; only the deadline is
		// safe-spawn's to supply.
		expect(intervalMsArg).toBeUndefined();
		// 12s timeout + the 5s teardown grace (SIGTERM, its 1s SIGKILL
		// escalation, then at most 2s of pipe-idle wait).
		expect(lifetimeCapMsArg).toBe(17_000);
		expect(result.status).toBe(0);
	});

	it("stops the sampler exactly once, attaches resourceUsage, and logs it with the command + summary when a sample landed", async () => {
		const summary = {
			sampleCount: 3,
			avgCpuPercent: 15,
			peakCpuPercent: 40,
			avgRssBytes: 1e7,
			peakRssBytes: 2e7,
		};
		stopMock.mockReturnValue(summary);

		const result = await safeSpawnAsync(NODE, EXIT_OK, {
			resourceLabel: "fake-runner",
		});

		expect(stopMock).toHaveBeenCalledTimes(1);
		expect(result.resourceUsage).toEqual(summary);
		expect(logLatencyMock).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "phase",
				phase: "spawn_resource_usage",
				durationMs: 0,
				metadata: expect.objectContaining({
					command: "fake-runner",
					...summary,
					elapsedMs: expect.any(Number),
				}),
			}),
		);
	});

	it("leaves resourceUsage undefined (never a fabricated reading) and does not log when the sampler got zero samples or could not start", async () => {
		stopMock.mockReturnValue(null);

		const result = await safeSpawnAsync(NODE, EXIT_OK);

		expect(result.resourceUsage).toBeUndefined();
		expect(logLatencyMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ phase: "spawn_resource_usage" }),
		);
	});

	it("logs an explicit unsampled row with sampleCount 0 and records a degradation only for an unavailable reason", async () => {
		for (const reason of ["short-lived", "disabled", "unavailable"] as const) {
			logLatencyMock.mockClear();
			resetDegradationLedger();
			stopMock.mockReturnValue({ sampleCount: 0, reason });
			const resourceLabel = `fake-runner-${reason}`;

			const result = await safeSpawnAsync(NODE, EXIT_OK, { resourceLabel });

			expect(result.resourceUsage).toBeUndefined();
			expect(logLatencyMock).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "phase",
					phase: "spawn_resource_usage",
					durationMs: 0,
					metadata: expect.objectContaining({
						command: resourceLabel,
						sampleCount: 0,
						reason,
						outcome: "exited",
						elapsedMs: expect.any(Number),
					}),
				}),
			);
			const logged = logLatencyMock.mock.calls.find(
				(call) =>
					(call[0] as { phase?: string }).phase === "spawn_resource_usage",
			)?.[0] as {
				durationMs?: number;
				metadata?: { elapsedMs?: number; [key: string]: unknown };
			};
			expect(logged.durationMs).toBe(0);
			expect(logged.metadata?.elapsedMs).toBeGreaterThan(0);
			expect(logged.metadata).not.toHaveProperty("avgCpuPercent");
			expect(logged.metadata).not.toHaveProperty("peakRssBytes");
			const degradation = getDegradationSummary().find(
				(group) => group.kind === "spawn-usage-unsampled",
			);
			if (reason === "unavailable") {
				expect(degradation).toMatchObject({
					count: 1,
					latestReasons: [{ subject: "unavailable" }],
				});
			} else {
				expect(degradation).toBeUndefined();
			}
		}
	});

	it("resourceLabel defaults to the bare command name when not supplied", async () => {
		stopMock.mockReturnValue({
			sampleCount: 1,
			avgCpuPercent: 1,
			peakCpuPercent: 1,
			avgRssBytes: 1,
			peakRssBytes: 1,
		});

		await safeSpawnAsync(NODE, EXIT_OK);

		expect(logLatencyMock).toHaveBeenCalledWith(
			expect.objectContaining({
				metadata: expect.objectContaining({ command: NODE }),
			}),
		);
	});

	it("resolves cleanly for a non-existent command without ever starting the sampler", async () => {
		stopMock.mockReturnValue(null);
		const result = await safeSpawnAsync("this-command-does-not-exist-620", []);

		// #817: on Windows, command resolution (PATH+PATHEXT walk) now happens
		// BEFORE any process is spawned. An unresolvable command short-circuits
		// straight to an ENOENT-shaped SpawnResult.error — no child process ever
		// exists, so there is nothing for the CPU/RSS sampler to bracket; it
		// must not be started (and therefore never stopped) at all. On POSIX,
		// shell:false spawn fails to exec and surfaces via the "error" event,
		// which DOES start-then-stop the sampler around the failed attempt —
		// this assertion is Windows-specific behavior.
		if (process.platform === "win32") {
			expect(startSpawnUsageSamplerMock).not.toHaveBeenCalled();
			expect(stopMock).not.toHaveBeenCalled();
		} else {
			expect(stopMock).toHaveBeenCalledTimes(1);
		}
		expect(result.status !== 0 || result.error !== undefined).toBe(true);
	});

	it("a throwing startSpawnUsageSampler never breaks the spawn itself (belt-and-suspenders wrap in safe-spawn.ts)", async () => {
		startSpawnUsageSamplerMock.mockImplementationOnce(() => {
			throw new Error("sampler init failed");
		});

		const result = await safeSpawnAsync(NODE, EXIT_OK);
		expect(result.status).toBe(0);
		expect(result.resourceUsage).toBeUndefined();
	});

	it("a real child keeps its first post-baseline tick's RSS sample on baseline platforms and macOS's measured CPU on pidusage (#6358 review)", async () => {
		const actual = await vi.importActual<
			typeof import("../../clients/resource-sampler.js")
		>("../../clients/resource-sampler.js");
		const { startSpawnUsageSampler: realStart, UsageAccumulator } = actual;
		type StopResult = {
			sampleCount: number;
			reason?: string;
			avgCpuPercent?: number;
			peakCpuPercent?: number;
			avgRssBytes?: number;
			peakRssBytes?: number;
		};
		// The child stays alive until the sampler's first query has settled and
		// added its sample, then exits on a stdin sentinel: no wall-clock window
		// races a slow query (#6404 review Gl6S0).
		let resolveFirstSample!: () => void;
		const firstSample = new Promise<void>((resolve) => {
			resolveFirstSample = resolve;
		});
		const originalAddSample = UsageAccumulator.prototype.addSample;
		const addSampleSpy = vi
			.spyOn(UsageAccumulator.prototype, "addSample")
			.mockImplementation(function (
				this: InstanceType<typeof UsageAccumulator>,
				sample: Parameters<typeof originalAddSample>[0],
			) {
				originalAddSample.call(this, sample);
				resolveFirstSample();
			});
		// Delay readiness by 600ms to model a slow Node boot: the sampler starts
		// on the readiness signal, so its 750ms tick window does not depend on
		// boot time (#6404 Glv1K).
		const child = nodeSpawn(
			NODE,
			[
				"-e",
				'setTimeout(() => { process.stdout.write("ready"); process.stdin.once("data", () => process.exit(0)); }, 600)',
			],
			{ stdio: ["pipe", "pipe", "ignore"] },
		);
		const closed = new Promise<{ code: number | null }>((resolve) =>
			child.once("close", (exitCode) => resolve({ code: exitCode })),
		);
		const ready = new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.stdout?.once("data", () => resolve());
		});
		try {
			await ready;
			const sampler = realStart(child.pid, undefined, 30_000);
			await firstSample;
			child.stdin?.end("exit");
			const { code } = await closed;
			const result = sampler.stop() as StopResult | null;

			expect(code).toBe(0);
			expect(result?.sampleCount).toBe(1);
			expect(result?.avgRssBytes).toBeGreaterThan(0);
			if (process.platform === "linux" || process.platform === "win32") {
				// Linux /proc and Windows CIM seed a CPU baseline on the first tick.
				expect(result).not.toHaveProperty("avgCpuPercent");
				expect(result).not.toHaveProperty("peakCpuPercent");
			} else {
				// The macOS pidusage path reports a measured CPU rate immediately.
				expect(typeof result?.avgCpuPercent).toBe("number");
				expect(typeof result?.peakCpuPercent).toBe("number");
			}
			expect(result?.reason).toBeUndefined();
		} finally {
			addSampleSpy.mockRestore();
			if (child.exitCode === null && child.signalCode === null) child.kill();
		}
	}, 30_000);
});
// flake-shape: real-process-spawn — real child CPU and RSS samples prove usage bracketing around the spawn boundary
