import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	applyAloneReruns,
	baselinePath,
	compareToBaseline,
	parseBaseline,
	renderReport,
	rerunFilesFor,
} from "../../scripts/lib/nightly-known-red.mjs";
import { parseVitestRunRecord } from "../../scripts/lib/vitest-summary.mjs";
import { main } from "../../scripts/nightly-known-red.mjs";
import { expectPlantedStaleRow } from "../support/baseline-staleness.js";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";

// #5981: the nightly full-suite run on windows-latest is advisory, so its only
// value is the comparison with the committed known-red baseline. Every case
// below drives that comparison over vitest JSON reports shaped like the real
// reporter's (the probe of 2026-12-09 produced the three file shapes used here:
// a failing assertion, a file that never loads, and a file whose only red is a
// hook error with every assertion passed).

useTrackedTempDirs("pi-lens-nightly-red-");

const ROOT = resolve(import.meta.dirname, "../..");

const spawnSyncMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
	spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

type Assertion = {
	ancestorTitles: string[];
	title: string;
	status: "passed" | "failed" | "skipped";
	failureMessages?: string[];
};

/** One vitest JSON file result; `winPath` spells the name the way a runner does. */
function fileResult(
	file: string,
	assertions: Assertion[],
	extra: { status?: "passed" | "failed"; message?: string } = {},
) {
	return {
		name: `D:\\a\\pi-lens\\pi-lens\\${file.replaceAll("/", "\\")}`,
		status:
			extra.status ??
			(assertions.some((a) => a.status === "failed") ? "failed" : "passed"),
		message: extra.message ?? "",
		assertionResults: assertions.map((a) => ({
			...a,
			fullName: [...a.ancestorTitles, a.title].join(" "),
			failureMessages: a.failureMessages ?? [],
		})),
	};
}

const pass = (title: string, ancestors: string[] = []): Assertion => ({
	ancestorTitles: ancestors,
	title,
	status: "passed",
});
const fail = (
	title: string,
	ancestors: string[] = [],
	message = "AssertionError: expected 1 to be 2",
): Assertion => ({
	ancestorTitles: ancestors,
	title,
	status: "failed",
	failureMessages: [message],
});
const skip = (title: string, ancestors: string[] = []): Assertion => ({
	ancestorTitles: ancestors,
	title,
	status: "skipped",
});

const report = (...results: ReturnType<typeof fileResult>[]) => ({
	testResults: results,
});
type RunRecord = NonNullable<ReturnType<typeof parseVitestRunRecord>>;
type FileResult = ReturnType<typeof fileResult>;
const posixFile = (name: string) =>
	name.replaceAll("\\", "/").replace(/^.*?\/(?=tests\/)/, "");
const fileLevel = (r: FileResult) =>
	r.message !== "" ||
	(r.status === "failed" &&
		!r.assertionResults.some((a) => a.status === "failed"));

/**
 * What vitest's console says of a shard whose report is `rep`: its counts,
 * and a file-level failed suite for each file the report marks with a message
 * or as failed with no failed test. A cell overrides a part to make the log
 * and the report disagree.
 */
function logOf(rep: unknown, extra: Partial<RunRecord> = {}): RunRecord {
	const results = (rep as { testResults?: FileResult[] }).testResults ?? [];
	const tests = results.flatMap((r) => r.assertionResults);
	const failedSuites =
		extra.failedSuites ??
		results.filter(fileLevel).map((r) => ({
			file: posixFile(r.name),
			suite: null,
			message: r.message,
		}));
	const unhandledErrors = extra.unhandledErrors ?? [];
	return {
		files: results.length,
		failedFiles: results.filter((r) => r.status === "failed").length,
		failedTests: tests.filter((t) => t.status === "failed").length,
		suites: failedSuites.length,
		errors: unhandledErrors.length,
		...extra,
		failedSuites,
		unhandledErrors,
	};
}

const shard = (
	name: string,
	rep: unknown,
	exitCode = 0,
	log: Partial<RunRecord> | null = {},
): {
	name: string;
	report: unknown;
	exitCode: number;
	log: RunRecord | null;
} => ({
	name,
	report: rep,
	exitCode,
	log: log === null ? null : logOf(rep, log),
});

const baseline = (rows: unknown[], platform = "windows") => ({
	platform,
	rows,
});

function compare(
	rows: unknown[],
	shards: ReturnType<typeof shard>[],
	extra: {
		expectShards?: number;
		minFiles?: number;
		maxTimedOut?: number;
		expectPopulation?: boolean;
	} = {},
) {
	const parsed = parseBaseline(baseline(rows), { platform: "windows" });
	expect(parsed.errors).toEqual([]);
	return compareToBaseline({
		platform: "windows",
		baseline: parsed.rows,
		shards,
		expectShards: extra.expectShards ?? shards.length,
		minFiles: extra.minFiles ?? 0,
		// Generous unless a cell is about the budget: the cells that sort a
		// timeout apart are not about how many a night may carry.
		maxTimedOut: extra.maxTimedOut ?? 100,
		expectPopulation: extra.expectPopulation ?? false,
	});
}

