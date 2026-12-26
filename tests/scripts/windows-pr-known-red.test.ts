// #6122: the per-PR Windows lane excuses only failures its weekly known-red
// baseline names in files the PR selection added and the plain subset excludes.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	judgeWindowsPrRun,
	main,
} from "../../scripts/windows-pr-known-red.mjs";
import { useTrackedTempDirs } from "../clients/test-utils.js";

useTrackedTempDirs("pi-lens-windows-pr-known-red-");

type Assertion = {
	ancestorTitles: string[];
	title: string;
	status: "passed" | "failed";
	failureMessages?: string[];
};
type FileResult = ReturnType<typeof fileResult>;

function fileResult(file: string, assertions: Assertion[]) {
	return {
		name: `D:\\a\\pi-lens\\pi-lens\\${file.replaceAll("/", "\\")}`,
		status: assertions.some((a) => a.status === "failed") ? "failed" : "passed",
		message: "",
		assertionResults: assertions.map((a) => ({
			...a,
			fullName: [...a.ancestorTitles, a.title].join(" "),
			failureMessages: a.failureMessages ?? [],
		})),
	};
}

const fail = (title = "breaks"): Assertion => ({
	ancestorTitles: [],
	title,
	status: "failed",
	failureMessages: ["AssertionError: expected 1 to be 2"],
});
const pass = (): Assertion => ({
	ancestorTitles: [],
	title: "passes",
	status: "passed",
});
const reportFor = (results: FileResult[]) => ({ testResults: results });
const failReport = (file: string, title = "breaks") =>
	reportFor([fileResult(file, [fail(title)])]);

function logOf(report: { testResults: FileResult[] }) {
	const results = report.testResults;
	const failedFiles = results.filter((r) => r.status === "failed").length;
	const failedTests = results
		.flatMap((r) => r.assertionResults)
		.filter((a) => a.status === "failed").length;
	return [
		failedFiles > 0
			? ` Test Files  ${failedFiles} failed | ${results.length - failedFiles} passed (${results.length})`
			: ` Test Files  ${results.length} passed (${results.length})`,
		failedTests > 0
			? `      Tests  ${failedTests} failed (${failedTests})`
			: "      Tests  1 passed (1)",
		"   Start at  10:00:00",
		"   Duration  1.00s",
		"",
	].join("\n");
}

const baseline = (
	rows: Array<{ file: string; issue?: number; test?: string }>,
) => ({
	platform: "windows",
	rows: rows.map((row) => ({ issue: 6122, ...row })),
});
const selection = (selected: string[], subset: string[] = []) => ({
	selected: selected.map((file) => ({ file, kind: "added", status: "A" })),
	subset,
});

function judge(
	report: unknown,
	baselineValue: unknown,
	selectionMetadata: unknown,
	exitCode: number | null = 1,
) {
	return judgeWindowsPrRun({
		report,
		logText: report ? logOf(report as { testResults: FileResult[] }) : "",
		exitCode,
		baselineValue,
		selectionMetadata,
	});
}

let tempDirs: string[] = [];
const makeTemp = () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-lens-windows-pr-known-red-"));
	tempDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs = [];
});

