/**
 * #6614: the test time a pull request adds. Nothing showed it, so the suite grew
 * to about 4,970 s per run and was cut by hand (#6553, #6604). No existing file
 * drives this script; the rollup's slowest-files list is checked here too.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { main, parseNameStatus } from "../../scripts/test-growth.mjs";
import {
	rollupTestHistory,
	runCli,
} from "../../scripts/test-history-rollup.mjs";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
afterAll(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

type Run = Record<string, Array<[string, number, string?]> | number>;

const z = (...fields: string[]) => fields.map((f) => `${f}\0`).join("");

/** One shard artifact per entry; a number writes that shard as raw bytes. */
function artifact(dir: string, shard: number, files: Run | string) {
	const root = path.join(dir, `unit-test-results-linux-shard-${shard}`);
	fs.mkdirSync(root, { recursive: true });
	const testResults =
		typeof files === "string"
			? undefined
			: Object.entries(files).map(([name, tests]) => {
					const list = tests as Array<[string, number, string?]>;
					return {
						name: `/runner/work/pi-lens/pi-lens/${name}`,
						status: "passed",
						startTime: 0,
						endTime: list.reduce((sum, [, ms]) => sum + ms, 0),
						assertionResults: list.map(([fullName, duration, status]) => ({
							fullName,
							duration,
							status: status ?? "passed",
						})),
					};
				});
	fs.writeFileSync(
		path.join(root, "vitest-results.json"),
		typeof files === "string" ? files : JSON.stringify({ testResults }),
	);
	fs.writeFileSync(
		path.join(root, "test-history-metadata.json"),
		JSON.stringify({ headSha: "a".repeat(40), runId: "1" }),
	);
}

const dayLine = (day: string, seconds: Record<string, number>) =>
	JSON.stringify({
		day,
		lane: "linux",
		heads: [],
		parts: [],
		tests: Object.fromEntries(
			Object.entries(seconds).map(([file, s]) => [
				file,
				{
					runs: 2,
					passes: 2,
					fails: 0,
					skips: 0,
					durationMs: s * 2000,
				},
			]),
		),
	});

const DAYS = ["2026-12-21", "2026-12-22", "2026-12-23"];

function report({
	changes,
	shards,
	journal = DAYS.map((day) => dayLine(day, { "tests/a.test.ts": 2 })),
	count,
}: {
	changes: string;
	shards: Array<Run | string>;
	journal?: string[] | null;
	count?: number;
}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-growth-"));
	roots.push(root);
	const artifacts = path.join(root, "shards");
	shards.forEach((files, i) => artifact(artifacts, i + 1, files));
	fs.writeFileSync(path.join(root, "changes"), changes);
	if (journal)
		fs.writeFileSync(path.join(root, "journal"), `${journal.join("\n")}\n`);
	const summary = path.join(root, "summary.md");
	let stdout = "";
	const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		stdout += chunk;
		return true;
	});
	try {
		main(
			[
				"--changes",
				path.join(root, "changes"),
				"--artifacts",
				artifacts,
				"--shards",
				String(count ?? shards.length),
				"--journal",
				path.join(root, "journal"),
			],
			{ GITHUB_STEP_SUMMARY: summary },
		);
	} finally {
		spy.mockRestore();
	}
	return { stdout, summary: fs.readFileSync(summary, "utf8") };
}

