import { describe, expect, it } from "vitest";
import {
	fileTestTimeout,
	scaledTestTimeout,
	testTimeoutScale,
} from "./test-timeout-scale.js";

describe("test-timeout-scale", () => {
	it("multiplies a budget by the factor the lane declares", () => {
		// 3 is the Windows unit leg's declared factor (ci.yml
		// `PI_LENS_TEST_TIMEOUT_SCALE: '3'`), the lane that motivated the seam.
		expect(scaledTestTimeout(60_000, { PI_LENS_TEST_TIMEOUT_SCALE: "3" })).toBe(
			180_000,
		);
		expect(scaledTestTimeout(60_000, { PI_LENS_TEST_TIMEOUT_SCALE: "1" })).toBe(
			60_000,
		);
	});

	it("leaves the budget unscaled when the lane declares nothing", () => {
		expect(testTimeoutScale({})).toBe(1);
		expect(scaledTestTimeout(60_000, {})).toBe(60_000);
	});

	it("falls back to an unscaled budget for a zero, negative or unparseable factor", () => {
		// A zero or NaN factor would hand Vitest a zero budget, so each of these
		// must resolve to 1 rather than to the parsed value.
		for (const raw of ["0", "-2", "abc", "", "NaN", "Infinity", " -0 "]) {
			expect(testTimeoutScale({ PI_LENS_TEST_TIMEOUT_SCALE: raw }), raw).toBe(
				1,
			);
			expect(
				scaledTestTimeout(60_000, { PI_LENS_TEST_TIMEOUT_SCALE: raw }),
				raw,
			).toBe(60_000);
		}
	});

	it("scales a file budget and never lowers a longer runner timeout", () => {
		const scale1 = { PI_LENS_TEST_TIMEOUT_SCALE: "1" };
		const scale3 = { PI_LENS_TEST_TIMEOUT_SCALE: "3" };
		// No runner budget beyond the project default: the lane-scaled base applies.
		expect(fileTestTimeout(5_000, scale1, 5_000)).toBe(5_000);
		expect(fileTestTimeout(5_000, scale3, 5_000)).toBe(15_000);
		// The mutation and diff-coverage runners pass --testTimeout 30000; a
		// 5 s base (15 s at scale 3) must not overwrite it.
		expect(fileTestTimeout(5_000, scale1, 30_000)).toBe(30_000);
		expect(fileTestTimeout(5_000, scale3, 30_000)).toBe(30_000);
		// A scaled base longer than the runner budget still wins.
		expect(fileTestTimeout(30_000, scale3, 30_000)).toBe(90_000);
	});

	it("preserves a runner timeout of zero and reads an absent or malformed value as absent", () => {
		const scale1 = { PI_LENS_TEST_TIMEOUT_SCALE: "1" };
		expect(fileTestTimeout(5_000, scale1, 0)).toBe(0);
		// The live reader distinguishes explicit zero from an absent runner value.
		const worker = globalThis.__vitest_worker__;
		const original = worker?.config?.testTimeout;
		try {
			if (worker?.config) {
				worker.config.testTimeout = 0;
				expect(fileTestTimeout(5_000, scale1)).toBe(0);
				for (const raw of [undefined, "5000", Number.NaN]) {
					worker.config.testTimeout = raw;
					expect(fileTestTimeout(2_000, scale1), String(raw)).toBe(2_000);
				}
			}
		} finally {
			if (worker?.config) worker.config.testTimeout = original;
		}
	});

	it("reads the live process environment by default", () => {
		const original = process.env.PI_LENS_TEST_TIMEOUT_SCALE;
		try {
			process.env.PI_LENS_TEST_TIMEOUT_SCALE = "2";
			expect(testTimeoutScale()).toBe(2);
		} finally {
			if (original === undefined) delete process.env.PI_LENS_TEST_TIMEOUT_SCALE;
			else process.env.PI_LENS_TEST_TIMEOUT_SCALE = original;
		}
	});
});
