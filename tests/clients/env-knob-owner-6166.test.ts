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
 * ONE text rule for every numeric knob (`clients/env-utils.ts`): the whole value
 * is a whole number, an optional `ms` and spaces (`^\s*\d+\s*(ms)?\s*$`).
 * `10s`, `2m`, `2e5`, `-5` and `12.5` are refused: the default applies
 * and one `env-knob-invalid` row is written per knob. A blank is not refused: it
 * reads as unset (maintainer decision 2026-12-15), the default with no row. Then the kind decides what
 * a zero means:
 * - positive (zero is invalid): zero is the default too;
 * - non-negative (zero is a value): zero is zero.
 *
 * Recurrence: #6166 (AGENTS.md shape 83, a rule re-derived beside its owner).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_resetAgentNudgeEnabledForTests,
	_resetInvalidEnvKnobsForTests,
	getInvalidEnvKnobs,
	nonNegativeIntEnv,
	positiveIntEnv,
	testNpmScriptOverride,
} from "../../clients/env-utils.js";
import {
	getMaxLogSizeMB,
	unusableLogLimitEnv,
} from "../../clients/log-rotation-limits.js";
import { refreshTimeoutMs } from "../../clients/installer/managed-tool-refresh.js";
import { readEnvAuxGraceMs } from "../../clients/lsp/auxiliary-lifecycle.js";
import { readLateAuxRearmTtlMs } from "../../clients/lsp/pending-aux-coverage.js";
import {
	_resetAgentNudgeForTests,
	recordCrossProcessTouches,
} from "../../clients/agent-nudge.js";
import { beginScope } from "../../clients/session-scope.js";
import { takeAgentNudge } from "../support/agent-nudges.js";
import {
	_resetProjectDataDirMemoForTests,
	getProjectDataDir,
} from "../../clients/file-utils.js";
import {
	_resetRecentTouchesForTests,
	appendRecentTouches,
} from "../../clients/recent-touches.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
	_resetInvalidEnvKnobsForTests();
	_resetAgentNudgeEnabledForTests();
});

type Row = readonly [label: string, raw: string, expected: number];

describe("positive knobs read a whole number, and anything else or a zero is the default", () => {
	// Was `Math.max(0, parseInt(raw) || 750)`: -5 was a 0 ms touch budget, which
	// `getClientForFile` reads as "no timeout".
	const TOUCH: readonly Row[] = [
		["a ms suffix", "12ms", 12],
		["zero", "0", 750],
		["a negative (was 0)", "-5", 750],
		["a fraction (was 3)", "3.9", 750],
		["seconds (was 10)", "10s", 750],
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
		["a ms suffix", "12ms", 12],
		["zero", "0", 40],
		["a negative (was 5)", "-5", 40],
		["a fraction (was 7)", "7.9", 40],
		["minutes (was 2)", "2m", 40],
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
		["a ms suffix (was the default)", "12ms", 12],
		["a padded ms suffix", "  12 ms ", 12],
		["zero (was 0)", "0", 120_000],
		["a negative", "-5", 120_000],
		["a fraction (was 3)", "3.9", 120_000],
	];
	it.each(INSTALL)(
		"PI_LENS_INSTALL_TIMEOUT_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_INSTALL_TIMEOUT_MS", raw);
			expect(refreshTimeoutMs()).toBe(expected);
		},
	);

	// Recurrence: the leading-integer parse read `10s` as 10 ms, `2m` as 2 ms and
	// `2e5` as 2 ms, a spawn budget 1000x shorter than the default that died with
	// "timed out after 2ms", and wrote no record. The unit is never guessed: the
	// default applies and the refusal is told once.
	it.each([
		["seconds (was 10 ms)", "10s"],
		["minutes (was 2 ms)", "2m"],
		["an exponent (was 2 ms)", "2e5"],
	])(
		"PI_LENS_INSTALL_TIMEOUT_MS reads %s as the default and tells it once",
		(_label, raw) => {
			vi.stubEnv("PI_LENS_INSTALL_TIMEOUT_MS", raw);
			expect(refreshTimeoutMs()).toBe(120_000);
			expect(refreshTimeoutMs()).toBe(120_000);
			const row = getDegradationSummary().find(
				(group) => group.kind === "env-knob-invalid",
			);
			expect(row?.count).toBe(1);
			expect(row?.latestReasons).toEqual([
				{
					subject: "PI_LENS_INSTALL_TIMEOUT_MS",
					reason: `"${raw}" is not a positive whole number; the default applies`,
				},
			]);
		},
	);
});

