// #6122: the per-PR Windows lane runs the tests a pull request adds or changes.
// These cells drive the selection seam over planted trees and diff tokens; the
// workflow pins that call it are in windows-vitest-workflow.test.ts.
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

describe("the Windows per-PR test selection (#6122)", () => {
	it("parses added, changed, renamed and deleted paths from git name-status -z", () => {
		const parsed = parseGitNameStatus(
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
		);
		expect(parsed).toEqual([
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
		const dir = plant({
			"tests/added.test.ts": TEST_SOURCE,
			"tests/changed.test.ts": TEST_SOURCE,
			"tests/base.test.ts": TEST_SOURCE,
		});
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status("A", "tests/added.test.ts", "M", "tests/changed.test.ts"),
			),
			baseFiles: ["tests/base.test.ts"],
		});
		expect(runFiles).toEqual(
			expect.arrayContaining([
				"tests/base.test.ts",
				"tests/added.test.ts",
				"tests/changed.test.ts",
			]),
		);
		expect(metadata.added.map((entry) => entry.file)).toEqual([
			"tests/added.test.ts",
		]);
		expect(metadata.changed.map((entry) => entry.file)).toEqual([
			"tests/changed.test.ts",
		]);
		expect(metadata.excluded).toEqual([]);
	});

	it("ignores non-test files and test files under tests/fixtures", () => {
		const dir = plant({ "tests/fixtures/fixture.test.ts": TEST_SOURCE });
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status("M", "clients/a.ts", "A", "tests/fixtures/fixture.test.ts"),
			),
			baseFiles: [],
		});
		expect(runFiles).toEqual([]);
		expect(metadata.added).toEqual([]);
		expect(metadata.changed).toEqual([]);
	});

	it("runs a renamed test under its new name and drops its old name and a deleted test", () => {
		const dir = plant({
			"tests/new-name.test.ts": TEST_SOURCE,
			"tests/deleted.test.ts": TEST_SOURCE,
		});
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status(
					"R100",
					"tests/old-name.test.ts",
					"tests/new-name.test.ts",
					"D",
					"tests/deleted.test.ts",
				),
			),
			baseFiles: [],
		});
		expect(runFiles).toEqual(["tests/new-name.test.ts"]);
		expect(runFiles).not.toContain("tests/old-name.test.ts");
		expect(runFiles).not.toContain("tests/deleted.test.ts");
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
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(status("A", "tests/unclassified.test.ts")),
			baseFiles: [],
		});
		expect(runFiles).toEqual(["tests/unclassified.test.ts"]);
		expect(metadata.excluded).toEqual([]);
	});

	it("excludes each unavailable lane by the repository's own metadata and names the reason", () => {
		const dir = plant({
			"vitest.config.ts": [
				"const lspSpawnHeavyInclude = [",
				'\t"tests/clients/lsp/heavy.test.ts",',
				"];",
				"const integrationInclude = [",
				'\t"tests/clients/real-integration.test.ts",',
				"];",
				"export const realHarnessInclude = [",
				'\t"tests/real-harness/harness.test.ts",',
				"];",
				"",
			].join("\n"),
			"tests/clients/lsp/heavy.test.ts": TEST_SOURCE,
			"tests/clients/real-integration.test.ts": TEST_SOURCE,
			"tests/clients/live.integration.test.ts": TEST_SOURCE,
			"tests/real-harness/harness.test.ts": TEST_SOURCE,
			"tests/scripts/macos.test.ts":
				"// lane: macOS only (`Install test`)\n" + TEST_SOURCE,
			"tests/scripts/posix.test.ts":
				"// lane: ubuntu Unit tests (POSIX sh git shim)\n" + TEST_SOURCE,
			"tests/scripts/posix-gate.test.ts":
				'import { describe, it } from "vitest";\ndescribe.skipIf(process.platform === "win32")("x", () => { it("y", () => {}); });\n',
			"scripts/skip-census.json": JSON.stringify({
				schema: 1,
				rows: [
					{
						file: "tests/scripts/posix-census.test.ts",
						title: "x > y",
						lane: "win32",
						reason: "POSIX-only: shell stub (#6122)",
					},
				],
			}),
			"tests/scripts/posix-census.test.ts": TEST_SOURCE,
			"tests/scripts/mac-gate.test.ts":
				'import { describe, it } from "vitest";\ndescribe.skipIf(process.platform !== "darwin")("x", () => { it("y", () => {}); });\n',
			"tests/clients/lane-real.test.ts":
				"// lane: the real-bytes tool tree supplies ruff (captured-real-output)\n" +
				TEST_SOURCE,
			"tests/scripts/lane-harness.test.ts":
				"// lane: real-harness (Linux), Install test (macOS)\n" + TEST_SOURCE,
			"tests/scripts/windows-lane.test.ts":
				"// lane: windows-vitest\n" +
				'import { describe, it } from "vitest";\ndescribe.skipIf(process.platform === "win32")("x", () => { it("y", () => {}); });\n',
		});
		const files = [
			"tests/clients/lsp/heavy.test.ts",
			"tests/clients/real-integration.test.ts",
			"tests/clients/live.integration.test.ts",
			"tests/real-harness/harness.test.ts",
			"tests/scripts/macos.test.ts",
			"tests/scripts/posix.test.ts",
			"tests/scripts/posix-gate.test.ts",
			"tests/scripts/posix-census.test.ts",
			"tests/scripts/mac-gate.test.ts",
			"tests/clients/lane-real.test.ts",
			"tests/scripts/lane-harness.test.ts",
			"tests/scripts/windows-lane.test.ts",
		];
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: files.map((file) => ({ status: "A", file })),
			baseFiles: [],
		});
		expect(runFiles).toEqual(["tests/scripts/windows-lane.test.ts"]);
		const reasons = new Map(
			metadata.excluded.map((entry) => [entry.file, entry.reason]),
		);
		expect(reasons.get("tests/clients/lsp/heavy.test.ts")).toMatch(
			/real servers/i,
		);
		expect(reasons.get("tests/clients/real-integration.test.ts")).toMatch(
			/real servers/i,
		);
		expect(reasons.get("tests/clients/live.integration.test.ts")).toMatch(
			/real servers/i,
		);
		expect(reasons.get("tests/real-harness/harness.test.ts")).toMatch(
			/real harness/i,
		);
		expect(reasons.get("tests/scripts/macos.test.ts")).toMatch(/macOS/);
		expect(reasons.get("tests/scripts/posix.test.ts")).toMatch(/POSIX-only/);
		expect(reasons.get("tests/scripts/posix-gate.test.ts")).toMatch(
			/POSIX-only/,
		);
		expect(reasons.get("tests/scripts/posix-census.test.ts")).toMatch(
			/POSIX-only/,
		);
		expect(reasons.get("tests/scripts/mac-gate.test.ts")).toMatch(/macOS/);
		expect(reasons.get("tests/clients/lane-real.test.ts")).toMatch(
			/real servers/i,
		);
		expect(reasons.get("tests/scripts/lane-harness.test.ts")).toMatch(
			/real harness/i,
		);
		expect(reasons.has("tests/scripts/windows-lane.test.ts")).toBe(false);
	});

	it("keeps a file already in the Windows subset despite its lane metadata", () => {
		const dir = plant({
			"tests/scripts/posix-subset.test.ts":
				"// lane: ubuntu Unit tests (POSIX sh git shim)\n" + TEST_SOURCE,
		});
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status("M", "tests/scripts/posix-subset.test.ts"),
			),
			baseFiles: ["tests/scripts/posix-subset.test.ts"],
		});
		expect(runFiles).toEqual(["tests/scripts/posix-subset.test.ts"]);
		expect(metadata.excluded).toEqual([]);
	});

	it("runs new files first and changed files next, names the rest not run over the cap", () => {
		const dir = plant({
			"tests/new-a.test.ts": TEST_SOURCE,
			"tests/new-b.test.ts": TEST_SOURCE,
			"tests/new-c.test.ts": TEST_SOURCE,
			"tests/old-a.test.ts": TEST_SOURCE,
			"tests/old-b.test.ts": TEST_SOURCE,
			"tests/old-c.test.ts": TEST_SOURCE,
		});
		const { runFiles, metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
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
			),
			baseFiles: [],
			cap: 3,
		});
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
		expect(metadata.cap).toBe(3);
		// The summary lists every changed test, including the ones left out.
		const summary = formatPrSelectionSummary(metadata).join("\n");
		expect(summary).toContain("tests/new-a.test.ts");
		expect(summary).toContain("tests/old-c.test.ts");
		expect(summary).toMatch(/not run.*cap 3/i);
	});

	it("uses a positive default cap and names excluded and not-run files in the summary", () => {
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
			rows: { durationSeconds: number }[];
			timeoutMinutes: number;
			worstMeasuredFileSeconds: number;
		};
		expect(measured.rows).toHaveLength(10);
		expect(WINDOWS_PR_EXTRA_FILE_CAP).toBe(measured.cap);
		const headroomSeconds =
			measured.timeoutMinutes * 60 -
			Math.max(...measured.rows.map((row) => row.durationSeconds));
		expect(WINDOWS_PR_EXTRA_FILE_CAP).toBeGreaterThan(0);
		expect(WINDOWS_PR_EXTRA_FILE_CAP).toBeLessThanOrEqual(
			Math.floor(headroomSeconds / measured.worstMeasuredFileSeconds),
		);
		const dir = plant({
			"tests/real-harness/harness.test.ts": TEST_SOURCE,
			"tests/ok.test.ts": TEST_SOURCE,
		});
		const { metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status(
					"A",
					"tests/ok.test.ts",
					"A",
					"tests/real-harness/harness.test.ts",
				),
			),
			baseFiles: [],
		});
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
				error: (line: string) => errors.push(line),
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

	it("writes the selection metadata and runs a pull request's added test", () => {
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
					if (args[0] === "merge-base") return "mergebase\n";
					return status("A", "tests/added.test.ts");
				},
			},
		);
		expect(code).toBe(0);
		expect(calls[0]).toEqual(["merge-base", "abc123", "HEAD"]);
		expect(lines.join("\n")).toContain("tests/added.test.ts");
		const saved = JSON.parse(readFileSync(metadata, "utf8"));
		expect(saved.event).toBe("pull_request");
		expect(saved.mergeBase).toBe("mergebase");
		expect(saved.added.map((entry: { file: string }) => entry.file)).toEqual([
			"tests/added.test.ts",
		]);
	});

	it("prints the changed, excluded and not-run lines in summary mode", () => {
		const dir = plant({
			"tests/real-harness/harness.test.ts": TEST_SOURCE,
			"tests/ok.test.ts": TEST_SOURCE,
			"tests/old.test.ts": TEST_SOURCE,
			"tests/config/win32-probe.test.ts":
				'import { it } from "vitest";\n// process.platform\nit("x", () => {});\n',
		});
		const metadataPath = join(dir, "selection.json");
		const { metadata } = planChangedTestSelection({
			root: dir,
			changes: parseGitNameStatus(
				status(
					"A",
					"tests/ok.test.ts",
					"A",
					"tests/real-harness/harness.test.ts",
					"M",
					"tests/old.test.ts",
				),
			),
			baseFiles: [],
			cap: 1,
		});
		writeFileSync(
			metadataPath,
			JSON.stringify({ event: "pull_request", ...metadata }),
		);
		const listPath = join(dir, "executed.txt");
		writeFileSync(
			listPath,
			"tests/config/win32-probe.test.ts\ntests/ok.test.ts\n",
		);
		const lines: string[] = [];
		const code = main(
			[
				"--summary",
				"--executed-file-list",
				listPath,
				"--metadata",
				metadataPath,
			],
			dir,
			{ log: (line: string) => lines.push(line), error: () => {} },
		);
		expect(code).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain("PR changed tests:");
		expect(text).toContain("tests/ok.test.ts");
		expect(text).toContain(
			"tests/real-harness/harness.test.ts: needs the real harness lane",
		);
		expect(text).toContain("tests/old.test.ts: over the cap of 1");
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
