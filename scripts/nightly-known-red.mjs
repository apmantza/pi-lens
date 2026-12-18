#!/usr/bin/env node
/**
 * Compare a nightly full-suite run's vitest JSON reports with the committed
 * known-red baseline of its platform (#5981). The logic is
 * scripts/lib/nightly-known-red.mjs; this file reads the artifacts and sets
 * the exit status.
 *
 * Usage:
 *   node scripts/nightly-known-red.mjs --platform windows|macos \
 *     --results-dir DIR --expect-shards N [--min-files N] [--max-timeouts N] [--population NAME] [--baseline FILE] \
 *     [--rerun-cap N] [--report FILE] [--json FILE] [--run-url URL]
 *
 * DIR holds one folder per shard (what `actions/download-artifact` makes of
 * one artifact per shard), each with `vitest-results.json`,
 * `vitest-exit-code.txt` and `vitest.log` (the console transcript: vitest's
 * own counts, which the comparison reconciles with, and the only record of its
 * failed suites and unhandled errors). Exit 0: the run matches the baseline. Exit 1: a new
 * failure, a row to remove, an incomplete run, or more timed-out tests than
 * `--max-timeouts` (0 when absent: a timeout is never a new failure, so the
 * count is what a hang moves). The report says which. Exit 2: usage error, an
 * unreadable results dir, or a refused baseline.
 */
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execVitest, runPlan } from "./ci-shuffle-changed-tests.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
	aloneReportProvesPass,
	applyAloneReruns,
	baselinePath,
	compareToBaseline,
	parseBaseline,
	renderReport,
	rerunFilesFor,
} from "./lib/nightly-known-red.mjs";
import { parseVitestRunRecord } from "./lib/vitest-summary.mjs";

const USAGE =
	"usage: nightly-known-red.mjs --platform windows|macos --results-dir DIR --expect-shards N [--min-files N] [--max-timeouts N] [--population NAME] [--baseline FILE] [--rerun-cap N] [--report FILE] [--json FILE] [--run-url URL]";

const VALUE_FLAGS = new Set([
	"--platform",
	"--results-dir",
	"--expect-shards",
	"--min-files",
	"--max-timeouts",
	"--population",
	"--baseline",
	"--rerun-cap",
	"--report",
	"--json",
	"--run-url",
]);

function parseArgs(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!VALUE_FLAGS.has(flag) || value === undefined || value.startsWith("--"))
			throw new Error(`${flag} is not a flag with a value`);
		args[flag.slice(2)] = value;
		i += 1;
	}
	for (const required of ["platform", "results-dir", "expect-shards"])
		if (args[required] === undefined)
			throw new Error(`--${required} is required`);
	return args;
}

function integerAtLeast(name, text, min) {
	const n = Number(text);
	if (!Number.isInteger(n) || n < min)
		throw new Error(`--${name} must be an integer of at least ${min}`);
	return n;
}

function readJsonOrNull(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

/** One shard per sub-folder; a folder with no report is still a shard, and incomplete. */
function readShards(dir, populationName) {
	if (!existsSync(dir) || !statSync(dir).isDirectory())
		throw new Error(`--results-dir ${dir} is not a directory`);
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		)
		.map((name) => {
			const folder = join(dir, name);
			const exitFile = join(folder, "vitest-exit-code.txt");
			const exitText = existsSync(exitFile)
				? readFileSync(exitFile, "utf8").trim()
				: "";
			const logFile = join(folder, "vitest.log");
			return {
				name,
				report: readJsonOrNull(join(folder, "vitest-results.json")),
				exitCode: /^\d+$/.test(exitText) ? Number(exitText) : null,
				population:
					populationName === undefined
						? undefined
						: readJsonOrNull(join(folder, populationName)),
				log: existsSync(logFile)
					? parseVitestRunRecord(readFileSync(logFile, "utf8"))
					: null,
			};
		});
}

/** Per-rerun bound and total rerun budget stay well below the job's 45 min. */
const RERUN_TIMEOUT_MS = 3 * 60_000;
const RERUN_BUDGET_MS = 25 * 60_000;

/**
 * Run the new-failure files once each through the one Vitest process boundary
 * (`execVitest` via `runPlan`), each with a JSON report and a bounded timeout
 * (#6305, #6307 F2/F4/CR1). A timed-out, killed, unparseable or zero-executed
 * run stays new; the plan's total budget stops starting more runs while the
 * report still publishes from the original findings.
 */