describe("test-growth: which paths count", () => {
	// Recurrence: a fixture or a helper counted as a test, or a rename counted as
	// a whole new file.
	it("reads status letters, renames, copies and moves across the test set", () => {
		const changes = parseNameStatus(
			z("A", "tests/new.test.ts") +
				z("M", "tests/a.test.ts") +
				z("D", "tests/b.test.ts") +
				z("R087", "tests/old.test.ts", "tests/moved.test.ts") +
				z("R100", "tests/helper.ts", "tests/from-helper.test.ts") +
				z("R100", "tests/gone.test.ts", "tests/gone.ts") +
				z("C075", "tests/a.test.ts", "tests/copy.test.ts") +
				z("M", "tests/fixtures/x/y.test.ts") +
				z("M", "tests/support/kit.ts"),
		);
		expect(changes).toEqual([
			{ kind: "added", path: "tests/new.test.ts" },
			{ kind: "changed", path: "tests/a.test.ts" },
			{ kind: "deleted", path: "tests/b.test.ts" },
			{
				kind: "renamed",
				path: "tests/moved.test.ts",
				from: "tests/old.test.ts",
			},
			{ kind: "added", path: "tests/from-helper.test.ts" },
			{ kind: "deleted", path: "tests/gone.test.ts" },
			{ kind: "added", path: "tests/copy.test.ts" },
		]);
	});
});

describe("test-growth: the added seconds", () => {
	it("adds new files whole, subtracts deletions, keeps a rename's baseline", () => {
		const { summary, stdout } = report({
			changes:
				z("A", "tests/new.test.ts") +
				z("M", "tests/a.test.ts") +
				z("D", "tests/b.test.ts") +
				z("R090", "tests/c.test.ts", "tests/d.test.ts"),
			shards: [
				{ "tests/new.test.ts": [["n", 4000]] },
				{
					"tests/a.test.ts": [["a", 3000]],
					"tests/d.test.ts": [["d", 2000]],
				},
			],
			journal: DAYS.map((day) =>
				dayLine(day, {
					"tests/a.test.ts": 2,
					"tests/b.test.ts": 1.5,
					"tests/c.test.ts": 1,
					// The added file's own earlier runs are not its baseline.
					"tests/new.test.ts": 9,
				}),
			),
		});
		// 4 + (3 - 2) - 1.5 + (2 - 1)
		expect(summary).toContain("Added: +4.5 s over 4 of 4 changed test files.");
		expect(summary).toContain("| added | 4.0 s | new | +4.0 s |");
		expect(summary).toContain(
			"| `tests/c.test.ts -> tests/d.test.ts` | renamed | 2.0 s | 1.0 s | +1.0 s |",
		);
		expect(summary).not.toContain("MARK");
		expect(stdout).not.toContain("::warning");
	});

	// Recurrence: a baseline that lags a change on master; the newest 3 days are
	// the baseline, their median.
	it("takes the baseline as the median of the newest three days", () => {
		const { summary } = report({
			changes: z("M", "tests/a.test.ts"),
			shards: [{ "tests/a.test.ts": [["a", 10_000]] }],
			journal: [
				["2026-12-23", 4],
				["2026-12-19", 100],
				["2026-12-22", 3],
				["2026-12-21", 9],
			]
				.map(([day, s]) =>
					dayLine(String(day), { "tests/a.test.ts": Number(s) }),
				)
				// Only the Linux lane is the shards' baseline.
				.concat('{"day":"2026-12-24","lane":"win32","tests":{}}'),
		});
		expect(summary).toContain("| 10.0 s | 4.0 s | +6.0 s |");
	});
});

