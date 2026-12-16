// #5857: scripts/ci-diff-coverage.mjs lists the executable lines a PR adds that
// no selected test runs. Every case names the recurrence it keeps out. The
// vitest start is the only process boundary and is injected here; the line
// intersection is driven through the real diff parser and, for the fixture
// cases, a real `git diff --unified=0` and a real V8 coverage entry.
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
	coverageIncludeFor,
	formatLineRanges,
	intersectDiffCoverage,
	parseArgs,
	readAddedRanges,
	renderReport,
	run,
	selectCoverageTests,
	type ChangedRanges,
} from "../../scripts/ci-diff-coverage.mjs";
import type { ExecVitest } from "../../scripts/ci-shuffle-changed-tests.mjs";
import { parseChangedLineRanges } from "../../scripts/lib/stryker-diff.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";

const FIXTURES = path.resolve("tests/fixtures/diff-coverage");
const read = (name: string) =>
	fs.readFileSync(path.join(FIXTURES, name), "utf8");

/** A statementMap entry in vitest's istanbul shape; `hit` is its count. */
function entryOf(
	statements: Array<{ start: number; end: number; hit: number }>,
) {
	return {
		statementMap: Object.fromEntries(
			statements.map((s, id) => [
				String(id),
				{ start: { line: s.start }, end: { line: s.end } },
			]),
		),
		s: Object.fromEntries(statements.map((s, id) => [String(id), s.hit])),
	};
}

const diffOf = (file: string, hunks: string[]) =>
	[`+++ b/${file}`, ...hunks].join("\n");

describe("intersectDiffCoverage on a real diff and a real coverage entry", () => {
	// Recurrence: the report naming the wrong lines (the old side of the diff,
	// an off-by-one at a hunk edge, a line the diff did not add) or crediting
	// a line a test never reached. PR #5820 added `clients/lsp/server.ts`
	// lines whose `catch` arm (a permission error) and one early return no
	// test ran; the coverage entry is the real v8 report of that PR's own
	// tests, pruned to the statements that touch an added line.
	it("lists exactly the added lines of PR #5820 that its tests did not run", () => {
		const rangesByFile = parseChangedLineRanges(read("pr-5820-server.diff"), {
			addedOnly: true,
		});
		const result = intersectDiffCoverage({
			sources: ["clients/lsp/server.ts"],
			rangesByFile,
			coverage: JSON.parse(read("pr-5820-server.coverage.json")),
			root: "/repo",
		});
		expect(result.files).toEqual([
			{
				file: "clients/lsp/server.ts",
				covered: 33,
				uncovered: [2098, 2099, 2100, 2101, 2102, 2103, 3236],
			},
		]);
		expect(result.executable).toBe(40);
		expect(result.unmeasured).toEqual([]);
	});
});

