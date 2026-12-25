#!/usr/bin/env node
/**
 * scripts/ci-diff-coverage.mjs (#5857)
 *
 *   node scripts/ci-diff-coverage.mjs --base <ref> --head <ref>
 *
 * The `Diff coverage (advisory)` job of final-checks.yml. CI reported no coverage for
 * the lines a PR adds, so a reviewer could not see which new branches no test
 * runs without mutating each one by hand. This runs the tests that change or
 * reference the PR's source files once under V8 coverage, intersects the
 * executable lines the PR ADDS with what ran, and lists the added lines that
 * did not run, per file, in the job summary. It never gates: the job is
 * `continue-on-error` and the verdict only says whether a report exists.
 *
 * `--head` must be the checked-out tree (CI passes the pull-request merge
 * commit, `HEAD`, and its first parent as `--base`): the added line numbers
 * are the head side of `git diff --unified=0 <base>...<head>`, and the
 * coverage report numbers the same tree.
 *
 * What is measured: the sources the mutation lane knows
 * (`isMutationSourceFile`: `clients/`, `tools/`, `mcp/`, `index.ts`, and
 * `scripts/**\/*.mjs`). A `.ts` source runs as its compiled `.js` twin, so the
 * build must have emitted source maps (`tsc --project tsconfig.mutation.json`):
 * coverage then comes back under the `.ts` path and the `.ts` line numbers.
 * Not measured: `rules/`, `tests/support/`, `formal/`, config and docs.
 *
 * What is run: `selectTargetedTests`' changed, mirror and import matches (the
 * governance suites it also arms prove nothing about a line and are left
 * out). Its import cap (25) can leave a covering test out: the summary says so,
 * because an uncovered line then may only be uncovered by the tests that ran.
 *
 * A line is covered when a statement starting on it ran
 * (`classifyChangedLines`); a line no statement touches (comment, type,
 * blank) is not executable and is neither covered nor uncovered.
 *
 * Exit codes: 0 a report was written (including "nothing to measure"), 2
 * usage, 3 unproven (the diff or the coverage run produced nothing readable).
 */

import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execVitest } from "./ci-shuffle-changed-tests.mjs";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import {
	classifyChangedLinesInReport,
	coverageFlags,
} from "./lib/mutation-test-selection.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { removeScratch } from "./lib/scratch-worktree.mjs";
import {
	compiledJsPath,
	isCompiledMutationSource,
	isMutationSourceFile,
	parseChangedLineRanges,
} from "./lib/stryker-diff.mjs";
import {
	changedFiles,
	collectTestFiles,
	selectTargetedTests,
} from "./pre-push-targeted-tests.mjs";

/**
 * The coverage run's wall time: the step's `timeout-minutes` less a margin for
 * the kill and the summary (see the job in ci.yml, which pins both).
 */
export const BUDGET_MS = 6 * 60_000;
const OUTPUT_TAIL_LINES = 40;
/** The selection reasons that prove a test is about the changed source. */
const SOURCE_REASONS = new Set(["changed", "mirror", "import"]);
const REF_RE = /^[A-Za-z0-9_./^~@][A-Za-z0-9_./^~@-]*$/;

/** @param {string[]} argv */
export function parseArgs(argv) {
	const options = { base: null, head: null };
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index];
		const value = argv[++index];
		if (value === undefined) throw new Error(`${flag} needs a value`);
		if (flag === "--base") options.base = value;
		else if (flag === "--head") options.head = value;
		else throw new Error(`unknown argument ${flag}`);
	}
	for (const [name, ref] of [
		["--base", options.base],
		["--head", options.head],
	]) {
		if (ref === null) throw new Error("--base and --head are required");
		if (!REF_RE.test(ref)) throw new Error(`${name} is not a git ref: ${ref}`);
	}
	return options;
}

/**
 * The tests worth running for a diff: the PR's own test files and the changed
 * sources' mirror and import matches. Governance and history picks are left
 * out; they run the tree, not the source.
 *
 * @param {string[]} changed repo-relative changed paths
 * @param {string[]} allTests every collected test file
 * @param {typeof selectTargetedTests} [select]
 */
export function selectCoverageTests(
	changed,
	allTests,
	select = selectTargetedTests,
) {
	const picked = select(
		changed.filter(
			(file) => file.endsWith(".test.ts") || isMutationSourceFile(file),
		),
		allTests,
	);
	const tests = picked.selected
		.filter((test) => SOURCE_REASONS.has(picked.selectionReasons.get(test)))
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		);
	const byReason = { changed: 0, mirror: 0, import: 0 };
	for (const test of tests) byReason[picked.selectionReasons.get(test)] += 1;
	// The pre-push selector removes the CI-only tier for its budget; a line only
	// such a suite covers would read uncovered, so the report names the ones that
	// matched a source (governance and history picks are not measured anyway).
	const ciOnlyLeftOut = (picked.excludedCiOnly ?? [])
		.filter((test) => SOURCE_REASONS.has(picked.selectionReasons.get(test)))
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		);
	return {
		tests,
		byReason,
		capped: picked.capped,
		ciOnlyLeftOut,
	};
}