describe("test-growth: the marks", () => {
	const added = (...ms: number[]) =>
		report({
			changes: z("A", "tests/n.test.ts"),
			shards: [
				{ "tests/n.test.ts": ms.map((v, i) => [`case ${i}`, v] as const) },
			] as unknown as Run[],
		});

	it.each([
		[[5000, 5000, 5000, 5000], false, false],
		[[5000, 5000, 5000, 5000, 100], true, false],
		[[5001], false, true],
	])("marks only above 20 s and above 5 s (%j)", (ms, total, test) => {
		const { summary, stdout } = added(...ms);
		expect(summary.includes("MARK: more than 20 s")).toBe(total);
		expect(summary.includes("MARK: more than 5 s")).toBe(test);
		expect(stdout.includes("::warning title=Test growth::")).toBe(
			total || test,
		);
		expect(summary.includes("State the reason")).toBe(total || test);
	});

	// Recurrence: calling a slow test "new" when only its file is known changed.
	it("says a slow test in an existing file may predate the pull request", () => {
		const changed = report({
			changes: z("M", "tests/a.test.ts"),
			shards: [
				{
					"tests/a.test.ts": [
						["quick", 1],
						["slow one", 7000],
					],
				},
			],
		});
		expect(changed.summary).toContain(
			"Slowest test in the changed files: 7.0 s, `slow one` (`tests/a.test.ts`). MARK: more than 5 s. The history has no per-test times, so this test may predate this pull request.",
		);
		const fresh = added(7000);
		expect(fresh.summary).toContain("Slowest test in the new files: 7.0 s");
		expect(fresh.summary).not.toContain("predate");
	});

	// PR test titles and file names are untrusted (fork pull requests).
	it("keeps a title to one line in the report and the annotation", () => {
		const { stdout, summary } = report({
			changes: z("A", "tests/n.test.ts"),
			shards: [{ "tests/n.test.ts": [["x`|\n::error::boom 100%", 6000]] }],
		});
		expect(stdout).not.toMatch(/^::error/m);
		expect(summary).toContain("`x ::error::boom 100%`");
	});
});

describe("test-growth: not measured, never 0 s", () => {
	const changes = z("M", "tests/a.test.ts");
	const good = { "tests/a.test.ts": [["a", 3000]] } as Run;
	const nothing = (text: string) => {
		expect(text).not.toMatch(/Added: [+-]/);
		expect(text).not.toContain("0.0 s");
	};

	it.each([
		[
			"a missing shard",
			{ shards: [good], count: 2 },
			"shard 2/2 unreadable (ENOENT)",
		],
		["an unreadable report", { shards: [good, "{"] }, "shard 2/2 unreadable"],
		[
			"an empty report",
			{ shards: [good, '{"testResults":[]}'] },
			"unreadable (no test results)",
		],
		["no journal", { shards: [good], journal: null }, "no baseline (ENOENT)"],
		["an empty journal", { shards: [good], journal: [] }, "no baseline ("],
		[
			"a file the history lacks",
			{
				shards: [good],
				journal: DAYS.map((d) => dayLine(d, { "tests/z.test.ts": 1 })),
			},
			"not in the test history",
		],
		[
			"a file that only skipped",
			{ shards: [{ "tests/a.test.ts": [["a", 1, "pending"]] } as Run] },
			"ran no test on the Linux shards",
		],
	])("says why for %s", (_name, input, reason) => {
		const { summary, stdout } = report({ changes, ...input });
		expect(summary).toContain("Added: not measured (");
		expect(summary).toContain(reason);
		expect(stdout).toContain("::notice title=Test growth::not measured:");
		nothing(summary);
	});

	it("gives no slowest test when a shard is missing", () => {
		const { summary } = report({ changes, shards: [good], count: 2 });
		expect(summary).toContain("Slowest test: not measured.");
	});

	it("adds up the measured files and counts the rest", () => {
		const { summary } = report({
			changes: changes + z("M", "tests/q.test.ts"),
			shards: [{ ...good, "tests/q.test.ts": [["q", 8000]] } as Run],
		});
		expect(summary).toContain(
			"Added: +1.0 s over 1 of 2 changed test files (1 not measured).",
		);
	});

	it("says so when no test file changed", () => {
		const { summary } = report({
			changes: z("M", "tests/support/kit.ts"),
			shards: [good],
		});
		expect(summary).toContain("No test file changed.");
		expect(summary).not.toContain("Added:");
	});

	// A crash must red the advisory job, not pass with an empty report.
	it("throws on arguments it cannot use", () => {
		expect(() => main([], {})).toThrow("usage:");
		expect(() => main(["--shard", "1"], {})).toThrow("bad argument");
		const flags = ["--changes", "c", "--artifacts", "a", "--journal", "j"];
		expect(() => main([...flags, "--shards", "0"], {})).toThrow("usage:");
	});
});

