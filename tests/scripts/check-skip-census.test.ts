// The skip census judges one lane's real vitest JSON report against exact
// (file, title, lane, reason) rows (#6122 round 6). Every case drives the
// committed CLI with real files: a skipped test with no row, a row whose test
// did not skip in a file the shard ran, a missing or empty report, and a
// malformed census are each refused; a row for a file the shard did not run is
// not judged. Round 7 validates row paths and assertion statuses and scopes the
// Linux lane to tests/scripts/**.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../scripts/check-skip-census.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { expectPlantedStaleRow } from "../support/baseline-staleness.js";
import {
	parseCensus,
	readReport,
	judgeReport,
} from "../../scripts/lib/skip-census.mjs";

let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-skip-census-");
});
afterEach(() => env.cleanup());

type Row = { file: string; title: string; lane: string; reason: string };

let fileCounter = 0;
function writeJson(value: unknown, name = `f${fileCounter++}.json`): string {
	const target = path.join(env.tmpDir, name);
	writeFileSync(
		target,
		typeof value === "string" ? value : JSON.stringify(value),
	);
	return target;
}

function censusFile(rows: Row[]) {
	return writeJson({
		schema: 1,
		comment: "fixture census",
		rows,
	});
}

function reportFile(
	files: Array<{
		file: string;
		tests: Array<{ title: string; status: string; ancestors?: string[] }>;
	}>,
	root?: string,
) {
	return writeJson({
		...(root === undefined ? {} : { root }),
		testResults: files.map((entry) => ({
			name: entry.file,
			status: "passed",
			assertionResults: entry.tests.map((test) => ({
				title: test.title,
				status: test.status,
				ancestorTitles: test.ancestors ?? [],
			})),
		})),
	});
}

function run(argv: string[]) {
	const lines: string[] = [];
	const code = runCli(argv, { log: (line) => lines.push(String(line)) });
	return { code, lines, out: lines.join("\n") };
}

const ROW: Row = {
	file: "tests/scripts/probe.test.ts",
	title: "suite > a known skip",
	lane: "linux",
	reason: "#6122: fixture skip is admitted on the linux lane",
};

