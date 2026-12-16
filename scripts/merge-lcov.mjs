#!/usr/bin/env node
/**
 * scripts/merge-lcov.mjs (#6266)
 *
 *   node scripts/merge-lcov.mjs --root <repo> --shards <dir> --out <file>
 *
 * The report job of .github/workflows/sonar-coverage.yml. Each Unit shard
 * uploads its lcov report as the artifact `unit-coverage-lcov-<k>-of-<n>`; the job
 * downloads them into `--shards`, one subdirectory each, and this script writes
 * the one report `sonar.javascript.lcov.reportPaths` names.
 *
 * It fails closed on everything the scanner would otherwise take silently.
 * Sonar reads a missing or partial report as a low coverage figure, never as an
 * error, so an unproven report must not reach it:
 *   - a directory that is not a shard artifact, a shard count the artifact
 *     names disagree on, a missing or repeated shard;
 *   - a shard with no `lcov.info`, an empty one, or one with a record kind this
 *     merge does not know;
 *   - a source path that is absolute outside `--root`, or names no file in the
 *     `--root` checkout (the scanner would drop that record, so the file reads
 *     as uncovered).
 *
 * Merge: hit counts add per line, function and branch; the totals
 * (`LF/LH/FNF/FNH/BRF/BRH`) are recomputed from the merged records. The same
 * compiled source runs in every shard, so its line, function and branch sets
 * agree.
 *
 * One real-report gap is admitted by name, never by pattern: vitest left a
 * compiled twin (`clients/a.js`, no source map applied) in one shard's report
 * for two files that the other shards report as `clients/a.ts` (run
 * 49862997250). The twin's line numbers are the compiled file's, so they cannot
 * be filed under the `.ts`; the record is dropped, counted, and named on the run
 * page. That only lowers the figure. It applies to `<x>.js` with a `<x>.ts` in
 * the checkout and nothing else: any other path that names no file still fails.
 *
 * One real-report quirk is read, not refused: vitest's V8 provider derives a
 * branch's else count by subtraction, so a real shard report holds negative
 * `BRDA` counts (945 in one shard, `-1` to `-190`). A branch cannot run fewer
 * than zero times; the count is read as 0 (not taken), and that is the only
 * record this merge rewrites. Every other count must be a plain
 * non-negative integer: `DA:5,` or `DA:0x10,1` is refused, not coerced.
 *
 * Exit codes: 0 report written, 1 unproven (nothing written), 2 usage.
 */

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";

export const SHARD_ARTIFACT_RE = /^unit-coverage-lcov-(\d+)-of-(\d+)$/;
export const SHARD_REPORT = "lcov.info";

/** Repo-relative paths the report names that the checkout does not hold. */
const MISSING_SAMPLE = 5;

export class LcovError extends Error {}

/**
 * Plain decimal digits only (`Number("")` is 0, `Number("0x10")` is 16), and a
 * safe integer (400 nines is `Infinity`). A line number starts at 1.
 */
const uint = (text, min = 0) => {
	const n = /^\d+$/.test(text ?? "") ? Number(text) : Number.NaN;
	return Number.isSafeInteger(n) && n >= min ? n : Number.NaN;
};

/** Code-unit order, so the report does not depend on the runner's locale. */
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @typedef {{
 *   lines: Map<number, number>,
 *   functions: Map<string, {line: number, hits: number}>,
 *   branches: Map<string, number | null>,
 * }} FileRecord
 */

/**
 * @param {string} text one lcov report
 * @param {string} label the report's name for error messages
 * @returns {Map<string, FileRecord>}
 */