describe("parseBaseline", () => {
	// Recurrence prevented: a baseline row with no owner. The point of the file
	// is that it only shrinks on purpose; a row nobody has to explain is a red
	// that is waved through for good (#5981 acceptance: "an issue or a reason").
	it("refuses a row with neither an issue nor a reason", () => {
		const { errors } = parseBaseline(
			baseline([{ file: "tests/clients/a.test.ts" }]),
			{ platform: "windows" },
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("tests/clients/a.test.ts");
		expect(errors[0]).toMatch(/issue|reason/);
	});

	// Recurrence prevented: the #4519 body-lint lesson, a placeholder that
	// satisfies a presence check and carries no information.
	it.each(["tbd", "unknown", "n/a", "?", "   ", "flaky"])(
		"refuses the placeholder reason %j",
		(reason) => {
			const { errors } = parseBaseline(
				baseline([{ file: "tests/clients/a.test.ts", reason }]),
				{ platform: "windows" },
			);
			expect(errors).toHaveLength(1);
		},
	);

	it.each([0, -3, 5.5, "5972", null])("refuses the issue value %j", (issue) => {
		const { errors } = parseBaseline(
			baseline([{ file: "tests/clients/a.test.ts", issue }]),
			{ platform: "windows" },
		);
		expect(errors).toHaveLength(1);
	});

	it("accepts a file row and a test row, each with an issue or a reason", () => {
		const { rows, errors } = parseBaseline(
			baseline([
				{ file: "tests/clients/a.test.ts", issue: 5972 },
				{
					file: "tests/clients/b.test.ts",
					test: "outer > inner > works",
					reason: "asserts a POSIX path separator that Windows never emits",
				},
			]),
			{ platform: "windows" },
		);
		expect(errors).toEqual([]);
		expect(rows.map((r: { id: string }) => r.id)).toEqual([
			"tests/clients/a.test.ts",
			"tests/clients/b.test.ts > outer > inner > works",
		]);
	});

	// Recurrence prevented: gates fail closed on what they do not recognize. A
	// misspelt key (`issues`, `why`) is an unowned row, not a harmless extra.
	it("refuses an unknown key, a duplicate row, and a path that is not repo-relative posix", () => {
		const { errors } = parseBaseline(
			baseline([
				// Owned by its reason, so only the unknown key can refuse it (CR9).
				{
					file: "tests/clients/a.test.ts",
					reason: "a reason long enough",
					issues: 5972,
				},
				{ file: "tests/clients/c.test.ts", issue: 1 },
				{ file: "tests/clients/c.test.ts", issue: 2 },
				{ file: "tests\\clients\\d.test.ts", issue: 3 },
				{ file: "/abs/e.test.ts", issue: 4 },
				{ file: "tests/../x.test.ts", issue: 5 },
				{ file: "tests/clients/f.ts", issue: 6 },
			]),
			{ platform: "windows" },
		);
		expect(errors).toHaveLength(6);
		expect(errors[0]).toContain('unknown key "issues"');
	});

	// Recurrence prevented: #5982 (macOS) reuses this mechanism. A windows file
	// read as the macOS baseline would excuse the wrong failures silently.
	it("refuses a baseline whose platform is not the requested one", () => {
		expect(
			parseBaseline(baseline([], "macos"), { platform: "windows" }).errors,
		).toHaveLength(1);
		expect(
			parseBaseline({ rows: [] }, { platform: "windows" }).errors,
		).toHaveLength(1);
		expect(
			parseBaseline(baseline([], "macos"), { platform: "macos" }).errors,
		).toEqual([]);
	});

	it("keys the baseline file by platform and refuses a platform with no lane", () => {
		expect(baselinePath("windows")).toBe(
			"tests/support/windows-nightly-known-red.json",
		);
		expect(baselinePath("macos")).toBe(
			"tests/support/macos-nightly-known-red.json",
		);
		expect(() => baselinePath("linux")).toThrow(/platform/);
		expect(() => baselinePath("../x")).toThrow(/platform/);
	});
});

describe("compareToBaseline", () => {
	it("is clean when every failure is baselined and nothing else changed", () => {
		const verdict = compare(
			[{ file: "tests/clients/a.test.ts", test: "s > fails", issue: 1 }],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [
							pass("passes", ["s"]),
							fail("fails", ["s"]),
						]),
					),
					1,
				),
			],
		);
		expect(verdict.status).toBe("clean");
		expect(verdict.newFailures).toEqual([]);
		expect(verdict.removable).toEqual([]);
		expect(verdict.stillRed).toBe(1);
	});

	// Recurrence prevented: the headline of the lane, a Windows-only red nobody
	// baselined (the #5943/#5954/#5972/#5973 class) must surface the night it lands.
	it("reports a failure the baseline does not name, with its file, test and first message line", () => {
		const verdict = compare(
			[],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [
							fail("breaks", ["s"], "AssertionError: x\n    at stack"),
						]),
					),
					1,
				),
			],
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.newFailures).toEqual([
			{
				file: "tests/clients/a.test.ts",
				test: "s > breaks",
				message: "AssertionError: x",
			},
		]);
		expect(renderReport(verdict)).toContain(
			"- `tests/clients/a.test.ts` > s > breaks: AssertionError: x",
		);
	});

	// Recurrence prevented: a test row must not become a whole-file excuse. Two
	// tests in one file failing for different reasons stay separate rows.
	it("does not let a test row excuse a different test of the same file", () => {
		const verdict = compare(
			[{ file: "tests/clients/a.test.ts", test: "one", issue: 1 }],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [fail("one"), fail("two")]),
					),
					1,
				),
			],
		);
		expect(verdict.newFailures.map((f) => f.test)).toEqual(["two"]);
	});

	// CR10 (#6018 thread PRRT_kwDORt8rec7CEiHE): the load failure is a file
	// with no assertions, so a file row that stopped covering file-level
	// failures reds here.
	it("lets a file row excuse every failure in that file, load failures included", () => {
		const verdict = compare(
			[
				{ file: "tests/clients/a.test.ts", issue: 1 },
				{ file: "tests/clients/load.test.ts", issue: 2 },
			],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [fail("one"), fail("two")]),
						fileResult("tests/clients/load.test.ts", [], {
							status: "failed",
							message: "Cannot find module './gone.js'",
						}),
						fileResult("tests/clients/b.test.ts", [pass("ok")]),
					),
					1,
				),
			],
		);
		expect(verdict.status).toBe("clean");
		expect(verdict.stillRed).toBe(3);
	});

	// Recurrence prevented: a file that never loads has no assertions, so a
	// reader that walks assertions alone reads it as green (vitest-summary
	// #4074-#4087 shape: red that carries no assertion).
	it("reports a file that fails to load, and a file whose only red is a hook error", () => {
		const verdict = compare(
			[],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/load.test.ts", [], {
							status: "failed",
							message: "Cannot find module './gone.js'",
						}),
						fileResult("tests/clients/hook.test.ts", [pass("ok")], {
							status: "failed",
							message: "hook boom",
						}),
						// Failed with no message and no failed test: still red.
						fileResult("tests/clients/mute.test.ts", [pass("ok")], {
							status: "failed",
						}),
					),
					1,
				),
			],
		);
		expect(verdict.newFailures).toEqual([
			{
				file: "tests/clients/hook.test.ts",
				test: null,
				message: "hook boom",
			},
			{
				file: "tests/clients/load.test.ts",
				test: null,
				message: "Cannot find module './gone.js'",
			},
			{ file: "tests/clients/mute.test.ts", test: null, message: "" },
		]);
	});

	// Recurrence prevented: a baseline that only grows. A fixed test must come
	// out of the file, so the baseline shrinks on purpose.
	it("reports a baselined test that now passes for removal", () => {
		const verdict = compare(
			[{ file: "tests/clients/a.test.ts", test: "s > was red", issue: 7 }],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [pass("was red", ["s"])]),
					),
				),
			],
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.removable).toEqual([
			{
				id: "tests/clients/a.test.ts > s > was red",
				issue: 7,
				reason: undefined,
				why: "passed",
			},
		]);
	});

	// Recurrence prevented (B13, #6018 r5 thread PRRT_kwDORt8rec7CG0ZW): an
	// incomplete night still told the maintainer to remove a row beside
	// "Incomplete run". A shard the gate could not read whole says nothing
	// about whether a row still excuses a failure, so no removal is advised.
	it("advises no row removal on an incomplete night, in the verdict or the report", () => {
		const rows = [{ file: "tests/clients/a.test.ts", issue: 7 }];
		const ran = report(fileResult("tests/clients/a.test.ts", [pass("one")]));
		const incomplete = compare(rows, [shard("1", ran, 0, null)]);
		expect(incomplete.incomplete).toHaveLength(1);
		expect(incomplete.removable).toEqual([]);
		expect(renderReport(incomplete)).not.toContain("Baseline rows to remove");
		expect(renderReport(incomplete)).toContain("### Incomplete run (1)");
		const whole = compare(rows, [shard("1", ran)]);
		expect(whole.removable.map((r: { why: string }) => r.why)).toEqual([
			"passed",
		]);
		expect(renderReport(whole)).toContain("### Baseline rows to remove (1)");
	});

	it("reports a baselined file whose every test now passes, and one that now only skips", () => {
		const verdict = compare(
			[
				{ file: "tests/clients/a.test.ts", issue: 7 },
				{ file: "tests/clients/b.test.ts", issue: 8 },
			],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [pass("one"), pass("two")]),
						fileResult("tests/clients/b.test.ts", [skip("one")]),
					),
				),
			],
		);
		expect(
			verdict.removable.map((r: { id: string; why: string }) => [r.id, r.why]),
		).toEqual([
			["tests/clients/a.test.ts", "passed"],
			["tests/clients/b.test.ts", "skipped"],
		]);
	});

	// Recurrence prevented: a row whose test was renamed or deleted excuses
	// nothing and would never come out (the test-timeout-headroom baseline's
	// stale-row rule, #5981 "baseline only shrinks").
	it("reports a test row whose test is gone from a file that ran, and a file row whose file is gone", () => {
		const verdict = compare(
			[
				{ file: "tests/clients/a.test.ts", test: "renamed away", issue: 7 },
				{ file: "tests/clients/deleted.test.ts", issue: 8 },
			],
			[
				shard(
					"1",
					report(fileResult("tests/clients/a.test.ts", [pass("other")])),
				),
			],
		);
		expect(
			verdict.removable.map((r: { id: string; why: string }) => [r.id, r.why]),
		).toEqual([
			["tests/clients/a.test.ts > renamed away", "not-found"],
			["tests/clients/deleted.test.ts", "not-found"],
		]);
	});

	// Recurrence prevented (#5072): a baseline row whose test file no run
	// produces any more is a free pass the ratchet never reports. The planted
	// row is a file nobody has, and the verdict is the comparison's own report.
	it("reports a planted baseline row that no run produces", () => {
		const planted = "tests/clients/planted-stale-row-5072.test.ts";
		const verdict = compare(
			[{ file: planted, reason: "planted for the ratchet" }],
			[shard("1", report(fileResult("tests/clients/a.test.ts", [pass("ok")])))],
		);
		expectPlantedStaleRow({
			baseline: "tests/support/windows-nightly-known-red.json",
			rowKey: planted,
			verdict: renderReport(verdict),
		});
	});

	// Recurrence prevented: a lost shard must not read as "the baseline rows in
	// it are all gone". Absence is evidence only when every shard reported.
	it("never calls a row stale while a shard is missing", () => {
		const verdict = compare(
			[{ file: "tests/clients/in-lost-shard.test.ts", issue: 8 }],
			[shard("1", report(fileResult("tests/clients/a.test.ts", [pass("ok")])))],
			{ expectShards: 2 },
		);
		expect(verdict.removable).toEqual([]);
		expect(verdict.incomplete).toEqual([
			expect.stringContaining("1 of 2 shard results"),
		]);
		expect(verdict.status).toBe("attention");
	});

	// Recurrence prevented: a baselined test in a file that no longer loads is
	// not fixed; it must stay baselined and the load failure is the new red.
	it("keeps a test row when its file stopped loading", () => {
		const verdict = compare(
			[{ file: "tests/clients/a.test.ts", test: "was red", issue: 7 }],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [], {
							status: "failed",
							message: "SyntaxError",
						}),
					),
					1,
				),
			],
		);
		expect(verdict.removable).toEqual([]);
		expect(verdict.newFailures).toHaveLength(1);
	});

	// Recurrence prevented: the step records the vitest exit code to a file the
	// comparison reads. A shard whose report arrived without it (the step was
	// cut between the two writes) cannot be judged by its exit status, and a
	// clean read would claim what the run did not prove.
	it("is incomplete when a shard has a report but no recorded exit code", () => {
		const verdict = compare(
			[],
			[
				{
					...shard("1", report(fileResult("tests/a.test.ts", [pass("ok")]))),
					exitCode: null as unknown as number,
				},
			],
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.incomplete).toEqual([
			expect.stringContaining("shard 1: no exit code recorded"),
		]);
	});

	// Recurrence prevented: a shard that died (OOM, worker crash, timeout) with
	// results written for only part of its files, or a non-zero exit with no
	// failing test. Both read clean from the assertions alone.
	it("flags a shard that exited non-zero with no failing test, an unreadable report, and a run below the file floor", () => {
		const verdict = compare(
			[],
			[
				shard("1", report(fileResult("tests/a.test.ts", [pass("ok")])), 1),
				shard("2", { nope: true }),
			],
			{ minFiles: 5 },
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.incomplete).toEqual([
			"shard 1 exited 1 with no failing test in its report",
			expect.stringContaining("shard 2"),
			expect.stringContaining("1 test files observed, below the floor of 5"),
		]);
	});

	// Recurrence prevented: gates fail closed. Vitest exits 0 or 1; any other
	// status (a killed or crashed process: 137, 3221225477 on Windows) says the
	// run did not finish as its report claims, even when the report has reds.
	it("flags a shard whose exit status vitest never gives, failing tests or not", () => {
		const verdict = compare(
			[{ file: "tests/a.test.ts", issue: 1 }],
			[
				shard("1", report(fileResult("tests/a.test.ts", [fail("x")])), 137),
				shard("2", report(fileResult("tests/b.test.ts", [pass("ok")])), 2),
			],
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.incomplete).toEqual([
			"shard 1 exited 137, not a vitest verdict (0 or 1)",
			"shard 2 exited 2, not a vitest verdict (0 or 1)",
		]);
	});

	it("normalizes the runner's backslash paths to the repo-relative posix file", () => {
		const verdict = compare(
			[{ file: "tests/clients/lsp/a.test.ts", issue: 1 }],
			[
				shard(
					"1",
					report(fileResult("tests/clients/lsp/a.test.ts", [fail("x")])),
					1,
				),
			],
		);
		expect(verdict.status).toBe("clean");
		expect(verdict.stillRed).toBe(1);
	});

	it("is not clean when a refused baseline is passed", () => {
		const parsed = parseBaseline(baseline([{ file: "tests/a.test.ts" }]), {
			platform: "windows",
		});
		expect(parsed.errors).toHaveLength(1);
		expect(
			compareToBaseline({
				platform: "windows",
				baseline: parsed.rows,
				baselineErrors: parsed.errors,
				shards: [],
				expectShards: 0,
				minFiles: 0,
			}).status,
		).toBe("refused");
	});
});

