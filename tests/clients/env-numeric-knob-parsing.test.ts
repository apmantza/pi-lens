/**
 * #5419: one parse for the non-negative integer `PI_LENS_*` knobs.
 *
 * Every knob in the table reads its value through the production reader the
 * built module exports (or, for a module-load constant, through a fresh import
 * of the built module). The contract the table pins, for every knob:
 *
 * - unset, blank and whitespace-only values mean the default;
 * - an explicit `0` is a value, not the default (before #5419 it was the
 *   default for the five `Math.max(0, parseInt(…) || d)` constants, and a blank
 *   value was 0 for the `Number(raw) >= 0` readers);
 * - a non-numeric or negative value means the default.
 *
 * Recurrence: #5419 (alignment family 7, env tunables): `""` disabled
 * `PI_LENS_CASCADE_SETTLE_WAIT_MS` and `PI_LENS_LSP_DRIFT_CHECK_MS`, `"0"`
 * could not disable touch debounce, and `"abc"` made the tool-refresh and
 * warmup timers 1 ms.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cascadeSettleWaitMs } from "../../clients/cascade-budget.js";
import {
	maxPerSession,
	refreshIntervalMs,
	refreshTimeoutMs,
	retryIntervalMs,
} from "../../clients/installer/managed-tool-refresh.js";
import { driftCheckIntervalMs } from "../../clients/lsp/document-drift.js";
import { getFullScanWallClockMs } from "../../clients/lsp/workspace-sweep-hold.js";
import {
	_resetModuleReportConfigForTests,
	getLspBudgetMs,
} from "../../clients/module-report-lsp.js";
import { declarationLookIntervalMs } from "../../clients/out-of-band-changes.js";
import {
	graphCheckpointMinIntervalMs,
	graphPersistDebounceMs,
} from "../../clients/review-graph/builder.js";
import {
	_resetRunnerTimeoutFloorCacheForTests,
	getRunnerTimeoutFloorMs,
} from "../../clients/runtime-config.js";
import { scheduleManagedToolRefresh } from "../../clients/runtime-session.js";
import { getEffectiveLspIdleResetMs } from "../../clients/runtime-turn.js";
import { wordIndexPersistDebounceMs } from "../../clients/word-index.js";
import { matchingCloseIndex, stripSource } from "../support/sweep-kit.js";

const saved = new Map<string, string | undefined>();

function setKnob(key: string, value: string | undefined): void {
	if (!saved.has(key)) saved.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
	vi.restoreAllMocks();
});

/** The raw values the table feeds every knob. `0` and `7` are the two values. */
const RAW_VALUES: ReadonlyArray<
	readonly [label: string, raw: string | undefined]
> = [
	["unset", undefined],
	["blank", ""],
	["whitespace", "   "],
	["zero", "0"],
	["non-numeric", "abc"],
	["negative", "-1"],
	["infinity", "Infinity"],
	["fraction", "7.9"],
	["seven", "7"],
];

/**
 * The contract, per raw value: explicit 0 is a value, a fraction floors to its
 * integer, and every other value (unset, blank, non-numeric, negative,
 * non-finite) is the default.
 */
function expectedFor(
	raw: string | undefined,
	defaultValue: number,
	zeroIsDefault = false,
): number {
	if (raw === "0") return zeroIsDefault ? defaultValue : 0;
	if (raw === "7" || raw === "7.9") return 7;
	return defaultValue;
}

interface Reader {
	env: string;
	defaultValue: number;
	read(): number;
}

const READERS: readonly Reader[] = [
	{
		env: "PI_LENS_CASCADE_SETTLE_WAIT_MS",
		defaultValue: 5000,
		read: () => cascadeSettleWaitMs(),
	},
	{
		env: "PI_LENS_LSP_DRIFT_CHECK_MS",
		defaultValue: 10_000,
		read: () => driftCheckIntervalMs(),
	},
	{
		env: "PI_LENS_DECLARATION_LOOK_MS",
		defaultValue: 2000,
		read: () => declarationLookIntervalMs(),
	},
	{
		env: "PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS",
		defaultValue: 1500,
		read: () => graphPersistDebounceMs(),
	},
	{
		env: "PI_LENS_GRAPH_CHECKPOINT_MIN_INTERVAL_MS",
		defaultValue: 5000,
		read: () => graphCheckpointMinIntervalMs(),
	},
	{
		env: "PI_LENS_WORD_INDEX_PERSIST_DEBOUNCE_MS",
		defaultValue: 1500,
		read: () => wordIndexPersistDebounceMs(),
	},
	{
		env: "PI_LENS_MODULE_REPORT_LSP_BUDGET_MS",
		defaultValue: 0,
		read: () => {
			_resetModuleReportConfigForTests();
			return getLspBudgetMs();
		},
	},
	{
		env: "PI_LENS_TOOL_REFRESH_INTERVAL_MS",
		defaultValue: 7 * 24 * 60 * 60 * 1000,
		read: () => refreshIntervalMs(),
	},
	{
		env: "PI_LENS_TOOL_REFRESH_RETRY_MS",
		defaultValue: 24 * 60 * 60 * 1000,
		read: () => retryIntervalMs(),
	},
	{
		env: "PI_LENS_TOOL_REFRESH_MAX_PER_SESSION",
		defaultValue: 1,
		read: () => maxPerSession(),
	},
	{
		env: "PI_LENS_INSTALL_TIMEOUT_MS",
		defaultValue: 120_000,
		read: () => refreshTimeoutMs(),
	},
];

