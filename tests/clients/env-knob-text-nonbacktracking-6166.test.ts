// flake-shape: elapsed-time-assertion — the defect under test is regex
// backtracking. A mocked clock cannot observe the synchronous matcher cost.

/**
 * #6166 (CodeRabbit on PR #6202, F11): the one numeric text rule must read a
 * long refused value in linear time.
 *
 * Recurrence: `KNOB_TEXT` was `^\s*(\d+)\s*(?:ms)?\s*$`, whose two `\s*` runs
 * around the optional `ms` share their spaces, so a refused value `1` + 64000
 * spaces + `x` cost 1978 ms per read (8000 spaces 36 ms, 32000 480 ms:
 * quadratic) and every read of a repeated reader paid it again, because the
 * refusal is deduplicated only after the parse. The value is the user's own
 * environment, so the cost is self-inflicted and bounded by what a shell can
 * hold; it still stalls the event loop on every read of the knob. The fix trims
 * first and matches one optional `ms` group.
 *
 * The bound is generous on purpose: a linear read takes well under a
 * millisecond, the quadratic one two seconds, so 500 ms separates them by four
 * orders of magnitude on the slowest runner.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetInvalidEnvKnobsForTests,
	getInvalidEnvKnobs,
	nonNegativeIntEnv,
	positiveIntEnv,
} from "../../clients/env-utils.js";

const BUDGET_MS = 500;
const SPACES = 64_000;

afterEach(() => {
	vi.unstubAllEnvs();
	_resetInvalidEnvKnobsForTests();
});

const REFUSED: ReadonlyArray<readonly [label: string, raw: string]> = [
	["spaces then a stray letter", `1${" ".repeat(SPACES)}x`],
	["spaces then half a suffix", `1${" ".repeat(SPACES)}m`],
	["spaces then a suffix with junk", `1${" ".repeat(SPACES)}msx`],
];

describe("a long refused numeric value reads in linear time (#6166)", () => {
	it.each(REFUSED)("positiveIntEnv: %s", (_label, raw) => {
		vi.stubEnv("PI_LENS_LONG_P", raw);
		const started = performance.now();
		expect(positiveIntEnv("PI_LENS_LONG_P", 750)).toBe(750);
		expect(performance.now() - started).toBeLessThan(BUDGET_MS);
		expect(getInvalidEnvKnobs().map((knob) => knob.name)).toEqual([
			"PI_LENS_LONG_P",
		]);
	});

	it.each(REFUSED)("nonNegativeIntEnv: %s", (_label, raw) => {
		vi.stubEnv("PI_LENS_LONG_N", raw);
		const started = performance.now();
		expect(nonNegativeIntEnv("PI_LENS_LONG_N", 40)).toBe(40);
		expect(performance.now() - started).toBeLessThan(BUDGET_MS);
	});

	it("still reads the same width of padding around a valid value", () => {
		const padded = `${" ".repeat(SPACES)}12 ms${" ".repeat(SPACES)}`;
		vi.stubEnv("PI_LENS_LONG_OK", padded);
		const started = performance.now();
		expect(positiveIntEnv("PI_LENS_LONG_OK", 750)).toBe(12);
		expect(performance.now() - started).toBeLessThan(BUDGET_MS);
		expect(getInvalidEnvKnobs()).toEqual([]);
	});
});
