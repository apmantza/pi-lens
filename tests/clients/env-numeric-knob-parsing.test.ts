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
import type { LSPClientState } from "../../clients/lsp/client.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { waitFor } from "./interleaving-kit.js";
import {
	createMockLspProcess,
	createMockState,
} from "./lsp/mock-client-state.js";
import { openDocumentRecords } from "../support/lsp-open-documents.js";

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
	// vi.restoreAllMocks() does not undo vi.doMock. Undo it here, not in the case:
	// a case that throws between its doMock and its own finally would leak the
	// mock into the next case. Recurrence: #5895 review, Greptile P2 on the
	// shutdown-rows case.
	vi.doUnmock("node:fs");
	vi.resetModules();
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
	["seconds", "7s"],
	["a ms suffix", "7ms"],
	["seven", "7"],
];

/**
 * The contract, per raw value: explicit 0 is a value, a `ms` suffix is read as
 * written, and every other value (unset, blank, non-numeric, negative,
 * non-finite, a fraction, `7s`) is the default (#6166: one text rule).
 */
function expectedFor(
	raw: string | undefined,
	defaultValue: number,
	zeroIsDefault = false,
): number {
	if (raw === "0") return zeroIsDefault ? defaultValue : 0;
	if (raw === "7" || raw === "7ms") return 7;
	return defaultValue;
}

interface Reader {
	env: string;
	defaultValue: number;
	/** A knob whose zero is invalid (a timeout), so `0` reads as the default. */
	zeroIsDefault?: boolean;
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
		// #6166: the installer reads this variable with the same rule, and a 0 ms
		// spawn budget times out before it starts, so zero is the default here.
		zeroIsDefault: true,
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
		expect(reader.read()).toBe(
			expectedFor(raw, reader.defaultValue, reader.zeroIsDefault),
		);
	});
});