/**
 * The path vitest must `--coverage.include` so the source is measured: a `.ts`
 * source runs as its compiled `.js` twin, a script runs as itself. `null` when
 * the twin is missing (the build did not emit it), so the source is reported
 * unmeasured rather than silently dropped.
 *
 * @param {string} file
 * @param {(file: string) => boolean} [exists]
 */
export function coverageIncludeFor(file, exists = existsSync) {
	const loaded = isCompiledMutationSource(file) ? compiledJsPath(file) : file;
	return exists(loaded) ? loaded : null;
}

/** `[3,4,5,9]` -> `"3-5, 9"`. */
export function formatLineRanges(lines) {
	const parts = [];
	for (let index = 0; index < lines.length;) {
		let end = index;
		while (end + 1 < lines.length && lines[end + 1] === lines[end] + 1)
			end += 1;
		parts.push(
			end === index ? `${lines[index]}` : `${lines[index]}-${lines[end]}`,
		);
		index = end + 1;
	}
	return parts.join(", ");
}

/**
 * Intersect the added lines with a coverage report.
 *
 * @param {{
 *   sources: string[],
 *   rangesByFile: Map<string, Array<[number, number]>>,
 *   coverage: Record<string, object> | null,
 *   root: string,
 *   unmeasured?: Map<string, string>,
 * }} input `unmeasured` names the sources that were never given a chance to be
 *   measured (no test selected, no compiled twin), with the reason
 * @returns {{
 *   files: Array<{ file: string, covered: number, uncovered: number[] }>,
 *   unmeasured: Array<{ file: string, reason: string }>,
 *   covered: number,
 *   executable: number,
 * }}
 */
export function intersectDiffCoverage({
	sources,
	rangesByFile,
	coverage,
	root,
	unmeasured = new Map(),
}) {
	const byFile = coverage
		? classifyChangedLinesInReport(coverage, rangesByFile, root)
		: new Map();
	const files = [];
	const missing = [];
	let covered = 0;
	for (const file of [...sources].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	)) {
		if (unmeasured.has(file)) {
			missing.push({ file, reason: unmeasured.get(file) });
			continue;
		}
		const classified = byFile.get(file);
		if (!classified) {
			missing.push({ file, reason: "the coverage report does not name it" });
			continue;
		}
		covered += classified.covered.length;
		files.push({
			file,
			covered: classified.covered.length,
			uncovered: classified.uncovered,
		});
	}
	const uncoveredCount = files.reduce(
		(sum, entry) => sum + entry.uncovered.length,
		0,
	);
	return {
		files,
		unmeasured: missing,
		covered,
		executable: covered + uncoveredCount,
	};
}

/**
 * @param {ReturnType<typeof intersectDiffCoverage>} result
 * @param {{ tests: ReturnType<typeof selectCoverageTests>, vitestStatus: number | null }} context
 * @returns {string[]} markdown lines
 */
export function renderReport(result, { tests, vitestStatus }) {
	const lines = [];
	const reasons = Object.entries(tests.byReason)
		.map(([reason, count]) => `${count} ${reason}`)
		.join(", ");
	if (result.executable > 0) {
		const percent = ((100 * result.covered) / result.executable).toFixed(1);
		lines.push(
			`${result.covered} of ${result.executable} executable added lines ran under the selected tests (${percent}%).`,
		);
	} else {
		lines.push("No executable added line was measured.");
	}
	lines.push(
		`Selected ${tests.tests.length} test file(s) (${reasons}).${
			tests.capped
				? " The import cap (25) left out further import matches; a line only they cover is reported uncovered here."
				: ""
		}`,
	);
	if (tests.ciOnlyLeftOut?.length > 0) {
		const named = tests.ciOnlyLeftOut.map((test) => `\`${test}\``).join(", ");
		lines.push(
			`${tests.ciOnlyLeftOut.length} CI-only suite(s) left out (${named}); a line only they cover is reported uncovered here.`,
		);
	}
	if (vitestStatus !== 0 && vitestStatus !== null)
		lines.push(
			`The coverage run exited ${vitestStatus}: a selected test failed, so lines only that test reaches read as uncovered. The Unit tests job owns the failure.`,
		);
	const uncovered = result.files.filter((entry) => entry.uncovered.length > 0);
	if (uncovered.length > 0) {
		lines.push("", "| file | uncovered added lines |", "| --- | --- |");
		for (const entry of uncovered)
			lines.push(
				`| \`${entry.file}\` | ${formatLineRanges(entry.uncovered)} |`,
			);
	} else if (result.executable > 0) {
		lines.push("", "Every measured executable added line ran.");
	}
	if (result.unmeasured.length > 0) {
		lines.push("", "Not measured:");
		for (const entry of result.unmeasured)
			lines.push(`- \`${entry.file}\`: ${entry.reason}`);
	}
	return lines;
}

/**
 * The one git call: the head-side added lines of `files`. `AMR`: git detects
 * renames by default, so a renamed and edited source is an `R` entry. The diff
 * is read whole and filtered after: a pathspec is applied before rename
 * detection, so a pure rename of one named file reads as an added file and
 * every line of it as added.
 *
 * @param {string[]} files
 * @param {{ base: string, head: string, cwd?: string }} refs
 * @param {typeof gitExecFileSync} [git] the process boundary
 */