describe("#5419 numeric knobs read blank as unset and 0 as a value", () => {
	it.each(
		READERS.flatMap((reader) =>
			RAW_VALUES.map(
				([label, raw]) => [reader.env, label, raw, reader] as const,
			),
		),
	)("%s reads %s as the contract says", (_env, _label, raw, reader) => {
		setKnob(reader.env, raw);
		expect(reader.read()).toBe(expectedFor(raw, reader.defaultValue));
	});
});

// #4907: `refreshTimeoutMs` is the managed-tool refresh spawn's timer budget, and
// Node arms a delay above 2^31-1 ms (24.8 days) as 1 ms, so a 30-day
// `PI_LENS_INSTALL_TIMEOUT_MS` killed every refresh the moment it started. The
// parse above is unchanged (zero stays a value); only the delay is clamped.
describe("#4907 the refresh timeout is a timer budget and stops at Node's ceiling", () => {
	it.each([
		["thirty days", "2592000000", 2_147_483_647],
		["the ceiling itself", "2147483647", 2_147_483_647],
		["an hour", "3600000", 3_600_000],
		["zero, still a value", "0", 0],
	])("reads %s as the contract says", (_label, raw, expected) => {
		setKnob("PI_LENS_INSTALL_TIMEOUT_MS", raw);
		expect(refreshTimeoutMs()).toBe(expected);
	});
});

describe("#5419 the touch, settle and early-unblock constants read the same contract", () => {
	// Module-load constants: each row re-imports the built module under the
	// row's environment. The five knobs share the row's raw value.
	// The nav wait is the one positive-or-default knob (#5419 F1): a 0 budget
	// reaches getClientForFile as "no timeout", so 0 reads as the default.
	const LSP_KNOBS: ReadonlyArray<
		readonly [
			env: string,
			constant: string,
			defaultValue: number,
			zeroIsDefault?: boolean,
		]
	> = [
		[
			"PI_LENS_LSP_NAV_CLIENT_WAIT_MS",
			"NAV_CLIENT_WAIT_TIMEOUT_MS",
			1500,
			true,
		],
		["PI_LENS_LSP_TOUCH_DEBOUNCE_MS", "TOUCH_DEBOUNCE_MS", 1500],
		[
			"PI_LENS_LSP_DIAGNOSTICS_SEMANTIC_THRESHOLD_MS",
			"DIAGNOSTICS_SEMANTIC_SETTLE_THRESHOLD_MS",
			250,
		],
		[
			"PI_LENS_LSP_DIAGNOSTICS_SEMANTIC_SETTLE_MS",
			"DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS",
			400,
		],
		["PI_LENS_LSP_EARLY_UNBLOCK_GRACE_MS", "EARLY_UNBLOCK_GRACE_MS", 400],
	];

	it.each(RAW_VALUES)(
		"LSP constants read %s as the contract says",
		async (_label, raw) => {
			for (const [env] of LSP_KNOBS) setKnob(env, raw);
			vi.resetModules();
			const lsp =
				(await import("../../clients/lsp/index.js")) as unknown as Record<
					string,
					number
				>;
			for (const [, constant, defaultValue, zeroIsDefault] of LSP_KNOBS) {
				expect(lsp[constant], constant).toBe(
					expectedFor(raw, defaultValue, zeroIsDefault),
				);
			}
		},
	);

	// The tool-call nav budget reads the same knob (#5419 F1). Its own knob
	// PI_LENS_TOOLCALL_NAV_TOUCH_MS, when set, takes precedence; this row leaves
	// it unset so the shared knob is the one read.
	it.each(RAW_VALUES)(
		"LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS reads %s as the nav knob's positive rule",
		async (_label, raw) => {
			setKnob("PI_LENS_TOOLCALL_NAV_TOUCH_MS", undefined);
			setKnob("PI_LENS_LSP_NAV_CLIENT_WAIT_MS", raw);
			vi.resetModules();
			const toolCall =
				(await import("../../clients/runtime-tool-call.js")) as unknown as Record<
					string,
					number
				>;
			expect(toolCall.LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS).toBe(
				expectedFor(raw, 1500, true),
			);
		},
	);
});