export function parseLcov(text, label = "lcov") {
	/** @type {Map<string, FileRecord>} */
	const files = new Map();
	/** @type {{file: string, record: FileRecord} | null} */
	let current = null;
	const fail = (lineNo, message) => {
		throw new LcovError(`${label}:${lineNo}: ${message}`);
	};
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const lineNo = index + 1;
		const line = raw.trim();
		if (line === "" || line.startsWith("TN:")) continue;
		if (line.startsWith("SF:")) {
			if (current) fail(lineNo, "SF inside an open record");
			const file = line.slice(3);
			if (file === "") fail(lineNo, "empty SF");
			let record = files.get(file);
			if (!record) {
				record = {
					lines: new Map(),
					functions: new Map(),
					branches: new Map(),
				};
				files.set(file, record);
			}
			current = { file, record };
			continue;
		}
		if (!current) fail(lineNo, `${line.split(":")[0]} outside a record`);
		if (line === "end_of_record") {
			current = null;
			continue;
		}
		const colon = line.indexOf(":");
		const key = colon < 0 ? line : line.slice(0, colon);
		const body = colon < 0 ? "" : line.slice(colon + 1);
		const { record } = current;
		if (key === "DA") {
			const [lineText, hitsText] = body.split(",");
			const n = uint(lineText, 1);
			const hits = uint(hitsText);
			if (Number.isNaN(n) || Number.isNaN(hits)) fail(lineNo, `bad DA ${body}`);
			record.lines.set(n, (record.lines.get(n) ?? 0) + hits);
		} else if (key === "FN") {
			const comma = body.indexOf(",");
			const n = uint(body.slice(0, comma), 1);
			const name = body.slice(comma + 1);
			if (comma < 0 || Number.isNaN(n) || name === "")
				fail(lineNo, `bad FN ${body}`);
			if (!record.functions.has(name))
				record.functions.set(name, { line: n, hits: 0 });
		} else if (key === "FNDA") {
			const comma = body.indexOf(",");
			const hits = uint(body.slice(0, comma));
			const name = body.slice(comma + 1);
			const fn = record.functions.get(name);
			if (comma < 0 || Number.isNaN(hits) || !fn)
				fail(lineNo, `bad FNDA ${body}`);
			fn.hits += hits;
		} else if (key === "BRDA") {
			const parts = body.split(",");
			// `-` is a branch never reached; `-<digits>` is the V8 provider's
			// subtraction artifact (header), read as 0.
			const negative = /^-\d+$/.test(parts[3] ?? "");
			const hits = parts[3] === "-" ? null : negative ? 0 : uint(parts[3]);
			if (
				parts.length !== 4 ||
				!parts.slice(0, 3).every((part) => /^\d+$/.test(part)) ||
				(hits !== null && Number.isNaN(hits))
			)
				fail(lineNo, `bad BRDA ${body}`);
			const id = parts.slice(0, 3).join(",");
			const before = record.branches.get(id);
			record.branches.set(
				id,
				hits === null ? (before ?? null) : (before ?? 0) + hits,
			);
		} else if (!["FNF", "FNH", "LF", "LH", "BRF", "BRH"].includes(key)) {
			// The totals are recomputed; any other record kind is not understood.
			fail(lineNo, `unknown record ${key}`);
		}
	}
	if (current)
		throw new LcovError(`${label}: record for ${current.file} not closed`);
	return files;
}

/**
 * @param {Array<Map<string, FileRecord>>} reports
 * @returns {Map<string, FileRecord>}
 */
export function mergeLcov(reports) {
	/** @type {Map<string, FileRecord>} */
	const merged = new Map();
	for (const report of reports) {
		for (const [file, record] of report) {
			let into = merged.get(file);
			if (!into) {
				into = { lines: new Map(), functions: new Map(), branches: new Map() };
				merged.set(file, into);
			}
			for (const [n, hits] of record.lines)
				into.lines.set(n, (into.lines.get(n) ?? 0) + hits);
			for (const [name, fn] of record.functions) {
				const have = into.functions.get(name);
				if (have) have.hits += fn.hits;
				else into.functions.set(name, { ...fn });
			}
			for (const [id, hits] of record.branches) {
				const have = into.branches.get(id);
				into.branches.set(
					id,
					hits === null ? (have ?? null) : (have ?? 0) + hits,
				);
			}
		}
	}
	return merged;
}