describe("test-growth: noise against the 20 s line", () => {
	const journal = [20, 25, 31].map((s, i) =>
		dayLine(DAYS[i], { "tests/a.test.ts": s }),
	);
	const run = (ms: number) =>
		report({
			changes: z("M", "tests/a.test.ts"),
			shards: [{ "tests/a.test.ts": [["a", ms]] }],
			journal,
		}).summary;

	it("states how far the history moved and when the line is inside it", () => {
		// median 25; the furthest day is 31
		expect(run(48_000)).toContain(
			"Noise: the daily total of 1 of the existing files moved up to 6.0 s from its median over 3 days",
		);
		expect(run(48_000)).toContain("does not decide it");
		// A slow import or outer hook reads as 0 s, so the report must say so.
		expect(run(48_000)).toContain(
			"Counted: from a file's first test to its last.",
		);
		expect(run(60_000)).not.toContain("does not decide it");
	});

	it("says noise is not measured for a file one day lacks", () => {
		const { summary } = report({
			changes: z("M", "tests/a.test.ts"),
			shards: [{ "tests/a.test.ts": [["a", 1000]] }],
			journal: [dayLine("2026-12-19", { "tests/z.test.ts": 1 }), ...journal],
		});
		expect(summary).toContain("Noise: not measured");
	});
});

describe("test-growth: the workflow and the history job", () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const ci = yaml.load(
		fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"),
	) as any;

	// Recurrence: a re-sharding leaves the literal behind, and every report then
	// reads "not measured" or misses a shard.
	it("expects as many shards as the matrix starts, and is not gated", () => {
		const step = ci.jobs["test-growth"].steps.find(
			(s: any) => s.name === "Report the added test time",
		);
		expect(step.run).toContain(
			`--shards ${ci.jobs.test.strategy.matrix.shard.length}`,
		);
		expect(ci.jobs["ci-gate"].needs).not.toContain("test-growth");
		expect(ci.jobs["test-growth"].name).toMatch(/\(advisory\)$/);
	});

	// #6614: the monthly look, from the newest days only.
	it("lists the slowest files of the newest seven days, slowest first", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-growth-"));
		roots.push(dir);
		const history = path.join(dir, "daily.ndjson");
		const many = Object.fromEntries(
			Array.from({ length: 25 }, (_, i) => [`tests/f${i}.test.ts`, i + 1]),
		);
		fs.writeFileSync(
			history,
			`${[
				dayLine("2026-12-10", { "tests/old-slow.test.ts": 999 }),
				// The oldest of the seven days counts too.
				dayLine("2026-12-11", { ...many, "tests/week-slow.test.ts": 500 }),
				...[12, 13, 14, 15, 16, 17].map((d) => dayLine(`2026-12-${d}`, many)),
			].join("\n")}\n`,
		);
		const artifacts = path.join(dir, "none");
		fs.mkdirSync(artifacts);
		const { slowestFiles } = rollupTestHistory({
			artifactPaths: [artifacts],
			historyPath: history,
			summaryPath: path.join(dir, "summary.json"),
			now: Date.parse("2026-12-18T00:00:00Z"),
		});
		expect(slowestFiles).toHaveLength(20);
		expect(slowestFiles.slice(0, 2).map((row) => row.file)).toEqual([
			"tests/week-slow.test.ts",
			"tests/f24.test.ts",
		]);

		// The list is read in the history job's step summary.
		const step = path.join(dir, "step.md");
		vi.stubEnv("GITHUB_STEP_SUMMARY", step);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const code = runCli([
			"--history",
			history,
			"--summary",
			path.join(dir, "summary.json"),
			"--artifact-dir",
			artifacts,
			// Pinned: the 90-day prune would drop these days from 2027-03-11 on.
			"--now",
			"2026-12-18T00:00:00Z",
		]);
		expect(code).toBe(0);
		expect(fs.readFileSync(step, "utf8")).toContain(
			"### 20 slowest test files\n\nMean seconds per run over the newest 7 day lines.\n\n- 500.0 s `tests/week-slow.test.ts`\n- 25.0 s `tests/f24.test.ts`\n",
		);
	});
});