describe("intersectDiffCoverage on hand-built shapes", () => {
	const root = "/repo";
	const coverageOf = (file: string, entry: Record<string, unknown>) => ({
		[`${root}/${file}`]: entry,
	});

	// Recurrence: a hunk header with an omitted count ("+7") read as zero or as
	// the rest of the file, and a count of 2 included its neighbour.
	it("reads omitted, single and multi-line hunk counts as the lines they add", () => {
		const ranges = parseChangedLineRanges(
			diffOf("clients/a.ts", [
				"@@ -6 +7 @@ x",
				"@@ -20,0 +21,2 @@ y",
				"@@ -40,2 +42,3 @@ z",
			]),
			{ addedOnly: true },
		);
		expect(ranges.get("clients/a.ts")).toEqual([
			[7, 7],
			[21, 22],
			[42, 44],
		]);
		const result = intersectDiffCoverage({
			sources: ["clients/a.ts"],
			rangesByFile: ranges,
			// Every added line is its own statement; only 7, 22 and 43 ran.
			coverage: coverageOf(
				"clients/a.ts",
				entryOf(
					[7, 21, 22, 42, 43, 44, 8, 23, 41, 45].map((line) => ({
						start: line,
						end: line,
						hit: [7, 22, 43].includes(line) ? 1 : 0,
					})),
				),
			),
			root,
		});
		// 8, 23, 41 and 45 are statements next to the hunks and are not added.
		expect(result.files[0]?.uncovered).toEqual([21, 42, 44]);
		expect(result.files[0]?.covered).toBe(3);
	});

	// Recurrence: a deletion-only hunk (`+c,0`) collapsed to the line at the
	// deletion point for Stryker, so the report blamed a line the PR never
	// added. The report asks for `addedOnly`.
	it("does not report the line next to a deletion-only hunk", () => {
		const diff = diffOf("clients/a.ts", [
			"@@ -9,3 +8,0 @@ gone",
			"@@ -30 +29 @@",
		]);
		expect(parseChangedLineRanges(diff).get("clients/a.ts")).toEqual([
			[8, 8],
			[29, 29],
		]);
		const ranges = parseChangedLineRanges(diff, { addedOnly: true });
		expect(ranges.get("clients/a.ts")).toEqual([[29, 29]]);
		const result = intersectDiffCoverage({
			sources: ["clients/a.ts"],
			rangesByFile: ranges,
			coverage: coverageOf(
				"clients/a.ts",
				entryOf([
					{ start: 8, end: 8, hit: 0 },
					{ start: 29, end: 29, hit: 1 },
				]),
			),
			root,
		});
		expect(result.files[0]).toEqual({
			file: "clients/a.ts",
			covered: 1,
			uncovered: [],
		});
	});

	// Recurrence: an unexecuted function body inside an executed
	// `const f = () => {...}` was credited to the test that only defined it, and
	// a comment line counted as an uncovered line.
	it("ignores non-executable lines and does not credit a body to its definition", () => {
		const result = intersectDiffCoverage({
			sources: ["clients/a.ts"],
			rangesByFile: new Map([["clients/a.ts", [[10, 15]] as ChangedRanges]]),
			coverage: coverageOf(
				"clients/a.ts",
				entryOf([
					{ start: 11, end: 15, hit: 1 }, // const f = () => {  ...  }
					{ start: 13, end: 13, hit: 0 }, // a statement in the body that never ran
				]),
			),
			root,
		});
		// 10 is a comment (no statement), 11 ran, 12 and 14-15 sit in the ran
		// definition, 13 is the unrun statement.
		expect(result.files[0]).toEqual({
			file: "clients/a.ts",
			covered: 4,
			uncovered: [13],
		});
	});

	// Recurrence: a source no selected test loads must read as not run, never as
	// "no executable lines" (which would read as fully covered), and a source
	// the report cannot place must not vanish from the summary.
	it("keeps a source with no coverage entry or no test in the unmeasured list", () => {
		const result = intersectDiffCoverage({
			sources: ["clients/a.ts", "clients/b.ts", "clients/c.ts"],
			rangesByFile: new Map([
				["clients/a.ts", [[1, 1]]],
				["clients/b.ts", [[1, 1]]],
				["clients/c.ts", [[1, 1]]],
			]),
			coverage: coverageOf(
				"clients/a.ts",
				entryOf([{ start: 1, end: 1, hit: 1 }]),
			),
			root,
			unmeasured: new Map([["clients/c.ts", "no test file selected for it"]]),
		});
		expect(result.files.map((entry) => entry.file)).toEqual(["clients/a.ts"]);
		expect(result.unmeasured).toEqual([
			{ file: "clients/b.ts", reason: "the coverage report does not name it" },
			{ file: "clients/c.ts", reason: "no test file selected for it" },
		]);
	});

	// Recurrence: a compiled `.js` reported under its own name has no source map
	// applied, so its line numbers are not the diff's; reading it as "0 added
	// lines ran" would blame every added line.
	it("refuses a compiled .js reported without its source map", () => {
		expect(() =>
			intersectDiffCoverage({
				sources: ["clients/a.ts"],
				rangesByFile: new Map([["clients/a.ts", [[1, 1]]]]),
				coverage: coverageOf(
					"clients/a.js",
					entryOf([{ start: 1, end: 1, hit: 1 }]),
				),
				root,
			}),
		).toThrow("coverage of clients/a.js is not source-mapped");
	});
});

