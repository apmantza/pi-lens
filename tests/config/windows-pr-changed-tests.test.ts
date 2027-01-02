// #6122: the per-PR Windows lane runs the tests a pull request adds or changes.
// Closed facts decide exclusions: Vitest lane lists, the real-harness folder and
// the .integration.test.ts suffix; source text never does.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	classifyChangedTestFile,
	formatPrSelectionSummary,
	main,
	parseGitNameStatus,
	planChangedTestSelection,
	WINDOWS_PR_EXTRA_FILE_CAP,
} from "../../scripts/lib/win32-gate-population.mjs";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";

useTrackedTempDirs("pi-lens-win-pr-");

const TEST_SOURCE =
	'import { expect, it } from "vitest";\nit("x", () => { expect(1).toBe(1); });\n';

function plant(files: Record<string, string>): string {
	const dir = setupTestEnvironment("pi-lens-win-pr-").tmpDir;
	for (const [rel, source] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true });
		writeFileSync(join(dir, rel), source);
	}
	return dir;
}

const status = (...entries: string[]): string => `${entries.join("\0")}\0`;

function select(
	files: Record<string, string>,
	changes: string,
	extra: { baseFiles?: string[]; cap?: number } = {},
) {
	return planChangedTestSelection({
		root: plant(files),
		changes: parseGitNameStatus(changes),
		...extra,
	});
}

