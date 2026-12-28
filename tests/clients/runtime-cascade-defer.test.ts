import { describe, expect, it, vi } from "vitest";
import type { CascadeRun } from "../../clients/cascade-types.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

function run(
	filePath: string,
	skipReason?: CascadeRun["skipReason"],
): CascadeRun {
	return {
		filePath,
		result: undefined,
		neighborCount: 0,
		diagnosticCount: 0,
		skipReason: skipReason ?? "clean",
	};
}

describe("deferred cascade settle (#450)", () => {
	it("keeps overflow promises attached to the next drain", async () => {
		resetDegradationLedger();
		const runtime = new RuntimeCoordinator();
		for (let i = 0; i < 33; i++)
			runtime.appendCascadePromise(
				Promise.resolve(run(`${i}.ts`)),
				runtime.captureSessionGeneration(),
				"edit.ts",
			);
		await new Promise<void>((resolve) => queueMicrotask(resolve));
		const summary = getDegradationSummary();
		expect(summary.some((entry) => entry.kind === "cascade-pending-cap")).toBe(
			true,
		);
		const drained = runtime.consumeCascadeRuns();
		expect(drained).toHaveLength(1);
	});
	// #4907: Node arms a timer delay above 2^31-1 ms (24.8 days) as 1 ms. The
	// settle wait is `PI_LENS_CASCADE_SETTLE_WAIT_MS` at turn end and
	// `PI_LENS_QUIET_WINDOW_WAIT_MS` in the quiet window, so a 30-day value made
	// every carried-over compute read "timed out" after 1 ms.
	it("arms a thirty-day settle wait at the timer ceiling, not 1 ms", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.appendCascadePromise(
			Promise.resolve(run("a.ts")),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);
		const real = globalThis.setTimeout;
		const armed: Array<{ ms: number; timer: ReturnType<typeof setTimeout> }> =
			[];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			ms?: number,
		) => {
			const timer = real(handler, ms);
			armed.push({ ms: Number(ms), timer });
			return timer;
		}) as unknown as typeof setTimeout);
		try {
			await runtime.settleCascadeRuns(2_592_000_000);
		} finally {
			spy.mockRestore();
			for (const { timer } of armed) clearTimeout(timer);
		}

		const delays = armed.map(({ ms }) => ms);
		expect(delays).toContain(2_147_483_647);
		expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
	});
	// Recurrence: #4907 round 3 (Greptile tP5q, CodeRabbit). The settle wait
	// raced the cascades against a timer it never cleared. When the cascades won,
	// the timer stayed pending for the whole wait: 1 ms before the ceiling clamp,
	// up to 24.8 days after it, one per settle.
	it.each([
		["the cascades settle first", 0],
		["the wait runs out", 1],
	] as const)(
		"leaves no settle timer pending when %s",
		async (_label, timedOut) => {
			vi.useFakeTimers();
			try {
				// A cascade that never settles leaves only the settle timer to end the wait.
				const cascade =
					timedOut === 1
						? new Promise<CascadeRun>(() => {})
						: Promise.resolve(run("a.ts"));
				const runtime = new RuntimeCoordinator();
				runtime.appendCascadePromise(
					cascade,
					runtime.captureSessionGeneration(),
					"edit.ts",
				);
				const before = vi.getTimerCount();
				const settling = runtime.settleCascadeRuns(2_592_000_000);
				await vi.advanceTimersByTimeAsync(timedOut === 1 ? 2_147_483_647 : 0);
				await expect(settling).resolves.toMatchObject({ timedOut });
				expect(vi.getTimerCount()).toBe(before);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	// #6387: the pins the fold onto `withDeadline` has to keep.
	it("waits past the timer ceiling for a cascade that settles at 100 ms", async () => {
		vi.useFakeTimers();
		try {
			const runtime = new RuntimeCoordinator();
			runtime.appendCascadePromise(
				new Promise<CascadeRun>((resolve) =>
					setTimeout(() => resolve(run("a.ts")), 100),
				),
				runtime.captureSessionGeneration(),
				"edit.ts",
			);
			const settling = runtime.settleCascadeRuns(3_000_000_000);
			await vi.advanceTimersByTimeAsync(100);
			await expect(settling).resolves.toEqual({ settled: 1, timedOut: 0 });
		} finally {
			vi.useRealTimers();
		}
	});
	it("counts finished cascades as settled at a wait of 0 and re-parks a pending one", async () => {
		const runtime = new RuntimeCoordinator();
		let chained = Promise.resolve(run("chained.ts"));
		for (let hop = 0; hop < 20; hop++) chained = chained.then((r) => r);
		let release!: (r: CascadeRun) => void;
		const pending = new Promise<CascadeRun>((resolve) => {
			release = resolve;
		});
		for (const cascade of [Promise.resolve(run("done.ts")), chained, pending])
			runtime.appendCascadePromise(
				cascade,
				runtime.captureSessionGeneration(),
				"edit.ts",
			);
		await expect(runtime.settleCascadeRuns(0)).resolves.toEqual({
			settled: 2,
			timedOut: 1,
		});
		release(run("late.ts"));
		await expect(runtime.settleCascadeRuns(1000)).resolves.toEqual({
			settled: 1,
			timedOut: 0,
		});
	});
	it("does not hold the event loop open while it waits", async () => {
		// `getActiveResourcesInfo` leaves out unref'd timers.
		const timers = () =>
			process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
		const runtime = new RuntimeCoordinator();
		let release!: (r: CascadeRun) => void;
		runtime.appendCascadePromise(
			new Promise<CascadeRun>((resolve) => {
				release = resolve;
			}),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);
		const before = timers();
		const settling = runtime.settleCascadeRuns(1000);
		const during = timers();
		release(run("a.ts"));
		await settling;
		expect(during).toBe(before);
	});
	it("appends fulfilled runs and reports settled count", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.appendCascadePromise(
			Promise.resolve(run("a.ts")),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);
		runtime.appendCascadePromise(
			Promise.resolve(run("b.ts")),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);

		const { settled, timedOut } = await runtime.settleCascadeRuns(1000);
		expect(settled).toBe(2);
		expect(timedOut).toBe(0);

		const runs = runtime.consumeCascadeRuns();
		expect(runs.map((r) => r.filePath).sort()).toEqual(["a.ts", "b.ts"]);
	});

	it("carries a promise that resolves after the cap to the next settle", async () => {
		const runtime = new RuntimeCoordinator();
		let release!: (r: CascadeRun) => void;
		runtime.appendCascadePromise(
			new Promise<CascadeRun>((res) => {
				release = res;
			}),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);

		// Cap of 0ms: the pending promise cannot settle in time.
		const first = await runtime.settleCascadeRuns(0);
		expect(first.settled).toBe(0);
		expect(first.timedOut).toBe(1);
		expect(runtime.consumeCascadeRuns()).toHaveLength(0);

		// It is still parked; resolving it lets the next settle pick it up.
		release(run("late.ts"));
		const second = await runtime.settleCascadeRuns(1000);
		expect(second.settled).toBe(1);
		expect(runtime.consumeCascadeRuns().map((r) => r.filePath)).toEqual([
			"late.ts",
		]);
	});

	it("settles an error skip-run without an unhandled rejection", async () => {
		const runtime = new RuntimeCoordinator();
		// The pipeline guarantees the stored promise never rejects; a failed compute
		// resolves to an "error" skip-run. Model that here.
		const skip = Promise.reject(new Error("boom")).catch((): CascadeRun =>
			run("err.ts", "error"),
		);
		runtime.appendCascadePromise(
			skip,
			runtime.captureSessionGeneration(),
			"edit.ts",
		);

		const { settled } = await runtime.settleCascadeRuns(1000);
		expect(settled).toBe(1);
		const runs = runtime.consumeCascadeRuns();
		expect(runs[0]?.skipReason).toBe("error");
	});

	it("carries an in-flight compute ACROSS beginTurn to the next turn_end", async () => {
		// Pre-#450 a slow cascade was always awaited — findings were never lost.
		// A compute that outlives its turn's settle cap must therefore survive the
		// next beginTurn and surface at the following turn_end.
		const runtime = new RuntimeCoordinator();
		let release!: (r: CascadeRun) => void;
		runtime.appendCascadePromise(
			new Promise<CascadeRun>((res) => {
				release = res;
			}),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);
		const first = await runtime.settleCascadeRuns(0);
		expect(first.timedOut).toBe(1);

		runtime.beginTurn(); // next turn starts — pending compute must survive
		release(run("slow-graph.ts"));
		const second = await runtime.settleCascadeRuns(1000);
		expect(second.settled).toBe(1);
		expect(runtime.consumeCascadeRuns().map((r) => r.filePath)).toEqual([
			"slow-graph.ts",
		]);
	});

	it("drops pending promises on session reset", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.appendCascadePromise(
			new Promise<CascadeRun>(() => {
				// never resolves
			}),
			runtime.captureSessionGeneration(),
			"edit.ts",
		);
		runtime.resetForSession();
		const { settled, timedOut } = await runtime.settleCascadeRuns(0);
		expect(settled).toBe(0);
		expect(timedOut).toBe(0);
	});
	// #1443: a run appended AFTER a turn_end consumed (the quiet-window reconcile's
	// late re-injection) has never reached the agent — turn_start must carry it
	// instead of wiping it, and must carry it for exactly ONE turn.
	it("carries a post-consumption run across one turn boundary", () => {
		const runtime = new RuntimeCoordinator();
		runtime.beginTurn();
		expect(runtime.consumeCascadeRuns()).toHaveLength(0);
		runtime.appendCascadeRun(run("late-neighbor.ts"));

		runtime.beginTurn();
		const carried = runtime.consumeCascadeRuns();
		expect(carried.map((r) => r.filePath)).toEqual(["late-neighbor.ts"]);
		expect(carried[0]?.carriedTurns).toBe(1);

		// Consumed once: nothing is left to replay on the turn after that.
		runtime.beginTurn();
		expect(runtime.consumeCascadeRuns()).toHaveLength(0);
	});

	it("drops a carried run the NEXT turn_end never consumed (one-turn bound)", () => {
		const runtime = new RuntimeCoordinator();
		runtime.appendCascadeRun(run("never-consumed.ts"));

		runtime.beginTurn(); // carried once
		runtime.beginTurn(); // that turn_end never ran — drop, do not queue forever
		expect(runtime.consumeCascadeRuns()).toHaveLength(0);
	});

	it("clears carried runs on session reset", () => {
		const runtime = new RuntimeCoordinator();
		runtime.appendCascadeRun(run("late-neighbor.ts"));
		runtime.resetForSession();
		runtime.beginTurn();
		expect(runtime.consumeCascadeRuns()).toHaveLength(0);
	});
});