describe("readAddedRanges", () => {
	// Recurrence: git applies a pathspec BEFORE rename detection, so a pure
	// rename of one named source (probed on git: `git diff -- b.ts` after
	// `git mv a.ts b.ts` printed `@@ -0,0 +1,6 @@`, the whole file as added)
	// reported every existing line of it as added; and the report reading the
	// diff the way the mutation lane does (a deletion-only hunk collapsed to the
	// line at the deletion point). git is the process boundary: the double
	// answers with a whole-diff `--unified=0` payload and records the arguments.
	it("reads the whole three-dot diff, keeps only the named files and drops a deletion-only hunk", () => {
		let seen: string[] = [];
		const git = (args: string[]) => {
			seen = args;
			return [
				diffOf("clients/a.ts", [
					"@@ -9,3 +8,0 @@ gone",
					"-a",
					"-b",
					"-c",
					"@@ -30 +29,2 @@ moved",
					"-d",
					"+e",
					"+f",
				]),
				diffOf("docs/other.md", ["@@ -1 +1 @@", "-g", "+h"]),
			].join("\n");
		};
		const ranges = readAddedRanges(
			["clients/a.ts"],
			{ base: "HEAD^1", head: "HEAD" },
			git as never,
		);
		expect([...ranges.keys()]).toEqual(["clients/a.ts"]);
		expect(ranges.get("clients/a.ts")).toEqual([[29, 30]]);
		expect(seen).toEqual([
			"diff",
			"--unified=0",
			"--diff-filter=AMR",
			"HEAD^1...HEAD",
		]);
	});
});

describe("formatLineRanges and renderReport", () => {
	it("joins consecutive lines into ranges", () => {
		expect(formatLineRanges([])).toBe("");
		expect(formatLineRanges([4])).toBe("4");
		expect(formatLineRanges([3, 4, 5, 9, 11, 12])).toBe("3-5, 9, 11-12");
	});

	const tests = {
		tests: ["tests/a.test.ts"],
		byReason: { changed: 1, mirror: 0, import: 0 },
		capped: false,
	};

	// Recurrence: the summary hid the cap and a red test, so an "uncovered" line
	// that only a left-out or failing test reaches read as a missing test.
	it("lists the uncovered lines per file and names the cap and a red run", () => {
		const lines = renderReport(
			{
				files: [
					{ file: "clients/a.ts", covered: 2, uncovered: [4, 5, 9] },
					{ file: "clients/b.ts", covered: 1, uncovered: [] },
				],
				unmeasured: [
					{ file: "clients/c.ts", reason: "no test file selected for it" },
				],
				covered: 3,
				executable: 6,
			},
			{ tests: { ...tests, capped: true }, vitestStatus: 1 },
		).join("\n");
		expect(lines).toContain(
			"3 of 6 executable added lines ran under the selected tests (50.0%).",
		);
		expect(lines).toContain("| `clients/a.ts` | 4-5, 9 |");
		expect(lines).not.toContain("clients/b.ts` |");
		expect(lines).toContain(
			"The import cap (25) left out further import matches",
		);
		expect(lines).toContain("The coverage run exited 1");
		expect(lines).toContain("- `clients/c.ts`: no test file selected for it");
	});

	// Recurrence: "Every executable added line ran" printed beside a source that
	// was never measured, which reads as covered. The claim is scoped to the
	// measured files and the unmeasured one stays listed.
	it("says so when every measured executable added line ran, beside the unmeasured list", () => {
		const lines = renderReport(
			{
				files: [{ file: "clients/a.ts", covered: 2, uncovered: [] }],
				unmeasured: [{ file: "clients/b.ts", reason: "no compiled twin" }],
				covered: 2,
				executable: 2,
			},
			{ tests, vitestStatus: 0 },
		).join("\n");
		expect(lines).toContain("Every measured executable added line ran.");
		expect(lines).toContain("- `clients/b.ts`: no compiled twin");
		expect(lines).not.toContain("| file |");
	});
});