// #4907: `refreshTimeoutMs` is the managed-tool refresh spawn's timer budget, and
// Node arms a delay above 2^31-1 ms (24.8 days) as 1 ms, so a 30-day
// `PI_LENS_INSTALL_TIMEOUT_MS` killed every refresh the moment it started. The
// parse above reads zero as the default (#6166), so only the delay is clamped here.
describe("#4907 the refresh timeout is a timer budget and stops at Node's ceiling", () => {
	it.each([
		["thirty days", "2592000000", 2_147_483_647],
		["the ceiling itself", "2147483647", 2_147_483_647],
		["an hour", "3600000", 3_600_000],
		// #6166: a 0 ms spawn budget times out before the spawn starts.
		["zero, invalid for a timeout", "0", 120_000],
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
 * so long that it parses to Infinity is the default. The other nine are read
 * through the exported caller that arms each one, so a reader that drops the
 * ceiling reds on the delay it arms.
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
		["a fraction", "1.5", "default"],
		["seconds", "10s", "default"],
		["a ms suffix", "12ms", 12],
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

	// Recurrence: AGENTS.md shape 83 and #4907 round 3. The ten budgets were
	// read by a local `positiveIntFromEnv` with no ceiling, and round 2 proved
	// the nine unexported ones by a source census a quoted call could satisfy.
	// Each one is the default argument, or the bare delay, of an exported
	// caller, so the proof is that caller's real arm: a reader that drops the
	// ceiling arms 2592000000, which Node fires after 1 ms. The liveness ping's
	// only exported caller is `createLSPClient`; its row is in
	// `tests/clients/lsp/liveness-probe-capability-gate.test.ts`, which already
	// runs a real server.
	it.each(CLIENT_WAITS)(
		"%s arms its exported caller's timer at the ceiling",
		async (knob, drive) => {
			setKnob(knob, THIRTY_DAYS);
			vi.resetModules();
			const client = await import("../../clients/lsp/client.js");
			const delays = await armedDelays((armedPast) => drive(client, armedPast));
			expect(delays).toContain(TIMER_CEILING);
			expect(Math.max(...delays)).toBeLessThanOrEqual(TIMER_CEILING);
		},
	);

	// ATCkT, #4907 round 7: the two shutdown drives above hand `clientShutdown`
	// the fixture's synthetic pid. Where `/proc` cannot answer (macOS, a
	// hardened Linux container) the kill-ownership predicate has no kernel
	// evidence and the pid IS signalled: a real `process.kill(-pid)` group
	// signal here, `taskkill /F /T /PID pid` on Windows — AGENTS.md shape 50, a
	// test double's fabricated identifier reaching code that acts on it. The
	// drives must hand teardown a pid the predicate refuses, so the only signal
	// is the mock handle's own kill. This cell simulates the no-`/proc` host by
	// failing every `/proc` read at the fresh import, and asserts the shutdown
	// drives never group-signal anything. The win32 branch is denied by the
	// same pid (`pid > 0` is false), not by an executed branch on this host.
	it("the shutdown rows never signal an unowned pid where /proc cannot answer", async () => {
		vi.doMock("node:fs", async (importOriginal) => {
			const mod = await importOriginal<typeof import("node:fs")>();
			return {
				...mod,
				readFileSync: ((path: unknown, options?: unknown) => {
					if (String(path).startsWith("/proc/")) {
						throw new Error("simulated host without /proc");
					}
					return mod.readFileSync(path as string, options as never);
				}) as typeof mod.readFileSync,
			};
		});
		vi.resetModules();
		const client =
			(await import("../../clients/lsp/client.js")) as ClientModule;
		const killSpy = vi
			.spyOn(process, "kill")
			.mockImplementation(() => true as never);
		const shutdownRows = CLIENT_WAITS.filter(
			([knob]) =>
				knob === "PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS" ||
				knob === "PI_LENS_LSP_EXIT_NOTIFY_TIMEOUT_MS",
		);
		expect(shutdownRows).toHaveLength(2);
		try {
			for (const [knob, drive] of shutdownRows) {
				setKnob(knob, THIRTY_DAYS);
				// Same real-timer shape as the rows above: the escalation's 1500 ms
				// timer arms for real and armedDelays clears every pending timer.
				await armedDelays((armedPast) => drive(client, armedPast));
				setKnob(knob, undefined);
			}
			const groupSignals = killSpy.mock.calls.filter(
				([pid]) => typeof pid === "number" && pid < 0,
			);
			expect(groupSignals).toEqual([]);
		} finally {
			killSpy.mockRestore();
		}
	});

	// Recurrence: #4907 round 3 (Greptile tP5N). With the pull budget and the
	// caller's wait both at the ceiling, a server with named sources raced its
	// fan-out against `budget + 25` ms, which Node fires after 1 ms: the race
	// read "unavailable" while every request was still running, and a server
	// with a pull-retry budget sent a second fan-out on top of the first.
	it("a named-source pull race at the ceiling keeps waiting for its requests", async () => {
		setKnob("PI_LENS_LSP_PULL_REQUEST_TIMEOUT_MS", THIRTY_DAYS);
		setKnob("PI_LENS_LSP_PULL_RETRY_INTERVAL_MS", "1");
		vi.resetModules();
		const client = await import("../../clients/lsp/client.js");
		const { spawnAbortScope } = await import("../../clients/safe-spawn.js");
		// An unknown server id takes the default strategy: a 250 ms retry budget.
		const state = await freshPullState("fake-unknown");
		await registerTwoPullSources(client, state);
		// Every pull stays open until the test ends; the race alone can end it.
		const held: Array<(answer: unknown) => void> = [];
		const sendRequest = vi.fn(
			(_method: string, _params: unknown) =>
				new Promise<unknown>((resolve) => {
					held.push(resolve);
				}),
		);
		state.connection.sendRequest =
			sendRequest as unknown as typeof state.connection.sendRequest;
		const abort = new AbortController();
		let settledWait: Promise<unknown> | undefined;
		// Real timers. The deadline arm is the ceiling itself and the retry
		// interval is 1 ms, so the fan-out needs no clock advance, and a spy
		// created while fake timers are active saves the fake as its "original" —
		// a later `vi.restoreAllMocks()` re-applied it over the real timer after
		// the clock was gone, and every timer the rows below armed through the
		// stale global never fired (the two clientShutdown rows hung on the kill
		// escalation's 1500 ms timer). The recorded delays are the same
		// observable either way: what production asked the clock to arm.
		const pulls = () =>
			sendRequest.mock.calls.filter(
				([method]) => method === "textDocument/diagnostic",
			);
		let delays: number[];
		try {
			delays = await armedDelays(async () => {
				settledWait = spawnAbortScope.run(abort.signal, () =>
					client.clientWaitForDiagnostics(state, PULL_FILE, TIMER_CEILING, {
						pullOnly: true,
					}),
				);
				// The first fan-out (the bare request and the two named sources)
				// goes out in the first ticks; the second waits for the 250 ms
				// retry budget, past this window. The poll is the sanctioned
				// interleaving-kit primitive: bounded, scale-aware, and it names
				// its caller on exhaustion.
				await waitFor(
					() => pulls().length,
					(n) => n >= 3,
					{ timeoutMs: 2000 },
				);
			});
		} finally {
			abort.abort();
			for (const resolve of held) resolve(CLEAN_PULL);
		}
		await settledWait;

		// One fan-out (the bare request and the two named sources), still open.
		expect(pulls()).toHaveLength(3);
		expect(Math.max(...delays)).toBeLessThanOrEqual(TIMER_CEILING);
	});

	// Recurrence: #4907 round 4 (F12 of the round 3 verify). The pull-retry pause
	// slept its whole interval, so a thirty-day knob armed 2147483647 ms inside a
	// 300 ms wait, and the wait sat on that ref'd timer for 24.8 days. Its sibling
	// in `pullDiagnosticsWhenReady` sleeps `min(interval, remaining)`. Real
	// timers, same reason as the race above (a spy created under fake timers is
	// re-applied as a dead clock by a later `vi.restoreAllMocks()`): every arm is
	// at most the budget and fires in real time, so the drive resolving within
	// the test's own timeout carries the settle the fake-clock `settled` flag
	// and `vi.getTimerCount() === 0` used to carry — a pause armed past the
	// budget never fires, the wait never settles, and this test times out.
	it("the pull-retry pause at thirty days never outlives a 300 ms wait", async () => {
		setKnob("PI_LENS_LSP_PULL_RETRY_INTERVAL_MS", THIRTY_DAYS);
		vi.resetModules();
		const client = await import("../../clients/lsp/client.js");
		// The unknown server takes the default 250 ms retry budget, inside the wait.
		const state = answering(await freshPullState("fake-unknown"), CLEAN_PULL);
		let settled = false;
		const delays = await armedDelays(async () => {
			await client.clientWaitForDiagnostics(state, PULL_FILE, 300, {
				pullOnly: true,
			});
			settled = true;
		});
		expect(settled).toBe(true);
		expect(Math.max(...delays)).toBeLessThanOrEqual(300);
	});
});

const PULL_FILE = "/project/src/app.ts";
const PULL_KEY = normalizeMapKey(PULL_FILE);

type ClientModule = typeof import("../../clients/lsp/client.js");
/** Resolves once a delay longer than `ms` has been armed. */
type ArmedPast = (ms: number) => Promise<void>;
type Drive = (client: ClientModule, armedPast: ArmedPast) => Promise<unknown>;

/**
 * Run `drive` with `setTimeout` observed: every delay armed during it is
 * recorded, the timer is armed for real, and every timer still pending after
 * `drive` is cleared, so a wait the test leaves open holds nothing.
 */
async function armedDelays(
	drive: (armedPast: ArmedPast) => Promise<unknown>,
): Promise<number[]> {
	const real = globalThis.setTimeout;
	const armed: number[] = [];
	const timers: Array<ReturnType<typeof setTimeout>> = [];
	const waiters: Array<{ ms: number; resolve: () => void }> = [];
	const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		handler: () => void,
		ms?: number,
	) => {
		const timer = real(handler, ms);
		armed.push(Number(ms));
		timers.push(timer);
		for (const waiter of waiters) if (Number(ms) > waiter.ms) waiter.resolve();
		return timer;
	}) as unknown as typeof setTimeout);
	const armedPast: ArmedPast = (ms) =>
		new Promise<void>((resolve) => {
			if (armed.some((delay) => delay > ms)) resolve();
			else waiters.push({ ms, resolve });
		});
	try {
		await drive(armedPast);
	} finally {
		spy.mockRestore();
		for (const timer of timers) clearTimeout(timer);
	}
	return armed;
}