/**
 * @param {Map<string, FileRecord>} files
 * @returns {{text: string, lines: {found: number, hit: number}}}
 */
export function formatLcov(files) {
	const out = [];
	let found = 0;
	let hit = 0;
	for (const file of [...files.keys()].sort(byText)) {
		const { lines, functions, branches } = files.get(file);
		out.push("TN:", `SF:${file}`);
		const fns = [...functions].sort((a, b) => a[1].line - b[1].line);
		for (const [name, fn] of fns) out.push(`FN:${fn.line},${name}`);
		for (const [name, fn] of fns) out.push(`FNDA:${fn.hits},${name}`);
		out.push(
			`FNF:${fns.length}`,
			`FNH:${fns.filter(([, fn]) => fn.hits > 0).length}`,
		);
		const sortedLines = [...lines].sort((a, b) => a[0] - b[0]);
		for (const [n, hits] of sortedLines) out.push(`DA:${n},${hits}`);
		const fileHit = sortedLines.filter(([, hits]) => hits > 0).length;
		out.push(`LF:${sortedLines.length}`, `LH:${fileHit}`);
		found += sortedLines.length;
		hit += fileHit;
		const brs = [...branches].sort((a, b) => {
			const [la, ba, ka] = a[0].split(",").map(Number);
			const [lb, bb, kb] = b[0].split(",").map(Number);
			return la - lb || ba - bb || ka - kb;
		});
		for (const [id, hits] of brs) out.push(`BRDA:${id},${hits ?? "-"}`);
		out.push(
			`BRF:${brs.length}`,
			`BRH:${brs.filter(([, hits]) => (hits ?? 0) > 0).length}`,
			"end_of_record",
		);
	}
	return { text: `${out.join("\n")}\n`, lines: { found, hit } };
}

/**
 * Read every shard's report out of the artifact directory.
 *
 * @param {string} shardsDir
 * @returns {Array<{name: string, report: Map<string, FileRecord>}>}
 */
export function readShards(shardsDir) {
	let names;
	try {
		names = readdirSync(shardsDir).sort(byText);
	} catch (error) {
		throw new LcovError(`cannot read ${shardsDir}: ${error.message}`);
	}
	if (names.length === 0) throw new LcovError(`${shardsDir} holds no shard`);
	const found = new Set();
	let total = null;
	for (const name of names) {
		const match = SHARD_ARTIFACT_RE.exec(name);
		if (!match)
			throw new LcovError(`${name} is not a Unit shard coverage artifact`);
		const k = Number(match[1]);
		const n = Number(match[2]);
		if (total !== null && n !== total)
			throw new LcovError(
				`shard artifacts disagree on the count: ${total} and ${n}`,
			);
		total = n;
		if (k < 1 || k > n)
			throw new LcovError(`${name}: shard ${k} is outside 1..${n}`);
		found.add(k);
	}
	if (found.size !== names.length)
		throw new LcovError("a shard artifact appears twice");
	const missing = [];
	for (let k = 1; k <= total; k += 1) if (!found.has(k)) missing.push(k);
	if (missing.length > 0)
		throw new LcovError(
			`missing shard${missing.length > 1 ? "s" : ""} ${missing.join(", ")} of ${total}`,
		);
	return names.map((name) => {
		const file = path.join(shardsDir, name, SHARD_REPORT);
		if (!existsSync(file))
			throw new LcovError(`${name} has no ${SHARD_REPORT}`);
		const report = parseLcov(
			readFileSync(file, "utf8"),
			`${name}/${SHARD_REPORT}`,
		);
		if (report.size === 0)
			throw new LcovError(`${name}/${SHARD_REPORT} names no file`);
		return { name, report };
	});
}