describe("the weekly run's population (#5981)", () => {
	const withPopulation = (
		name: string,
		files: string[],
		runFiles: unknown,
		exitCode = 0,
	) => ({
		...shard(
			name,
			report(...files.map((file) => fileResult(file, [pass("ok")]))),
			exitCode,
		),
		population: runFiles === undefined ? null : { runFiles },
	});

	// Recurrence prevented: the weekly run leaves files out by a list, so the
	// old floor (a fixed 1900) no longer says what a whole run observes. A run
	// that observed fewer files than its own list left to run lost a shard or
	// died part-way, and must not read as clean.
	it("is clean when the observed files equal what the skip lists left to run", () => {
		const verdict = compare(
			[],
			[
				withPopulation("1", ["tests/a.test.ts", "tests/b.test.ts"], 4),
				withPopulation("2", ["tests/c.test.ts", "tests/d.test.ts"], 4),
			],
			{ expectPopulation: true },
		);
		expect(verdict.incomplete).toEqual([]);
		expect(verdict.status).toBe("clean");
	});

	it("is incomplete when fewer files ran than the population left to run", () => {
		const verdict = compare(
			[],
			[
				withPopulation("1", ["tests/a.test.ts", "tests/b.test.ts"], 5),
				withPopulation("2", ["tests/c.test.ts", "tests/d.test.ts"], 5),
			],
			{ expectPopulation: true },
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.incomplete).toEqual([
			"4 test files observed, the population holds 5",
		]);
	});

	// Recurrence prevented: a skip list that did not take effect on a shard (an
	// unset PI_LENS_SHARD_SKIP_FILE) runs the whole tree and shows as MORE files
	// than the population, which a floor alone never sees.
	it("is incomplete when more files ran than the population left to run", () => {
		const verdict = compare(
			[],
			[
				withPopulation("1", ["tests/a.test.ts", "tests/b.test.ts"], 3),
				withPopulation("2", ["tests/c.test.ts", "tests/d.test.ts"], 3),
			],
			{ expectPopulation: true },
		);
		expect(verdict.incomplete).toEqual([
			"4 test files observed, the population holds 3",
		]);
	});

	// Recurrence prevented: each shard computes its own list, so two shards on
	// different lists would run a file twice or never. Absent or malformed
	// records fail closed the same way.
	it("is incomplete when the shards disagree, or one carries no population record", () => {
		const disagree = compare(
			[],
			[
				withPopulation("1", ["tests/a.test.ts"], 2),
				withPopulation("2", ["tests/b.test.ts"], 3),
			],
			{ expectPopulation: true },
		);
		expect(disagree.incomplete).toEqual([
			"shards disagree on the population: 2 and 3 files",
		]);
		for (const broken of [undefined, "4", -1, 1.5]) {
			const verdict = compare(
				[],
				[
					withPopulation("1", ["tests/a.test.ts"], 2),
					withPopulation("2", ["tests/b.test.ts"], broken),
				],
				{ expectPopulation: true },
			);
			expect(verdict.incomplete, String(broken)).toEqual([
				"shard 2: no population record with a run file count",
			]);
			expect(verdict.status).toBe("attention");
		}
	});

	// Recurrence prevented: a row whose file the weekly run no longer collects
	// (the per-PR lane runs it) is
	// reported for removal, and the report says why the file is absent.
	it("reports a baseline row for a file the run leaves out as a row to remove", () => {
		const verdict = compare(
			[{ file: "tests/left-out.test.ts", issue: 9 }],
			[
				withPopulation("1", ["tests/a.test.ts"], 2),
				withPopulation("2", ["tests/b.test.ts"], 2),
			],
			{ expectPopulation: true },
		);
		expect(verdict.removable.map((r: { why: string }) => r.why)).toEqual([
			"not-found",
		]);
		expect(renderReport(verdict)).toContain("left out of the run's population");
	});

	// Recurrence prevented: the workflow reaches the check only through this
	// flag, which names the file each shard folder holds.
	it("is switched on by the CLI's --population, and off without it", () => {
		const dir = setupTestEnvironment("pi-lens-nightly-red-").tmpDir;
		const results = join(dir, "results");
		const baselineFile = join(dir, "baseline.json");
		writeFileSync(baselineFile, JSON.stringify(baseline([])));
		const rep = (file: string) => report(fileResult(file, [pass("ok")]));
		for (const [name, file, runFiles] of [
			["1", "tests/a.test.ts", 3],
			["2", "tests/b.test.ts", 3],
		] as const) {
			const folder = join(results, `windows-nightly-results-${name}`);
			mkdirSync(folder, { recursive: true });
			writeFileSync(
				join(folder, "vitest-results.json"),
				JSON.stringify(rep(file)),
			);
			writeFileSync(join(folder, "vitest-exit-code.txt"), "0\n");
			writeFileSync(
				join(folder, "vitest.log"),
				" Test Files  1 passed (1)\n      Tests  1 passed (1)\n   Start at  10:00:00\n   Duration  1.00s\n",
			);
			writeFileSync(
				join(folder, "population.json"),
				JSON.stringify({ runFiles }),
			);
		}
		const args = [
			"--platform",
			"windows",
			"--baseline",
			baselineFile,
			"--results-dir",
			results,
			"--expect-shards",
			"2",
		];
		const quiet = { log: () => {}, error: () => {} };
		expect(main(args, quiet)).toBe(0);
		expect(main([...args, "--population", "population.json"], quiet)).toBe(1);
		expect(main([...args, "--population", "absent.json"], quiet)).toBe(1);
	});
});

describe("renderReport", () => {
	it("names each section, caps long lists, and says nothing for a clean run", () => {
		const many = Array.from({ length: 30 }, (_, i) => `tests/f${i}.test.ts`);
		const verdict = compare(
			[{ file: "tests/gone.test.ts", issue: 1 }],
			[shard("1", report(...many.map((f) => fileResult(f, [fail("x")]))), 1)],
		);
		const text = renderReport(verdict, {
			runUrl: "https://example.test/run/1",
			limit: 10,
		});
		expect(text).toContain("https://example.test/run/1");
		expect(text).toContain("New failures (30)");
		expect(text).toContain("20 more not listed");
		expect(text).toContain("Baseline rows to remove (1)");
		expect(
			renderReport(
				compare(
					[],
					[shard("1", report(fileResult("tests/a.test.ts", [pass("ok")])))],
				),
				{ runUrl: "u" },
			),
		).toContain("clean");
	});
});

