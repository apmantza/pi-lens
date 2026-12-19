import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	isLspInstallDisabled,
	isTestMode,
	isToolInstallDisabled,
	isTestSeamEnabled,
	lazyEnvNumber,
	testOnlyEnv,
	testOnlyNonNegativeIntEnv,
	testOnlyPositiveIntEnv,
	toPositiveFinite,
} from "../../clients/env-utils.js";
import { withEnv } from "../support/with-env.js";

let previousTestMode: string | undefined;
let previousVitest: string | undefined;

beforeEach(() => {
	previousTestMode = process.env.PI_LENS_TEST_MODE;
	previousVitest = process.env.VITEST;
});

afterEach(() => {
	if (previousTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
	else process.env.PI_LENS_TEST_MODE = previousTestMode;
	if (previousVitest === undefined) delete process.env.VITEST;
	else process.env.VITEST = previousVitest;
});

describe("isTestMode", () => {
	it("returns true when PI_LENS_TEST_MODE=1", () => {
		process.env.PI_LENS_TEST_MODE = "1";
		delete process.env.VITEST;
		expect(isTestMode()).toBe(true);
	});

	it("returns true when VITEST is set (no explicit opt-out)", () => {
		delete process.env.PI_LENS_TEST_MODE;
		process.env.VITEST = "1";
		expect(isTestMode()).toBe(true);
	});

	it("returns false when VITEST is set but PI_LENS_TEST_MODE=0 (explicit opt-out wins)", () => {
		process.env.PI_LENS_TEST_MODE = "0";
		process.env.VITEST = "1";
		expect(isTestMode()).toBe(false);
	});

	it("returns false when neither var is set", () => {
		delete process.env.PI_LENS_TEST_MODE;
		delete process.env.VITEST;
		expect(isTestMode()).toBe(false);
	});

	it("treats PI_LENS_TEST_MODE values other than '1' as non-opt-in (without VITEST)", () => {
		process.env.PI_LENS_TEST_MODE = "true";
		delete process.env.VITEST;
		expect(isTestMode()).toBe(false);
	});
});

describe("test-only env seam (#6008)", () => {
	const PROD = {
		VITEST: undefined,
		NODE_ENV: undefined,
		PI_LENS_TEST_MODE: undefined,
		PI_LENS_TEST_SCANNER_HARNESS: undefined,
		PI_LENS_TEST_PROBE: "7",
		PI_LENS_TEST_NEG_PROBE: "9",
		PI_LENS_TEST_SNAPSHOT_WORKER_FAIL: "no-stage-path",
	} as const;

	it("answers undefined outside test mode, except the named production exception", () => {
		const restore = withEnv(PROD);
		try {
			expect(isTestSeamEnabled()).toBe(false);
			expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBeUndefined();
			expect(
				testOnlyPositiveIntEnv("PI_LENS_TEST_PROBE", undefined),
			).toBeUndefined();
			expect(testOnlyNonNegativeIntEnv("PI_LENS_TEST_NEG_PROBE", 5)).toBe(5);
			expect(testOnlyEnv("PI_LENS_TEST_SNAPSHOT_WORKER_FAIL")).toBe(
				"no-stage-path",
			);
		} finally {
			restore();
		}
	});

	it.each([
		["PI_LENS_TEST_MODE=1", { PI_LENS_TEST_MODE: "1" }],
		["raw VITEST", { VITEST: "1" }],
		["scanner harness", { PI_LENS_TEST_SCANNER_HARNESS: "1" }],
	] as ReadonlyArray<readonly [string, Record<string, string>]>)(
		"the %s discriminator opens the seam",
		(_label, open) => {
			const restore = withEnv({ ...PROD, ...open });
			try {
				expect(isTestSeamEnabled()).toBe(true);
				expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBe("7");
				expect(testOnlyPositiveIntEnv("PI_LENS_TEST_PROBE", undefined)).toBe(7);
				expect(testOnlyNonNegativeIntEnv("PI_LENS_TEST_NEG_PROBE", 5)).toBe(9);
			} finally {
				restore();
			}
		},
	);

	it("NODE_ENV=test does not open the seam", () => {
		const restore = withEnv({ ...PROD, NODE_ENV: "test" });
		try {
			expect(isTestSeamEnabled()).toBe(false);
			expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBeUndefined();
		} finally {
			restore();
		}
	});

	it.each([
		["VITEST=1", { VITEST: "1" }],
		["NODE_ENV=test", { NODE_ENV: "test" }],
	] as ReadonlyArray<readonly [string, Record<string, string>]>)(
		"PI_LENS_TEST_MODE=0 closes the seam under %s",
		(_label, ambient) => {
			const restore = withEnv({
				...PROD,
				...ambient,
				PI_LENS_TEST_MODE: "0",
			});
			try {
				expect(isTestSeamEnabled()).toBe(false);
				expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBeUndefined();
			} finally {
				restore();
			}
		},
	);

	it("the scanner harness opt-in opens the seam even with PI_LENS_TEST_MODE=0", () => {
		const restore = withEnv({
			...PROD,
			PI_LENS_TEST_MODE: "0",
			PI_LENS_TEST_SCANNER_HARNESS: "1",
		});
		try {
			expect(isTestSeamEnabled()).toBe(true);
			expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBe("7");
		} finally {
			restore();
		}
	});

	it("a non-1 or non-test discriminator does not open the seam", () => {
		const restore = withEnv({
			...PROD,
			PI_LENS_TEST_MODE: "true",
			PI_LENS_TEST_SCANNER_HARNESS: "true",
			NODE_ENV: "production",
		});
		try {
			expect(isTestSeamEnabled()).toBe(false);
			expect(testOnlyEnv("PI_LENS_TEST_PROBE")).toBeUndefined();
		} finally {
			restore();
		}
	});
});

describe("toPositiveFinite", () => {
	it("returns the number when it is a positive finite value", () => {
		expect(toPositiveFinite(180000)).toBe(180000);
		expect(toPositiveFinite("60000")).toBe(60000);
	});

	it("returns 0 for NaN, undefined, null, infinity, and non-numeric strings", () => {
		expect(toPositiveFinite(undefined)).toBe(0);
		expect(toPositiveFinite(null)).toBe(0);
		expect(toPositiveFinite(NaN)).toBe(0);
		expect(toPositiveFinite(Number.POSITIVE_INFINITY)).toBe(0);
		expect(toPositiveFinite(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(toPositiveFinite("not-a-number")).toBe(0);
		expect(toPositiveFinite("")).toBe(0);
	});

	it("returns 0 for zero and negative values", () => {
		expect(toPositiveFinite(0)).toBe(0);
		expect(toPositiveFinite(-1)).toBe(0);
		expect(toPositiveFinite("-1000")).toBe(0);
	});

	it("never returns NaN — Math.max safety guarantee", () => {
		// The whole point of this helper is to prevent NaN propagation. Sanity-check
		// every path lands at a finite number.
		for (const input of [
			undefined,
			null,
			NaN,
			Number.POSITIVE_INFINITY,
			-5,
			"garbage",
			"",
		]) {
			expect(Number.isNaN(toPositiveFinite(input))).toBe(false);
			expect(Number.isFinite(toPositiveFinite(input))).toBe(true);
		}
	});
});

describe("lazyEnvNumber", () => {
	const ENV_NAME = "PI_LENS_TEST_LAZY_ENV_NUMBER";

	afterEach(() => {
		delete process.env[ENV_NAME];
	});

	it("does not read process.env at construction time", () => {
		process.env[ENV_NAME] = "999";
		// Constructing must not memoize a value yet — only `get()` reads env.
		const knob = lazyEnvNumber(ENV_NAME, 7);
		delete process.env[ENV_NAME];
		expect(knob.get()).toBe(7);
	});

	it("defaults to fallback when the env var is unset", () => {
		const knob = lazyEnvNumber(ENV_NAME, 42);
		expect(knob.get()).toBe(42);
	});

	it("honours a positive whole-number env override, with an optional ms suffix", () => {
		for (const [raw, expected] of [
			["123", 123],
			[" 123 ", 123],
			["123ms", 123],
		] as const) {
			process.env[ENV_NAME] = raw;
			expect(lazyEnvNumber(ENV_NAME, 42).get()).toBe(expected);
		}
	});

	// #6166: one text rule, so a fraction, another unit and an exponent are the
	// default here exactly as they are for every other numeric knob.
	it("falls back on text the numeric rule refuses, a negative and a zero", () => {
		for (const bad of [
			"not-a-number",
			"-5",
			"0",
			"",
			"Infinity",
			"12.5",
			"10s",
			"2e5",
		]) {
			process.env[ENV_NAME] = bad;
			const knob = lazyEnvNumber(ENV_NAME, 42);
			expect(knob.get()).toBe(42);
		}
	});

	it("memoizes until _resetForTests is called", () => {
		const knob = lazyEnvNumber(ENV_NAME, 42);
		expect(knob.get()).toBe(42);
		process.env[ENV_NAME] = "123";
		// No reset yet — still the memoized fallback.
		expect(knob.get()).toBe(42);
		knob._resetForTests();
		expect(knob.get()).toBe(123);
	});

	it("keeps independent memo state per factory instance", () => {
		const a = lazyEnvNumber(ENV_NAME, 1);
		const b = lazyEnvNumber(ENV_NAME, 2);
		process.env[ENV_NAME] = "10";
		expect(a.get()).toBe(10);
		delete process.env[ENV_NAME];
		expect(b.get()).toBe(2);
	});
});

// #5231: the two install kill switches are each read in ONE place. Recurrence:
// the tool switch was read by the managed installer only, and the LSP switch
// by two private copies; a copy that drifts (`=== "true"`, a memo, a trim)
// turns one switch off for one install path.
describe("install kill switches (#5231)", () => {
	const read = (tool: string | undefined, lsp: string | undefined) => {
		const restore = withEnv({
			PI_LENS_DISABLE_TOOL_INSTALL: tool,
			PI_LENS_DISABLE_LSP_INSTALL: lsp,
		});
		try {
			return [isToolInstallDisabled(), isLspInstallDisabled()];
		} finally {
			restore();
		}
	};

	it("each helper honours only its own variable, only for the exact value 1, read per call", () => {
		expect(read("1", undefined)).toEqual([true, false]);
		expect(read("true", undefined)).toEqual([false, false]);
		expect(read("0", "1")).toEqual([false, true]);
		expect(read(undefined, undefined)).toEqual([false, false]);
	});
});
