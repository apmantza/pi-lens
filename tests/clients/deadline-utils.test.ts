/**
 * Characterization + unit tests for the consolidated timeout-race helper (#366).
 * These lock the exact semantics of the three copies folded into `withDeadline`
 * (reject on timeout, `withBudget`, and the deadline race that swallowed
 * rejections; the first and last are plain `withDeadline` options since #5550)
 * so the consolidation is provably behavior-preserving, and cover the two
 * latent bugs it fixed: `withBudget`'s missing late-rejection suppression and
 * the deadline race's uncleared timer.
 */

import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	bounded,
	combineAbortSignals,
	deadlineAfter,
	sleep,
	untilAborted,
	withBudget,
	withDeadline,
} from "../../clients/deadline-utils.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

const slow = <T>(value: T, ms: number): Promise<T> =>
	new Promise((resolve) => setTimeout(() => resolve(value), ms));
const slowReject = (message: string, ms: number): Promise<never> =>
	new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));

describe("withDeadline", () => {
	describe("reject-on-timeout mode (default)", () => {
		it("resolves the value when the promise wins", async () => {
			await expect(withDeadline(slow("ok", 5), { ms: 1000 })).resolves.toBe(
				"ok",
			);
		});
		it("rejects with a Timeout error when the timer wins", async () => {
			await expect(withDeadline(slow("x", 1000), { ms: 10 })).rejects.toThrow(
				/Timeout after 10ms/,
			);
		});
		it("propagates the promise's own rejection", async () => {
			await expect(
				withDeadline(slowReject("boom", 5), { ms: 1000 }),
			).rejects.toThrow("boom");
		});
		it("rejects immediately for a non-positive budget", async () => {
			await expect(withDeadline(slow("x", 50), { ms: 0 })).rejects.toThrow(
				/Timeout after/,
			);
		});
		it("uses a caller's typed timeout error when one is supplied", async () => {
			class TypedTimeout extends Error {
				readonly timeoutMs: number;
				constructor(ms: number) {
					super(`typed timeout ${ms}`);
					this.timeoutMs = ms;
				}
			}
			const rejection = withDeadline(slow("x", 1000), {
				ms: 10,
				timeoutError: (ms) => new TypedTimeout(ms),
			});
			await expect(rejection).rejects.toBeInstanceOf(TypedTimeout);
			await expect(rejection).rejects.toMatchObject({ timeoutMs: 10 });
		});
	});

	describe("resolve-undefined-on-timeout mode", () => {
		it("resolves undefined when the timer wins", async () => {
			await expect(
				withDeadline(slow("x", 1000), { ms: 10, onTimeout: "undefined" }),
			).resolves.toBeUndefined();
		});
		it("resolves undefined immediately for a non-positive budget", async () => {
			await expect(
				withDeadline(slow("x", 50), { ms: 0, onTimeout: "undefined" }),
			).resolves.toBeUndefined();
		});
		it("still propagates the promise's own rejection (onReject default)", async () => {
			await expect(
				withDeadline(slowReject("boom", 5), {
					ms: 1000,
					onTimeout: "undefined",
				}),
			).rejects.toThrow("boom");
		});
	});

	describe("swallow-rejection mode (onReject: undefined)", () => {
		it("resolves undefined when the promise rejects", async () => {
			await expect(
				withDeadline(slowReject("boom", 5), {
					ms: 1000,
					onTimeout: "undefined",
					onReject: "undefined",
				}),
			).resolves.toBeUndefined();
		});
	});

	describe("deadline mode", () => {
		it("resolves the value before the deadline", async () => {
			await expect(
				withDeadline(slow("ok", 5), { deadlineAt: Date.now() + 1000 }),
			).resolves.toBe("ok");
		});
		// The options the warm-attach probe and the module-report sweep pass
		// since `withinRemaining` went (#5550): a timer armed for a future deadline.
		it("resolves undefined when a future deadline passes first", async () => {
			await expect(
				withDeadline(slow("x", 1000), {
					deadlineAt: Date.now() + 10,
					onTimeout: "undefined",
				}),
			).resolves.toBeUndefined();
		});
		it("resolves undefined immediately once the deadline has passed", async () => {
			await expect(
				withDeadline(slow("x", 50), {
					deadlineAt: Date.now() - 1,
					onTimeout: "undefined",
				}),
			).resolves.toBeUndefined();
		});
	});
});