describe("nightly-known-red.mjs CLI", () => {
	// The tail of the console log vitest prints for `rep`: a `Failed Suites`
	// section for its file-level failures, then the counts, in 5.1.2's layout.
	function consoleOf(rep: unknown, errors = 0) {
		const record = logOf(rep);
		const results = (rep as { testResults: FileResult[] }).testResults;
		const tests = results.flatMap((r) => r.assertionResults);
		const counts = (failed: number, all: number) =>
			`${[failed > 0 ? `${failed} failed` : "", `${all - failed} passed`]
				.filter(Boolean)
				.join(" | ")} (${all})`;
		const suites = record.failedSuites.flatMap((s) => [
			` FAIL   default  ${s.file} [ ${s.file} ]`,
			s.message || "Error: suite failed",
			"",
		]);
		return [
			...(suites.length > 0
				? [`⎯⎯⎯⎯⎯⎯ Failed Suites ${record.suites} ⎯⎯⎯⎯⎯⎯⎯`, "", ...suites]
				: []),
			` Test Files  ${counts(record.failedFiles, results.length)}`,
			`      Tests  ${counts(record.failedTests, tests.length)}`,
			...(errors > 0
				? [`     Errors  ${errors} error${errors > 1 ? "s" : ""}`]
				: []),
			"   Start at  10:00:00",
			"   Duration  1.00s",
			"",
		].join("\n");
	}

	function layout(
		shards: Record<
			string,
			{ report: unknown; exit: number; log?: string | null }
		>,
		baselineDoc: unknown,
	) {
		const dir = setupTestEnvironment("pi-lens-nightly-red-").tmpDir;
		const results = join(dir, "results");
		for (const [name, { report: rep, exit, log }] of Object.entries(shards)) {
			// The workflow downloads one artifact per shard into its own folder.
			const folder = join(results, `windows-nightly-results-${name}`);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, "vitest-results.json"), JSON.stringify(rep));
			writeFileSync(join(folder, "vitest-exit-code.txt"), `${exit}\n`);
			if (log !== null)
				writeFileSync(join(folder, "vitest.log"), log ?? consoleOf(rep));
		}
		const baselineFile = join(dir, "baseline.json");
		writeFileSync(baselineFile, JSON.stringify(baselineDoc));
		return {
			results,
			baselineFile,
			out: join(dir, "report.md"),
			json: join(dir, "verdict.json"),
		};
	}

	const argv = (l: ReturnType<typeof layout>, extra: string[] = []) => [
		"--platform",
		"windows",
		"--baseline",
		l.baselineFile,
		"--results-dir",
		l.results,
		"--expect-shards",
		"2",
		"--report",
		l.out,
		"--json",
		l.json,
		...extra,
	];

	const quiet = { log: () => {}, error: () => {} };

	it("exits 0 and writes a clean verdict for a run that matches the baseline", () => {
		const l = layout(
			{
				"1": {
					report: report(fileResult("tests/a.test.ts", [fail("x")])),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/b.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([{ file: "tests/a.test.ts", test: "x", issue: 3 }]),
		);
		expect(main(argv(l), quiet)).toBe(0);
		expect(JSON.parse(readFileSync(l.json, "utf8")).status).toBe("clean");
	});

	it("exits 1 and writes the report for a new failure, and for a lost shard", () => {
		const l = layout(
			{
				"1": {
					report: report(fileResult("tests/a.test.ts", [fail("x")])),
					exit: 1,
				},
			},
			baseline([]),
		);
		expect(main(argv(l), quiet)).toBe(1);
		const text = readFileSync(l.out, "utf8");
		expect(text).toContain("tests/a.test.ts");
		expect(text).toContain("1 of 2 shard results");
	});

	// Recurrence prevented (R1, #6018): the workflow reaches the budget only
	// through this flag. Over it the CLI exits 1 and the report names the
	// count; at it, 0; with no flag, any timeout is attention; a value that is
	// not a count is a usage error and never an open gate.
	it("judges the timed-out count against --max-timeouts", () => {
		const slow = (names: string[]) =>
			report(
				fileResult(
					"tests/slow.test.ts",
					names.map((n) =>
						fail(n, [], "TestTimeoutError: Test timed out in 5000ms."),
					),
				),
			);
		const l = layout(
			{
				"1": { report: slow(["a", "b", "c"]), exit: 1 },
				"2": {
					report: report(fileResult("tests/b.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
		expect(main(argv(l, ["--max-timeouts", "3"]), quiet)).toBe(0);
		expect(main(argv(l, ["--max-timeouts", "2"]), quiet)).toBe(1);
		expect(readFileSync(l.out, "utf8")).toContain(
			"3 tests timed out, above the budget of 2",
		);
		expect(main(argv(l), quiet)).toBe(1);
		const errors: string[] = [];
		const io = { log: () => {}, error: (line: string) => errors.push(line) };
		expect(main(argv(l, ["--max-timeouts", "many"]), io)).toBe(2);
		expect(errors.join("\n")).toContain(
			"--max-timeouts must be an integer of at least 0",
		);
	});

	// Recurrence prevented (R5, #6018): the CLI is what reads each shard's
	// `vitest.log`. A real coloured shard log (run 48372979558 shard 4, two
	// unhandled errors from ipc.test.ts) reads as new until the file has a
	// row; a shard folder with no log is an incomplete run.
	it("reads each shard's log for unhandled errors, and calls a shard without one incomplete", () => {
		const realLog = readFileSync(
			join(ROOT, "tests/scripts/fixtures/vitest-unhandled-windows-color.txt"),
			"utf8",
		).replaceAll("<ESC>", "\u001b");
		const ipc = "tests/clients/mcp/ipc.test.ts";
		const ipcReport = report(fileResult(ipc, [pass("ok")]));
		// The real section, under counts in step with this one-file report (the
		// fixture's own summary counts its whole shard of 378 files).
		const section = realLog.slice(
			0,
			realLog.lastIndexOf("\n", realLog.indexOf("Test Files")),
		);
		const shards = {
			"1": {
				report: ipcReport,
				exit: 1,
				log: `${section}\n${consoleOf(ipcReport, 2)}`,
			},
			"2": {
				report: report(fileResult("tests/b.test.ts", [pass("ok")])),
				exit: 0,
			},
		};
		const bare = layout(shards, baseline([]));
		expect(main(argv(bare), quiet)).toBe(1);
		const text = readFileSync(bare.out, "utf8");
		expect(text).toContain("### New failures (2)");
		expect(text).toContain(
			`- \`${ipc}\` (unhandled error): Error: write EPIPE`,
		);
		const rowed = layout(
			shards,
			baseline([{ file: ipc, reason: "unhandled EACCES on its socket" }]),
		);
		expect(main(argv(rowed), quiet)).toBe(0);
		const lost = layout(
			{ ...shards, "2": { ...shards["2"], log: null } },
			baseline([{ file: ipc, reason: "unhandled EACCES on its socket" }]),
		);
		expect(main(argv(lost), quiet)).toBe(1);
		expect(readFileSync(lost.out, "utf8")).toContain(
			"shard windows-nightly-results-2: no vitest log with a whole run summary and nothing after it",
		);
	});

	// Recurrence prevented (CR13, CR14, #6018 threads PRRT_kwDORt8rec7CFZTX and
	// PRRT_kwDORt8rec7CFZTa): a real vitest 5.1.2 shard (its own JSON report
	// and coloured log, in fixtures/) where a nested `describe`'s afterAll
	// throws beside a timed-out test, its sibling files baselined. The JSON
	// keeps no trace of that error, so it read clean (rc 0 at 3495797aa). The
	// same log cut before its `Duration` line has no counts.
	it("reports a real nested suite's hook error as new, and calls the shard incomplete once its log is cut", () => {
		const fixture = (name: string) =>
			readFileSync(join(ROOT, "tests/scripts/fixtures", name), "utf8");
		const realReport = JSON.parse(fixture("vitest-nested-suite-report.json"));
		const realLog = fixture("vitest-nested-suite-color.txt").replaceAll(
			"<ESC>",
			"\u001b",
		);
		const rows = [
			{ file: "tests/top.test.ts", reason: "file-level afterAll throws" },
			{ file: "tests/nested2.test.ts", reason: "nested afterAll throws" },
		];
		const nestedRow = {
			file: "tests/nested.test.ts",
			reason: "nested afterAll throws",
		};
		const other = {
			report: report(fileResult("tests/b.test.ts", [pass("ok")])),
			exit: 0,
		};
		const shards = (log: string) => ({
			"1": { report: realReport, exit: 1, log },
			"2": other,
		});
		const bare = layout(shards(realLog), baseline(rows));
		expect(main(argv(bare, ["--max-timeouts", "95"]), quiet)).toBe(1);
		const text = readFileSync(bare.out, "utf8");
		expect(text).toContain("### New failures (1)");
		expect(text).toContain(
			"- `tests/nested.test.ts` > outer > inner (suite): Error: nested afterAll REAL failure",
		);
		expect(text).not.toContain("Incomplete run");
		const rowed = layout(shards(realLog), baseline([...rows, nestedRow]));
		expect(main(argv(rowed, ["--max-timeouts", "95"]), quiet)).toBe(0);
		const cut = layout(
			shards(realLog.slice(0, realLog.indexOf("Duration"))),
			baseline([...rows, nestedRow]),
		);
		expect(main(argv(cut, ["--max-timeouts", "95"]), quiet)).toBe(1);
		expect(readFileSync(cut.out, "utf8")).toContain(
			"shard windows-nightly-results-1: no vitest log with a whole run summary and nothing after it",
		);
	});

	// Recurrence prevented (N1, #6018 verify round 4): a globalSetup teardown
	// that throws (the repo's tests-tree and git-config guards do, by design)
	// prints `error during close` after `Duration` and sets vitest's exit 1,
	// which a night of baselined reds already has, so the night read clean
	// (rc 0 at 61c607367). The tail is real vitest 5.1.2 output.
	it("calls a shard incomplete when vitest printed an error after its summary", () => {
		const fixture = (name: string) =>
			readFileSync(
				join(ROOT, "tests/scripts/fixtures", name),
				"utf8",
			).replaceAll("<ESC>", "\u001b");
		const realLog = fixture("vitest-nested-suite-color.txt");
		const closeLog = fixture("vitest-close-error-color.txt");
		const closeError = closeLog.slice(closeLog.indexOf("error during close"));
		const rows = [
			{ file: "tests/top.test.ts", reason: "file-level afterAll throws" },
			{ file: "tests/nested2.test.ts", reason: "nested afterAll throws" },
			{ file: "tests/nested.test.ts", reason: "nested afterAll throws" },
		];
		const other = {
			report: report(fileResult("tests/b.test.ts", [pass("ok")])),
			exit: 0,
		};
		const night = (log: string) =>
			layout(
				{
					"1": {
						report: JSON.parse(fixture("vitest-nested-suite-report.json")),
						exit: 1,
						log,
					},
					"2": other,
				},
				baseline(rows),
			);
		const whole = night(realLog);
		expect(main(argv(whole, ["--max-timeouts", "95"]), quiet)).toBe(0);
		const torn = night(realLog + closeError);
		expect(main(argv(torn, ["--max-timeouts", "95"]), quiet)).toBe(1);
		expect(readFileSync(torn.out, "utf8")).toContain(
			"shard windows-nightly-results-1: no vitest log with a whole run summary and nothing after it",
		);
	});

	// Recurrence prevented: a refused baseline must stop the comparison, not
	// quietly judge the run against whatever rows parsed.
	it("exits 2 for a refused baseline and writes the refusal", () => {
		const l = layout(
			{ "1": { report: report(), exit: 0 } },
			baseline([{ file: "tests/a.test.ts" }]),
		);
		expect(main(argv(l), quiet)).toBe(2);
		expect(JSON.parse(readFileSync(l.json, "utf8")).status).toBe("refused");
	});

	it("exits 2 for an unknown platform and for a results dir that is not there", () => {
		const l = layout({ "1": { report: report(), exit: 0 } }, baseline([]));
		const errors: string[] = [];
		const io = { log: () => {}, error: (line: string) => errors.push(line) };
		// Recurrence prevented (B16, #6018 r5 thread PRRT_kwDORt8rec7CG0Zl): with
		// only `--platform linux` the call exits 2 for the missing
		// `--results-dir` and never reaches the platform check, so the cell
		// passed whatever the platform diagnostic said. The full argv and the
		// baseline override reach it.
		expect(
			main(
				argv(l).map((arg) => (arg === "windows" ? "linux" : arg)),
				io,
			),
		).toBe(2);
		expect(errors.join("\n")).toContain('unknown nightly platform "linux"');
		expect(
			main(
				argv(l).map((arg) =>
					arg === l.results ? join(l.results, "nope") : arg,
				),
				io,
			),
		).toBe(2);
		expect(errors.join("\n")).toContain("is not a directory");
	});

	// #6305: the weekly Windows compare listed each load-under-shard failure as
	// new because the baseline rows name whole files, so four runs left 13
	// different files, 11 of which passed alone. The compare job reruns each
	// new-failure file once, alone, bounded; a passer is load-only and does not
	// fail the run, a file that fails alone or the cap cuts stays new.
	it("reruns each new-failure file once alone, reports passers as load-only, and keeps a failing file new", () => {
		const l = layout(
			{
				"1": {
					report: report(
						fileResult("tests/a.test.ts", [fail("x"), fail("y")]),
						fileResult("tests/b.test.ts", [fail("z")]),
						fileResult("tests/known.test.ts", [fail("known")]),
					),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([{ file: "tests/known.test.ts", issue: 1 }]),
		);
		const calls: string[] = [];
		const code = main(argv(l, ["--rerun-cap", "5"]), quiet, {
			runAlone: (file: string) => {
				calls.push(file);
				return { passed: file === "tests/a.test.ts" };
			},
		});
		expect(calls).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
		expect(code).toBe(1);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(
			verdict.loadOnly.map((f: { file: string; test: string }) => [
				f.file,
				f.test,
			]),
		).toEqual([
			["tests/a.test.ts", "x"],
			["tests/a.test.ts", "y"],
		]);
		expect(
			verdict.newFailures.map((f: { file: string; test: string }) => [
				f.file,
				f.test,
			]),
		).toEqual([["tests/b.test.ts", "z"]]);
		expect(verdict.rerun).toEqual({
			cap: 5,
			attempted: ["tests/a.test.ts", "tests/b.test.ts"],
			passed: ["tests/a.test.ts"],
			failed: ["tests/b.test.ts"],
			cut: [],
		});
		const text = readFileSync(l.out, "utf8");
		expect(text).toContain("### Load-only (passed alone) (2)");
		expect(text).toContain(
			"- `tests/a.test.ts` > x: AssertionError: expected 1 to be 2",
		);
		expect(text).toContain("### New failures (1)");
		expect(text).toContain("- `tests/b.test.ts` > z:");
	});

	it("does not fail the run when every new-failure file passes alone", () => {
		const l = layout(
			{
				"1": {
					report: report(
						fileResult("tests/a.test.ts", [fail("x")]),
						fileResult("tests/b.test.ts", [fail("y")]),
					),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
		const code = main(argv(l, ["--rerun-cap", "5"]), quiet, {
			runAlone: () => ({ passed: true }),
		});
		expect(code).toBe(0);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.status).toBe("clean");
		expect(verdict.newFailures).toEqual([]);
		expect(verdict.loadOnly).toHaveLength(2);
		const text = readFileSync(l.out, "utf8");
		expect(text).toContain("### Load-only (passed alone) (2)");
		expect(text).not.toContain("### New failures");
	});

	it("stops after the stated total cap and keeps a file it cut new", () => {
		const l = layout(
			{
				"1": {
					report: report(
						fileResult("tests/a.test.ts", [fail("x")]),
						fileResult("tests/b.test.ts", [fail("y")]),
						fileResult("tests/c.test.ts", [fail("z")]),
					),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
		const calls: string[] = [];
		const code = main(argv(l, ["--rerun-cap", "2"]), quiet, {
			runAlone: (file: string) => {
				calls.push(file);
				return { passed: true };
			},
		});
		expect(calls).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
		expect(code).toBe(1);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.rerun).toEqual({
			cap: 2,
			attempted: ["tests/a.test.ts", "tests/b.test.ts"],
			passed: ["tests/a.test.ts", "tests/b.test.ts"],
			failed: [],
			cut: ["tests/c.test.ts"],
		});
		expect(verdict.newFailures.map((f: { file: string }) => f.file)).toEqual([
			"tests/c.test.ts",
		]);
		expect(verdict.loadOnly).toHaveLength(2);
		const text = readFileSync(l.out, "utf8");
		expect(text).toContain("### New failures (1)");
		expect(text).toContain(
			"Rerun cap (2) reached: 1 file(s) kept as new: `tests/c.test.ts`",
		);
	});

	it("keeps a file with no readable name, or a rerun that is not a clean pass, new", () => {
		const l = layout(
			{
				"1": {
					report: report(
						fileResult("tests/a.test.ts", [fail("x")]),
						fileResult("outside/bad.test.ts", [fail("y")]),
					),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
		const calls: string[] = [];
		const code = main(argv(l, ["--rerun-cap", "5"]), quiet, {
			runAlone: (file: string) => {
				calls.push(file);
				return { passed: "yes" as unknown as boolean };
			},
		});
		expect(calls).toEqual(["tests/a.test.ts"]);
		expect(code).toBe(1);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.loadOnly).toEqual([]);
		expect(verdict.newFailures).toHaveLength(2);
		expect(verdict.rerun.failed).toEqual(["tests/a.test.ts"]);
		expect(verdict.rerun.cut).toEqual([]);
	});

	it("does not rerun a new-failure file when --rerun-cap is absent", () => {
		const l = layout(
			{
				"1": {
					report: report(fileResult("tests/a.test.ts", [fail("x")])),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
		let calls = 0;
		const code = main(argv(l), quiet, {
			runAlone: () => {
				calls += 1;
				return { passed: true };
			},
		});
		expect(calls).toBe(0);
		expect(code).toBe(1);
	});

	it("refuses a malformed --rerun-cap instead of running with an open bound", () => {
		const l = layout(
			{
				"1": { report: report(), exit: 0 },
				"2": { report: report(), exit: 0 },
			},
			baseline([]),
		);
		for (const cap of ["-1", "many", "1.5"]) {
			const errors: string[] = [];
			const io = { log: () => {}, error: (line: string) => errors.push(line) };
			let ran = false;
			expect(
				main(argv(l, ["--rerun-cap", cap]), io, {
					runAlone: () => {
						ran = true;
						return { passed: true };
					},
				}),
			).toBe(2);
			expect(ran).toBe(false);
			expect(errors.join("\n")).toContain(
				"--rerun-cap must be an integer of at least 0",
			);
		}
	});

	// F1/CR3 (#6307): a zero exit status alone is not evidence that tests ran.
	// A Vitest run whose every test is skipped or todo, or which wrote no test
	// result, exits 0 and must stay new.
	const aloneReport = (
		fixture: string,
		file: string,
		patch: Record<string, unknown> = {},
	) => {
		const doc = JSON.parse(
			readFileSync(
				join(ROOT, "tests/fixtures/vitest-json-report/vitest-5.0.5", fixture),
				"utf8",
			),
		);
		for (const result of doc.testResults) result.name = `/project/${file}`;
		return { ...doc, ...patch };
	};
	const todoReport = (file: string) => {
		const doc = aloneReport("skipped.json", file);
		doc.numTodoTests = 1;
		doc.numPendingTests = 0;
		doc.testResults[0].assertionResults[0].status = "todo";
		return doc;
	};
	const stageAlone = (
		answers: Record<
			string,
			{
				report?: unknown;
				raw?: string;
				status?: number;
				timedOut?: boolean;
				throws?: boolean;
			}
		>,
	) => {
		const calls: Array<{ args: string[]; options: Record<string, unknown> }> =
			[];
		spawnSyncMock.mockImplementation(
			(_command: string, args: string[], options: Record<string, unknown>) => {
				calls.push({ args, options });
				const file = args.find((arg) => /^tests\/.+\.test\.ts$/.test(arg));
				const answer = (file && answers[file]) || {};
				const output = args.find((arg) => arg.startsWith("--outputFile="));
				if (answer.throws) throw new Error("spawn failed");
				if (output && !answer.timedOut) {
					const path = output.slice("--outputFile=".length);
					if (answer.raw !== undefined) writeFileSync(path, answer.raw);
					else if (answer.report !== undefined)
						writeFileSync(path, JSON.stringify(answer.report));
				}
				if (answer.timedOut)
					return {
						status: null,
						signal: "SIGKILL",
						stdout: "",
						stderr: "",
						error: Object.assign(new Error("ETIMEDOUT"), {
							code: "ETIMEDOUT",
						}),
					};
				return {
					status: answer.status ?? 0,
					signal: null,
					stdout: "",
					stderr: "",
				};
			},
		);
		return calls;
	};
	const oneFailure = () =>
		layout(
			{
				"1": {
					report: report(fileResult("tests/a.test.ts", [fail("x")])),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);
	const twoFailures = () =>
		layout(
			{
				"1": {
					report: report(
						fileResult("tests/a.test.ts", [fail("x")]),
						fileResult("tests/b.test.ts", [fail("y")]),
					),
					exit: 1,
				},
				"2": {
					report: report(fileResult("tests/ok.test.ts", [pass("ok")])),
					exit: 0,
				},
			},
			baseline([]),
		);

	afterEach(() => spawnSyncMock.mockReset());

	it.each([
		["all-skipped", () => aloneReport("skipped.json", "tests/a.test.ts")],
		["todo-only", () => todoReport("tests/a.test.ts")],
		["zero-executed", () => aloneReport("empty.json", "tests/a.test.ts")],
	])(
		"keeps a %s alone rerun new even when vitest exits 0",
		(_label, makeReport) => {
			const l = oneFailure();
			const calls = stageAlone({
				"tests/a.test.ts": { report: makeReport(), status: 0 },
			});
			expect(main(argv(l, ["--rerun-cap", "5"]), quiet)).toBe(1);
			expect(calls).toHaveLength(1);
			expect(calls[0].args).toContain("--reporter=json");
			expect(calls[0].args.some((arg) => arg.startsWith("--outputFile="))).toBe(
				true,
			);
			const verdict = JSON.parse(readFileSync(l.json, "utf8"));
			expect(verdict.loadOnly).toEqual([]);
			expect(verdict.newFailures.map((f: { file: string }) => f.file)).toEqual([
				"tests/a.test.ts",
			]);
		},
	);

	it("keeps an alone rerun new when the report counts zero passed tests despite a passed assertion", () => {
		const l = oneFailure();
		stageAlone({
			"tests/a.test.ts": {
				report: aloneReport("pass.json", "tests/a.test.ts", {
					numPassedTests: 0,
				}),
				status: 0,
			},
		});
		expect(main(argv(l, ["--rerun-cap", "5"]), quiet)).toBe(1);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.loadOnly).toEqual([]);
	});

	it("keeps an alone rerun new when the JSON report proves a different file passed", () => {
		const l = oneFailure();
		stageAlone({
			"tests/a.test.ts": {
				report: aloneReport("pass.json", "tests/other.test.ts"),
				status: 0,
			},
		});
		expect(main(argv(l, ["--rerun-cap", "5"]), quiet)).toBe(1);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.loadOnly).toEqual([]);
		expect(verdict.newFailures).toHaveLength(1);
	});

	it("keeps an alone rerun new when its JSON report is missing or unparseable", () => {
		for (const answer of [{}, { raw: "{not json" }]) {
			spawnSyncMock.mockReset();
			const l = oneFailure();
			stageAlone({ "tests/a.test.ts": { ...answer, status: 0 } });
			expect(main(argv(l, ["--rerun-cap", "5"]), quiet)).toBe(1);
			const verdict = JSON.parse(readFileSync(l.json, "utf8"));
			expect(verdict.loadOnly).toEqual([]);
			expect(verdict.newFailures).toHaveLength(1);
		}
	});

	it("moves a file whose JSON report shows an executed passing test to load-only", () => {
		const l = oneFailure();
		stageAlone({
			"tests/a.test.ts": {
				report: aloneReport("pass.json", "tests/a.test.ts"),
				status: 0,
			},
		});
		expect(main(argv(l, ["--rerun-cap", "5"]), quiet)).toBe(0);
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.status).toBe("clean");
		expect(verdict.loadOnly).toHaveLength(1);
	});

	// F4/CR1 (#6307): a hanging rerun must be bounded, killed, kept new, and
	// must not stop later files or the report/verdict from being written.
	it("bounds a timed-out rerun, keeps it new, continues to later files, and publishes the report", () => {
		const l = twoFailures();
		const calls = stageAlone({
			"tests/a.test.ts": { timedOut: true },
			"tests/b.test.ts": {
				report: aloneReport("pass.json", "tests/b.test.ts"),
				status: 0,
			},
		});
		const lines: string[] = [];
		const code = main(
			argv(l, ["--rerun-cap", "5"]),
			{ log: (line: string) => lines.push(line), error: () => {} },
			{},
		);
		expect(code).toBe(1);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(Number(call.options.timeout)).toBeGreaterThan(0);
			expect(Number(call.options.timeout)).toBeLessThanOrEqual(3 * 60_000);
			expect(call.options.killSignal).toBe("SIGKILL");
		}
		const verdict = JSON.parse(readFileSync(l.json, "utf8"));
		expect(verdict.newFailures.map((f: { file: string }) => f.file)).toEqual([
			"tests/a.test.ts",
		]);
		expect(verdict.loadOnly.map((f: { file: string }) => f.file)).toEqual([
			"tests/b.test.ts",
		]);
		expect(readFileSync(l.out, "utf8")).toContain("tests/a.test.ts");
		expect(lines.join("\n")).toContain("tests/a.test.ts alone timed out");
	});
});

describe("alone reruns on Windows keys (#6307 F3)", () => {
	afterEach(() => {});

	it("dedupes case-only file spellings on Windows, keeping the first display spelling", () => {
		const first = { file: "tests/A.test.ts", test: null, message: "" };
		const second = { file: "tests/a.test.ts", test: null, message: "" };
		expect(rerunFilesFor([first, second], 1, { platform: "windows" })).toEqual({
			files: ["tests/A.test.ts"],
			cut: [],
		});
		const verdict = {
			platform: "windows",
			status: "attention" as const,
			refused: [],
			incomplete: [],
			newFailures: [first],
			loadOnly: [],
			timedOut: [],
			timeoutBudget: [],
			removable: [],
			stillRed: 0,
			observed: { files: 1, tests: 1, failed: 1 },
		};
		const applied = applyAloneReruns(verdict, {
			cap: 5,
			passed: ["tests/a.test.ts"],
			platform: "windows",
		});
		expect(applied.loadOnly.map((f) => f.file)).toEqual(["tests/A.test.ts"]);
		expect(applied.rerun?.passed).toEqual(["tests/A.test.ts"]);
	});
});

describe("timeouts and intermittent rows", () => {
	const TIMEOUT = "TestTimeoutError: Test timed out in 5000ms.";

	// Recurrence prevented: the first two Windows runs (48351755906,
	// 48372979558) disagreed on 33 of 309 red files, 5 s timeouts on a loaded
	// shared runner among them (219 of 260 timed-out tests repeated, the rest
	// moved). A timeout baselined by file reports a different file as new each
	// night and the tracker never rests, so a test that only timed out is
	// reported beside the verdict and does not change it.
	it("lists a timed-out test apart and does not count it as a new failure", () => {
		const verdict = compare(
			[],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/slow.test.ts", [
							fail("budget", ["suite"], TIMEOUT),
						]),
					),
					1,
				),
			],
		);
		expect(verdict.newFailures).toEqual([]);
		expect(verdict.timedOut).toEqual([
			expect.objectContaining({
				file: "tests/clients/slow.test.ts",
				test: "suite > budget",
			}),
		]);
		expect(verdict.status).toBe("clean");
		expect(renderReport(verdict)).toContain(
			"### Timed out (not counted as new) (1)\n\n- `tests/clients/slow.test.ts` > suite > budget\n",
		);
	});

	// Recurrence prevented (CR5, CR11, #6018 threads PRRT_kwDORt8rec7CEiGv and
	// PRRT_kwDORt8rec7CEiHH): the report keeps a file's FIRST error only
	// (JsonReporter: `errors?.[0]?.message`, with no error name), so a hook
	// timeout there can hide a real afterAll error behind it, G1's shape. A
	// file-level message is never excused as a timeout, in the spelling the
	// reporter writes or any other.
	it("reports a file-level hook timeout as new, in the reporter's own spelling", () => {
		for (const message of [
			"Hook timed out in 10000ms.",
			"HookTimeoutError: Hook timed out in 10000ms.",
		]) {
			const verdict = compare(
				[],
				[
					shard(
						"1",
						report(
							fileResult("tests/clients/hook.test.ts", [pass("ok")], {
								status: "failed",
								message,
							}),
						),
						1,
					),
				],
			);
			expect(verdict.timedOut, message).toEqual([]);
			expect(verdict.newFailures, message).toEqual([
				{ file: "tests/clients/hook.test.ts", test: null, message },
			]);
		}
	});

	// Recurrence prevented (CR4, #6018 thread PRRT_kwDORt8rec7CEiGp): the file
	// message was read only when no test of the file failed, so a file whose
	// tests timed out hid its real afterAll error. Three unbaselined files did
	// that on all four probe runs (a #5100 real-spawn census error).
	it("reports a file-level error beside timed-out tests as new, and keeps the timeouts counted", () => {
		const census =
			"⛔ #5100 real-spawn census: this file started 2 real child process(es)";
		const result = fileResult(
			"tests/clients/census.test.ts",
			[fail("a", [], TIMEOUT), fail("b", [], TIMEOUT)],
			{ message: census },
		);
		const verdict = compare([], [shard("1", report(result), 1)]);
		expect(verdict.newFailures).toEqual([
			{ file: "tests/clients/census.test.ts", test: null, message: census },
		]);
		expect(verdict.timedOut).toHaveLength(2);
		expect(verdict.status).toBe("attention");
		expect(renderReport(verdict)).toContain(
			`- \`tests/clients/census.test.ts\` (file level): ${census}`,
		);
	});

	// Recurrence prevented: gates fail closed. Only the timeout's own message
	// is excused; an assertion red next to it in the same file is still new.
	it("still reports a non-timeout red in the same file as new", () => {
		const verdict = compare(
			[],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/mixed.test.ts", [
							fail("slow", [], TIMEOUT),
							fail("wrong"),
						]),
					),
					1,
				),
			],
		);
		expect(
			verdict.newFailures.map((f: { test: string | null }) => f.test),
		).toEqual(["wrong"]);
		expect(verdict.status).toBe("attention");
	});

	// Recurrence prevented (R1, #6018): a timeout is never new, so a hang or
	// deadlock in an unbaselined test, or a file whose every test times out,
	// read clean and the clean night closed the tracker. The count is what a
	// hang moves (4 probe runs: 76 to 93 a night), so a count over the budget
	// is attention and a count at it is not.
	it("is attention when more tests time out than the budget allows, and clean at the budget", () => {
		const file = (name: string, n: number) =>
			fileResult(
				name,
				Array.from({ length: n }, (_, i) => fail("t" + i, [], TIMEOUT)),
			);
		const shards = (n: number) => [
			shard("1", report(file("tests/clients/hang.test.ts", n)), 1),
		];
		const atBudget = compare([], shards(3), { maxTimedOut: 3 });
		expect(atBudget.status).toBe("clean");
		expect(atBudget.timeoutBudget).toEqual([]);
		const over = compare([], shards(4), { maxTimedOut: 3 });
		expect(over.status).toBe("attention");
		expect(over.newFailures).toEqual([]);
		expect(over.timeoutBudget).toEqual([
			"4 tests timed out, above the budget of 3",
		]);
		expect(renderReport(over)).toContain("### Timeouts over the budget (1)");
	});

	// Recurrence prevented: a caller that names no budget (the macOS lane has
	// no measurement yet) must not admit every timeout. A budget that is not a
	// number is the same refusal, never an open gate.
	it("allows no timeout when the budget is absent or not a number", () => {
		const input = {
			platform: "windows",
			baseline: [],
			shards: [
				shard(
					"1",
					report(
						fileResult("tests/clients/slow.test.ts", [fail("b", [], TIMEOUT)]),
					),
					1,
				),
			],
			expectShards: 1,
		};
		expect(compareToBaseline(input).status).toBe("attention");
		expect(
			compareToBaseline({ ...input, maxTimedOut: Number.NaN }).status,
		).toBe("attention");
	});

	// Recurrence prevented (G1, #6018 thread PRRT_kwDORt8rec7CB7jK): only the
	// first of a failure's messages was read, so a test that timed out and then
	// threw in its cleanup read as a timeout and its second, real error was
	// dropped. 15 of 1001 timed-out tests in the four probe runs carried one
	// (rmdir ENOTEMPTY or EBUSY on a Windows file lock).
	it("reports a test that timed out and then threw as new, with the second error", () => {
		const cleanup = "Error: ENOENT: afterEach cleanup threw a REAL new error";
		const verdict = compare(
			[],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/both.test.ts", [
							{
								...fail("slow", [], TIMEOUT),
								failureMessages: [TIMEOUT, cleanup],
							},
							{
								...fail("twice", [], TIMEOUT),
								failureMessages: [TIMEOUT, TIMEOUT],
							},
							{ ...fail("silent", [], TIMEOUT), failureMessages: [] },
							{
								...fail("odd", [], TIMEOUT),
								failureMessages: "boom" as unknown as string[],
							},
						]),
					),
					1,
				),
			],
		);
		expect(
			verdict.newFailures.map((f: { test: string | null }) => f.test),
		).toEqual(["odd", "silent", "slow"]);
		// A failure with no readable message is new and says nothing.
		expect(
			verdict.newFailures
				.filter((f: { test: string | null }) => f.test !== "slow")
				.map((f: { message: string }) => f.message),
		).toEqual(["", ""]);
		expect(
			verdict.newFailures.find(
				(f: { test: string | null }) => f.test === "slow",
			)?.message,
		).toBe(cleanup);
		expect(
			verdict.timedOut.map((f: { test: string | null }) => f.test),
		).toEqual(["twice"]);
		expect(verdict.status).toBe("attention");
	});

	// Recurrence prevented (R4, #6018): the pattern was unanchored, so an
	// assertion that quotes timeout text read as a timeout (seven test files
	// here assert on that text). Every spelling vitest emits is admitted; a
	// message that merely contains one is a new failure.
	const onlyFailure = (file: string, message: string) =>
		compare(
			[],
			[shard("1", report(fileResult(file, [fail("b", [], message)])), 1)],
		);

	it("sorts the pinned vitest's test and hook timeout lines with the timeouts", () => {
		for (const message of [
			"TestTimeoutError: Test timed out in 5000ms.",
			"HookTimeoutError: Hook timed out in 10000ms.",
			"TestTimeoutError: Test timed out in 5000ms while waiting for fetch.",
		]) {
			const verdict = onlyFailure("tests/clients/slow.test.ts", message);
			expect(verdict.timedOut, message).toHaveLength(1);
			expect(verdict.newFailures, message).toEqual([]);
		}
	});

	it("reports a failure that quotes, wraps or bends the timeout line as new", () => {
		for (const message of [
			"AssertionError: expected 'Test timed out in 5ms' to equal 'ok'",
			"AssertionError: Hook timed out in 5ms",
			// Not the pinned vitest's spelling: an unknown form is new, never excused.
			"Error: Test timed out in 5000ms.",
			"Error: waitForFile timed out after 5000ms: C:\\x",
			"Test timed out in 5000ms but the file was written",
			"TestTimeoutError: Test timed out in 5000ms but the file was written",
			"Error: caught TestTimeoutError: Test timed out in 5000ms.",
			"TestTimeoutError: Test timed out in 5000ms. And then the file threw.",
		]) {
			const verdict = onlyFailure("tests/clients/quote.test.ts", message);
			expect(verdict.timedOut, message).toEqual([]);
			expect(verdict.newFailures, message).toHaveLength(1);
		}
	});

	// Recurrence prevented: a baselined file whose only red this night was a
	// timeout is not fixed; it must not be reported as a row to remove.
	it("keeps a row whose file now only times out", () => {
		const verdict = compare(
			[{ file: "tests/clients/a.test.ts", issue: 7 }],
			[
				shard(
					"1",
					report(
						fileResult("tests/clients/a.test.ts", [fail("t", [], TIMEOUT)]),
					),
					1,
				),
			],
		);
		expect(verdict.removable).toEqual([]);
		expect(verdict.status).toBe("clean");
	});

	// Recurrence prevented: the same two runs had 7 non-timeout files red in
	// one and green in the other. A row marked intermittent stays when its file
	// passes, so a flaky test does not reopen the tracker every second night;
	// a deleted file is still reported, since nothing can make it flap.
	it("does not report a passing intermittent row for removal, but reports a deleted one", () => {
		const rows = [
			{
				file: "tests/clients/flaky.test.ts",
				reason: "red on one of two runs, cause unread",
				intermittent: true,
			},
			{
				file: "tests/clients/gone.test.ts",
				reason: "red on one of two runs, cause unread",
				intermittent: true,
			},
		];
		const verdict = compare(rows, [
			shard(
				"1",
				report(fileResult("tests/clients/flaky.test.ts", [pass("ok")])),
			),
		]);
		expect(verdict.removable.map((r: { id: string }) => r.id)).toEqual([
			"tests/clients/gone.test.ts",
		]);
	});

	it("refuses an intermittent flag that is not a boolean", () => {
		const { errors } = parseBaseline(
			baseline([
				{ file: "tests/clients/a.test.ts", issue: 1, intermittent: "yes" },
			]),
			{ platform: "windows" },
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("intermittent");
	});
});