/** A pull-mode client double: the connection is the only fake. */
function pullClientState(serverId: string): LSPClientState {
	const state = createMockState({
		serverId,
		root: "/project",
		workspaceDiagnosticsSupport: {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "dynamic",
		},
		staticDiagnosticsMode: "push-only",
	});
	openDocumentRecords(state).openDocuments.add(PULL_KEY);
	return state;
}

/** `pullClientState` with the pull owner the case's `vi.resetModules` loaded:
 * it reads the request timeout when it is evaluated, and the fixture's static
 * import is older than the knob. */
async function freshPullState(serverId: string): Promise<LSPClientState> {
	const { createPullRequests } = await import("../../clients/lsp/pull.js");
	return Object.assign(pullClientState(serverId), {
		pulls: createPullRequests(),
	});
}

/** Register two named diagnostic sources through the real capability handler. */
async function registerTwoPullSources(
	client: ClientModule,
	state: LSPClientState,
): Promise<void> {
	client.setupIncomingHandlers(state, undefined);
	const onRequest = state.connection.onRequest as unknown as {
		mock: { calls: Array<[string, (params: unknown) => unknown]> };
	};
	const register = onRequest.mock.calls.find(
		([method]) => method === "client/registerCapability",
	)?.[1];
	if (!register) throw new Error("client/registerCapability not installed");
	await register({
		registrations: ["syntax", "semantic"].map((identifier) => ({
			id: `${identifier}-1`,
			method: "textDocument/diagnostic",
			registerOptions: { identifier },
		})),
	});
}