function runAloneFiles(files, { platform, log }) {
	if (files.length === 0) return [];
	const entries = files.map((file) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-nightly-alone-"));
		const reportPath = join(dir, "vitest-results.json");
		return {
			dir,
			run: {
				label: `alone ${file}`,
				files: [file],
				flags: [
					"--configLoader",
					"runner",
					"--reporter=json",
					`--outputFile=${reportPath}`,
				],
			},
		};
	});
	const byFile = new Map(files.map((file, i) => [file, entries[i]]));
	try {
		const { results, notRun } = runPlan(
			entries.map((entry) => entry.run),
			{
				cwd: process.cwd(),
				budgetMs: RERUN_BUDGET_MS,
				startTimeoutMs: RERUN_TIMEOUT_MS,
				exec: execVitest,
				log: () => {},
			},
		);
		const passed = [];
		for (const result of results) {
			const file = result.run.files[0];
			const entry = byFile.get(file);
			if (result.verdict === "timeout") {
				log(`[nightly-known-red] rerun ${file} alone timed out`);
				continue;
			}
			if (result.verdict !== "ok") {
				log(`[nightly-known-red] rerun ${file} alone: ${result.verdict}`);
				continue;
			}
			const report = readJsonOrNull(join(entry.dir, "vitest-results.json"));
			if (aloneReportProvesPass(report, file, { platform })) {
				passed.push(file);
				log(`[nightly-known-red] rerun ${file} alone: passed`);
			} else {
				log(
					`[nightly-known-red] rerun ${file} alone: no passing test evidence`,
				);
			}
		}
		for (const run of notRun)
			log(
				`[nightly-known-red] rerun ${run.files[0]} alone: not run (rerun budget spent)`,
			);
		return passed;
	} finally {
		for (const entry of entries)
			rmSync(entry.dir, { recursive: true, force: true });
	}
}

export function main(argv = process.argv.slice(2), io = console, deps = {}) {
	let args;
	let baselineFile;
	try {
		args = parseArgs(argv);
		const defaultBaseline = baselinePath(args.platform);
		baselineFile = args.baseline ?? defaultBaseline;
	} catch (error) {
		io.error(`[nightly-known-red] ${error.message}`);
		io.error(USAGE);
		return 2;
	}
	try {
		const expectShards = integerAtLeast(
			"expect-shards",
			args["expect-shards"],
			1,
		);
		const minFiles =
			args["min-files"] === undefined
				? 0
				: integerAtLeast("min-files", args["min-files"], 0);
		const maxTimedOut =
			args["max-timeouts"] === undefined
				? 0
				: integerAtLeast("max-timeouts", args["max-timeouts"], 0);
		const rerunCap =
			args["rerun-cap"] === undefined
				? undefined
				: integerAtLeast("rerun-cap", args["rerun-cap"], 0);
		const parsed = parseBaseline(
			JSON.parse(readFileSync(baselineFile, "utf8")),
			{ platform: args.platform },
		);
		let verdict = compareToBaseline({
			platform: args.platform,
			baseline: parsed.rows,
			baselineErrors: parsed.errors,
			shards:
				parsed.errors.length > 0
					? []
					: readShards(args["results-dir"], args.population),
			expectPopulation: args.population !== undefined,
			expectShards,
			minFiles,
			maxTimedOut,
		});
		if (rerunCap !== undefined && verdict.status !== "refused") {
			const { files } = rerunFilesFor(verdict.newFailures, rerunCap, {
				platform: args.platform,
			});
			let passed = [];
			if (deps.runAlone) {
				for (const [index, file] of files.entries()) {
					io.log(
						`[nightly-known-red] rerunning ${file} alone (${index + 1}/${files.length})`,
					);
					const outcome = deps.runAlone(file);
					if (outcome?.timedOut === true)
						io.log(`[nightly-known-red] rerun ${file} alone timed out`);
					if (outcome?.passed === true) passed.push(file);
				}
			} else {
				for (const [index, file] of files.entries())
					io.log(
						`[nightly-known-red] rerunning ${file} alone (${index + 1}/${files.length})`,
					);
				passed = runAloneFiles(files, {
					platform: args.platform,
					log: (line) => io.log(line),
				});
			}
			verdict = applyAloneReruns(verdict, {
				cap: rerunCap,
				passed,
				platform: args.platform,
			});
		}
		const text = renderReport(verdict, { runUrl: args["run-url"] });
		if (args.report) writeFileSync(args.report, text);
		if (args.json)
			writeFileSync(args.json, `${JSON.stringify(verdict, null, 2)}\n`);
		io.log(text);
		if (verdict.status === "refused") return 2;
		return verdict.status === "clean" ? 0 : 1;
	} catch (error) {
		io.error(`[nightly-known-red] ${error.message}`);
		return 2;
	}
}

if (isMainModule(import.meta.url)) process.exitCode = main();