describe("unhandled errors", () => {
	// Recurrence prevented (R5, #6018 thread PRRT_kwDORt8rec7CEiG3): vitest's
	// JSON report leaves unhandled errors out, and the exit code that does show
	// them is judged only for a shard with no failing test, which no shard of
	// the probe runs was. 2 of 6 shards of every run carried one, unseen.
	const ipc = "tests/clients/mcp/ipc.test.ts";
	const eacces = "Error: listen EACCES: permission denied C:\\x.sock";
	const passing = () => report(fileResult(ipc, [pass("ok")]));

	it("reports an unhandled error as a new failure of the file vitest names", () => {
		const verdict = compare(
			[],
			[
				shard("1", passing(), 1, {
					unhandledErrors: [{ file: ipc, message: eacces }],
				}),
			],
		);
		expect(verdict.status).toBe("attention");
		expect(verdict.incomplete).toEqual([]);
		expect(verdict.newFailures).toEqual([
			{ file: ipc, test: null, message: eacces, unhandled: true },
		]);
		expect(renderReport(verdict)).toContain(
			`- \`${ipc}\` (unhandled error): ${eacces}`,
		);
	});

	// A file row covers its file's unhandled error, and is not offered for
	// removal while the error lasts, although every test of the file passes.
	it("lets a file row cover its unhandled error, and reports the row once the error is gone", () => {
		const row = [{ file: ipc, reason: "unhandled EACCES on its socket" }];
		const red = compare(row, [
			shard("1", passing(), 1, {
				unhandledErrors: [{ file: ipc, message: eacces }],
			}),
		]);
		expect(red.status).toBe("clean");
		expect(red.stillRed).toBe(1);
		expect(red.removable).toEqual([]);
		const fixed = compare(row, [shard("1", passing())]);
		expect(fixed.removable.map((r: { why: string }) => r.why)).toEqual([
			"passed",
		]);
	});

	// Gates fail closed: an error vitest ties to no file is new, never covered.
	it("reports an unhandled error with no named file as new", () => {
		const verdict = compare(
			[{ file: ipc, reason: "unhandled EACCES on its socket" }],
			[
				shard("1", passing(), 1, {
					unhandledErrors: [
						{ file: "tests/clients/other.test.ts", message: "Error: two" },
						{ file: null, message: "Error: boom" },
					],
				}),
			],
		);
		// Sorted with the named ones, no file first.
		expect(verdict.newFailures).toEqual([
			{ file: null, test: null, message: "Error: boom", unhandled: true },
			{
				file: "tests/clients/other.test.ts",
				test: null,
				message: "Error: two",
				unhandled: true,
			},
		]);
		expect(renderReport(verdict)).toContain(
			"- no test file named (unhandled error): Error: boom",
		);
	});

	// A shard whose log is missing, or cut before vitest's summary, cannot say
	// it had none.
	it("is incomplete when a shard's log was not read", () => {
		const verdict = compare([], [shard("1", passing(), 0, null)]);
		expect(verdict.status).toBe("attention");
		expect(verdict.newFailures).toEqual([]);
		expect(verdict.incomplete).toEqual([
			"shard 1: no vitest log with a whole run summary and nothing after it",
		]);
	});
});

