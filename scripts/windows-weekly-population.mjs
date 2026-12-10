#!/usr/bin/env node
/**
 * The test files the weekly Windows full-suite run leaves out (#5981), computed
 * from the checkout at run time. Two sets are left out, and nothing else:
 *
 * - the files the per-PR `Unit tests Windows` lane already runs
 *   (`getWin32LaneFiles`, the same call as `win32-gate-population.mjs --files`),
 *   so the two lanes cannot drift: a file that leaves the PR lane rejoins this
 *   run on the next one;
 * - the files `classifyPlatformTouch` proves platform-free: their whole import
 *   closure was read and none of it reaches `node:fs`, `node:path`, `node:os`,
 *   `node:child_process`, `process.platform` or a spawn helper. A file the
 *   classifier cannot resolve runs.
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
import { classifyPlatformTouch } from "./lib/platform-touch.mjs";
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
 * The population of the weekly run: every test file, the files it skips with
 * the reason for each, and the count it must observe.
 */
export async function weeklyPopulation(root = process.cwd()) {
	const testFiles = listWeeklyTestFiles(root);
	const prLane = new Set(getWin32LaneFiles(root));
	const skipped = new Map();
	const candidates = [];
	for (const file of testFiles)
		if (prLane.has(file)) skipped.set(file, "pr-lane");
		else candidates.push(file);
	const classified = await classifyPlatformTouch(
		candidates.map((file) => path.join(root, file)),
	);
	let touch = 0;
	let unknown = 0;
	for (const file of candidates) {
		const { verdict } = classified.get(path.join(root, file));
		if (verdict === "free") skipped.set(file, "platform-free");
		else if (verdict === "touch") touch += 1;
		else unknown += 1;
	}
	const counts = {
		testFiles: testFiles.length,
		prLane: [...skipped.values()].filter((why) => why === "pr-lane").length,
		platformFree: [...skipped.values()].filter((why) => why === "platform-free")
			.length,
		touch,
		unknown,
	};
	return {
		skipped,
		counts: { ...counts, runFiles: testFiles.length - skipped.size },
	};
}

export async function main(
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
	const { skipped, counts } = await weeklyPopulation(root);
	if (counts.testFiles < 1500) {
		io.error(
			`[windows-weekly-population] only ${counts.testFiles} test files found: refusing to select from a tree that is not the repository`,
		);
		return 1;
	}
	writeFileSync(skipFile, `${[...skipped.keys()].sort().join("\n")}\n`);
	const json = flag("--json");
	if (json !== undefined)
		writeFileSync(json, `${JSON.stringify(counts, null, 2)}\n`);
	io.log(
		`windows weekly population: ${counts.testFiles} test files, ${counts.prLane} left to the per-PR Windows lane, ${counts.platformFree} proven platform-free (${counts.touch} reach a host surface, ${counts.unknown} unresolvable and run), ${counts.runFiles} run`,
	);
	return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
