#!/usr/bin/env node
/**
 * scripts/check-skip-census.mjs (#6122 round 6): gate one lane's skipped tests
 * against the exact census (`scripts/skip-census.json`).
 *
 * The rule lives in `scripts/lib/skip-census.mjs`. This file reads the report
 * and census from disk, prints every finding, and exits non-zero on refusal.
 *
 * Scope (#6122 round 7): `--lane linux` judges only skipped tests under
 * `tests/scripts/**` (the #6122 population), and a linux census row outside
 * that scope is stale; `--lane win32` judges every skipped test the Windows
 * unit cell reports. Reason: a suite-wide linux census charges every future
 * skip anywhere with a census row, coupling this gate to unrelated suites.
 *
 * Report evidence fails closed (#6122 round 8): a malformed test entry or
 * assertion, a report file path outside the run root (`--root` or the report's
 * own `root`), or two assertions in one file whose joined identifications
 * collide is unreadable evidence, never dropped or merged.
 *
 * Exit codes: 0 clean; 1 refused (unlisted skip, stale or out-of-scope row,
 * missing or unreadable report, malformed report entry, report file outside
 * the run root, colliding skip identities, invalid report status, empty
 * report, missing or malformed census); 2 usage error.
 *
 * Scope (#6122 round 10): `--metadata` scopes the win32 census to
 * `metadata.subset` and `--executed-count` prints only the scoped executed
 * count (passed + failed) for the Windows floor; missing, unreadable or empty
 * metadata/report refuses and never prints a number.
 *
 * Usage:
 *   node scripts/check-skip-census.mjs --lane <linux|win32> --report <file>
 *     [--census <path>] [--shard <label>] [--root <dir>] [--metadata <file>]
 *     [--executed-count]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	formatSummary,
	judgeReport,
	parseCensus,
	readReport,
	scopeReport,
	SKIP_CENSUS_LANES,
	SkipCensusError,
} from "./lib/skip-census.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { readSelectionMetadata } from "./windows-pr-known-red.mjs";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
export const DEFAULT_CENSUS_RELATIVE = "scripts/skip-census.json";

function parseArgs(argv, defaultRoot = ROOT) {
	const options = {
		report: undefined,
		lane: undefined,
		census: undefined,
		shard: undefined,
		root: defaultRoot,
		metadata: undefined,
		executedCount: false,
	};
	let index = 0;
	const valueOf = (flag) => {
		const value = argv[index];
		if (value === undefined || value.startsWith("--"))
			throw new SkipCensusError(`${flag} requires a value`);
		index += 1;
		return value;
	};
	while (index < argv.length) {
		const arg = argv[index];
		index += 1;
		switch (arg) {
			case "--report":
				options.report = valueOf("--report");
				break;
			case "--lane":
				options.lane = valueOf("--lane");
				break;
			case "--census":
				options.census = valueOf("--census");
				break;
			case "--shard":
				options.shard = valueOf("--shard");
				break;
			case "--root":
				options.root = path.resolve(valueOf("--root"));
				break;
			case "--metadata":
				options.metadata = valueOf("--metadata");
				break;
			case "--executed-count":
				options.executedCount = true;
				break;
			default:
				throw new SkipCensusError(`unknown argument: ${arg}`);
		}
	}
	if (!options.report) throw new SkipCensusError("--report is required");
	if (!options.lane) throw new SkipCensusError("--lane is required");
	if (!SKIP_CENSUS_LANES.includes(options.lane))
		throw new SkipCensusError(
			`--lane must be one of ${SKIP_CENSUS_LANES.join(", ")}`,
		);
	options.census = path.resolve(
		options.root,
		options.census ?? DEFAULT_CENSUS_RELATIVE,
	);
	options.report = path.resolve(options.root, options.report);
	if (options.metadata !== undefined)
		options.metadata = path.resolve(options.root, options.metadata);
	options.shard = options.shard ?? options.lane;
	return options;
}

export function runCli(argv, { log = console.log, root = ROOT } = {}) {
	let options;
	try {
		options = parseArgs(argv, root);
	} catch (error) {
		log(
			`skip-census: usage error: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return 2;
	}

	const fail = (message) => {
		log(
			`skip-census: refused (${options.lane}, ${options.shard}; 1 finding(s))`,
		);
		log(message);
		return 1;
	};

	if (options.executedCount && options.metadata === undefined)
		return fail(`${options.shard}: --executed-count requires --metadata`);

	let scopeFiles;
	if (options.metadata !== undefined) {
		const selection = readSelectionMetadata(options.metadata);
		if (selection === null)
			return fail(
				`${options.shard}: selection metadata ${path.relative(options.root, options.metadata)} cannot be read`,
			);
		scopeFiles = selection.subset;
	}

	const loadReport = () => {
		if (!fs.existsSync(options.report))
			return {
				error: `${options.shard}: report not found: ${options.report}`,
			};
		try {
			return {
				report: JSON.parse(fs.readFileSync(options.report, "utf8")),
			};
		} catch (error) {
			return {
				error: `${options.shard}: report cannot be read: ${
					error instanceof Error ? error.message : String(error)
				}`,
			};
		}
	};

	if (options.executedCount) {
		const loaded = loadReport();
		if (loaded.error) return fail(loaded.error);
		const parsedReport = readReport(loaded.report, { root: options.root });
		if (parsedReport.error)
			return fail(`${options.shard}: ${parsedReport.error}`);
		const scoped = scopeReport(parsedReport, scopeFiles);
		if (scoped.error) return fail(`${options.shard}: ${scoped.error}`);
		log(String(scoped.executed));
		return 0;
	}

	let censusValue;
	try {
		censusValue = JSON.parse(fs.readFileSync(options.census, "utf8"));
	} catch (error) {
		return fail(
			`${options.shard}: census ${path.relative(options.root, options.census)} cannot be read: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	const parsedCensus = parseCensus(censusValue);
	const loaded = loadReport();
	if (loaded.error) return fail(loaded.error);

	const verdict = judgeReport({
		report: loaded.report,
		lane: options.lane,
		census: parsedCensus.rows,
		label: options.shard,
		censusErrors: parsedCensus.errors,
		root: options.root,
		scopeFiles,
	});
	for (const finding of verdict.findings) log(finding);
	log(formatSummary(verdict, { clean: verdict.findings.length === 0 }));
	return verdict.findings.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
	process.exitCode = runCli(process.argv.slice(2));
}