describe("the Windows per-PR test selection (#6122)", () => {
	it("parses added, changed, renamed and deleted paths from git name-status -z", () => {
		expect(
			parseGitNameStatus(
				status(
					"A",
					"tests/added.test.ts",
					"M",
					"tests/changed.test.ts",
					"D",
					"tests/deleted.test.ts",
					"R100",
					"tests/old-name.test.ts",
					"tests/new-name.test.ts",
					"M",
					"clients/a.ts",
					"A",
					"tests/fixtures/fixture.test.ts",
				),
			),
		).toEqual([
			{ status: "A", file: "tests/added.test.ts" },
			{ status: "M", file: "tests/changed.test.ts" },
			{ status: "D", file: "tests/deleted.test.ts" },
			{
				status: "R100",
				oldFile: "tests/old-name.test.ts",
				file: "tests/new-name.test.ts",
			},
			{ status: "M", file: "clients/a.ts" },
			{ status: "A", file: "tests/fixtures/fixture.test.ts" },
		]);
		expect(() => parseGitNameStatus("M\0")).toThrow(/name-status/);
	});

	it("runs an added test and a changed test", () => {
		const { runFiles, metadata } = select(
			{
				"tests/added.test.ts": TEST_SOURCE,
				"tests/changed.test.ts": TEST_SOURCE,
				"tests/base.test.ts": TEST_SOURCE,
			},
			status("A", "tests/added.test.ts", "M", "tests/changed.test.ts"),
			{ baseFiles: ["tests/base.test.ts"] },
		);
		expect(runFiles).toEqual([
			"tests/added.test.ts",
			"tests/base.test.ts",
			"tests/changed.test.ts",
		]);
		expect(metadata.added.map((entry) => entry.file)).toEqual([
			"tests/added.test.ts",
		]);
		expect(metadata.changed.map((entry) => entry.file)).toEqual([
			"tests/changed.test.ts",
		]);
		expect(metadata.excluded).toEqual([]);
	});

	it("ignores non-test files and test files under tests/fixtures", () => {
		const { runFiles, metadata } = select(
			{ "tests/fixtures/fixture.test.ts": TEST_SOURCE },
			status("M", "clients/a.ts", "A", "tests/fixtures/fixture.test.ts"),
		);
		expect(runFiles).toEqual([]);
		expect(metadata.added).toEqual([]);
		expect(metadata.changed).toEqual([]);
	});

	it("runs a renamed test under its new name and drops its old name and a deleted test", () => {
		const { runFiles, metadata } = select(
			{
				"tests/new-name.test.ts": TEST_SOURCE,
				"tests/deleted.test.ts": TEST_SOURCE,
			},
			status(
				"R100",
				"tests/old-name.test.ts",
				"tests/new-name.test.ts",
				"D",
				"tests/deleted.test.ts",
			),
		);
		expect(runFiles).toEqual(["tests/new-name.test.ts"]);
		expect(metadata.changed.map((entry) => entry.file)).toEqual([
			"tests/new-name.test.ts",
		]);
		expect(metadata.deleted).toEqual(["tests/deleted.test.ts"]);
	});

	it("runs a file it cannot classify", () => {
		const dir = plant({ "tests/unclassified.test.ts": TEST_SOURCE });
		expect(
			classifyChangedTestFile(dir, "tests/unclassified.test.ts"),
		).toBeUndefined();
		const { runFiles, metadata } = select(
			{ "tests/unclassified.test.ts": TEST_SOURCE },
			status("A", "tests/unclassified.test.ts"),
		);
		expect(runFiles).toEqual(["tests/unclassified.test.ts"]);
		expect(metadata.excluded).toEqual([]);
	});

	it("runs source-text POSIX/macOS lookalikes and skip-census files", () => {
		const files = [
			"tests/scripts/macos.test.ts",
			"tests/scripts/posix-gate.test.ts",
			"tests/scripts/posix-census.test.ts",
			"tests/scripts/windows-lane.test.ts",
		];
		const { runFiles, metadata } = select(
			{
				"tests/scripts/macos.test.ts":
					"// lane: macOS only (`Install test`)\n" + TEST_SOURCE,
				"tests/scripts/posix-gate.test.ts":
					'import { describe, it } from "vitest";\ndescribe.skipIf(process.platform === "win32")("x", () => { it("y", () => {}); });\n',
				"tests/scripts/posix-census.test.ts": TEST_SOURCE,
				"scripts/skip-census.json": JSON.stringify({
					rows: [
						{
							file: "tests/scripts/posix-census.test.ts",
							lane: "win32",
							reason: "POSIX-only: shell stub (#6122)",
						},
					],
				}),
				"tests/scripts/windows-lane.test.ts":
					"// lane: windows-vitest\n" +
					'import { describe, it } from "vitest";\ndescribe.skipIf(process.platform === "win32")("x", () => { it("y", () => {}); });\n',
			},
			status(...files.flatMap((file) => ["A", file])),
		);
		expect(runFiles).toEqual([...files].sort());
		expect(metadata.excluded).toEqual([]);
	});

	it("excludes only closed lane facts: lane lists, real-harness folder, integration suffix", () => {
		const files = [
			"tests/clients/lsp/get-all-diagnostics-prune.test.ts",
			"tests/index-integration.test.ts",
			"tests/clients/live.integration.test.ts",
			"tests/real-harness/harness.test.ts",
		];
		const { runFiles, metadata } = select(
			Object.fromEntries(files.map((file) => [file, TEST_SOURCE])),
			status(...files.flatMap((file) => ["A", file])),
		);
		expect(runFiles).toEqual([]);
		const reasons = new Map(
			metadata.excluded.map((entry) => [entry.file, entry.reason]),
		);
		for (const file of [
			"tests/clients/lsp/get-all-diagnostics-prune.test.ts",
			"tests/index-integration.test.ts",
			"tests/clients/live.integration.test.ts",
		])
			expect(reasons.get(file), file).toMatch(/real servers/i);
		expect(reasons.get("tests/real-harness/harness.test.ts")).toMatch(
			/real harness/i,
		);
		const file = "tests/clients/lsp/get-all-diagnostics-prune.test.ts";
		const kept = select({ [file]: TEST_SOURCE }, status("M", file), {
			baseFiles: [file],
		});
		expect(kept.runFiles).toEqual([file]);
		expect(kept.metadata.excluded).toEqual([]);
	});

	// Recurrence (#6911): a changed file with a known-red row took 11 of the
	// job's 13 minutes, and no failure in it could have failed the run.
	it("leaves a file the Windows baseline names to the weekly run", () => {
		const { rows } = JSON.parse(
			readFileSync("tests/support/windows-nightly-known-red.json", "utf8"),
		) as { rows: Array<{ file: string; test?: string }> };
		const whole = new Set(rows.filter((r) => !r.test).map((r) => r.file));
		const known = [...whole][0] ?? "";
		// Only one of its cases is known red, so the others still judge.
		const partly = rows.find((r) => r.test && !whole.has(r.file))?.file ?? "";
		const fresh = "tests/clients/not-known-red.test.ts";
		const { runFiles, metadata } = select(
			{ [known]: TEST_SOURCE, [partly]: TEST_SOURCE, [fresh]: TEST_SOURCE },
			status("M", known, "M", partly, "M", fresh),
		);
		expect(new Set(runFiles)).toEqual(new Set([partly, fresh]));
		expect(metadata.excluded).toEqual([
			expect.objectContaining({
				file: known,
				reason: "known red on Windows; the weekly Windows run judges it",
			}),
		]);
		expect(formatPrSelectionSummary(metadata).join("\n")).toContain(
			`${known}: known red on Windows`,
		);
	});

	it("fails when a lane list is empty or unreadable", () => {
		expect(() =>
			planChangedTestSelection({
				root: plant({ "tests/ok.test.ts": TEST_SOURCE }),
				changes: [],
				baseFiles: [],
				laneMetadata: {
					lspSpawnHeavy: new Set(),
					integration: new Set(),
					realHarness: new Set(),
				},
			}),
		).toThrow(/lane list/i);
	});

	it("runs new files first and changed files next, names the rest not run over the cap", () => {
		const files = ["new-a", "new-b", "new-c", "old-a", "old-b", "old-c"].map(
			(name) => `tests/${name}.test.ts`,
		);
		const { runFiles, metadata } = select(
			Object.fromEntries(files.map((file) => [file, TEST_SOURCE])),
			status(
				"A",
				"tests/new-c.test.ts",
				"A",
				"tests/new-a.test.ts",
				"A",
				"tests/new-b.test.ts",
				"M",
				"tests/old-c.test.ts",
				"M",
				"tests/old-a.test.ts",
				"M",
				"tests/old-b.test.ts",
			),
			{ cap: 3 },
		);
		expect(runFiles).toEqual([
			"tests/new-a.test.ts",
			"tests/new-b.test.ts",
			"tests/new-c.test.ts",
		]);
		expect(metadata.notRun.map((entry) => entry.file)).toEqual([
			"tests/old-a.test.ts",
			"tests/old-b.test.ts",
			"tests/old-c.test.ts",
		]);
		const summary = formatPrSelectionSummary(metadata).join("\n");
		expect(summary).toMatch(/not run.*cap 3/i);
	});

	it("uses the measured default cap and names excluded files in the summary", () => {
		const measured = JSON.parse(
			readFileSync(
				join(
					import.meta.dirname,
					"../fixtures/windows-pr-cap-measurements.json",
				),
				"utf8",
			),
		) as {
			cap: number;
			rows: { jobId: number; durationSeconds: number }[];
			timeoutMinutes: number;
			subsetRunJobId: number;
			subsetFileCount: number;
			subsetRunSeconds: number;
		};
		expect(measured.rows).toHaveLength(10);
		expect(
			measured.rows.some((row) => row.jobId === measured.subsetRunJobId),
		).toBe(true);
		expect(WINDOWS_PR_EXTRA_FILE_CAP).toBe(measured.cap);
		const headroom =
			measured.timeoutMinutes * 60 -
			Math.max(...measured.rows.map((row) => row.durationSeconds));
		const expectedExtra =
			measured.cap * (measured.subsetRunSeconds / measured.subsetFileCount);
		expect(expectedExtra).toBeLessThanOrEqual(headroom - 120);
		const { metadata } = select(
			{
				"tests/real-harness/harness.test.ts": TEST_SOURCE,
				"tests/ok.test.ts": TEST_SOURCE,
			},
			status(
				"A",
				"tests/ok.test.ts",
				"A",
				"tests/real-harness/harness.test.ts",
			),
		);
		const summary = formatPrSelectionSummary(metadata).join("\n");
		expect(summary).toContain("tests/ok.test.ts");
		expect(summary).toContain("tests/real-harness/harness.test.ts");
		expect(summary).toMatch(/real harness/i);
	});

	it("fails the enumeration when the diff cannot be computed and writes no list or metadata", () => {
		const dir = plant({ "tests/a.test.ts": TEST_SOURCE });
		const metadata = join(dir, "selection.json");
		const lines: string[] = [];
		const errors: string[] = [];
		const code = main(
			[
				"--files",
				"--event",
				"pull_request",
				"--base",
				"deadbeef",
				"--metadata",
				metadata,
			],
			dir,
			{
				log: (line: string) => lines.push(line),
				error: (line) => errors.push(line),
			},
			{
				git: () => {
					throw new Error("fatal: Not a valid object name deadbeef");
				},
			},
		);
		expect(code).not.toBe(0);
		expect(lines).toEqual([]);
		expect(errors.join("\n")).toMatch(/diff|merge-base/i);
		expect(existsSync(metadata)).toBe(false);
	});

	it("fails closed when the pull request base is missing", () => {
		const dir = plant({ "tests/a.test.ts": TEST_SOURCE });
		const errors: string[] = [];
		const code = main(
			["--files", "--event", "pull_request", "--metadata", join(dir, "s.json")],
			dir,
			{ log: () => {}, error: (line: string) => errors.push(line) },
		);
		expect(code).not.toBe(0);
		expect(errors.join("\n")).toMatch(/requires --base/);
	});

	it("writes selection metadata with the plain subset and runs a pull request's added test", () => {
		const dir = plant({
			"tests/config/win32-probe.test.ts":
				'import { it } from "vitest";\n// process.platform\nit("x", () => {});\n',
			"tests/added.test.ts": TEST_SOURCE,
		});
		const metadata = join(dir, "selection.json");
		const lines: string[] = [];
		const calls: string[][] = [];
		const code = main(
			[
				"--files",
				"--event",
				"pull_request",
				"--base",
				"abc123",
				"--metadata",
				metadata,
			],
			dir,
			{ log: (line: string) => lines.push(line), error: () => {} },
			{
				git: (args: string[]) => {
					calls.push(args);
					return args[0] === "merge-base"
						? "mergebase\n"
						: status("A", "tests/added.test.ts");
				},
			},
		);
		expect(code).toBe(0);
		expect(calls[0]).toEqual(["merge-base", "abc123", "HEAD"]);
		expect(lines.join("\n")).toContain("tests/added.test.ts");
		const saved = JSON.parse(readFileSync(metadata, "utf8"));
		expect(saved.mergeBase).toBe("mergebase");
		expect(saved.subset).toContain("tests/config/win32-probe.test.ts");
		expect(saved.selected.map((entry: { file: string }) => entry.file)).toEqual(
			["tests/added.test.ts"],
		);
	});

	it("diffs the pull request head against the merge base, not the checkout merge commit", () => {
		const dir = plant({ "tests/added.test.ts": TEST_SOURCE });
		const metadata = join(dir, "selection.json");
		const calls: string[][] = [];
		const code = main(
			[
				"--files",
				"--event",
				"pull_request",
				"--base",
				"base123",
				"--head",
				"head456",
				"--metadata",
				metadata,
			],
			dir,
			{ log: () => {}, error: () => {} },
			{
				git: (args: string[]) => {
					calls.push(args);
					return args[0] === "merge-base"
						? "mergebase\n"
						: status("A", "tests/added.test.ts");
				},
			},
		);
		expect(code).toBe(0);
		expect(calls[0]).toEqual(["merge-base", "base123", "head456"]);
		expect(calls[1]).toEqual([
			"diff",
			"--name-status",
			"-M",
			"-z",
			"mergebase",
			"head456",
		]);
	});

	it("prints changed, excluded, not-run and zero-test extra lines in summary mode", () => {
		const dir = plant({
			"tests/real-harness/harness.test.ts": TEST_SOURCE,
			"tests/selected-skipped.test.ts": TEST_SOURCE,
			"tests/selected-passed.test.ts": TEST_SOURCE,
			"tests/old.test.ts": TEST_SOURCE,
			"tests/config/win32-probe.test.ts":
				'import { it } from "vitest";\n// process.platform\nit("x", () => {});\n',
		});
		const { metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status(
					"A",
					"tests/selected-skipped.test.ts",
					"A",
					"tests/selected-passed.test.ts",
					"A",
					"tests/real-harness/harness.test.ts",
					"M",
					"tests/old.test.ts",
				),
			),
			baseFiles: [],
			cap: 2,
		});
		const metadataPath = join(dir, "selection.json");
		writeFileSync(
			metadataPath,
			JSON.stringify({ event: "pull_request", ...metadata }),
		);
		const listPath = join(dir, "executed.txt");
		writeFileSync(
			listPath,
			"tests/config/win32-probe.test.ts\ntests/selected-skipped.test.ts\ntests/selected-passed.test.ts\n",
		);
		const resultsPath = join(dir, "results.json");
		writeFileSync(
			resultsPath,
			JSON.stringify({
				testResults: [
					{
						name: "D:\\a\\pi-lens\\pi-lens\\tests\\selected-skipped.test.ts",
						assertionResults: [
							{ ancestorTitles: [], title: "skipped", status: "skipped" },
						],
					},
					{
						name: "D:\\a\\pi-lens\\pi-lens\\tests\\selected-passed.test.ts",
						assertionResults: [
							{ ancestorTitles: [], title: "passes", status: "passed" },
							{ ancestorTitles: [], title: "partial skip", status: "skipped" },
						],
					},
				],
			}),
		);
		const lines: string[] = [];
		const code = main(
			[
				"--summary",
				"--executed-file-list",
				listPath,
				"--metadata",
				metadataPath,
				"--results",
				resultsPath,
			],
			dir,
			{ log: (line: string) => lines.push(line), error: () => {} },
		);
		expect(code).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain(
			"tests/real-harness/harness.test.ts: needs the real harness lane",
		);
		expect(text).toContain("tests/old.test.ts: over the cap of 2");
		expect(
			lines.some(
				(line) =>
					line.includes("ran 0 tests") && line.includes("selected-skipped"),
			),
		).toBe(true);
		expect(
			lines.some(
				(line) =>
					line.includes("ran 0 tests") && line.includes("selected-passed"),
			),
		).toBe(false);
		const skipLine = lines.find(
			(line) =>
				line.includes("skipped extra") &&
				line.includes("selected-passed.test.ts") &&
				line.includes("partial skip"),
		);
		expect(skipLine).toBeDefined();
	});

	it("leaves push-style runs on the plain subset without touching git", () => {
		const dir = plant({
			"tests/config/win32-probe.test.ts":
				'import { it } from "vitest";\n// process.platform\nit("x", () => {});\n',
		});
		let gitCalls = 0;
		const lines: string[] = [];
		const code = main(
			["--files", "--event", "push"],
			dir,
			{ log: (line: string) => lines.push(line), error: () => {} },
			{
				git: () => {
					gitCalls += 1;
					return "";
				},
			},
		);
		expect(code).toBe(0);
		expect(gitCalls).toBe(0);
		expect(lines.join("\n")).toContain("tests/config/win32-probe.test.ts");
	});
});
