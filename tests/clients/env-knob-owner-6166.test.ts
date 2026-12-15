/**
 * #6166: one parse per `PI_LENS_*` numeric knob kind, through the readers the
 * consumers call.
 *
 * Before this change about 40 sites parsed their knob by hand, so one input read
 * differently depending on which knob a user set. Each row below drives a real
 * consumer (an exported constant read from a fresh import, or the exported
 * reader a caller invokes) and names the answer the owner's rule gives. The
 * rows marked "was" are the inputs whose answer CHANGED; each is red on the
 * pre-change tree.
 *
 * The rule per kind (`clients/env-utils.ts`):
 * - positive (zero is invalid): the leading integer, so `12ms` is 12; zero, a
 *   negative and a value with no leading integer are the default;
 * - non-negative (zero is a value): a whole number as `Number()` reads it, so
 *   `12ms` is the default; a negative is the default.
 *
 * Recurrence: #6166 (AGENTS.md shape 83, a rule re-derived beside its owner).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_resetAgentNudgeEnabledForTests,
	_resetInvalidEnvKnobsForTests,
	getInvalidEnvKnobs,
	isAgentNudgeEnabled,
	nonNegativeIntEnv,
	positiveIntEnv,
	testNpmScriptOverride,
} from "../../clients/env-utils.js";
import { refreshTimeoutMs } from "../../clients/installer/managed-tool-refresh.js";
import { readEnvAuxGraceMs } from "../../clients/lsp/auxiliary-lifecycle.js";
import { readLateAuxRearmTtlMs } from "../../clients/lsp/pending-aux-coverage.js";
import { _resetAgentNudgeForTests } from "../../clients/agent-nudge.js";
import { _resetRecentTouchesForTests } from "../../clients/recent-touches.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
	_resetInvalidEnvKnobsForTests();
	_resetAgentNudgeEnabledForTests();
});

type Row = readonly [label: string, raw: string, expected: number];

describe("positive knobs read the leading integer, and zero or a negative is the default", () => {
	// Was `Math.max(0, parseInt(raw) || 750)`: -5 was a 0 ms touch budget, which
	// `getClientForFile` reads as "no timeout".
	const TOUCH: readonly Row[] = [
		["a unit suffix", "12ms", 12],
		["zero", "0", 750],
		["a negative (was 0)", "-5", 750],
		["a fraction", "3.9", 3],
	];
	it.each(TOUCH)(
		"PI_LENS_TOOLCALL_TOUCH_MS reads %s",
		async (_label, raw, expected) => {
			vi.stubEnv("PI_LENS_TOOLCALL_TOUCH_MS", raw);
			vi.resetModules();
			const toolCall = await import("../../clients/runtime-tool-call.js");
			expect(toolCall.LSP_TOOLCALL_TOUCH_BUDGET_MS).toBe(expected);
		},
	);

	// Was `Math.max(5, parseInt(raw) || 40)`: -5 was the floor of 5.
	const NEIGHBOURS: readonly Row[] = [
		["a unit suffix", "12ms", 12],
		["zero", "0", 40],
		["a negative (was 5)", "-5", 40],
		["a fraction", "7.9", 7],
	];
	it.each(NEIGHBOURS)(
		"PI_LENS_CASCADE_NEIGHBOUR_BUDGET reads %s",
		async (_label, raw, expected) => {
			vi.stubEnv("PI_LENS_CASCADE_NEIGHBOUR_BUDGET", raw);
			vi.resetModules();
			const budget = await import("../../clients/cascade-budget.js");
			expect(budget.CASCADE_NEIGHBOUR_BUDGET).toBe(expected);
		},
	);

	// Was `nonNegativeIntEnv`, which read an explicit 0 as a 0 ms spawn budget
	// that times out before the spawn starts, while the installer read the same
	// variable as `Number(raw) || 120_000`.
	const INSTALL: readonly Row[] = [
		["a unit suffix (was the default)", "12ms", 12],
		["zero (was 0)", "0", 120_000],
		["a negative", "-5", 120_000],
		["a fraction", "3.9", 3],
	];
	it.each(INSTALL)(
		"PI_LENS_INSTALL_TIMEOUT_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_INSTALL_TIMEOUT_MS", raw);
			expect(refreshTimeoutMs()).toBe(expected);
		},
	);
});

describe("non-negative knobs read a whole number, and zero is a value", () => {
	// Was `Number.parseInt(raw, 10)` with `>= 0`: `12ms` was 12.
	const AUX_GRACE: ReadonlyArray<
		readonly [string, string, number | undefined]
	> = [
		["a unit suffix (was 12)", "12ms", undefined],
		["zero", "0", 0],
		["a negative", "-5", undefined],
		["a fraction", "3.9", 3],
	];
	it.each(AUX_GRACE)(
		"PI_LENS_AUX_GRACE_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_AUX_GRACE_MS", raw);
			expect(readEnvAuxGraceMs()).toBe(expected);
		},
	);

	const LATE_REARM: readonly Row[] = [
		["a unit suffix (was 12)", "12ms", readLateAuxRearmTtlMs()],
		["zero", "0", 0],
		["a negative", "-5", readLateAuxRearmTtlMs()],
		["a fraction", "3.9", 3],
	];
	it.each(LATE_REARM)(
		"PI_LENS_LATE_AUX_REARM_TTL_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", raw);
			expect(readLateAuxRearmTtlMs()).toBe(expected);
		},
	);
});

describe("a non-negative knob that reaches a timer or a percentage is clamped (#6166)", () => {
	// Recurrence: `PI_LENS_VULTURE_MIN_CONFIDENCE=500` and a debounce past Node's
	// timer ceiling were each clamped by a private `Math.min`; the owner takes the
	// ceiling now, so a consumer that passes none would run unclamped.
	it("clamps a valid value above the ceiling and keeps one at or below it", () => {
		vi.stubEnv("PI_LENS_CLAMP", "5000");
		expect(nonNegativeIntEnv("PI_LENS_CLAMP", 60, 100)).toBe(100);
		vi.stubEnv("PI_LENS_CLAMP", "100");
		expect(nonNegativeIntEnv("PI_LENS_CLAMP", 60, 100)).toBe(100);
		vi.stubEnv("PI_LENS_CLAMP", "99");
		expect(nonNegativeIntEnv("PI_LENS_CLAMP", 60, 100)).toBe(99);
		expect(getInvalidEnvKnobs()).toEqual([]);
	});
});

describe("a refused value is told once per knob (#6166)", () => {
	function envKnobRow() {
		return getDegradationSummary().find(
			(group) => group.kind === "env-knob-invalid",
		);
	}

	it("records each refused knob once, however often it is read", () => {
		vi.stubEnv("PI_LENS_TOOLCALL_TOUCH_MS", "soon");
		for (let i = 0; i < 50; i++)
			positiveIntEnv("PI_LENS_TOOLCALL_TOUCH_MS", 750);
		const row = envKnobRow();
		expect(row?.count).toBe(1);
		expect(row?.latestReasons).toEqual([
			{
				subject: "PI_LENS_TOOLCALL_TOUCH_MS",
				reason: '"soon" is not a positive whole number; the default applies',
			},
		]);
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", "-5");
		nonNegativeIntEnv("PI_LENS_AUX_GRACE_MS", undefined);
		expect(envKnobRow()?.count).toBe(2);
	});

	it("records a zero the knob cannot take, and nothing for an unset, blank or valid value", () => {
		vi.stubEnv("PI_LENS_A", undefined);
		vi.stubEnv("PI_LENS_B", "   ");
		vi.stubEnv("PI_LENS_C", "7");
		vi.stubEnv("PI_LENS_D", "0");
		positiveIntEnv("PI_LENS_A", 1);
		positiveIntEnv("PI_LENS_B", 1);
		positiveIntEnv("PI_LENS_C", 1);
		nonNegativeIntEnv("PI_LENS_D", 1);
		expect(getInvalidEnvKnobs()).toEqual([]);
		expect(envKnobRow()).toBeUndefined();
		positiveIntEnv("PI_LENS_D", 1);
		expect(getInvalidEnvKnobs().map((knob) => knob.name)).toEqual([
			"PI_LENS_D",
		]);
	});

	it("keeps the first refused text and bounds the table and the text", () => {
		vi.stubEnv("PI_LENS_LONG", "x".repeat(500));
		nonNegativeIntEnv("PI_LENS_LONG", 1);
		vi.stubEnv("PI_LENS_LONG", "second");
		nonNegativeIntEnv("PI_LENS_LONG", 1);
		const [only] = getInvalidEnvKnobs();
		expect(only?.raw.length).toBe(80);
		for (let i = 0; i < 300; i++) {
			vi.stubEnv("PI_LENS_FLOOD_" + i, "nope");
			nonNegativeIntEnv("PI_LENS_FLOOD_" + i, 1);
		}
		expect(getInvalidEnvKnobs().length).toBe(128);
		expect(envKnobRow()?.count).toBe(128);
	});

	it("survives a ledger reset: a module-load constant records before the first session", () => {
		vi.stubEnv("PI_LENS_TOOLCALL_TOUCH_MS", "soon");
		positiveIntEnv("PI_LENS_TOOLCALL_TOUCH_MS", 750);
		resetDegradationLedger();
		expect(envKnobRow()?.count).toBe(1);
	});
});

describe("PI_LENS_AGENT_NUDGE is one memoized switch (#6166)", () => {
	// Recurrence: `agent-nudge.ts` and `recent-touches.ts` each memoized their own
	// read, so a test (or a host) that reset one left the other answering the old
	// environment. Both now ask `isAgentNudgeEnabled` in env-utils.
	it("either module's reset re-reads the one switch", () => {
		vi.stubEnv("PI_LENS_AGENT_NUDGE", undefined);
		expect(isAgentNudgeEnabled()).toBe(true);
		vi.stubEnv("PI_LENS_AGENT_NUDGE", "0");
		expect(isAgentNudgeEnabled()).toBe(true);
		_resetRecentTouchesForTests();
		expect(isAgentNudgeEnabled()).toBe(false);
		vi.stubEnv("PI_LENS_AGENT_NUDGE", undefined);
		expect(isAgentNudgeEnabled()).toBe(false);
		_resetAgentNudgeForTests();
		expect(isAgentNudgeEnabled()).toBe(true);
	});
});

describe("the installer's test npm script is one narrow switch (#6166)", () => {
	// Recurrence: `installer/index.ts` and `managed-tool-refresh.ts` each spelled
	// the `PI_LENS_TEST_MODE === "1"` gate, so a copy loosened to `isTestMode()`
	// (which a bare VITEST satisfies) would run a script in place of the package
	// manager under every vitest run. This file runs under VITEST.
	it("substitutes only for an explicit PI_LENS_TEST_MODE=1", () => {
		vi.stubEnv("PI_LENS_TEST_NPM_SCRIPT", "/tmp/fake-npm.js");
		expect(process.env.VITEST).toBeTruthy();
		vi.stubEnv("PI_LENS_TEST_MODE", undefined);
		expect(testNpmScriptOverride()).toBeUndefined();
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		expect(testNpmScriptOverride()).toBeUndefined();
		vi.stubEnv("PI_LENS_TEST_MODE", "true");
		expect(testNpmScriptOverride()).toBeUndefined();
		vi.stubEnv("PI_LENS_TEST_MODE", "1");
		expect(testNpmScriptOverride()).toBe("/tmp/fake-npm.js");
		vi.stubEnv("PI_LENS_TEST_NPM_SCRIPT", undefined);
		expect(testNpmScriptOverride()).toBeUndefined();
	});
});