describe("late-rejection suppression (#366 bug fix)", () => {
	let reasons: unknown[];
	const onUnhandled = (r: unknown) => reasons.push(r);

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	it.each([
		["reject mode", { ms: 10 } as const],
		[
			"undefined mode (withBudget's fixed bug)",
			{ ms: 10, onTimeout: "undefined" } as const,
		],
	])(
		"does not surface the loser promise's late rejection in %s",
		async (_label, opts) => {
			reasons = [];
			process.on("unhandledRejection", onUnhandled);
			// Timer wins at 10ms; the promise rejects later at 40ms.
			const race = withDeadline(slowReject("late-loser", 40), opts);
			await race.catch(() => undefined);
			// Wait past the 40ms rejection so a missing guard would have surfaced it.
			await new Promise((r) => setTimeout(r, 80));
			expect(
				reasons.some((r) => r instanceof Error && r.message === "late-loser"),
			).toBe(false);
		},
	);

	// #1621 F3: the ms<=0 early return settles WITHOUT ever entering the race
	// below, so it never got the loser-leg's `promise.catch(() => {})` either.
	// A non-positive budget (e.g. a negative env override surviving parsing)
	// left the caller's own promise uncaught — an unhandled rejection once it
	// eventually settled, on top of silently disabling whatever the promise
	// was doing since nothing ever awaited its result.
	it.each([
		["reject mode", { ms: 0 } as const],
		["undefined mode", { ms: 0, onTimeout: "undefined" } as const],
		["negative ms (clamped the same as 0)", { ms: -100 } as const],
	])(
		"does not surface a non-positive-budget promise's later rejection in %s",
		async (_label, opts) => {
			reasons = [];
			process.on("unhandledRejection", onUnhandled);
			const race = withDeadline(slowReject("late-loser-nonpositive", 40), opts);
			await race.catch(() => undefined);
			await new Promise((r) => setTimeout(r, 80));
			expect(
				reasons.some(
					(r) => r instanceof Error && r.message === "late-loser-nonpositive",
				),
			).toBe(false);
		},
	);
});