describe("#5419 the tool-refresh delay reads the same contract", () => {
	it.each(RAW_VALUES)(
		"PI_LENS_TOOL_REFRESH_DELAY_MS reads %s as the contract says",
		(_label, raw) => {
			setKnob("PI_LENS_TOOL_REFRESH_DELAY_MS", raw);
			// The timer is the clock boundary: a no-op stub records the delay the
			// scheduler asked for without arming a real 30 s timer.
			const setTimeoutSpy = vi
				.spyOn(globalThis, "setTimeout")
				.mockImplementation((() => ({
					unref: () => undefined,
				})) as unknown as typeof setTimeout);
			scheduleManagedToolRefresh(() => undefined, false);
			expect(setTimeoutSpy.mock.calls.at(-1)?.[1]).toBe(
				expectedFor(raw, 30_000),
			);
		},
	);
});

/**
 * #4907 round 2: Node arms a timer delay above 2^31-1 ms (24.8 days) as 1 ms, so
 * a knob that an operator sets to "30 days" fired at once wherever its value
 * reached a timer. Each reader below keeps the parse the cells above pin; only
 * the delay it hands a timer stops at the ceiling.
 */
const THIRTY_DAYS = "2592000000";
const TIMER_CEILING = 2_147_483_647;

describe("#4907 a wait knob set to thirty days stops at Node's timer ceiling", () => {
	it("PI_LENS_TOOL_REFRESH_DELAY_MS arms the refresh timer at the ceiling", () => {
		setKnob("PI_LENS_TOOL_REFRESH_DELAY_MS", THIRTY_DAYS);
		const setTimeoutSpy = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation((() => ({
				unref: () => undefined,
			})) as unknown as typeof setTimeout);
		scheduleManagedToolRefresh(() => undefined, false);
		expect(setTimeoutSpy.mock.calls.at(-1)?.[1]).toBe(TIMER_CEILING);
	});

	it("the LSP wait constants stop at the ceiling", async () => {
		setKnob("PI_LENS_LSP_NAV_CLIENT_WAIT_MS", THIRTY_DAYS);
		setKnob("PI_LENS_LSP_DIAGNOSTICS_SEMANTIC_SETTLE_MS", THIRTY_DAYS);
		setKnob("PI_LENS_LSP_EARLY_UNBLOCK_GRACE_MS", THIRTY_DAYS);
		vi.resetModules();
		const lsp =
			(await import("../../clients/lsp/index.js")) as unknown as Record<
				string,
				number
			>;
		expect(lsp.NAV_CLIENT_WAIT_TIMEOUT_MS).toBe(TIMER_CEILING);
		expect(lsp.DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS).toBe(TIMER_CEILING);
		expect(lsp.EARLY_UNBLOCK_GRACE_MS).toBe(TIMER_CEILING);
	});

	it("the tool-call touch budgets stop at the ceiling", async () => {
		setKnob("PI_LENS_TOOLCALL_NAV_TOUCH_MS", THIRTY_DAYS);
		setKnob("PI_LENS_TOOLCALL_TOUCH_MS", THIRTY_DAYS);
		vi.resetModules();
		const toolCall =
			(await import("../../clients/runtime-tool-call.js")) as unknown as Record<
				string,
				number
			>;
		expect(toolCall.LSP_TOOLCALL_NAV_TOUCH_BUDGET_MS).toBe(TIMER_CEILING);
		expect(toolCall.LSP_TOOLCALL_TOUCH_BUDGET_MS).toBe(TIMER_CEILING);
	});

	it("the module-report LSP budget stops at the ceiling", () => {
		setKnob("PI_LENS_MODULE_REPORT_LSP_BUDGET_MS", THIRTY_DAYS);
		_resetModuleReportConfigForTests();
		expect(getLspBudgetMs()).toBe(TIMER_CEILING);
		_resetModuleReportConfigForTests();
	});

	it("the runner timeout floor stops at the ceiling", () => {
		setKnob("PI_LENS_RUNNER_TIMEOUT_FLOOR_MS", THIRTY_DAYS);
		_resetRunnerTimeoutFloorCacheForTests();
		expect(getRunnerTimeoutFloorMs()).toBe(TIMER_CEILING);
		_resetRunnerTimeoutFloorCacheForTests();
	});

	it("the full-scan wall clock and the idle reset it floors stop at the ceiling", () => {
		setKnob("PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS", THIRTY_DAYS);
		// The idle-reset delay is the sweep's wall clock plus a safety margin, so
		// a clamped wall clock alone still sums past the ceiling.
		expect(getFullScanWallClockMs()).toBe(TIMER_CEILING);
		expect(getEffectiveLspIdleResetMs()).toBe(TIMER_CEILING);
	});
});

