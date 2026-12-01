/**
 * One parse for the positive-finite `PI_LENS_*` knobs: a value that is not a
 * finite number above zero is the default (`toPositiveFinite` in
 * `clients/env-utils.ts`, the seam `slow-fs`, `quiet-window-config` and
 * `cascade-budget` already read through).
 *
 * Recurrence: AGENTS.md shape 83 (a rule re-derived beside its owner). Eight
 * readers spelled the same `Number(raw)` plus `Number.isFinite(raw) && raw > 0`
 * guard by hand next to the seam, so a change to the seam's rule reached some
 * knobs and not others. Each row reads its knob through the production reader
 * the built module exports; the rows that sit behind a larger flow
 * (the review-graph memory and persist caps, the batch deadline) have their
 * cells beside their own suites.
 *
 * The contract per raw value: unset, blank, whitespace, zero, negative,
 * non-numeric and non-finite values are the default; a positive number is read
 * as written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getLspBudgetCeiling,
	getLspBudgetIdleTimeoutMs,
	getLspBudgetRssCeilingBytes,
} from "../../clients/lsp-budget.js";
import { getFullScanWallClockMs } from "../../clients/lsp/workspace-sweep-hold.js";
import {
	buildWordIndex,
	getLastWordIndexSerializeWork,
	serializeWordIndex,
} from "../../clients/word-index.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** The raw values every knob is fed. `7` and `7.5` are the two positive values. */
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
	["seven and a half", "7.5"],
];

function setKnob(name: string, raw: string | undefined): void {
	if (raw === undefined) vi.stubEnv(name, undefined);
	else vi.stubEnv(name, raw);
}

/** A positive raw value is read as written; every other value is the default. */
function positiveOrDefault<T>(
	raw: string | undefined,
	read: (n: number) => T,
	defaultValue: T,
): T {
	return raw === "7" || raw === "7.5" ? read(Number(raw)) : defaultValue;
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
];

describe("positive-finite PI_LENS knobs read through toPositiveFinite", () => {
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

describe("PI_LENS_WORD_INDEX_MEMO_BACKSTOP_MS reads through toPositiveFinite", () => {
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

	it.each(RAW_VALUES.filter(([, raw]) => raw !== "7" && raw !== "7.5"))(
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