/**
 * A state whose teardown cannot signal the fixture's synthetic pid 12345.
 * The termination boundary runs against pid 0 and the mock handle — the same
 * shape `client-internals.test.ts` uses for `clientShutdown` — so the Windows
 * branch skips (`pid > 0` is false), the POSIX group kill is refused
 * (`pid <= 0`), and the only signal is the mock handle's own `kill`.
 */
function shutdownMockState(): LSPClientState {
	const proc = { killed: false, kill: vi.fn(() => true), unref: vi.fn() };
	return createMockState({
		lspProcess: {
			...createMockLspProcess(),
			pid: 0,
			process: proc as unknown as NodeJS.Process,
		} as unknown as LSPClientState["lspProcess"],
	});
}

/** A connection whose every request answers at once with `result`. */
function answering(state: LSPClientState, result: unknown): LSPClientState {
	state.connection.sendRequest = vi.fn(
		async () => result,
	) as unknown as typeof state.connection.sendRequest;
	return state;
}

const CLEAN_PULL = { kind: "full", items: [] };

/** Each unexported wait budget and the exported caller that arms it. */
const CLIENT_WAITS: ReadonlyArray<readonly [knob: string, drive: Drive]> = [
	[
		"PI_LENS_LSP_NAV_REQUEST_TIMEOUT_MS",
		(client) =>
			client.navRequest(
				answering(createMockState(), null),
				"textDocument/hover",
				{},
			),
	],
	[
		// The `reply-first` fence a version-less server (yaml) gets on a change.
		"PI_LENS_LSP_DIAGNOSTICS_WAIT_MS",
		(client) => {
			const state = answering(createMockState({ serverId: "yaml" }), []);
			state.operationSupport.documentSymbol = true;
			openDocumentRecords(state).openDocuments.add(PULL_KEY);
			openDocumentRecords(state).openDocumentUris.set(
				PULL_KEY,
				`file://${PULL_FILE}`,
			);
			openDocumentRecords(state).documentVersions.set(PULL_KEY, 0);
			return client.handleNotifyOpen(
				state,
				PULL_FILE,
				"content 1",
				"typescript",
			);
		},
	],
	// PI_LENS_LSP_PULL_RETRY_INTERVAL_MS is not here: its pause is bounded by the
	// retry budget, not the ceiling, and the test below asserts that bound.
	[
		// The per-request bound is `min(PULL_REQUEST_TIMEOUT_MS, budget)`, so the
		// caller's budget is past the ceiling and the knob decides.
		"PI_LENS_LSP_PULL_REQUEST_TIMEOUT_MS",
		async (client) =>
			client.clientWaitForDiagnostics(
				answering(await freshPullState("typescript"), CLEAN_PULL),
				PULL_FILE,
				Number.MAX_SAFE_INTEGER,
				{ pullOnly: true },
			),
	],
	[
		"PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS",
		(client) => client.clientShutdown(answering(shutdownMockState(), null)),
	],
	[
		"PI_LENS_LSP_EXIT_NOTIFY_TIMEOUT_MS",
		(client) => client.clientShutdown(answering(shutdownMockState(), null)),
	],
	[
		"PI_LENS_LSP_EXECUTE_COMMAND_TIMEOUT_MS",
		(client) => {
			const state = answering(createMockState(), null);
			state.advertisedCommands.add("pi.lens.probe");
			return client.runServerCommand(state, "pi.lens.probe", []);
		},
	],
	[
		"PI_LENS_LSP_PROJECT_IDENTITY_PROBE_TIMEOUT_MS",
		(client) => {
			const state = answering(createMockState(), null);
			state.advertisedCommands.add("pi.lens.probe");
			return client.runReadOnlyServerCommand(state, "pi.lens.probe", []);
		},
	],
];
