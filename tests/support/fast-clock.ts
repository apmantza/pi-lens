import { vi } from "vitest";
import { withEnv } from "./with-env.js";

/** The clock speed for a test that talks to a real child process. */
export const REAL_CHILD_SPEED = 4;

/**
 * The most real time one clock step covers. It is above the 15.6 ms timer step
 * of a Windows host: under that step a lower cap runs this clock slower than a
 * child's, which `childClock` does not cap.
 */
const MAX_STEP_MS = 20;

/** `NODE_OPTIONS` that run a Node child's `setTimeout` and `Date.now` at `speed`. */
export const childClock = (speed = REAL_CHILD_SPEED): string =>
	`--import data:text/javascript,${encodeURIComponent(`
		const real = globalThis.setTimeout;
		globalThis.setTimeout = (fn, ms, ...args) => real(fn, (ms ?? 0) / ${speed}, ...args);
		const now = Date.now;
		const start = now();
		Date.now = () => Math.round(start + (now() - start) * ${speed});
	`)}`;

/**
 * Run the timers of a test faster than real time.
 *
 * The fake clock runs `speed` times as fast as the real one, so every deadline,
 * debounce and scripted delay keeps its order and its ratio. One step covers at
 * most `MAX_STEP_MS` of real time, so a stalled loop does not run a deadline out.
 *
 * Node children started while the clock runs get the same speed through
 * `NODE_OPTIONS`, so a delay a fixture server scripts keeps its place against
 * the parent's deadlines. Their work does not get faster: use
 * `REAL_CHILD_SPEED` with one, so its reply keeps a wide margin.
 *
 * File times stay real, so `Date.now()` runs ahead of them: leave a case that
 * reads an mtime or a birth time on the real clock.
 *
 * Start it once per file when the cases share a service. Do not mix it with a
 * case that steps its own fake timers.
 *
 * Returns the stop. Call it at the start of a case that needs the real clock:
 * one where a real step (a child, a socket, the disk, a fake server's answer)
 * has under 250 ms of real time (the limit divided by `speed`), unless that
 * short time is what the case tests.
 */
export function startFastClock(speed = 10): () => void {
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const realNow = performance.now.bind(performance);
	vi.useFakeTimers({
		toFake: [
			"setTimeout",
			"clearTimeout",
			"setInterval",
			"clearInterval",
			"Date",
			"performance",
		],
	});
	const restoreEnv = withEnv({
		NODE_OPTIONS: [process.env.NODE_OPTIONS, childClock(speed)]
			.filter(Boolean)
			.join(" "),
	});
	let stopped = false;
	let handle: ReturnType<typeof setTimeout>;
	let last = realNow();
	const tick = (): void => {
		if (!vi.isFakeTimers()) return;
		const now = realNow();
		const step = Math.round(Math.min(now - last, MAX_STEP_MS) * speed);
		last = now;
		vi.advanceTimersByTime(step);
		handle = realSetTimeout(tick, 1);
	};
	handle = realSetTimeout(tick, 1);
	return () => {
		if (stopped) return;
		stopped = true;
		realClearTimeout(handle);
		vi.useRealTimers();
		restoreEnv();
	};
}
