#!/usr/bin/env node
/**
 * Compare the per-PR Windows Vitest run with the weekly Windows known-red
 * baseline (#6122), reusing scripts/lib/nightly-known-red.mjs. Only failures in
 * files the PR selection added and the plain subset did not run are excused;
 * anything baselined in the plain subset fails, and missing or unreadable
 * selection metadata excuses nothing and fails the run. Other new failures,
 * timeouts and incomplete runs fail; baseline rows for unrun files are ignored.
 *
 * Usage: node scripts/windows-pr-known-red.mjs --report FILE --log FILE
 *   --exit-code-file FILE --metadata FILE [--baseline FILE] [--summary FILE] [--json FILE]
 * Exit 0 clean; 1 new failure, timeout, incomplete or metadata failure; 2 usage
 * error or refused/unreadable baseline.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
	baselinePath,
	compareToBaseline,
	parseBaseline,
	renderReport,
} from "./lib/nightly-known-red.mjs";
import { parseVitestRunRecord } from "./lib/vitest-summary.mjs";

export function parseSelectionMetadata(selectionMetadata) {
	if (!selectionMetadata || typeof selectionMetadata !== "object") return null;
	if (
		selectionMetadata.selected instanceof Set &&
		selectionMetadata.subset instanceof Set
	)
		return selectionMetadata;
	if (
		!Array.isArray(selectionMetadata.selected) ||
		!Array.isArray(selectionMetadata.subset)
	)
		return null;
	const subset = new Set(
		selectionMetadata.subset.filter((file) => typeof file === "string"),
	);
	const selected = new Set();
	for (const entry of selectionMetadata.selected) {
		const file = typeof entry === "string" ? entry : entry?.file;
		if (typeof file === "string" && file !== "") selected.add(file);
	}
	return { selected, subset };
}

export function readSelectionMetadata(file) {
	if (typeof file !== "string" || !existsSync(file)) return null;
	try {
		return parseSelectionMetadata(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		return null;
	}
}

function excusableFiles(selectionMetadata) {
	const parsed = parseSelectionMetadata(selectionMetadata);
	if (parsed === null) return null;
	return new Set(
		[...parsed.selected].filter((file) => !parsed.subset.has(file)),
	);
}

export function judgeWindowsPrRun({
	report,
	logText,
	exitCode,
	baselineValue,
	selectionMetadata,
}) {
	const parsed = parseBaseline(baselineValue, { platform: "windows" });
	const log = parseVitestRunRecord(String(logText ?? ""));
	const allowed = excusableFiles(selectionMetadata);
	const verdict = compareToBaseline({
		platform: "windows",
		baseline: allowed ? parsed.rows.filter((row) => allowed.has(row.file)) : [],
		baselineErrors: parsed.errors,
		shards: [{ name: "windows-pr", report, exitCode, log }],
		expectShards: 1,
		maxTimedOut: 0,
	});
	if (allowed === null) {
		verdict.incomplete.push(
			"selection metadata missing or unreadable; nothing is excused",
		);
	}
	const passed =
		verdict.status !== "refused" &&
		verdict.incomplete.length === 0 &&
		verdict.newFailures.length === 0 &&
		verdict.timeoutBudget.length === 0;
	let status = "attention";
	if (passed) status = "clean";
	else if (verdict.status === "refused") status = "refused";
	const displayVerdict = { ...verdict, removable: [], status };
	return { passed, verdict: displayVerdict };
}

function parseArgs(argv) {
	const values = new Map();
	const flags = new Set([
		"--report",
		"--log",
		"--exit-code-file",
		"--metadata",
		"--baseline",
		"--summary",
		"--json",
	]);
	let index = 0;
	while (index < argv.length) {
		const flag = argv[index++];
		if (!flags.has(flag)) throw new Error(`unknown argument ${flag}`);
		const value = argv[index++];
		if (value === undefined || value.startsWith("--"))
			throw new Error(`${flag} requires a value`);
		values.set(flag, value);
	}
	for (const required of [
		"--report",
		"--log",
		"--exit-code-file",
		"--metadata",
	]) {
		if (!values.has(required)) throw new Error(`${required} is required`);
	}
	return values;
}

function readJsonOrNull(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

export function main(argv = process.argv.slice(2), io = console) {
	let args;
	try {
		args = parseArgs(argv);
	} catch (error) {
		io.error(`[windows-pr-known-red] ${error.message}`);
		return 2;
	}
	let baselineValue;
	try {
		const file = args.get("--baseline") ?? baselinePath("windows");
		baselineValue = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		io.error(
			`[windows-pr-known-red] baseline unreadable: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
	const report = readJsonOrNull(args.get("--report"));
	const logFile = args.get("--log");
	const logText = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
	const exitFile = args.get("--exit-code-file");
	const exitText = existsSync(exitFile)
		? readFileSync(exitFile, "utf8").trim()
		: "";
	const exitCode = /^\d+$/.test(exitText) ? Number(exitText) : null;
	const selectionMetadata = readSelectionMetadata(args.get("--metadata"));
	const result = judgeWindowsPrRun({
		report,
		logText,
		exitCode,
		baselineValue,
		selectionMetadata: selectionMetadata ?? undefined,
	});
	const verdict = result.verdict;
	const lines = [
		`PR Windows changed tests vs Windows known-red baseline: ${
			result.passed ? "passed" : "failed"
		} (new red failures: ${verdict.newFailures.length}; baselined: ${
			verdict.stillRed
		}; incomplete: ${verdict.incomplete.length})`,
		"",
		renderReport(verdict, { scope: "changed-test subset" }),
	];
	const text = lines.join("\n");
	if (args.has("--summary")) writeFileSync(args.get("--summary"), `${text}\n`);
	if (args.has("--json"))
		writeFileSync(
			args.get("--json"),
			`${JSON.stringify({ passed: result.passed, ...verdict }, null, 2)}\n`,
		);
	io.log(text);
	if (verdict.refused.length > 0) return 2;
	return result.passed ? 0 : 1;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