describe("non-negative knobs read a whole number, and zero is a value", () => {
	// Was `Number.parseInt(raw, 10)` with `>= 0`: `12ms` was 12.
	const AUX_GRACE: ReadonlyArray<
		readonly [string, string, number | undefined]
	> = [
		["a ms suffix (was 12)", "12ms", 12],
		["zero", "0", 0],
		["a negative", "-5", undefined],
		["a fraction (was 3)", "3.9", undefined],
		["an exponent (was 1000)", "1e3", undefined],
		["seconds", "10s", undefined],
	];
	it.each(AUX_GRACE)(
		"PI_LENS_AUX_GRACE_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_AUX_GRACE_MS", raw);
			expect(readEnvAuxGraceMs()).toBe(expected);
		},
	);

	const LATE_REARM: readonly Row[] = [
		["a ms suffix (was 12)", "12ms", 12],
		["zero", "0", 0],
		["a negative", "-5", readLateAuxRearmTtlMs()],
		["a fraction (was 3)", "3.9", readLateAuxRearmTtlMs()],
		["an exponent (was 1000)", "1e3", readLateAuxRearmTtlMs()],
	];
	it.each(LATE_REARM)(
		"PI_LENS_LATE_AUX_REARM_TTL_MS reads %s",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_LATE_AUX_REARM_TTL_MS", raw);
			expect(readLateAuxRearmTtlMs()).toBe(expected);
		},
	);
});

