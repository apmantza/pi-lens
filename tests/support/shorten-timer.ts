import { vi } from "vitest";

/**
 * Every in-process `setTimeout` of exactly `productionMs` fires after `testMs`
 * instead. For a case whose subject is what happens AFTER a fixed production
 * timeout on a real child: the child, the kill and the transition stay real,
 * and only the wait shrinks. A production timeout that changes value is no
 * longer matched, so the case then waits the full time again.
 */
export function shortenTimer(productionMs: number, testMs: number): void {
	const real = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) =>
		real(
			handler,
			ms === productionMs ? testMs : ms,
			...args,
		)) as typeof setTimeout);
}