describe("selectCoverageTests", () => {
	// Recurrence: the pre-push selector arms the tree-scanning governance suites
	// whenever a production file changes; they prove nothing about a line and
	// would dominate the run's cost.
	it("keeps the changed, mirror and import matches and drops governance and history", () => {
		const reasons = new Map([
			["tests/own.test.ts", "changed"],
			["tests/clients/a.test.ts", "mirror"],
			["tests/clients/hub.test.ts", "import"],
			["tests/config/sweep.test.ts", "governance"],
			["tests/clients/old.test.ts", "history"],
		]);
		const seen: string[][] = [];
		const picked = selectCoverageTests(
			[
				"clients/a.ts",
				"tests/own.test.ts",
				"tests/support/helper.ts",
				"docs/x.md",
			],
			[...reasons.keys()],
			(changed) => {
				seen.push(changed);
				return {
					selected: [...reasons.keys()],
					selectionReasons: reasons,
					capped: true,
				};
			},
		);
		// Only sources and test files steer the selection (a support helper's
		// importers do not cover a source line).
		expect(seen).toEqual([["clients/a.ts", "tests/own.test.ts"]]);
		expect(picked.tests).toEqual([
			"tests/clients/a.test.ts",
			"tests/clients/hub.test.ts",
			"tests/own.test.ts",
		]);
		expect(picked.byReason).toEqual({ changed: 1, mirror: 1, import: 1 });
		expect(picked.capped).toBe(true);
	});
});

describe("selectCoverageTests CI-only suites", () => {
	// Recurrence (#5876 F3): a line only a CI-only suite covers read "0 of 2 ran"
	// with no word on the dropped suite (scripts/hooks/guard-bash.mjs lines under
	// guard-bash-hook.test.ts). The pre-push selector removes the suite and the
	// lane discarded that list.
	it("names the CI-only suites the selector removed, not the governance ones", () => {
		const reasons = new Map([
			["tests/clients/a.test.ts", "mirror"],
			["tests/scripts/slow.test.ts", "import"],
			["tests/config/sweep.test.ts", "governance"],
		]);
		const picked = selectCoverageTests(
			["clients/a.ts"],
			[...reasons.keys()],
			() => ({
				selected: ["tests/clients/a.test.ts"],
				selectionReasons: reasons,
				capped: false,
				excludedCiOnly: [
					"tests/config/sweep.test.ts",
					"tests/scripts/slow.test.ts",
				],
			}),
		);
		expect(picked.tests).toEqual(["tests/clients/a.test.ts"]);
		expect(picked.ciOnlyLeftOut).toEqual(["tests/scripts/slow.test.ts"]);
	});

	it("says so in the report, beside the cap sentence", () => {
		const lines = renderReport(
			{ files: [], unmeasured: [], covered: 0, executable: 0 },
			{
				tests: {
					tests: ["tests/a.test.ts"],
					byReason: { changed: 1, mirror: 0, import: 0 },
					capped: false,
					ciOnlyLeftOut: ["tests/scripts/slow.test.ts", "tests/x/y.test.ts"],
				},
				vitestStatus: 0,
			},
		).join("\n");
		expect(lines).toContain(
			"2 CI-only suite(s) left out (`tests/scripts/slow.test.ts`, `tests/x/y.test.ts`); a line only they cover is reported uncovered here.",
		);
	});
});

describe("coverageIncludeFor", () => {
	// Recurrence: including the `.ts` path measures nothing (tests run the
	// compiled twin), and a missing twin must be reported, not dropped.
	it("includes the compiled twin of a .ts source and a script as itself", () => {
		const exists = (file: string) => file !== "clients/gone.js";
		expect(coverageIncludeFor("clients/a.ts", exists)).toBe("clients/a.js");
		expect(coverageIncludeFor("index.ts", exists)).toBe("index.js");
		expect(coverageIncludeFor("scripts/x.mjs", exists)).toBe("scripts/x.mjs");
		expect(coverageIncludeFor("clients/gone.ts", exists)).toBeNull();
	});
});

describe("parseArgs", () => {
	// Recurrence: a ref spelled as an option reaches `git diff` as a flag.
	it("requires both refs and refuses an option-shaped or empty one", () => {
		expect(parseArgs(["--base", "HEAD^1", "--head", "HEAD"])).toEqual({
			base: "HEAD^1",
			head: "HEAD",
		});
		expect(() => parseArgs(["--base", "HEAD^1"])).toThrow("required");
		expect(() => parseArgs(["--base", "--output=x", "--head", "HEAD"])).toThrow(
			"not a git ref",
		);
		expect(() => parseArgs(["--base", "a", "--head", "b", "--x", "1"])).toThrow(
			"unknown argument",
		);
	});
});