describe("the Windows per-PR known-red comparison (#6122)", () => {
	it("excuses a baselined failure in a selected extra file", () => {
		const verdict = judge(
			failReport("tests/clients/known.test.ts"),
			baseline([{ file: "tests/clients/known.test.ts" }]),
			selection(
				["tests/clients/known.test.ts"],
				["tests/clients/plain.test.ts"],
			),
		);
		expect(verdict.passed).toBe(true);
		expect(verdict.verdict.newFailures).toEqual([]);
		expect(verdict.verdict.stillRed).toBe(1);
	});

	it("fails a baselined red in a plain-subset file", () => {
		const verdict = judge(
			failReport("tests/clients/plain.test.ts"),
			baseline([{ file: "tests/clients/plain.test.ts" }]),
			selection([], ["tests/clients/plain.test.ts"]),
		);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.newFailures.map((entry) => entry.file)).toEqual([
			"tests/clients/plain.test.ts",
		]);
		expect(verdict.verdict.stillRed).toBe(0);
	});

	it("does not excuse a selected file that is also in the plain subset", () => {
		const verdict = judge(
			failReport("tests/clients/plain.test.ts"),
			baseline([{ file: "tests/clients/plain.test.ts" }]),
			selection(
				["tests/clients/plain.test.ts"],
				["tests/clients/plain.test.ts"],
			),
		);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.newFailures).toHaveLength(1);
	});

	it("fails anything baselined when selection metadata is missing or unreadable", () => {
		const report = failReport("tests/clients/known.test.ts");
		const baselineValue = baseline([{ file: "tests/clients/known.test.ts" }]);
		for (const selectionMetadata of [
			undefined,
			null,
			{},
			{ selected: [{ file: "tests/clients/known.test.ts" }] },
		]) {
			const verdict = judge(report, baselineValue, selectionMetadata);
			expect(verdict.passed, JSON.stringify(selectionMetadata)).toBe(false);
			expect(verdict.verdict.newFailures).toHaveLength(1);
		}
		const clean = judge(
			reportFor([fileResult("tests/clients/clean.test.ts", [pass()])]),
			baseline([]),
			null,
			0,
		);
		expect(clean.passed).toBe(false);
		expect(clean.verdict.incomplete.join(" ")).toMatch(/selection metadata/);
	});

	it("fails a new failure that the baseline does not name", () => {
		const verdict = judge(
			failReport("tests/clients/new-red.test.ts", "fresh red"),
			baseline([]),
			selection(["tests/clients/new-red.test.ts"]),
		);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.newFailures).toEqual([
			expect.objectContaining({
				file: "tests/clients/new-red.test.ts",
				test: "fresh red",
			}),
		]);
	});

	it("fails a new red beside a known red, naming only the new one", () => {
		const verdict = judge(
			reportFor([
				fileResult("tests/clients/known.test.ts", [fail()]),
				fileResult("tests/clients/new-red.test.ts", [fail("fresh red")]),
			]),
			baseline([{ file: "tests/clients/known.test.ts" }]),
			selection([
				"tests/clients/known.test.ts",
				"tests/clients/new-red.test.ts",
			]),
		);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.stillRed).toBe(1);
		expect(verdict.verdict.newFailures.map((entry) => entry.file)).toEqual([
			"tests/clients/new-red.test.ts",
		]);
	});

	it("does not fail a baseline row for a file this run did not execute", () => {
		const verdict = judge(
			reportFor([fileResult("tests/clients/clean.test.ts", [pass()])]),
			baseline([{ file: "tests/clients/unrun-known-red.test.ts" }]),
			selection([]),
			0,
		);
		expect(verdict.passed).toBe(true);
		expect(verdict.verdict.newFailures).toEqual([]);
	});

	it("fails an incomplete run with a missing report or log", () => {
		const verdict = judge(null, baseline([]), selection([]), null);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.incomplete.length).toBeGreaterThan(0);
	});

	it("fails a new timeout that the baseline does not name", () => {
		const report = reportFor([
			fileResult("tests/clients/slow.test.ts", [
				{
					ancestorTitles: [],
					title: "slow",
					status: "failed",
					failureMessages: ["TestTimeoutError: Test timed out in 5ms."],
				},
			]),
		]);
		const verdict = judge(report, baseline([]), selection([]));
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.timedOut).toHaveLength(1);
		expect(verdict.verdict.timeoutBudget).toHaveLength(1);
	});

	it("refuses a baseline for another platform", () => {
		const verdict = judge(
			reportFor([fileResult("tests/clients/clean.test.ts", [pass()])]),
			{
				platform: "macos",
				rows: [{ file: "tests/clients/clean.test.ts", issue: 1 }],
			},
			selection([]),
			0,
		);
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.refused.length).toBeGreaterThan(0);
	});

	it("exits 2 for a usage error or a refused baseline", () => {
		const dir = makeTemp();
		const files = {
			baseline: join(dir, "baseline.json"),
			report: join(dir, "report.json"),
			log: join(dir, "run.log"),
			exit: join(dir, "exit.txt"),
			metadata: join(dir, "selection.json"),
		};
		const report = reportFor([
			fileResult("tests/clients/clean.test.ts", [pass()]),
		]);
		writeFileSync(files.report, JSON.stringify(report));
		writeFileSync(files.log, logOf(report));
		writeFileSync(files.exit, "0\n");
		writeFileSync(files.metadata, JSON.stringify(selection([])));
		writeFileSync(
			files.baseline,
			JSON.stringify({
				platform: "macos",
				rows: [{ file: "tests/clients/clean.test.ts", issue: 1 }],
			}),
		);
		const io = { log: () => {}, error: () => {} };
		expect(main(["--report", files.report], io)).toBe(2);
		expect(
			main(
				[
					"--report",
					files.report,
					"--log",
					files.log,
					"--exit-code-file",
					files.exit,
					"--baseline",
					files.baseline,
					"--metadata",
					files.metadata,
				],
				io,
			),
		).toBe(2);
	});

	it("exits 0 for a known red, 1 for a new red or missing metadata, and writes the report", () => {
		const dir = makeTemp();
		const baselineFile = join(dir, "baseline.json");
		const metadataFile = join(dir, "selection.json");
		const reportFile = join(dir, "report.json");
		const logFile = join(dir, "run.log");
		const exitFile = join(dir, "exit.txt");
		const summaryFile = join(dir, "summary.md");
		const io = { log: () => {}, error: () => {} };
		const args = [
			"--report",
			reportFile,
			"--log",
			logFile,
			"--exit-code-file",
			exitFile,
			"--baseline",
			baselineFile,
			"--metadata",
			metadataFile,
			"--summary",
			summaryFile,
		];
		const writeRun = (report: unknown, baselineValue: unknown) => {
			writeFileSync(reportFile, JSON.stringify(report));
			writeFileSync(logFile, logOf(report as { testResults: FileResult[] }));
			writeFileSync(baselineFile, JSON.stringify(baselineValue));
		};
		writeFileSync(
			metadataFile,
			JSON.stringify(selection(["tests/clients/known.test.ts"])),
		);
		writeFileSync(exitFile, "1\n");
		writeRun(
			failReport("tests/clients/new-red.test.ts", "fresh red"),
			baseline([]),
		);
		expect(main(args, io)).toBe(1);
		expect(readFileSync(summaryFile, "utf8")).toMatch(/new red/i);

		writeRun(
			failReport("tests/clients/known.test.ts"),
			baseline([{ file: "tests/clients/known.test.ts" }]),
		);
		expect(main(args, io)).toBe(0);
		const knownSummary = readFileSync(summaryFile, "utf8");
		expect(knownSummary).toMatch(/known-red baseline/i);
		expect(knownSummary).toMatch(/changed-test subset run/i);
		expect(knownSummary).not.toMatch(/full-suite/i);

		const missing = args.map((value) =>
			value === metadataFile ? join(dir, "absent.json") : value,
		);
		writeFileSync(exitFile, "1\n");
		expect(main(missing, io)).toBe(1);
	});
});