export function readAddedRanges(
	files,
	{ base, head, cwd },
	git = gitExecFileSync,
) {
	const wanted = new Set(files);
	const all = parseChangedLineRanges(
		git(["diff", "--unified=0", "--diff-filter=AMR", base + "..." + head], {
			cwd,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
		{ addedOnly: true },
	);
	return new Map([...all].filter(([file]) => wanted.has(file)));
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   cwd?: string,
 *   diff?: (range: string) => string[] | null,
 *   ranges?: typeof readAddedRanges,
 *   allTests?: () => string[],
 *   select?: typeof selectTargetedTests,
 *   exec?: typeof execVitest,
 *   readCoverage?: (directory: string) => Record<string, object> | null,
 *   exists?: (file: string) => boolean,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} [io]
 * @returns {number} exit code
 */
export function run(argv, io = {}) {
	const {
		env = process.env,
		cwd = process.cwd(),
		diff = (range) => changedFiles(range, { cwd, env }),
		ranges = readAddedRanges,
		allTests = () => collectTestFiles("tests"),
		select = selectTargetedTests,
		exec = execVitest,
		readCoverage = (directory) => {
			const file = path.join(directory, "coverage-final.json");
			return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
		},
		exists = existsSync,
		now = () => performance.now(),
		log = console.log,
	} = io;
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
	const finish = (code, kind, lines) => {
		const verdict = `diff-coverage: exit ${code} (${kind})`;
		for (const line of lines) log(`[diff-coverage] ${line}`);
		log(verdict);
		if (env.GITHUB_STEP_SUMMARY)
			appendFileSync(
				env.GITHUB_STEP_SUMMARY,
				`### Diff coverage (advisory)\n\n${lines.join("\n")}\n\n${verdict}\n`,
			);
		return code;
	};

	const changed = diff(`${options.base}...${options.head}`);
	if (changed === null)
		return finish(3, "unproven", ["the changed-file list is unreadable"]);
	const sources = changed.filter(
		(file) => isMutationSourceFile(file) && exists(file),
	);
	let rangesByFile;
	try {
		rangesByFile = ranges(sources, { ...options, cwd });
	} catch (error) {
		return finish(3, "unproven", [
			`the added lines are unreadable: ${error instanceof Error ? error.message : String(error)}`,
		]);
	}
	// A pure deletion adds nothing to measure.
	const measured = sources.filter(
		(file) => (rangesByFile.get(file) ?? []).length > 0,
	);
	if (measured.length === 0)
		return finish(0, "clean", ["no measured source file adds a line"]);

	const tests = selectCoverageTests(changed, allTests(), select);
	const unmeasured = new Map();
	const include = [];
	for (const file of measured) {
		const loaded = coverageIncludeFor(file, exists);
		if (loaded === null)
			unmeasured.set(file, "no compiled twin to measure (was it built?)");
		else include.push(loaded);
	}
	if (tests.tests.length === 0)
		for (const file of measured)
			if (!unmeasured.has(file))
				unmeasured.set(file, "no test file selected for it");

	let coverage = null;
	let vitestStatus = null;
	if (tests.tests.length > 0 && include.length > 0) {
		const reportsDirectory = mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-diff-coverage-"),
		);
		try {
			const started = now();
			const outcome = exec(
				{
					files: tests.tests,
					flags: [
						...coverageFlags(include, reportsDirectory),
						// A failing test still writes its coverage.
						"--coverage.reportOnFailure=true",
					],
				},
				{ cwd, timeoutMs: BUDGET_MS, env },
			);
			log(
				`[diff-coverage] vitest ran ${tests.tests.length} file(s) in ${((now() - started) / 1000).toFixed(1)}s`,
			);
			vitestStatus = outcome.status;
			if (outcome.status !== 0)
				log(outcome.output.split("\n").slice(-OUTPUT_TAIL_LINES).join("\n"));
			if (outcome.timedOut)
				return finish(3, "unproven", [
					`the coverage run did not finish in ${BUDGET_MS / 1000}s`,
				]);
			try {
				coverage = readCoverage(reportsDirectory);
			} catch (error) {
				return finish(3, "unproven", [
					`the coverage report is unreadable: ${error instanceof Error ? error.message : String(error)}`,
				]);
			}
			if (coverage === null)
				return finish(3, "unproven", [
					`vitest exited ${outcome.status} and wrote no coverage report`,
				]);
		} finally {
			removeScratch(reportsDirectory, "ci-diff-coverage");
		}
	}

	let result;
	try {
		result = intersectDiffCoverage({
			sources: measured,
			rangesByFile,
			coverage,
			root: cwd,
			unmeasured,
		});
	} catch (error) {
		// A compiled `.js` reported without its source map.
		return finish(3, "unproven", [
			error instanceof Error ? error.message : String(error),
		]);
	}
	return finish(0, "clean", renderReport(result, { tests, vitestStatus }));
}

if (isMainModule(import.meta.url))
	process.exitCode = run(process.argv.slice(2));
