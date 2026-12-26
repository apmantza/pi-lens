// #6122: the per-PR Windows lane excuses only failures its weekly known-red
// baseline already names; every other failure still fails the pull request.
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

function fileResult(file: string, assertions: Assertion[]) {
	void file;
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

const fail = (_file: string, title = "breaks"): Assertion => ({
	ancestorTitles: [],
	title,
	status: "failed",
	failureMessages: ["AssertionError: expected 1 to be 2"],
});

const logOf = (report: { testResults: ReturnType<typeof fileResult>[] }) => {
	const results = report.testResults;
	const failedFiles = results.filter((r) => r.status === "failed");
	const failedTests = results
		.flatMap((r) => r.assertionResults)
		.filter((a) => a.status === "failed");
	const filesLine =
		failedFiles.length > 0
			? ` Test Files  ${failedFiles.length} failed | ${results.length - failedFiles.length} passed (${results.length})`
			: ` Test Files  ${results.length} passed (${results.length})`;
	const testsLine =
		failedTests.length > 0
			? `      Tests  ${failedTests.length} failed (${failedTests.length})`
			: "      Tests  1 passed (1)";
	return [
		filesLine,
		testsLine,
		"   Start at  10:00:00",
		"   Duration  1.00s",
		"",
	].join("\n");
};

const baseline = (
	rows: Array<{ file: string; issue?: number; test?: string }>,
) => ({
	platform: "windows",
	rows: rows.map((row) => ({ issue: 6122, ...row })),
});

const reportFor = (results: ReturnType<typeof fileResult>[]) => ({
	testResults: results,
});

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
	it("excuses a failure the Windows baseline already names", () => {
		const report = reportFor([
			fileResult("tests/clients/known.test.ts", [
				fail("tests/clients/known.test.ts"),
			]),
		]);
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 1,
			baselineValue: baseline([{ file: "tests/clients/known.test.ts" }]),
		});
		expect(verdict.passed).toBe(true);
		expect(verdict.verdict.newFailures).toEqual([]);
		expect(verdict.verdict.stillRed).toBe(1);
	});

	it("fails a new failure that the baseline does not name", () => {
		const report = reportFor([
			fileResult("tests/clients/new-red.test.ts", [
				fail("tests/clients/new-red.test.ts", "fresh red"),
			]),
		]);
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 1,
			baselineValue: baseline([]),
		});
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.newFailures).toEqual([
			expect.objectContaining({
				file: "tests/clients/new-red.test.ts",
				test: "fresh red",
			}),
		]);
	});

	it("fails a new red beside a known red, naming only the new one", () => {
		const report = reportFor([
			fileResult("tests/clients/known.test.ts", [
				fail("tests/clients/known.test.ts"),
			]),
			fileResult("tests/clients/new-red.test.ts", [
				fail("tests/clients/new-red.test.ts", "fresh red"),
			]),
		]);
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 1,
			baselineValue: baseline([{ file: "tests/clients/known.test.ts" }]),
		});
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.stillRed).toBe(1);
		expect(
			verdict.verdict.newFailures.map((entry) => String(entry.file)),
		).toEqual(["tests/clients/new-red.test.ts"]);
	});

	it("does not fail a baseline row for a file this run did not execute", () => {
		const report = reportFor([
			fileResult("tests/clients/clean.test.ts", [
				{ ancestorTitles: [], title: "passes", status: "passed" },
			]),
		]);
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 0,
			baselineValue: baseline([
				{ file: "tests/clients/unrun-known-red.test.ts" },
			]),
		});
		expect(verdict.passed).toBe(true);
		expect(verdict.verdict.newFailures).toEqual([]);
	});

	it("fails an incomplete run with a missing report or log", () => {
		const missingReport = judgeWindowsPrRun({
			report: null,
			logText: "",
			exitCode: null,
			baselineValue: baseline([]),
		});
		expect(missingReport.passed).toBe(false);
		expect(missingReport.verdict.incomplete.length).toBeGreaterThan(0);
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
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 1,
			baselineValue: baseline([]),
		});
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.timedOut).toHaveLength(1);
		expect(verdict.verdict.timeoutBudget).toHaveLength(1);
	});

	it("refuses a baseline for another platform", () => {
		const report = reportFor([
			fileResult("tests/clients/clean.test.ts", [
				{ ancestorTitles: [], title: "passes", status: "passed" },
			]),
		]);
		const verdict = judgeWindowsPrRun({
			report,
			logText: logOf(report),
			exitCode: 0,
			baselineValue: {
				platform: "macos",
				rows: [{ file: "tests/clients/clean.test.ts", issue: 1 }],
			},
		});
		expect(verdict.passed).toBe(false);
		expect(verdict.verdict.refused.length).toBeGreaterThan(0);
	});

	it("exits 2 for a usage error or a refused baseline", () => {
		const dir = makeTemp();
		const baselineFile = join(dir, "baseline.json");
		const reportFile = join(dir, "report.json");
		const logFile = join(dir, "run.log");
		const exitFile = join(dir, "exit.txt");
		const report = reportFor([
			fileResult("tests/clients/clean.test.ts", [
				{ ancestorTitles: [], title: "passes", status: "passed" },
			]),
		]);
		writeFileSync(reportFile, JSON.stringify(report));
		writeFileSync(logFile, logOf(report));
		writeFileSync(exitFile, "0\n");
		writeFileSync(
			baselineFile,
			JSON.stringify({
				platform: "macos",
				rows: [{ file: "tests/clients/clean.test.ts", issue: 1 }],
			}),
		);
		const io = { log: () => {}, error: () => {} };
		expect(main(["--report", reportFile], io)).toBe(2);
		expect(
			main(
				[
					"--report",
					reportFile,
					"--log",
					logFile,
					"--exit-code-file",
					exitFile,
					"--baseline",
					baselineFile,
				],
				io,
			),
		).toBe(2);
	});

	it("exits 0 for a known red, 1 for a new red, and writes the report", () => {
		const dir = makeTemp();
		const baselineFile = join(dir, "baseline.json");
		writeFileSync(baselineFile, JSON.stringify(baseline([])));
		const reportFile = join(dir, "report.json");
		const logFile = join(dir, "run.log");
		const exitFile = join(dir, "exit.txt");
		const summaryFile = join(dir, "summary.md");
		const newRed = reportFor([
			fileResult("tests/clients/new-red.test.ts", [
				fail("tests/clients/new-red.test.ts", "fresh red"),
			]),
		]);
		writeFileSync(reportFile, JSON.stringify(newRed));
		writeFileSync(logFile, logOf(newRed));
		writeFileSync(exitFile, "1\n");
		const io = { log: () => {}, error: () => {} };
		const code = main(
			[
				"--report",
				reportFile,
				"--log",
				logFile,
				"--exit-code-file",
				exitFile,
				"--baseline",
				baselineFile,
				"--summary",
				summaryFile,
			],
			io,
		);
		expect(code).toBe(1);
		expect(readFileSync(summaryFile, "utf8")).toMatch(/new red/i);

		const knownRed = reportFor([
			fileResult("tests/clients/known.test.ts", [
				fail("tests/clients/known.test.ts"),
			]),
		]);
		writeFileSync(
			baselineFile,
			JSON.stringify(baseline([{ file: "tests/clients/known.test.ts" }])),
		);
		writeFileSync(reportFile, JSON.stringify(knownRed));
		writeFileSync(logFile, logOf(knownRed));
		expect(
			main(
				[
					"--report",
					reportFile,
					"--log",
					logFile,
					"--exit-code-file",
					exitFile,
					"--baseline",
					baselineFile,
					"--summary",
					summaryFile,
				],
				io,
			),
		).toBe(0);
		const summary = readFileSync(summaryFile, "utf8");
		expect(summary).toMatch(/known-red baseline/i);
	});
});
