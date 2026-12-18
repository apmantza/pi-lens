#!/usr/bin/env node
/**
 * The test files the weekly Windows full-suite run leaves out (#5981), computed
 * from the checkout at run time: the files the per-PR `Unit tests Windows` lane
 * already runs (`getWin32LaneFiles`, the same call as
 * `win32-gate-population.mjs --files`), so the two lanes cannot drift: a file
 * that leaves the PR lane rejoins this run on the next one. Nothing else is
 * left out.
 *
 * Usage:
 *   node scripts/windows-weekly-population.mjs --skip-file FILE [--json FILE]
 *
 * `--skip-file` is what `PI_LENS_SHARD_SKIP_FILE` names for
 * `scripts/lib/balanced-shard-sequencer.mjs` (one repo-relative posix path per
 * line). `--json` records the counts the comparison holds the run against
 * (`runFiles`).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";
import { walkFiles } from "./lib/walk-files.mjs";
import { getWin32LaneFiles } from "./lib/win32-gate-population.mjs";

/** The test files the full run collects: `tests/**` `*.test.ts` outside `tests/fixtures/`. */
export function listWeeklyTestFiles(root) {
	const tests = path.join(root, "tests");
	const fixtures = path.join(tests, "fixtures") + path.sep;
	return walkFiles(
		tests,
		(entry, absolute) =>
			entry.isFile() &&
			entry.name.endsWith(".test.ts") &&
			!absolute.startsWith(fixtures),
		(directory) => {
			// The population is a count the comparison holds the run to: a
			// directory that vanished mid-walk would shrink it without a record.
			throw new Error(
				`a tests directory vanished during the population walk: ${directory}`,
			);
		},
	).map((absolute) => path.relative(root, absolute).split(path.sep).join("/"));
}

/**
 * The population of the weekly run: the files it leaves to the per-PR lane,
 * and the count of test files it must observe.
 */
export function weeklyPopulation(root = process.cwd()) {
	const testFiles = listWeeklyTestFiles(root);
	const prLane = new Set(getWin32LaneFiles(root));
	const skipped = testFiles.filter((file) => prLane.has(file));
	return {
		skipped,
		counts: {
			testFiles: testFiles.length,
			prLane: skipped.length,
			runFiles: testFiles.length - skipped.length,
		},
	};
}

export function main(
	argv = process.argv.slice(2),
	root = process.cwd(),
	io = console,
) {
	const flag = (name) => {
		const at = argv.indexOf(name);
		return at >= 0 ? argv[at + 1] : undefined;
	};
	const skipFile = flag("--skip-file");
	if (skipFile === undefined || skipFile.startsWith("--")) {
		io.error(
			"usage: windows-weekly-population.mjs --skip-file FILE [--json FILE]",
		);
		return 2;
	}
	const { skipped, counts } = weeklyPopulation(root);
	if (counts.testFiles < 1500) {
		io.error(
			`[windows-weekly-population] only ${counts.testFiles} test files found: refusing to select from a tree that is not the repository`,
		);
		return 1;
	}
	writeFileSync(
		skipFile,
		`${[...skipped].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)).join("\n")}\n`,
	);
	const json = flag("--json");
	if (json !== undefined)
		writeFileSync(json, `${JSON.stringify(counts, null, 2)}\n`);
	io.log(
		`windows weekly population: ${counts.testFiles} test files, ${counts.prLane} left to the per-PR Windows lane, ${counts.runFiles} run`,
	);
	return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