describe("skip census refusals (#6122 round 6)", () => {
	it("admits an exact skipped row and ignores a row for a file the shard did not run", () => {
		const root = path.resolve(env.tmpDir);
		const report = reportFile([
			{
				file: path.join(root, "tests", "scripts", "probe.test.ts"),
				tests: [
					{ title: "a known skip", status: "skipped", ancestors: ["suite"] },
					{ title: "a passing case", status: "passed", ancestors: ["suite"] },
				],
			},
		]);
		const census = censusFile([
			ROW,
			{
				file: "tests/scripts/other-shard.test.ts",
				title: "other > not run here",
				lane: "linux",
				reason: "#6122: row belongs to a file this shard did not run",
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			census,
			"--shard",
			"shard-1/5",
			"--root",
			root,
		]);
		expect(result.out).not.toContain("stale census row");
		expect(result.out).not.toContain("unlisted skip");
		expect(result.code).toBe(0);
		expect(result.out).toContain("skip-census: clean (linux, shard-1/5;");
	});

	it("refuses an unlisted skipped test, naming its file and full title", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{
						title: "a new skip",
						status: "skipped",
						ancestors: ["suite"],
					},
				],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([ROW]),
			"--shard",
			"shard-2/5",
		]);
		expect(result.code).toBe(1);
		expect(result.out).toContain(
			"unlisted skip [linux] tests/scripts/probe.test.ts > suite > a new skip",
		);
		expect(result.out).toContain("skip-census: refused");
	});

	it("refuses a stale census row when its file ran and the test did not skip", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{ title: "a known skip", status: "passed", ancestors: ["suite"] },
				],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([ROW]),
			"--shard",
			"shard-3/5",
		]);
		expect(result.code).toBe(1);
		expect(result.out).toContain(
			"stale census row [linux] tests/scripts/probe.test.ts > suite > a known skip",
		);
	});

	it("refuses a stale census row whose test left the report of a file the shard ran", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "only a pass", status: "passed" }],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([ROW]),
		]);
		expect(result.code).toBe(1);
		expect(result.out).toContain("stale census row [linux]");
	});

	it("does not judge a linux row against the win32 lane", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([ROW]),
		]);
		expect(result.code).toBe(0);
	});

	it("normalizes a Windows report path to the repo-relative posix spelling", () => {
		const report = reportFile(
			[
				{
					file: "D:\\a\\pi-lens\\pi-lens\\tests\\scripts\\probe.test.ts",
					tests: [
						{ title: "a known skip", status: "skipped", ancestors: ["suite"] },
					],
				},
			],
			"D:\\a\\pi-lens\\pi-lens",
		);
		const row = { ...ROW, lane: "win32" };
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([row]),
		]);
		expect(result.code).toBe(0);
		expect(result.out).toContain("skip-census: clean (win32,");
	});

	it("fails closed when the report is missing, unreadable or empty", () => {
		const missing = path.join(env.tmpDir, "does-not-exist.json");
		const census = censusFile([ROW]);
		const missingResult = run([
			"--lane",
			"linux",
			"--report",
			missing,
			"--census",
			census,
			"--shard",
			"shard-4/5",
		]);
		expect(missingResult.code).toBe(1);
		expect(missingResult.out).toContain("shard-4/5: report not found:");

		const unreadable = writeJson("{not json");
		const unreadableResult = run([
			"--lane",
			"linux",
			"--report",
			unreadable,
			"--census",
			census,
			"--shard",
			"shard-4/5",
		]);
		expect(unreadableResult.code).toBe(1);
		expect(unreadableResult.out).toContain("shard-4/5: report cannot be read:");

		for (const empty of [
			{ testResults: [] },
			{ testResults: [{ name: "tests/a.test.ts", assertionResults: [] }] },
		]) {
			const emptyReport = writeJson(empty);
			const emptyResult = run([
				"--lane",
				"linux",
				"--report",
				emptyReport,
				"--census",
				census,
				"--shard",
				"shard-4/5",
			]);
			expect(emptyResult.code).toBe(1);
			expect(emptyResult.out).toContain("shard-4/5: report is empty");
		}
	});

	it("refuses a malformed census instead of reading it as an empty one", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		const malformed = writeJson({
			schema: 1,
			rows: [{ ...ROW, reason: "no issue number" }],
		});
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			malformed,
		]);
		expect(result.code).toBe(1);
		expect(result.out).toContain("census refused:");
	});

	it("returns a usage error for missing flags or an unknown lane", () => {
		expect(run([]).code).toBe(2);
		expect(
			run(["--lane", "macos", "--report", writeJson({ testResults: [] })]).code,
		).toBe(2);
	});
});