describe("the log limits read the same text rule (#6166)", () => {
	// Recurrence: `log-rotation-limits.ts` kept its own `/^\\d+$/` parse beside the
	// owner, so `PI_LENS_MAX_LOG_SIZE_MB=10ms` was a refused value there and 10
	// everywhere else. It now reads through the owner, and still takes `off`,
	// `unlimited` and zero as "no limit".
	it.each([
		["a whole number", "10", 10, false],
		["a ms suffix", " 10 ms ", 10, false],
		["zero", "0", Number.POSITIVE_INFINITY, false],
		["a word", "off", Number.POSITIVE_INFINITY, false],
		["a blank (unset, nothing told)", "  ", 10, false],
		["seconds", "10s", 10, true],
		["a fraction", "1.5", 10, true],
		["an exponent", "2e5", 10, true],
	])("PI_LENS_MAX_LOG_SIZE_MB reads %s", (_label, raw, expected, refused) => {
		vi.stubEnv("PI_LENS_MAX_LOG_SIZE_MB", raw);
		// The default is 10 MB; a refused value runs on it.
		expect(getMaxLogSizeMB()).toBe(expected);
		expect(getInvalidEnvKnobs().map((knob) => knob.name)).toEqual(
			refused ? ["PI_LENS_MAX_LOG_SIZE_MB"] : [],
		);
		expect(unusableLogLimitEnv()).toEqual(
			refused ? ["PI_LENS_MAX_LOG_SIZE_MB=" + raw] : [],
		);
	});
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

	it("records a zero the knob cannot take, and nothing for an unset or valid value", () => {
		vi.stubEnv("PI_LENS_A", undefined);
		vi.stubEnv("PI_LENS_C", "7");
		vi.stubEnv("PI_LENS_D", "0");
		vi.stubEnv("PI_LENS_E", " 7 ms ");
		positiveIntEnv("PI_LENS_A", 1);
		positiveIntEnv("PI_LENS_C", 1);
		nonNegativeIntEnv("PI_LENS_D", 1);
		positiveIntEnv("PI_LENS_E", 1);
		nonNegativeIntEnv("PI_LENS_E", 1);
		expect(getInvalidEnvKnobs()).toEqual([]);
		expect(envKnobRow()).toBeUndefined();
		positiveIntEnv("PI_LENS_D", 1);
		expect(getInvalidEnvKnobs().map((knob) => knob.name)).toEqual([
			"PI_LENS_D",
		]);
	});

	// Decision (maintainer, 2026-12-15, #6166): a numeric setting that is set but
	// blank (`FOO=`) reads as unset, silently, with no refusal row. Recurrence:
	// the first cut of this PR refused a blank and recorded it, a row for a
	// setting the user left empty; `log-rotation-limits.ts` read a blank as unset
	// before the PR. Both readers answer it. A whitespace-only value is a blank:
	// it names no number any more than an empty one.
	it.each([
		["an empty", ""],
		["a spaces-only", "   "],
		["a tab-and-newline", "\t\n"],
	])(
		"reads %s value as unset on the positive and the non-negative reader, with no row",
		(_label, raw) => {
			vi.stubEnv("PI_LENS_BLANK_P", raw);
			vi.stubEnv("PI_LENS_BLANK_N", raw);
			expect(positiveIntEnv("PI_LENS_BLANK_P", 750)).toBe(750);
			expect(positiveIntEnv("PI_LENS_BLANK_P", undefined)).toBeUndefined();
			expect(nonNegativeIntEnv("PI_LENS_BLANK_N", 40)).toBe(40);
			expect(nonNegativeIntEnv("PI_LENS_BLANK_N", undefined)).toBeUndefined();
			expect(getInvalidEnvKnobs()).toEqual([]);
			expect(envKnobRow()).toBeUndefined();
		},
	);

	// Recurrence: `KNOB_TEXT` is case-sensitive on purpose (`12ms`, not `12MS`),
	// and nothing pinned it: a `/i` flag added to the rule kept every suite green
	// while `12MS` became 12 on every knob, the unit-guessing the rule refuses.
	it.each([
		["upper case", "12MS"],
		["mixed case", "12Ms"],
	])("refuses %s ms as the default and tells it once", (_label, raw) => {
		vi.stubEnv("PI_LENS_CASE_P", raw);
		vi.stubEnv("PI_LENS_CASE_N", raw);
		expect(positiveIntEnv("PI_LENS_CASE_P", 750)).toBe(750);
		expect(nonNegativeIntEnv("PI_LENS_CASE_N", 40)).toBe(40);
		expect(getInvalidEnvKnobs().map((knob) => knob.name)).toEqual([
			"PI_LENS_CASE_P",
			"PI_LENS_CASE_N",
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
	// environment. Both now ask `isAgentNudgeEnabled` in env-utils. The cells
	// drive the production producer (`appendRecentTouches`, which writes the
	// cross-process record) and consumer (`recordCrossProcessTouches` then
	// `takeAgentNudge`), never the shared function alone: a private memo put
	// back in either module reds the cell that resets the OTHER module.
	const CWD = "/fake/project";
	let dataDir: string;

	beforeEach(() => {
		dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-nudge-switch-"));
		vi.stubEnv("PILENS_DATA_DIR", dataDir);
		_resetProjectDataDirMemoForTests();
		_resetRecentTouchesForTests();
		_resetAgentNudgeForTests();
	});

	afterEach(() => {
		_resetProjectDataDirMemoForTests();
		_resetRecentTouchesForTests();
		_resetAgentNudgeForTests();
		fs.rmSync(dataDir, { recursive: true, force: true });
	});

	/** Whether the producer wrote `name` into the on-disk record. */
	async function producerWrites(name: string): Promise<boolean> {
		await appendRecentTouches({
			cwd: CWD,
			reason: "autofix",
			paths: [`/fake/project/${name}`],
		});
		const record = path.join(getProjectDataDir(CWD), "recent-touches.json");
		if (!fs.existsSync(record)) return false;
		const entries = JSON.parse(fs.readFileSync(record, "utf8")).entries ?? [];
		return entries.some((entry: { path: string }) =>
			entry.path.endsWith(`/${name}`),
		);
	}

	/** Whether the consumer accumulated `name` and would inject a nudge for it. */
	function consumerNudges(name: string): boolean {
		const scope = beginScope({ role: "primary" });
		recordCrossProcessTouches(
			[{ path: `/fake/project/${name}`, reason: "autofix" }],
			scope.capture(),
		);
		return takeAgentNudge(scope) !== undefined;
	}

	it("answers from the first read until a reset, in the producer and the consumer alike", async () => {
		vi.stubEnv("PI_LENS_AGENT_NUDGE", undefined);
		expect(await producerWrites("a.ts")).toBe(true);
		expect(consumerNudges("a.ts")).toBe(true);
		// The switch flips after the first read: both modules keep the memo.
		vi.stubEnv("PI_LENS_AGENT_NUDGE", "0");
		expect(await producerWrites("b.ts")).toBe(true);
		expect(consumerNudges("b.ts")).toBe(true);
	});

	it("the consumer's reset re-reads the switch for the producer too", async () => {
		vi.stubEnv("PI_LENS_AGENT_NUDGE", undefined);
		expect(await producerWrites("a.ts")).toBe(true);
		expect(consumerNudges("a.ts")).toBe(true);
		vi.stubEnv("PI_LENS_AGENT_NUDGE", "0");
		_resetAgentNudgeForTests();
		expect(consumerNudges("b.ts")).toBe(false);
		expect(await producerWrites("b.ts")).toBe(false);
	});

	it("the producer's reset re-reads the switch for the consumer too", async () => {
		vi.stubEnv("PI_LENS_AGENT_NUDGE", "0");
		expect(await producerWrites("a.ts")).toBe(false);
		expect(consumerNudges("a.ts")).toBe(false);
		vi.stubEnv("PI_LENS_AGENT_NUDGE", undefined);
		_resetRecentTouchesForTests();
		expect(consumerNudges("b.ts")).toBe(true);
		expect(await producerWrites("b.ts")).toBe(true);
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