describe("reconciliation with vitest's own counts", () => {
	const TIMEOUT_LINE = "TestTimeoutError: Test timed out in 5000ms.";
	// Recurrence prevented (#6018 CR13, CR14, F3): three rounds each found one
	// more failure channel the readers missed (a file message beside timeouts,
	// an unhandled error, a nested suite's hook error). So the gate holds what
	// it read against the counts vitest printed for the shard, and any
	// difference, either way, is an incomplete run, never a clean one.
	const rep = () =>
		report(
			fileResult("tests/a.test.ts", [fail("x"), pass("y")]),
			fileResult("tests/b.test.ts", [pass("z")], {
				status: "failed",
				message: "Error: afterAll threw",
			}),
			fileResult("tests/c.test.ts", [pass("w")]),
		);
	const rows = [
		{ file: "tests/a.test.ts", reason: "a known red for this cell" },
		{ file: "tests/b.test.ts", reason: "a known red for this cell" },
	];
	const unhandled = [{ file: "tests/c.test.ts", message: "Error: late" }];
	const suite = { file: "tests/b.test.ts", suite: null, message: "Error: x" };
	// The gate reads 3 files, 2 failed files, 1 failed test, 1 suite, 1 error.
	const counts: [string, keyof RunRecord, number][] = [
		["test files", "files", 3],
		["failed test files", "failedFiles", 2],
		["failed tests", "failedTests", 1],
		["failed suites", "suites", 1],
		["unhandled errors", "errors", 1],
	];
	const at = (log: Partial<RunRecord>) =>
		compare(
			[
				...rows,
				{ file: "tests/c.test.ts", reason: "a known red for this cell" },
			],
			[
				shard("1", rep(), 1, {
					failedSuites: [suite],
					suites: 1,
					unhandledErrors: unhandled,
					errors: 1,
					...log,
				}),
			],
		);

	it("is clean when every count vitest printed equals what the gate read", () => {
		const verdict = at({});
		expect(verdict.incomplete).toEqual([]);
		expect(verdict.status).toBe("clean");
		expect(verdict.stillRed).toBe(3);
	});

	it("is incomplete when any count is one more or one less than the gate read", () => {
		for (const [what, key, read] of counts)
			for (const printed of [read + 1, read - 1]) {
				const verdict = at({ [key]: printed });
				expect(verdict.incomplete, `${what} ${printed}`).toEqual([
					`shard 1: vitest counted ${printed} ${what}, the gate read ${read}`,
				]);
				expect(verdict.status).toBe("attention");
			}
	});

	// F3: a file vitest ran that the JSON report never carried was invisible
	// above the 1900-file floor (up to 93 files a night).
	it("is incomplete when the report misses a file vitest ran, even a passing one", () => {
		const full = rep();
		const short = report(...full.testResults.slice(0, 2));
		const verdict = compare(rows, [
			shard("1", short, 1, { ...logOf(full), unhandledErrors: [] }),
		]);
		expect(verdict.incomplete).toEqual([
			"shard 1: vitest counted 3 test files, the gate read 2",
		]);
	});

	// CR13 through the gate: the log names a nested suite the report carries
	// no trace of. It is a failure of its file, new unless the file has a row,
	// never a timeout, and it keeps a file row from being called fixed.
	it("reports a nested suite's error the log names as new, and lets a file row cover it", () => {
		const nested = report(
			fileResult("tests/n.test.ts", [
				fail("hangs", ["outer", "inner"], TIMEOUT_LINE),
				pass("ok", ["outer", "inner"]),
			]),
		);
		const log = {
			failedSuites: [
				{
					file: "tests/n.test.ts",
					suite: "outer > inner",
					message: "Error: nested afterAll threw",
				},
			],
		};
		const bare = compare([], [shard("1", nested, 1, log)]);
		expect(bare.newFailures).toEqual([
			{
				file: "tests/n.test.ts",
				test: null,
				suite: "outer > inner",
				message: "Error: nested afterAll threw",
			},
		]);
		expect(bare.timedOut).toHaveLength(1);
		expect(renderReport(bare)).toContain(
			"- `tests/n.test.ts` > outer > inner (suite): Error: nested afterAll threw",
		);
		const passing = report(
			fileResult("tests/n.test.ts", [pass("ok", ["outer", "inner"])], {
				status: "failed",
			}),
		);
		const row = [
			{ file: "tests/n.test.ts", reason: "a known red for this cell" },
		];
		const covered = compare(row, [shard("1", passing, 1, log)]);
		expect(covered.status).toBe("clean");
		expect(covered.removable).toEqual([]);
	});

	// The log is the record of a file's suite errors; the report's own file
	// message stands in only when the log names no suite of that file, so a
	// log and a report that both carry it give one failure, not two.
	it("takes the report's file message only for a file the log names no suite of", () => {
		const beside = "Error: afterAll threw beside a timeout";
		const r = report(
			fileResult("tests/m.test.ts", [], {
				status: "failed",
				message: "Error: from the report",
			}),
			fileResult("tests/e.test.ts", [], { status: "failed" }),
			fileResult(
				"tests/t.test.ts",
				[fail("slow", [], "TestTimeoutError: Test timed out in 5000ms.")],
				{ message: beside },
			),
		);
		const fileLevelOf = {
			file: "tests/t.test.ts",
			test: null,
			message: beside,
		};
		const fromReport = compare([], [shard("1", r, 1, { failedSuites: [] })]);
		expect(fromReport.newFailures).toEqual([
			{ file: "tests/e.test.ts", test: null, message: "" },
			{
				file: "tests/m.test.ts",
				test: null,
				message: "Error: from the report",
			},
			fileLevelOf,
		]);
		expect(fromReport.timedOut).toHaveLength(1);
		expect(fromReport.incomplete).toEqual([]);
		const fromLog = compare(
			[],
			[
				shard("1", r, 1, {
					failedSuites: [
						{
							file: "tests/m.test.ts",
							suite: null,
							message: "Error: from the log",
						},
						{ file: "tests/e.test.ts", suite: "s", message: "Error: e" },
					],
				}),
			],
		);
		expect(fromLog.newFailures).toEqual([
			{ file: "tests/e.test.ts", test: null, suite: "s", message: "Error: e" },
			{ file: "tests/m.test.ts", test: null, message: "Error: from the log" },
			fileLevelOf,
		]);
		expect(fromLog.incomplete).toEqual([]);
	});

	// A FAIL line this reader cannot name a file for is still a failed suite:
	// new (no row can cover it) and counted.
	it("reports a failed suite with no file it could read as new", () => {
		const verdict = compare(rows, [
			shard("1", rep(), 1, {
				failedSuites: [
					suite,
					{ file: null, suite: "a line we do not know", message: "Error: odd" },
				],
				suites: 2,
				failedFiles: 3,
			}),
		]);
		expect(verdict.incomplete).toEqual([]);
		expect(verdict.newFailures).toEqual([
			{
				file: null,
				test: null,
				suite: "a line we do not know",
				message: "Error: odd",
			},
		]);
	});
});