// Recurrence (#6387): Node arms a delay above 2^31-1 ms as 1 ms, so a large
// budget timed out work that settled in time.
describe("a budget above the timer ceiling", () => {
	const HUGE_MS = 3_000_000_000;
	const signal = new AbortController().signal;
	it.each([
		[
			"withDeadline",
			() => withDeadline(slow("ok", 100), { ms: HUGE_MS }),
			"ok",
		],
		[
			"withDeadline with deadlineAt",
			() => withDeadline(slow("ok", 100), { deadlineAt: Date.now() + HUGE_MS }),
			"ok",
		],
		["withBudget", () => withBudget(slow("ok", 100), HUGE_MS), "ok"],
		[
			"bounded",
			() =>
				bounded(slow("ok", 100), {
					ms: HUGE_MS,
					signal,
					hook: "turn_end",
					label: "huge-budget",
				}),
			"ok",
		],
		[
			"sleep",
			() =>
				Promise.race([sleep(HUGE_MS, undefined), slow("still asleep", 100)]),
			"still asleep",
		],
	] as const)(
		"%s waits for work that settles at 100 ms",
		async (_name, start, expected) => {
			vi.useFakeTimers();
			resetDegradationLedger();
			try {
				const settled = start().then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				await vi.advanceTimersByTimeAsync(100);
				expect(await settled).toEqual({ value: expected });
				expect(getDegradationSummary()).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("names the caller's budget, not the ceiling, when the capped timer fires", async () => {
		vi.useFakeTimers();
		try {
			const rejection = expect(
				withDeadline(new Promise<never>(() => {}), { ms: HUGE_MS }),
			).rejects.toThrow("Timeout after 3000000000ms");
			await vi.advanceTimersByTimeAsync(2_147_483_647);
			await rejection;
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("whether the deadline timer holds the event loop open", () => {
	// `getActiveResourcesInfo` leaves out unref'd timers.
	const timers = () =>
		process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
	it.each([
		["holds it by default", {}, 1],
		["releases it with unref", { unref: true }, 0],
	] as const)("%s", async (_name, options, held) => {
		let finish!: () => void;
		const work = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const before = timers();
		const raced = withDeadline(work, { ms: 1000, ...options });
		const during = timers();
		finish();
		await raced;
		expect(during - before).toBe(held);
	});
});

describe("the named adapter preserves its exact semantics", () => {
	it("withBudget: undefined on timeout, undefined for <=0, propagates rejection", async () => {
		await expect(withBudget(slow("v", 1000), 10)).resolves.toBeUndefined();
		await expect(withBudget(slow("v", 50), 0)).resolves.toBeUndefined();
		await expect(withBudget(slow("v", 5), 1000)).resolves.toBe("v");
		await expect(withBudget(slowReject("boom", 5), 1000)).rejects.toThrow(
			"boom",
		);
	});
});

describe("deadlineAfter", () => {
	it("returns an absolute deadline ms ahead of now", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			const now = Date.now();
			expect(deadlineAfter(3000)).toBe(now + 3000);
			vi.setSystemTime(now + 1500);
			expect(deadlineAfter(3000) - Date.now()).toBe(3000);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("sleep", () => {
	// Recurrence (#6514 F3): every other handle was unref'd while a hook polled,
	// so Node exited pi in the middle of the hook, with no `session_shutdown`.
	// `getActiveResourcesInfo` leaves out unref'd timers.
	it("holds the event loop open until it settles", async () => {
		const timers = () =>
			process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
		const before = timers();
		const waited = sleep(20, undefined);
		expect(timers()).toBe(before + 1);
		await waited;
	});

	it("resolves true when the delay elapses and clears its timer", async () => {
		vi.useFakeTimers();
		try {
			let settled: boolean | undefined;
			const waited = sleep(250, undefined).then((value) => {
				settled = value;
				return value;
			});
			expect(vi.getTimerCount()).toBe(1);
			await vi.advanceTimersByTimeAsync(249);
			expect(settled).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(settled).toBe(true);
			await expect(waited).resolves.toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("resolves false on abort, removes its listener and clears its timer", async () => {
		vi.useFakeTimers();
		try {
			const controller = new AbortController();
			const waited = sleep(250, controller.signal);
			expect(vi.getTimerCount()).toBe(1);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
			controller.abort();
			await expect(waited).resolves.toBe(false);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("settles false immediately for an already-aborted signal and arms nothing", async () => {
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		try {
			const controller = new AbortController();
			controller.abort();
			await expect(sleep(250, controller.signal)).resolves.toBe(false);
			expect(setTimeoutSpy).not.toHaveBeenCalled();
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			setTimeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});
});

describe("combineAbortSignals", () => {
	it("returns the single live signal unchanged", () => {
		const c = new AbortController();
		expect(combineAbortSignals(undefined, c.signal)).toBe(c.signal);
	});

	it("returns undefined when no signal is live", () => {
		expect(combineAbortSignals(undefined, undefined)).toBeUndefined();
	});

	it("aborts when EITHER source aborts", () => {
		const a = new AbortController();
		const b = new AbortController();
		const combined = combineAbortSignals(a.signal, b.signal);
		expect(combined?.aborted).toBe(false);
		b.abort();
		expect(combined?.aborted).toBe(true);
	});

	it("is already aborted when a source was pre-aborted", () => {
		const a = new AbortController();
		a.abort();
		const b = new AbortController();
		expect(combineAbortSignals(a.signal, b.signal)?.aborted).toBe(true);
	});
});

// Shape 4 (an abort listener is a watcher: released on every settle path). Five
// private copies of this race added a listener to the caller's signal and never
// removed it; `untilAborted` is the one owner, so its release is pinned here and
// every caller's cell (`sweep-warmup`, `lsp-diagnostics`, `fresh-fetch`,
// `out-of-band-joined-look-4532`, `service-inconclusive-per-server`) reads the
// signal after a real call.
describe("untilAborted", () => {
	const deferred = <T>() => {
		let resolve!: (value: T) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	};

	it("returns the work itself when there is no signal", async () => {
		const work = Promise.resolve("done");
		expect(untilAborted(work, undefined)).toBe(work);
		await expect(untilAborted(work, undefined, "aborted")).resolves.toBe(
			"done",
		);
	});

	it("resolves the work's value and releases its listener when the work wins", async () => {
		const signal = new AbortController().signal;
		const work = deferred<string>();
		const raced = untilAborted(work.promise, signal, "aborted" as const);
		expect(getEventListeners(signal, "abort")).toHaveLength(1);
		work.resolve("done");
		await expect(raced).resolves.toBe("done");
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it("releases its listener when the work rejects, and propagates the rejection", async () => {
		const signal = new AbortController().signal;
		const work = deferred<string>();
		const raced = untilAborted(work.promise, signal);
		work.reject(new Error("boom"));
		await expect(raced).rejects.toThrow("boom");
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it("settles with the abort value at once when the signal aborts, leaving the work running", async () => {
		const controller = new AbortController();
		const work = deferred<string>();
		const raced = untilAborted(work.promise, controller.signal, "aborted");
		controller.abort();
		await expect(raced).resolves.toBe("aborted");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		// The work was abandoned, not cancelled: it can still settle for a caller
		// that joined it.
		work.resolve("late");
		await expect(work.promise).resolves.toBe("late");
	});

	it("settles undefined on abort when no abort value is given", async () => {
		const controller = new AbortController();
		const raced = untilAborted(deferred<string>().promise, controller.signal);
		controller.abort();
		await expect(raced).resolves.toBeUndefined();
	});

	it("adds no listener for an already-aborted signal and swallows the work's late rejection", async () => {
		const reasons: unknown[] = [];
		const onUnhandled = (r: unknown) => reasons.push(r);
		process.on("unhandledRejection", onUnhandled);
		try {
			const controller = new AbortController();
			controller.abort();
			const work = deferred<string>();
			const raced = untilAborted(work.promise, controller.signal, "aborted");
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			await expect(raced).resolves.toBe("aborted");
			work.reject(new Error("late-after-abort"));
			// The runtime reports an unhandled rejection after the microtask queue
			// drains, so one turn of the loop is enough to see it.
			await new Promise((r) => setImmediate(r));
			expect(
				reasons.some(
					(r) => r instanceof Error && r.message === "late-after-abort",
				),
			).toBe(false);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