/** `<x>.js` whose `<x>.ts` is a file: the compiled twin of a source. */
function isUnmappedTwin(full) {
	if (!full.endsWith(".js")) return false;
	const source = full.slice(0, -".js".length) + ".ts";
	return existsSync(source) && statSync(source).isFile();
}

/**
 * Rewrite each `SF:` to a path relative to `root` and refuse a path the
 * checkout does not hold.
 *
 * @param {Map<string, FileRecord>} report
 * @param {string} root
 * @param {string[]} [unmapped] when given, an unmapped compiled twin (`<x>.js`
 *   beside a `<x>.ts` in the checkout) is dropped and its path pushed here;
 *   when omitted it is refused like any path that names no file
 * @returns {Map<string, FileRecord>}
 */
export function relativizeToRoot(report, root, unmapped) {
	const base = path.resolve(root);
	/** @type {Map<string, FileRecord>} */
	const out = new Map();
	const missing = [];
	for (const [file, record] of report) {
		const relative = path.isAbsolute(file)
			? path.relative(base, file)
			: path.normalize(file);
		if (
			relative === "" ||
			relative.startsWith("..") ||
			path.isAbsolute(relative)
		)
			throw new LcovError(`${file} is outside ${base}`);
		const posix = relative.split(path.sep).join("/");
		const full = path.join(base, relative);
		if (unmapped && isUnmappedTwin(full)) {
			unmapped.push(posix);
			continue;
		}
		if (!existsSync(full) || !statSync(full).isFile()) missing.push(posix);
		out.set(posix, record);
	}
	if (missing.length > 0)
		throw new LcovError(
			`${missing.length} report path${missing.length > 1 ? "s" : ""} name no file in ${base}: ${missing.slice(0, MISSING_SAMPLE).join(", ")}`,
		);
	return out;
}

/**
 * @param {{root: string, shardsDir: string, out: string}} options
 * @returns {{shards: number, files: number, lines: {found: number, hit: number}, unmapped: string[]}}
 */
export function mergeShards({ root, shardsDir, out }) {
	const shards = readShards(shardsDir);
	const dropped = [];
	const merged = mergeLcov(
		shards.map(({ report }) => relativizeToRoot(report, root, dropped)),
	);
	const { text, lines } = formatLcov(merged);
	mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
	writeFileSync(out, text);
	return {
		shards: shards.length,
		files: merged.size,
		lines,
		unmapped: [...new Set(dropped)].sort(byText),
	};
}

/** @param {string[]} argv */
export function parseArgs(argv) {
	const options = { root: null, shardsDir: null, out: null };
	const flags = { "--root": "root", "--shards": "shardsDir", "--out": "out" };
	for (let index = 0; index < argv.length; index += 2) {
		const key = flags[argv[index]];
		const value = argv[index + 1];
		if (!key) throw new Error(`unknown argument ${argv[index]}`);
		if (value === undefined) throw new Error(`${argv[index]} needs a value`);
		options[key] = value;
	}
	for (const [flag, key] of Object.entries(flags))
		if (options[key] === null) throw new Error(`${flag} is required`);
	return options;
}

function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`merge-lcov: ${error.message}`);
		process.exit(2);
	}
	try {
		const { shards, files, lines, unmapped } = mergeShards(options);
		const percent = lines.found === 0 ? 0 : (100 * lines.hit) / lines.found;
		console.log(
			`merge-lcov: ${shards} shards, ${files} files, ${lines.hit}/${lines.found} lines (${percent.toFixed(1)}%) -> ${options.out}`,
		);
		if (unmapped.length > 0)
			console.log(
				`::warning::merge-lcov: dropped ${unmapped.length} unmapped compiled-twin record(s), so the figure is understated by their hits: ${unmapped.join(", ")}`,
			);
	} catch (error) {
		if (!(error instanceof LcovError)) throw error;
		console.error(`::error::merge-lcov: ${error.message}`);
		process.exit(1);
	}
}

if (isMainModule(import.meta.url)) main();