/**
 * #4907 round 2: the LSP client's ten wait budgets (`clients/lsp/client.ts`) were
 * read by a hand copy of the positive-integer parse with no ceiling (AGENTS.md
 * shape 83: a rule re-derived beside its owner). They now read through
 * `positiveIntEnv`.
 *
 * Only `INITIALIZE_TIMEOUT_MS` is exported, and exporting the other nine would
 * add a name every `vi.mock("client.js")` factory omits (29 rows of the
 * vi-mock export baseline). So the first table reads that one budget through a
 * fresh import, as the old copy's contract written out by hand: unset, blank,
 * zero, negative and non-numeric are the default; a leading integer is read as
 * written; a value past a safe integer is still a value (the old copy accepted
 * it) and now stops at the ceiling with every other large one; a digit string
 * so long that it parses to Infinity is the default. The census below it holds
 * the other nine to the same call shape, so a reader that drops the ceiling
 * (or reads the variable by hand again) reds.
 */
describe("#4907 the LSP client's wait budgets read the positive-integer contract with the ceiling", () => {
	const ROWS: ReadonlyArray<
		readonly [
			label: string,
			raw: string | undefined,
			expected: number | "default",
		]
	> = [
		["unset", undefined, "default"],
		["blank", "", "default"],
		["whitespace", "   ", "default"],
		["zero", "0", "default"],
		["negative", "-1", "default"],
		["non-numeric", "abc", "default"],
		["a fraction", "1.5", 1],
		["a leading integer", "12ms", 12],
		["seven", "7", 7],
		["thirty days", THIRTY_DAYS, TIMER_CEILING],
		["the ceiling itself", "2147483647", TIMER_CEILING],
		["a value past a safe integer", "99999999999999999999", TIMER_CEILING],
		[
			"a negative value past a safe integer",
			"-99999999999999999999",
			"default",
		],
		["a digit string that parses to Infinity", "9".repeat(400), "default"],
	];

	it.each(ROWS)(
		"PI_LENS_LSP_INIT_TIMEOUT_MS reads %s as the contract says",
		async (_label, raw, expected) => {
			setKnob("PI_LENS_LSP_INIT_TIMEOUT_MS", raw);
			vi.resetModules();
			const client = await import("../../clients/lsp/client.js");
			expect(client.INITIALIZE_TIMEOUT_MS).toBe(
				expected === "default" ? 15_000 : expected,
			);
		},
	);

	// Recurrence: AGENTS.md shape 83. The ten budgets were read by a local
	// `positiveIntFromEnv` with no ceiling; a new budget added beside them by
	// copying that shape (or by `Number.parseInt(process.env...)`) would arm a
	// 30-day value as 1 ms again. Code, not prose: comments are blanked, strings
	// kept (the variable names are the evidence).
	it("every wait budget in client.ts reads through positiveIntEnv with the ceiling", () => {
		const raw = fs.readFileSync(
			path.join(process.cwd(), "clients", "lsp", "client.ts"),
			"utf8",
		);
		const code = stripSource(raw, { strings: "keep" });
		const calls: string[] = [];
		for (const match of code.matchAll(/\bpositiveIntEnv\(/g)) {
			const open = (match.index ?? 0) + match[0].length - 1;
			const close = matchingCloseIndex(code, open, "(", ")", {
				quoteAware: true,
			});
			calls.push(
				code
					.slice(open + 1, close)
					.replace(/\s+/g, " ")
					.trim(),
			);
		}
		expect(calls.map((call) => call.split(",")[0])).toEqual(
			[
				"PI_LENS_LSP_INIT_TIMEOUT_MS",
				"PI_LENS_LSP_NAV_REQUEST_TIMEOUT_MS",
				"PI_LENS_LSP_DIAGNOSTICS_WAIT_MS",
				"PI_LENS_LSP_PULL_RETRY_INTERVAL_MS",
				"PI_LENS_LSP_PULL_REQUEST_TIMEOUT_MS",
				"PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS",
				"PI_LENS_LSP_EXIT_NOTIFY_TIMEOUT_MS",
				"PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS",
				"PI_LENS_LSP_EXECUTE_COMMAND_TIMEOUT_MS",
				"PI_LENS_LSP_PROJECT_IDENTITY_PROBE_TIMEOUT_MS",
			].map((name) => JSON.stringify(name)),
		);
		for (const call of calls) {
			expect(call, call).toMatch(
				/^"PI_LENS_LSP_[A-Z_]+", [0-9_]+, MAX_TIMER_DELAY_MS, "max",?$/,
			);
		}
		// No second parse of the budgets: the retired copy's name must not return.
		expect(code).not.toMatch(/\bpositiveIntFromEnv\b/);
	});
});