describe("run", () => {
	const cleanups: Array<() => void> = [];
	afterAll(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	const refs = ["--base", "HEAD^1", "--head", "HEAD"];
	const allTests = () => ["tests/clients/a.test.ts"];
	// The pre-push selector reads the real tree; its picks are injected here.
	const selectMirror = (changed: string[], all: string[]) => ({
		selected: all.filter(() => changed.includes("clients/a.ts")),
		selectionReasons: new Map(all.map((test) => [test, "mirror"])),
		capped: false,
	});
	const ranges = () => new Map([["clients/a.ts", [[3, 4]] as ChangedRanges]]);
	const coverage = () => ({
		"/repo/clients/a.ts": entryOf([
			{ start: 3, end: 3, hit: 1 },
			{ start: 4, end: 4, hit: 0 },
		]),
	});
	const base = {
		cwd: "/repo",
		diff: () => ["clients/a.ts", "docs/readme.md"],
		ranges,
		allTests,
		select: selectMirror,
		exists: () => true,
		readCoverage: coverage,
		now: () => 0,
		// The runner's own env stays out: under CI it carries GITHUB_STEP_SUMMARY,
		// and every case below would append a fake report to the job summary.
		env: {} as NodeJS.ProcessEnv,
	};
	const ok = { status: 0, output: "", timedOut: false };

	// Recurrence: a PR with no measurable source (docs, tests, config) paying
	// for a vitest start, or reading as a failure.
	it("measures nothing and starts no vitest when no source adds a line", () => {
		let starts = 0;
		const exec: ExecVitest = () => {
			starts += 1;
			return ok;
		};
		const lines: string[] = [];
		const code = run(refs, {
			...base,
			// `clients/a.ts` only loses lines: no range, nothing to measure.
			diff: () => ["clients/a.ts", "docs/readme.md", "tests/x.test.ts"],
			ranges: () => new Map([["clients/a.ts", [] as ChangedRanges]]),
			exec,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(starts).toBe(0);
		expect(lines).toContain("diff-coverage: exit 0 (clean)");
		expect(lines.join("\n")).toContain("no measured source file adds a line");
	});

	// Recurrence: the lane reporting "fully covered" for a source that no test
	// selected; it is unmeasured, with the reason, and vitest is not started.
	it("names a source no test is selected for and starts no vitest", () => {
		let starts = 0;
		const lines: string[] = [];
		const code = run(refs, {
			...base,
			allTests: () => [],
			exec: () => {
				starts += 1;
				return ok;
			},
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(starts).toBe(0);
		expect(lines.join("\n")).toContain(
			"`clients/a.ts`: no test file selected for it",
		);
	});

	// Recurrence (#5876 F2): eight cases ran with the runner env and wrote fake
	// "Diff coverage (advisory)" sections (exit 3, clients/a.ts) into every Unit
	// shard summary on CI. A case that passes no env must not touch the summary.
	it("leaves the runner's step summary alone when a case passes no env", () => {
		const scratch = setupTestEnvironment("pi-lens-5876-summary-");
		cleanups.push(scratch.cleanup);
		const summary = path.join(scratch.tmpDir, "runner-summary.md");
		vi.stubEnv("GITHUB_STEP_SUMMARY", summary);
		try {
			const code = run(refs, { ...base, exec: () => ok, log: () => {} });
			expect(code).toBe(0);
			expect(fs.existsSync(summary)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// Recurrence: one coverage run per test file (the mutation probe's shape)
	// would cost a vitest start per file; the report is one start over the
	// selection, with the compiled twin included and a red test still reporting.
	it("runs one coverage start over the selection and reports the uncovered line", () => {
		const scratch = setupTestEnvironment("pi-lens-5857-run-");
		cleanups.push(scratch.cleanup);
		const summary = path.join(scratch.tmpDir, "summary.md");
		const starts: Array<{ files: string[]; flags: string[] }> = [];
		const lines: string[] = [];
		const code = run(refs, {
			...base,
			env: { GITHUB_STEP_SUMMARY: summary },
			exec: (start) => {
				starts.push(start);
				return { status: 1, output: "FAIL somewhere", timedOut: false };
			},
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.files).toEqual(["tests/clients/a.test.ts"]);
		expect(starts[0]?.flags).toContain("--coverage.include=clients/a.js");
		expect(starts[0]?.flags).toContain("--coverage.reportOnFailure=true");
		const written = fs.readFileSync(summary, "utf8");
		expect(written).toContain("### Diff coverage (advisory)");
		expect(written).toContain("| `clients/a.ts` | 4 |");
		expect(written).toContain("The coverage run exited 1");
		expect(written).toContain("diff-coverage: exit 0 (clean)");
	});

	// Recurrence (#4397 F3 shape): a killed or report-less run read as a clean
	// zero-line report; both are unproven and exit 3.
	it("is unproven when the run times out or writes no coverage report", () => {
		const timedOutLines: string[] = [];
		const timedOut = run(refs, {
			...base,
			exec: () => ({ status: null, output: "", timedOut: true }),
			log: (line) => timedOutLines.push(line),
		});
		expect(timedOut).toBe(3);
		expect(timedOutLines).toContain("diff-coverage: exit 3 (unproven)");
		expect(timedOutLines.join("\n")).toContain(
			"the coverage run did not finish in 360s",
		);
		const noReportLines: string[] = [];
		const noReport = run(refs, {
			...base,
			exec: () => ({ status: 1, output: "boom", timedOut: false }),
			readCoverage: () => null,
			log: (line) => noReportLines.push(line),
		});
		expect(noReport).toBe(3);
		expect(noReportLines).toContain("diff-coverage: exit 3 (unproven)");
		expect(noReportLines.join("\n")).toContain(
			"vitest exited 1 and wrote no coverage report",
		);
	});

	// Recurrence: a report vitest wrote but this script cannot trust (unparseable
	// JSON, or a `.js` entry with no source map applied) reading as a clean
	// zero-line report; both are unproven and name their cause.
	it("is unproven when the coverage report is unreadable or not source-mapped", () => {
		const ran = { status: 0, output: "", timedOut: false };
		const unreadableLines: string[] = [];
		expect(
			run(refs, {
				...base,
				exec: () => ran,
				readCoverage: () => {
					throw new Error("Unexpected end of JSON input");
				},
				log: (line) => unreadableLines.push(line),
			}),
		).toBe(3);
		expect(unreadableLines.join("\n")).toContain(
			"the coverage report is unreadable: Unexpected end of JSON input",
		);
		const unmappedLines: string[] = [];
		expect(
			run(refs, {
				...base,
				exec: () => ran,
				readCoverage: () => ({
					"/repo/clients/a.js": entryOf([{ start: 3, end: 3, hit: 1 }]),
				}),
				log: (line) => unmappedLines.push(line),
			}),
		).toBe(3);
		expect(unmappedLines.join("\n")).toContain(
			"coverage of clients/a.js is not source-mapped",
		);
	});

	// Recurrence: a build that skipped the `.js` twin reading as "fully
	// covered"; the source is named unmeasured and no vitest start is paid.
	it("names a source whose compiled twin is missing and starts no vitest", () => {
		let starts = 0;
		const lines: string[] = [];
		const code = run(refs, {
			...base,
			exists: (file) => file !== "clients/a.js",
			exec: () => {
				starts += 1;
				return ok;
			},
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		expect(starts).toBe(0);
		expect(lines.join("\n")).toContain(
			"`clients/a.ts`: no compiled twin to measure (was it built?)",
		);
	});

	// Recurrence: an unreadable diff or changed-file list reading as "nothing
	// changed".
	it("is unproven when the changed files or the added lines are unreadable", () => {
		expect(run(refs, { ...base, diff: () => null, log: () => {} })).toBe(3);
		expect(
			run(refs, {
				...base,
				ranges: () => {
					throw new Error("bad revision");
				},
				log: () => {},
			}),
		).toBe(3);
	});
});
