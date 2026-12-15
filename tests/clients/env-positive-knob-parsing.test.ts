/**
 * One parse for the positive `PI_LENS_*` knobs the byte, microsecond, budget and
 * timeout readers share: a value the one text rule refuses (a fraction, another
 * unit, an exponent) or a zero is the default (`positiveIntEnv` in
 * `clients/env-utils.ts`).
 *
 * Recurrence: AGENTS.md shape 83 (a rule re-derived beside its owner). Eight
 * readers spelled the same `Number(raw)` plus `Number.isFinite(raw) && raw > 0`
 * guard by hand next to the seam, so a change to the seam's rule reached some
 * knobs and not others. #6166 folded the last 14 of them, which still kept a
 * fraction and read `12ms` as the default while every other knob read it as 12,
 * onto the same rule. Each row reads its knob through the production reader
 * the built module exports; the rows that sit behind a larger flow
 * (the review-graph memory and persist caps, the batch deadline) have their
 * cells beside their own suites.
 *
 * The contract per raw value: unset, blank, whitespace, zero, negative,
 * non-numeric, non-finite, fractional and unit-suffixed (`7s`) values are the
 * default; a positive whole number is read as written, with an optional `ms`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getLspBudgetCeiling,
	getLspBudgetIdleTimeoutMs,
	getLspBudgetRssCeilingBytes,
} from "../../clients/lsp-budget.js";
import { getFullScanWallClockMs } from "../../clients/lsp/workspace-sweep-hold.js";
import { quietWindowWaitMs } from "../../clients/quiet-window-config.js";
import {
	_resetRunnerTimeoutFloorCacheForTests,
	getRunnerTimeoutFloorMs,
} from "../../clients/runtime-config.js";
import {
	buildWordIndex,
	getLastWordIndexSerializeWork,
	serializeWordIndex,
} from "../../clients/word-index.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** The raw values every knob is fed. `7` and `7ms` are the two positive values. */
const RAW_VALUES: ReadonlyArray<
	readonly [label: string, raw: string | undefined]
> = [
	["unset", undefined],
	["blank", ""],
	["whitespace", "   "],
	["zero", "0"],
	["negative", "-1"],
	["non-numeric", "abc"],
	["infinity", "Infinity"],
	["seven", "7"],
	["seven ms", "7ms"],
	["seven and a half", "7.5"],
	["seven seconds", "7s"],
	["an exponent", "7e0"],
];

function setKnob(name: string, raw: string | undefined): void {
	if (raw === undefined) vi.stubEnv(name, undefined);
	else vi.stubEnv(name, raw);
}

/** A positive whole number is read as written; every other value is the default. */
function positiveOrDefault<T>(
	raw: string | undefined,
	read: (n: number) => T,
	defaultValue: T,
): T {
	return raw === "7" || raw === "7ms" ? read(7) : defaultValue;
}

interface Reader {
	env: string;
	read(): unknown;
	expected(raw: string | undefined): unknown;
}

const READERS: readonly Reader[] = [
	{
		env: "PI_LENS_LSP_BUDGET_CEILING",
		read: () => getLspBudgetCeiling(),
		expected: (raw) => positiveOrDefault(raw, (n) => n, 16),
	},
	{
		env: "PI_LENS_LSP_BUDGET_RSS_MB",
		read: () => getLspBudgetRssCeilingBytes(),
		expected: (raw) =>
			positiveOrDefault<number | undefined>(
				raw,
				(n) => n * 1024 * 1024,
				undefined,
			),
	},
	{
		env: "PI_LENS_LSP_BUDGET_IDLE_TIMEOUT_MS",
		read: () => getLspBudgetIdleTimeoutMs(),
		expected: (raw) => positiveOrDefault(raw, (n) => n, 60_000),
	},
	{
		env: "PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS",
		read: () => getFullScanWallClockMs(),
		expected: (raw) => positiveOrDefault(raw, (n) => n, 300_000),
	},
	{
		env: "PI_LENS_QUIET_WINDOW_WAIT_MS",
		read: () => quietWindowWaitMs(),
		expected: (raw) => positiveOrDefault(raw, (n) => n, 15_000),
	},
	{
		env: "PI_LENS_RUNNER_TIMEOUT_FLOOR_MS",
		read: () => {
			_resetRunnerTimeoutFloorCacheForTests();
			const floor = getRunnerTimeoutFloorMs();
			_resetRunnerTimeoutFloorCacheForTests();
			return floor;
		},
		expected: (raw) => positiveOrDefault(raw, (n) => n, 0),
	},
];

describe("positive PI_LENS knobs read through positiveIntEnv", () => {
	it.each(
		READERS.flatMap((reader) =>
			RAW_VALUES.map(
				([label, raw]) => [reader.env, label, raw, reader] as const,
			),
		),
	)("%s reads %s as the contract says", (_env, _label, raw, reader) => {
		setKnob(reader.env, raw);
		expect(reader.read()).toBe(reader.expected(raw));
	});
});

describe("PI_LENS_WORD_INDEX_MEMO_BACKSTOP_MS reads through positiveIntEnv", () => {
	const files = [
		{ path: "src/a.ts", content: "function alphaHandler() {}" },
		{ path: "src/b.ts", content: "function betaHandler(alpha) {}" },
	];
	const DEFAULT_BACKSTOP_MS = 10 * 60_000;

	/** Whether the next persist of an unchanged index is served from the memo. */
	function memoServesNextSerialize(index: ReturnType<typeof buildWordIndex>) {
		serializeWordIndex(index);
		return getLastWordIndexSerializeWork()?.tookFullPath === false;
	}

	it.each(RAW_VALUES.filter(([, raw]) => raw !== "7" && raw !== "7ms"))(
		"%s releases the memo at the default backstop, not later",
		(_label, raw) => {
			vi.useFakeTimers();
			setKnob("PI_LENS_WORD_INDEX_MEMO_BACKSTOP_MS", raw);
			const index = buildWordIndex(files);
			serializeWordIndex(index);
			vi.advanceTimersByTime(DEFAULT_BACKSTOP_MS);
			expect(memoServesNextSerialize(index)).toBe(false);
		},
	);

	it("takes a positive value in place of the default", () => {
		vi.useFakeTimers();
		setKnob("PI_LENS_WORD_INDEX_MEMO_BACKSTOP_MS", "1000");
		const index = buildWordIndex(files);
		serializeWordIndex(index);
		vi.advanceTimersByTime(1000);
		expect(memoServesNextSerialize(index)).toBe(false);
	});
});
