// #5981: the weekly Windows full-suite run leaves out the files the per-PR
// `Unit tests Windows` lane runs, computed at run time by
// scripts/windows-weekly-population.mjs, and nothing else. The planted-tree
// cells pin the walk (what the full run collects and how it fails); the
// real-tree cell pins the one skip rule against the lane's own population call.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	listWeeklyTestFiles,
	main,
	weeklyPopulation,
} from "../../scripts/windows-weekly-population.mjs";
import { getWin32LaneFiles } from "../../scripts/lib/win32-gate-population.mjs";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

// The one host call the population walk makes that a real run cannot schedule:
// `readdirSync` of a directory that vanished between its parent's listing and
// its own. `vanish.dir` names that directory for one cell; every other call
// passes through to the real module.
const vanish = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readdirSync: (dir: string, options: { withFileTypes: true }) => {
			if (dir === vanish.dir) {
				throw Object.assign(
					new Error(`ENOENT: no such file or directory, scandir '${dir}'`),
					{ code: "ENOENT" },
				);
			}
			return actual.readdirSync(dir, options);
		},
	};
});

useTrackedTempDirs("pi-lens-weekly-population-");

const ROOT = resolve(import.meta.dirname, "../..");

const TEST = `import { it, expect } from "vitest";\nit("x", () => { expect(1).toBe(1); });\n`;

/** Plant `files` (relative path to source) under a fresh tracked directory. */
function plant(files: Record<string, string>): string {
	const dir = setupTestEnvironment("pi-lens-weekly-population-").tmpDir;
	for (const [rel, source] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true });
		writeFileSync(join(dir, rel), source);
	}
	return dir;
}

describe("the weekly population on a planted tree", () => {
	// Recurrence prevented: review r1 of #6031 (F4). The collected population is
	// `tests/**` outside `tests/fixtures/`; a fixture left in would be counted
	// though vitest never collects it, and the exact count check would then red
	// every run. A non-test file beside them is never a member either.
	it("leaves a test-named file under tests/fixtures/ out of the population", () => {
		const dir = plant({
			"tests/a.test.ts": TEST,
			"tests/notes.md": "not a test\n",
			"tests/a.test.ts.bak": TEST,
			"tests/fixtures/x.test.ts": TEST,
			"tests/fixtures/deep/y.test.ts": TEST,
			"tests/sub/b.test.ts": TEST,
		});
		expect(listWeeklyTestFiles(dir)).toEqual([
			"tests/a.test.ts",
			"tests/sub/b.test.ts",
		]);
	});

	// Recurrence prevented: the workflow step names `--skip-file` and a shard
	// that ran without it would compare against a skip list nothing wrote. A
	// missing value (the next flag read as the path) must not write one either.
	it("answers a missing --skip-file with the usage line and exit 2", () => {
		for (const argv of [[], ["--skip-file"], ["--skip-file", "--json"]]) {
			const errors: string[] = [];
			const code = main(argv, ROOT, {
				log: () => {},
				error: (line: string) => errors.push(line),
			});
			expect(code, argv.join(" ")).toBe(2);
			expect(errors.join("\n")).toContain(
				"usage: windows-weekly-population.mjs",
			);
		}
	});

	// Recurrence prevented: review r1 of #6031 (F4). A run from a directory that
	// is not the repository (a wrong cwd, a sparse checkout) would write a skip
	// list for a handful of files and the comparison would hold the run to that
	// shrunken population, reading clean.
	it("refuses to select from a tree with too few test files, writing nothing", () => {
		const dir = plant({ "tests/a.test.ts": TEST });
		const skipFile = join(dir, "skip.txt");
		const errors: string[] = [];
		const code = main(["--skip-file", skipFile], dir, {
			log: () => {},
			error: (line: string) => errors.push(line),
		});
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("only 1 test files found");
		expect(existsSync(skipFile)).toBe(false);
	});

	// Recurrence prevented: verify round 2 of #6031 (B7). The walk's vanished-
	// directory callback throws, so a directory that disappears mid-walk fails the
	// run. A no-op callback shrinks the population with no record, and the exact
	// population check cannot see it because runFiles comes from the same walk.
	it("fails the walk when a tests directory vanishes mid-walk instead of shrinking the population", () => {
		const dir = plant({
			"tests/a.test.ts": TEST,
			"tests/vanish/b.test.ts": TEST,
		});
		const vanished = join(dir, "tests", "vanish");
		vanish.dir = vanished;
		try {
			expect(() => listWeeklyTestFiles(dir)).toThrow(
				`a tests directory vanished during the population walk: ${vanished}`,
			);
		} finally {
			vanish.dir = undefined;
		}
	});
});

describe("the weekly population over the real tree", () => {
	let shared: ReturnType<typeof weeklyPopulation> | undefined;
	const realPopulation = () => (shared ??= weeklyPopulation(ROOT));

	// Recurrence prevented: the two lanes drifting. The per-PR lane's files are
	// derived from the same call at run time, so a file that joins the PR lane
	// leaves the weekly run and one that leaves it rejoins, with no list here.
	// Also pins that no other file is left out: an import-closure classifier that
	// skipped 43 of 2007 "platform-free" files was removed from #6031 (six
	// spellings got past its lists), and a skip rule added back changes
	// `skipped` and reds this cell.
	it(
		"leaves out exactly the per-PR lane's files and runs every other test file",
		() => {
			const { skipped, counts } = realPopulation();
			const all = listWeeklyTestFiles(ROOT);
			const lane = new Set(getWin32LaneFiles(ROOT));
			const expected = all.filter((file) => lane.has(file));
			expect(expected.length).toBeGreaterThan(0);
			expect([...skipped].sort()).toEqual(expected.sort());
			expect(counts).toEqual({
				testFiles: all.length,
				prLane: expected.length,
				runFiles: all.length - expected.length,
			});
		},
		TREE_WALK_TIMEOUT_MS * 2,
	);

	// Recurrence prevented: the shard step hands the sequencer the file this
	// writes and the comparison the counts; a skip list that is empty, unsorted
	// or lacks its final newline reads differently per shard, and `--json`
	// written when it was not asked for lands beside the results the comparison
	// reads.
	it(
		"writes the skip list the sequencer reads and the counts the comparison reads",
		() => {
			const { skipped, counts } = realPopulation();
			const dir = plant({});
			const skipFile = join(dir, "skip-files.txt");
			const json = join(dir, "population.json");
			const io = { log: () => {}, error: () => {} };
			expect(main(["--skip-file", skipFile], ROOT, io)).toBe(0);
			expect(readFileSync(skipFile, "utf8")).toBe(
				`${[...skipped].sort().join("\n")}\n`,
			);
			expect(existsSync(json)).toBe(false);
			expect(main(["--skip-file", skipFile, "--json", json], ROOT, io)).toBe(0);
			expect(JSON.parse(readFileSync(json, "utf8"))).toEqual(counts);
		},
		TREE_WALK_TIMEOUT_MS * 2,
	);
});