describe("baseline shapes", () => {
	// Recurrence prevented: the first Windows run was 306 red files in about
	// twenty causes. A reason pasted into every row drifts per row (the same
	// cause worded 40 ways) and cannot be audited as a group, so a row may name
	// a `shape` defined once in the file's `shapes` table.
	const SHAPE = "the real pi child never starts: the harness spawns bare pi";

	it("takes a row's `shape` as its owner when the table defines it", () => {
		const { rows, errors } = parseBaseline(
			{
				platform: "windows",
				shapes: { "real-pi-spawn": SHAPE },
				rows: [{ file: "tests/a.test.ts", shape: "real-pi-spawn" }],
			},
			{ platform: "windows" },
		);
		expect(errors).toEqual([]);
		expect(rows[0].shape).toBe("real-pi-spawn");
	});

	// Recurrence prevented: gates fail closed on what they do not recognize. A
	// shape id the table does not define is an unowned row, not a typo to skip.
	it("refuses a shape the table does not define, a placeholder shape reason, and a shape no row uses", () => {
		const { errors } = parseBaseline(
			{
				platform: "windows",
				shapes: { used: SHAPE, short: "tbd", orphan: SHAPE },
				rows: [
					{ file: "tests/a.test.ts", shape: "missing" },
					{ file: "tests/b.test.ts", shape: "short" },
					{ file: "tests/c.test.ts", shape: "used" },
				],
			},
			{ platform: "windows" },
		);
		// missing shape, too-short shape text, the row that names the rejected shape, the orphan.
		expect(errors).toHaveLength(4);
		expect(errors.join("\n")).toContain('shape "missing"');
		expect(errors.join("\n")).toContain("shapes.short");
		expect(errors.join("\n")).toContain("shapes.orphan");
	});

	it("names the shape of a row reported for removal", () => {
		const parsed = parseBaseline(
			{
				platform: "windows",
				shapes: { "real-pi-spawn": SHAPE },
				rows: [{ file: "tests/a.test.ts", shape: "real-pi-spawn" }],
			},
			{ platform: "windows" },
		);
		const verdict = compareToBaseline({
			platform: "windows",
			baseline: parsed.rows,
			shards: [shard("1", report(fileResult("tests/a.test.ts", [pass("ok")])))],
			expectShards: 1,
		});
		expect(renderReport(verdict)).toContain("(real-pi-spawn)");
	});
});

describe("committed baselines", () => {
	// Recurrence prevented: a hand-edited baseline that stops parsing, or a row
	// naming a file that no longer exists, would make the nightly refuse or
	// report on every run instead of at review time.
	it.each(["windows"])(
		"%s baseline parses clean and names files that exist",
		(platform) => {
			const file = resolve(ROOT, baselinePath(platform));
			const doc = JSON.parse(readFileSync(file, "utf8"));
			const parsed = parseBaseline(doc, { platform });
			expect(parsed.errors).toEqual([]);
			for (const row of parsed.rows as { file: string }[]) {
				expect(
					() => readFileSync(resolve(ROOT, row.file)),
					`${row.file} is named by a baseline row but not in the tree`,
				).not.toThrow();
			}
		},
	);
});