describe("skip census input validation and scope (#6122 round 7)", () => {
	it("refuses census row paths with dot or dotdot components", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		for (const file of [
			"tests/scripts/../a.test.ts",
			"tests/scripts/./a.test.ts",
			"tests/../outside.test.ts",
			"tests/./a.test.ts",
			"tests/a/../b.test.ts",
		]) {
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				censusFile([{ ...ROW, file }]),
			]);
			expect(result.code, `${file}: ${result.out}`).toBe(1);
			expect(result.out).toContain("census refused:");
			expect(result.out).toContain(file);
		}
	});

	it("refuses census row paths that are absolute, drive-qualified, backslash or have an empty segment", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		for (const file of [
			"/tests/scripts/a.test.ts",
			"C:/tests/scripts/a.test.ts",
			"tests\\scripts\\a.test.ts",
			"tests//a.test.ts",
			"tests/scripts//a.test.ts",
			"",
		]) {
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				censusFile([{ ...ROW, file }]),
			]);
			expect(result.code, `${JSON.stringify(file)}: ${result.out}`).toBe(1);
			expect(result.out).toContain("census refused:");
			if (file) expect(result.out).toContain(file);
		}
	});

	it("refuses a report assertion with a missing or unknown status, naming file and title", () => {
		for (const test of [
			{ title: "status-less assertion", status: undefined },
			{ title: "unknown status assertion", status: "weird" },
		]) {
			const assertion = {
				title: test.title,
				ancestorTitles: ["suite"],
				...(test.status === undefined ? {} : { status: test.status }),
			};
			const report = writeJson({
				testResults: [
					{
						name: "tests/scripts/probe.test.ts",
						assertionResults: [assertion],
					},
				],
			});
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				censusFile([]),
				"--shard",
				"shard-4/5",
			]);
			expect(result.code, result.out).toBe(1);
			expect(result.out).toContain("shard-4/5: report assertion");
			expect(result.out).toContain("tests/scripts/probe.test.ts");
			expect(result.out).toContain(test.title);
		}
	});

	it("judges only tests/scripts skips on linux and ignores a skip elsewhere", () => {
		const report = reportFile([
			{
				file: "tests/clients/outside.test.ts",
				tests: [{ title: "outside skip", status: "skipped" }],
			},
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{ title: "a known skip", status: "skipped", ancestors: ["suite"] },
				],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([ROW]),
		]);
		expect(result.code, result.out).toBe(0);
		expect(result.out).not.toContain("outside skip");
		expect(result.out).toContain("2 files, 1 skipped, 1 census rows");
	});

	it("judges only metadata.subset files on win32 and ignores a skipped POSIX-only extra file", () => {
		const root = path.resolve(env.tmpDir);
		const report = reportFile(
			[
				{
					file: "tests/scripts/probe.test.ts",
					tests: [
						{ title: "a known skip", status: "skipped", ancestors: ["suite"] },
					],
				},
				{
					file: "tests/clients/atomic-write.test.ts",
					tests: [
						{
							title: "preserves permissions on POSIX",
							status: "skipped",
							ancestors: ["writeFileAtomic"],
						},
					],
				},
			],
			root,
		);
		const metadata = writeJson({
			selected: [
				{
					file: "tests/clients/atomic-write.test.ts",
					kind: "added",
					status: "A",
				},
			],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([{ ...ROW, lane: "win32" }]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(0);
		expect(result.out).not.toContain("atomic-write");
		expect(result.out).toContain("1 files, 1 skipped,");
		expect(result.out).toContain("skip-census: clean (win32, windows-unit;");
	});

	it("still refuses an unlisted skip in a metadata.subset file", () => {
		const root = path.resolve(env.tmpDir);
		const report = reportFile(
			[
				{
					file: "tests/scripts/probe.test.ts",
					tests: [{ title: "new subset skip", status: "skipped" }],
				},
			],
			root,
		);
		const metadata = writeJson({
			selected: [],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain(
			"unlisted skip [win32] tests/scripts/probe.test.ts > new subset skip",
		);
	});

	it("fails when --metadata is missing, unreadable or lacks subset", () => {
		const root = path.resolve(env.tmpDir);
		const report = reportFile(
			[
				{
					file: "tests/clients/atomic-write.test.ts",
					tests: [{ title: "a skip", status: "skipped" }],
				},
			],
			root,
		);
		const census = censusFile([]);
		for (const metadata of [
			path.join(env.tmpDir, "absent-selection.json"),
			writeJson("{not json"),
			writeJson({ selected: [] }),
		]) {
			const result = run([
				"--lane",
				"win32",
				"--report",
				report,
				"--census",
				census,
				"--shard",
				"windows-unit",
				"--metadata",
				metadata,
				"--root",
				root,
			]);
			expect(result.code, `${metadata}: ${result.out}`).toBe(1);
			expect(result.out).toContain("selection metadata");
			expect(result.out).not.toContain("skip-census: clean");
		}
	});

	it("keeps win32 judging a skip outside tests/scripts", () => {
		const report = reportFile([
			{
				file: "tests/clients/outside.test.ts",
				tests: [{ title: "outside win32 skip", status: "skipped" }],
			},
		]);
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain(
			"unlisted skip [win32] tests/clients/outside.test.ts > outside win32 skip",
		);
	});

	it("refuses a linux census row outside tests/scripts as stale by scope", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([
				{
					...ROW,
					file: "tests/clients/outside.test.ts",
					title: "suite > outside row",
				},
			]),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain(
			"stale census row [linux] tests/clients/outside.test.ts > suite > outside row (outside linux scope tests/scripts/**)",
		);
	});
});

describe("skip census report identity and malformed entries (#6122 round 8)", () => {
	it("fails closed on malformed report entries instead of dropping them", () => {
		const validPass = {
			title: "a pass",
			status: "passed",
			ancestorTitles: [],
		};
		const validResult = {
			name: "tests/scripts/probe.test.ts",
			assertionResults: [validPass],
		};
		const cases: Array<{ report: unknown; expected: string }> = [
			{
				report: { testResults: [validResult, { assertionResults: [] }] },
				expected: "testResults[1] has no string name",
			},
			{
				report: { testResults: [validResult, 42] },
				expected: "testResults[1] is not an object",
			},
			{
				report: { testResults: [{ name: "tests/scripts/probe.test.ts" }] },
				expected: "has no assertionResults array",
			},
			{
				report: {
					testResults: [
						{ name: "tests/scripts/probe.test.ts", assertionResults: "nope" },
					],
				},
				expected: "has no assertionResults array",
			},
			{
				report: {
					testResults: [
						{
							name: "tests/scripts/probe.test.ts",
							assertionResults: [
								validPass,
								{ status: "skipped", ancestorTitles: [] },
							],
						},
					],
				},
				expected:
					"report file tests/scripts/probe.test.ts assertionResults[1] has no string title",
			},
			{
				report: {
					testResults: [
						{
							name: "tests/scripts/probe.test.ts",
							assertionResults: [
								validPass,
								{ title: "no ancestors", status: "skipped" },
							],
						},
					],
				},
				expected: "no ancestors has no string ancestorTitles array",
			},
			{
				report: {
					testResults: [
						{
							name: "tests/scripts/probe.test.ts",
							assertionResults: [
								validPass,
								{
									title: "bad ancestors",
									status: "skipped",
									ancestorTitles: ["suite", 7],
								},
							],
						},
					],
				},
				expected: "bad ancestors has no string ancestorTitles array",
			},
			{
				report: {
					testResults: [
						{
							name: "tests/scripts/probe.test.ts",
							assertionResults: [validPass, null],
						},
					],
				},
				expected:
					"report file tests/scripts/probe.test.ts assertionResults[1] is not an object",
			},
		];
		const empty = censusFile([]);
		for (const entry of cases) {
			const report = writeJson(entry.report);
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				empty,
			]);
			expect(result.code, `${entry.expected}: ${result.out}`).toBe(1);
			expect(result.out).toContain(entry.expected);
			expect(result.out).not.toContain("skip-census: clean");
		}
	});

	it("keys report files by path relative to the run root, keeping nested tests segments", () => {
		const root = path.join(env.tmpDir, "repo-root");
		const report = reportFile([
			{
				file: path.join(
					root,
					"tests",
					"scripts",
					"nested",
					"tests",
					"a.test.ts",
				),
				tests: [{ title: "nested skip", status: "skipped" }],
			},
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain(
			"unlisted skip [linux] tests/scripts/nested/tests/a.test.ts > nested skip",
		);
	});

	it("refuses a report file outside the run root as unreadable evidence", () => {
		const root = path.join(env.tmpDir, "repo-root");
		const outside = path.join(
			env.tmpDir,
			"other-root",
			"tests",
			"scripts",
			"a.test.ts",
		);
		const report = reportFile([
			{ file: outside, tests: [{ title: "a pass", status: "passed" }] },
		]);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("is outside root");
		expect(result.out).toContain(JSON.stringify(outside));
	});

	it("uses the report's own root when one is recorded", () => {
		const root = path.join(env.tmpDir, "reported-root");
		const report = reportFile(
			[
				{
					file: path.join(
						root,
						"tests",
						"scripts",
						"nested",
						"tests",
						"a.test.ts",
					),
					tests: [{ title: "nested skip", status: "skipped" }],
				},
			],
			root,
		);
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([]),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain(
			"unlisted skip [linux] tests/scripts/nested/tests/a.test.ts > nested skip",
		);
	});

	it("refuses two assertions in one file whose joined title identities collide", () => {
		const root = path.resolve(env.tmpDir);
		const report = writeJson({
			testResults: [
				{
					name: path.join(root, "tests/scripts/probe.test.ts"),
					assertionResults: [
						{ ancestorTitles: ["a > b"], title: "c", status: "skipped" },
						{ ancestorTitles: ["a"], title: "b > c", status: "skipped" },
					],
				},
			],
		});
		const row = { ...ROW, title: "a > b > c" };
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([row]),
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("collid");
		expect(result.out).toContain("a > b > c");
		expect(result.out).not.toContain("skip-census: clean");
	});

	it("refuses duplicate assertion identities in one file", () => {
		const root = path.resolve(env.tmpDir);
		const report = writeJson({
			testResults: [
				{
					name: path.join(root, "tests/scripts/probe.test.ts"),
					assertionResults: [
						{ ancestorTitles: ["suite"], title: "same", status: "skipped" },
						{ ancestorTitles: ["suite"], title: "same", status: "skipped" },
					],
				},
			],
		});
		const row = { ...ROW, title: "suite > same" };
		const result = run([
			"--lane",
			"linux",
			"--report",
			report,
			"--census",
			censusFile([row]),
			"--root",
			root,
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("collid");
	});
});

describe("skip census parsing", () => {
	it("accepts exact rows and refuses duplicates, unknown keys, and missing issue reasons", () => {
		expect(parseCensus({ schema: 1, rows: [ROW] }).errors).toEqual([]);
		const errors = parseCensus({
			schema: 1,
			extra: true,
			rows: [
				ROW,
				ROW,
				{ ...ROW, file: "tests/scripts/two.test.ts", reason: "short" },
				{ ...ROW, file: "tests/scripts/three.test.ts", bogus: 1 },
			],
		}).errors;
		expect(errors.join("\n")).toContain('unknown top-level key "extra"');
		expect(errors.join("\n")).toContain("duplicate row");
		expect(errors.join("\n")).toContain("at least 20 characters");
		expect(errors.join("\n")).toContain('unknown key "bogus"');
	});

	it("treats skipped, pending and todo as skipped statuses", () => {
		const report = {
			testResults: [
				{
					name: "tests/scripts/x.test.ts",
					assertionResults: [
						{ title: "a", status: "skipped", ancestorTitles: [] },
						{ title: "b", status: "pending", ancestorTitles: [] },
						{ title: "c", status: "todo", ancestorTitles: [] },
						{ title: "d", status: "passed", ancestorTitles: [] },
					],
				},
			],
		};
		expect(readReport(report).skipped?.map((s) => s.title)).toEqual([
			"a",
			"b",
			"c",
		]);
		const verdict = judgeReport({
			report,
			lane: "linux",
			census: [
				{
					file: "tests/scripts/x.test.ts",
					title: "a",
					lane: "linux",
					reason: "#6122: fixture row",
				},
				{
					file: "tests/scripts/x.test.ts",
					title: "b",
					lane: "linux",
					reason: "#6122: fixture row",
				},
				{
					file: "tests/scripts/x.test.ts",
					title: "c",
					lane: "linux",
					reason: "#6122: fixture row",
				},
			],
		});
		expect(verdict.findings).toEqual([]);
	});
});

describe("skip census baseline owner (#5072)", () => {
	it("plants a stale row no committed row carries and the census names it", () => {
		const committed = JSON.parse(
			readFileSync(
				path.resolve(import.meta.dirname, "../../scripts/skip-census.json"),
				"utf8",
			),
		) as { rows: Row[] };
		const row = committed.rows[0];
		expect(row, "the committed census has at least one row").toBeDefined();
		const plantedFile = "tests/scripts/zz-planted-skip-census.test.ts";
		const reportPath = reportFile([
			{
				file: plantedFile,
				tests: [{ title: "only a pass", status: "passed" }],
			},
		]);
		const verdict = judgeReport({
			report: JSON.parse(readFileSync(reportPath, "utf8")),
			lane: row.lane,
			census: [{ ...row, file: plantedFile, title: "planted > stale row" }],
		});
		expect(
			committed.rows.some((entry) => entry.file === plantedFile),
			"the planted row is absent from the committed census",
		).toBe(false);
		expect(verdict.stale.join("\n")).toContain(plantedFile);
		expectPlantedStaleRow({
			baseline: "scripts/skip-census.json",
			rowKey: plantedFile,
			verdict: verdict.stale,
		});
	});
});

describe("skip census ambiguity and path forms (#6122 round 9)", () => {
	it("admits duplicate identities only when no member skipped", () => {
		for (const statuses of [
			["passed", "passed"],
			["failed", "passed"],
			["passed", "failed"],
		]) {
			const report = reportFile([
				{
					file: ROW.file,
					tests: statuses.map((status) => ({ title: "same", status })),
				},
			]);
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				censusFile([]),
			]);
			expect(result.code, result.out).toBe(0);
			expect(result.out).toContain("1 files, 0 skipped, 0 census rows");
		}
	});

	it("refuses every skip collision in either order even with one admitting row", () => {
		for (const skipped of ["skipped", "pending", "todo"]) {
			for (const statuses of [
				["passed", skipped],
				[skipped, "passed"],
				[skipped, skipped],
				["failed", skipped],
				[skipped, "failed"],
			]) {
				const report = reportFile([
					{
						file: ROW.file,
						tests: statuses.map((status) => ({ title: ROW.title, status })),
					},
				]);
				const result = run([
					"--lane",
					"linux",
					"--report",
					report,
					"--census",
					censusFile([ROW]),
				]);
				expect(result.code, `${statuses}: ${result.out}`).toBe(1);
				expect(result.out).toContain("colliding assertion titles");
				expect(result.out).toContain(ROW.file);
				expect(result.out).toContain(ROW.title);
			}
		}
	});

	it("refuses drive-relative and non-normalized report names", () => {
		for (const file of [
			"C:tests/scripts/a.test.ts",
			"C:..",
			"c:",
			"tests/../scripts/a.test.ts",
			"./tests/scripts/a.test.ts",
			"tests//scripts/a.test.ts",
		]) {
			const report = reportFile(
				[{ file, tests: [{ title: "hidden skip", status: "skipped" }] }],
				"D:/repo",
			);
			const result = run([
				"--lane",
				"linux",
				"--report",
				report,
				"--census",
				censusFile([]),
			]);
			expect(result.code, `${file}: ${result.out}`).toBe(1);
			expect(result.out).toContain(
				"is not a normalized path relative to the run root",
			);
			expect(result.out).toContain(file);
		}
	});

	it("folds drive and UNC containment case while keeping posix containment exact", () => {
		for (const [root, file, contained] of [
			["D:/Repo", "d:/repo/tests/scripts/probe.test.ts", true],
			[
				"//Server/Share/Repo",
				"//server/share/repo/tests/scripts/probe.test.ts",
				true,
			],
			[
				"\\\\Server\\Share\\Repo",
				"\\\\server\\share\\repo\\tests\\scripts\\probe.test.ts",
				true,
			],
			[
				"//Server/Share/Repo",
				"//server/share/repository/tests/scripts/probe.test.ts",
				false,
			],
			[
				"//Server/Share/Repo",
				"//server/other/repo/tests/scripts/probe.test.ts",
				false,
			],
			["D:/Repo", "d:/repository/tests/scripts/probe.test.ts", false],
			["/Repo", "/repo/tests/scripts/probe.test.ts", false],
			["/Repo", "/Repo/tests/scripts/probe.test.ts", true],
		] as const) {
			const report = reportFile(
				[
					{
						file,
						tests: [
							{
								title: "a known skip",
								ancestors: ["suite"],
								status: "skipped",
							},
						],
					},
				],
				root,
			);
			const result = run([
				"--lane",
				"win32",
				"--report",
				report,
				"--census",
				censusFile([{ ...ROW, lane: "win32" }]),
			]);
			expect(result.code, `${root}: ${result.out}`).toBe(contained ? 0 : 1);
			expect(result.out).toContain(
				contained ? "1 files, 1 skipped, 1 census rows" : "is outside root",
			);
		}
	});
});

describe("skip census scoped view and count (#6122 round 10)", () => {
	const root = () => path.resolve(env.tmpDir);

	it("refuses when no metadata.subset file with assertions is in the report", () => {
		const report = reportFile([
			{
				file: "tests/clients/atomic-write.test.ts",
				tests: [{ title: "an extra skip", status: "skipped" }],
			},
		]);
		const metadata = writeJson({
			selected: [{ file: "tests/clients/atomic-write.test.ts" }],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("no test assertions in scope");
		expect(result.out).toContain("skip-census: refused");
		expect(result.out).not.toContain("skip-census: clean");
	});

	it("accepts a metadata.subset file whose assertions are all skipped", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{ title: "a known skip", status: "skipped", ancestors: ["suite"] },
				],
			},
		]);
		const metadata = writeJson({
			selected: [],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([{ ...ROW, lane: "win32" }]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
		]);
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain("1 files, 1 skipped,");
		expect(result.out).toContain("skip-census: clean");
	});

	it("ignores colliding skip identities in an out-of-scope extra file", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
			{
				file: "tests/clients/atomic-write.test.ts",
				tests: [
					{ title: "suite > same", status: "skipped" },
					{ title: "suite > same", status: "passed" },
				],
			},
		]);
		const metadata = writeJson({
			selected: [{ file: "tests/clients/atomic-write.test.ts" }],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
		]);
		expect(result.code, result.out).toBe(0);
		expect(result.out).not.toContain("collid");
		expect(result.out).toContain("1 files, 0 skipped,");
		expect(result.out).toContain("skip-census: clean");
	});

	it("still refuses colliding skip identities in a metadata.subset file", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{ title: "suite > same", status: "skipped" },
					{ title: "suite > same", status: "passed" },
				],
			},
		]);
		const metadata = writeJson({
			selected: [],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("collid");
		expect(result.out).not.toContain("skip-census: clean");
	});

	it("keeps structural report validation over extra files in scope mode", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
			{
				file: "tests/clients/atomic-write.test.ts",
				tests: [{ title: "bad status", status: "weird" }],
			},
		]);
		const metadata = writeJson({
			selected: [{ file: "tests/clients/atomic-write.test.ts" }],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--census",
			censusFile([]),
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
		]);
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain("unknown status");
		expect(result.out).toContain("atomic-write.test.ts");
		expect(result.out).not.toContain("skip-census: clean");
	});

	it("prints only the scoped executed count for --executed-count", () => {
		const report = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [
					{ title: "p1", status: "passed" },
					{ title: "p2", status: "passed" },
					{ title: "f1", status: "failed" },
					{ title: "s1", status: "skipped" },
				],
			},
			{
				file: "tests/clients/atomic-write.test.ts",
				tests: [{ title: "extra pass", status: "passed" }],
			},
		]);
		const metadata = writeJson({
			selected: [{ file: "tests/clients/atomic-write.test.ts" }],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const result = run([
			"--lane",
			"win32",
			"--report",
			report,
			"--shard",
			"windows-unit",
			"--metadata",
			metadata,
			"--root",
			root(),
			"--executed-count",
		]);
		expect(result.code, result.out).toBe(0);
		expect(result.out).toBe("3");
	});

	it("refuses --executed-count on missing, unreadable or empty metadata or report", () => {
		const validReport = reportFile([
			{
				file: "tests/scripts/probe.test.ts",
				tests: [{ title: "a pass", status: "passed" }],
			},
		]);
		const validMetadata = writeJson({
			selected: [],
			subset: ["tests/scripts/probe.test.ts"],
		});
		const cases: Array<[string, string, string | null, string]> = [
			["missing metadata flag", validReport, null, "requires --metadata"],
			[
				"missing metadata file",
				validReport,
				path.join(env.tmpDir, "absent-selection.json"),
				"selection metadata",
			],
			[
				"unreadable metadata",
				validReport,
				writeJson("{not json"),
				"selection metadata",
			],
			[
				"metadata missing subset",
				validReport,
				writeJson({ selected: [] }),
				"selection metadata",
			],
			[
				"empty metadata subset",
				validReport,
				writeJson({ selected: [], subset: [] }),
				"no test assertions in scope",
			],
			[
				"missing report",
				path.join(env.tmpDir, "absent-report.json"),
				validMetadata,
				"report not found",
			],
			[
				"unreadable report",
				writeJson("{not json"),
				validMetadata,
				"report cannot be read",
			],
			[
				"empty report",
				writeJson({ testResults: [] }),
				validMetadata,
				"report is empty",
			],
			[
				"report with only extra files",
				reportFile([
					{
						file: "tests/clients/atomic-write.test.ts",
						tests: [{ title: "extra pass", status: "passed" }],
					},
				]),
				validMetadata,
				"no test assertions in scope",
			],
		];
		for (const [label, report, metadata, expected] of cases) {
			const args = [
				"--lane",
				"win32",
				"--report",
				report,
				"--shard",
				"windows-unit",
				"--root",
				root(),
				"--executed-count",
			];
			if (metadata !== null) args.push("--metadata", metadata);
			const result = run(args);
			expect(result.code, `${label}: ${result.out}`).toBe(1);
			expect(result.out, label).toContain("refused");
			expect(result.out, label).toContain(expected);
			expect(result.out, label).not.toMatch(/^\d+$/);
		}
	});
});
