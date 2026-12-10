import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	baselinePath,
	compareToBaseline,
	parseBaseline,
	renderReport,
} from "../../scripts/lib/nightly-known-red.mjs";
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
type Unhandled = { file: string | null; message: string };
const shard = (
	name: string,
	rep: unknown,
	exitCode = 0,
	unhandledErrors: Unhandled[] | null = [],
): {
	name: string;
	report: unknown;
	exitCode: number;
	unhandledErrors: Unhandled[] | null;
} => ({
	name,
	report: rep,
	exitCode,
	unhandledErrors,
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
					name: "1",
					report: report(fileResult("tests/a.test.ts", [pass("ok")])),
					exitCode: null as unknown as number,
					unhandledErrors: [],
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
	// The tail of a vitest console log with no unhandled error.
	const SUMMARY_LOG =
		" Test Files  1 passed (1)\n      Tests  1 passed (1)\n   Start at  10:00:00\n";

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
				writeFileSync(join(folder, "vitest.log"), log ?? SUMMARY_LOG);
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
		const shards = {
			"1": {
				report: report(fileResult(ipc, [pass("ok")])),
				exit: 1,
				log: realLog,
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
			"shard windows-nightly-results-2: no vitest log with a run summary",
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
		expect(main(["--platform", "linux"], io)).toBe(2);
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
			[shard("1", passing(), 1, [{ file: ipc, message: eacces }])],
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
			shard("1", passing(), 1, [{ file: ipc, message: eacces }]),
		]);
		expect(red.status).toBe("clean");
		expect(red.stillRed).toBe(1);
		expect(red.removable).toEqual([]);
		const fixed = compare(row, [shard("1", passing(), 0, [])]);
		expect(fixed.removable.map((r: { why: string }) => r.why)).toEqual([
			"passed",
		]);
	});

	// Gates fail closed: an error vitest ties to no file is new, never covered.
	it("reports an unhandled error with no named file as new", () => {
		const verdict = compare(
			[{ file: ipc, reason: "unhandled EACCES on its socket" }],
			[
				shard("1", passing(), 1, [
					{ file: "tests/clients/other.test.ts", message: "Error: two" },
					{ file: null, message: "Error: boom" },
				]),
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
		expect(verdict.incomplete).toEqual([
			"shard 1: no vitest log with a run summary, so its unhandled errors are unread",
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
