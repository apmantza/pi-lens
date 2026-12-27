// scripts/lib/skip-census.mjs (#6122 round 6): the rule behind
// `scripts/check-skip-census.mjs`.
//
// The skip gate judges the RUN RESULT, never a source spelling. Every skipped
// test a lane's vitest JSON report carries must match one exact census row
// `{ file, title, lane, reason }`; a row whose test did not skip in a report
// that ran its file is stale; an unreadable or empty report is refused because
// a run that measured nothing is never a pass.
//
// Scope (#6122 round 7): the linux lane judges only skipped tests under
// `tests/scripts/**` (the #6122 population), and a linux census row outside
// that scope is stale; the win32 lane judges every skipped test the Windows
// unit cell reports. Reason: a suite-wide linux census charges every future
// skip anywhere (an opt-in integration case, an absent optional tool, a
// root-only guard) with a census row, coupling this gate to unrelated suites.
//
// Scope (#6122 round 10): `scopeReport` is the one scoped view of a parsed
// report (files, assertions, executed = passed + failed). The census and the
// Windows execution floor both read it. Census identity checks (colliding skip
// titles) apply only to files in scope; structural report checks stay on the
// whole report; a scope with no assertions is a refusal, while an in-scope file
// whose assertions are all skipped is valid evidence.
//
// Pure: no fs, process or network access. The CLI reads the files and prints
// the verdict; tests drive this module over real vitest JSON reports and plain
// fixtures.

export const CENSUS_SCHEMA = 1;
export const SKIP_CENSUS_LANES = Object.freeze(["linux", "win32"]);
export const MIN_REASON_LENGTH = 20;

export class SkipCensusError extends Error {}

const ROW_KEYS = new Set(["file", "title", "lane", "reason"]);
const TOP_KEYS = new Set(["schema", "comment", "rows"]);
const FILE_PATTERN = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.test\.tsx?$/;
const LINUX_SCOPE_PREFIX = "tests/scripts/";
const REPORT_STATUSES = new Set([
	"passed",
	"failed",
	"skipped",
	"pending",
	"todo",
]);
const SKIPPED_STATUSES = new Set(["skipped", "pending", "todo"]);

function isNonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0;
}

function isNormalizedCensusPath(value) {
	if (typeof value !== "string" || value.length === 0) return false;
	if (value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value))
		return false;
	if (
		value
			.split("/")
			.some((segment) => segment === "" || segment === "." || segment === "..")
	)
		return false;
	return FILE_PATTERN.test(value);
}

function inLaneScope(file, lane) {
	return lane !== "linux" || file.startsWith(LINUX_SCOPE_PREFIX);
}

function isAbsolutePathSpelling(value) {
	return value.startsWith("/") || /^[A-Za-z]:\//.test(value);
}

function normalizeRelativeReportPath(relativePath, rawName) {
	const segments = relativePath.split("/");
	if (
		/^[A-Za-z]:/.test(relativePath) ||
		segments.length === 0 ||
		segments.some(
			(segment) => segment === "" || segment === "." || segment === "..",
		)
	)
		return {
			error: `report file ${JSON.stringify(rawName)} is not a normalized path relative to the run root`,
		};
	return { file: segments.join("/") };
}

function resolveReportFile(rawName, root) {
	const posixName = rawName.replaceAll("\\", "/");
	if (!isAbsolutePathSpelling(posixName))
		return normalizeRelativeReportPath(posixName, rawName);
	if (typeof root !== "string" || root.trim().length === 0)
		return {
			error: `report file ${JSON.stringify(rawName)} is absolute and no run root is set`,
		};
	const posixRootRaw = root.replaceAll("\\", "/");
	if (!isAbsolutePathSpelling(posixRootRaw))
		return {
			error: `report root ${JSON.stringify(root)} is not an absolute path`,
		};
	const posixRoot =
		posixRootRaw === "/" ? "/" : posixRootRaw.replace(/\/+$/, "");
	const caseInsensitive = /^(?:[A-Za-z]:\/|\/\/)/.test(posixRoot);
	const compareName = caseInsensitive ? posixName.toLowerCase() : posixName;
	const compareRoot = caseInsensitive ? posixRoot.toLowerCase() : posixRoot;
	const prefix = compareRoot === "/" ? "/" : `${compareRoot}/`;
	if (!compareName.startsWith(prefix))
		return {
			error: `report file ${JSON.stringify(rawName)} is outside root ${JSON.stringify(root)}`,
		};
	return normalizeRelativeReportPath(posixName.slice(prefix.length), rawName);
}

export function testTitle(assertion) {
	return [...(assertion?.ancestorTitles ?? []), assertion?.title ?? ""].join(
		" > ",
	);
}

/**
 * Validate a census document. Never throws: `errors` lists every refusal and
 * `rows` holds the parsed rows. A malformed census is a refusal at the caller,
 * not a skip silently admitted.
 */
export function parseCensus(value) {
	const errors = [];
	const rows = [];
	if (!value || typeof value !== "object" || Array.isArray(value))
		return { rows, errors: ["census is not a JSON object"] };
	for (const key of Object.keys(value))
		if (!TOP_KEYS.has(key)) errors.push(`unknown top-level key "${key}"`);
	if (value.schema !== CENSUS_SCHEMA)
		errors.push(
			`census schema is ${JSON.stringify(value.schema)}, expected ${CENSUS_SCHEMA}`,
		);
	if (value.comment !== undefined && !isNonEmptyString(value.comment))
		errors.push("`comment` must be a non-empty string when present");
	if (!Array.isArray(value.rows)) {
		errors.push("census `rows` is not an array");
		return { rows, errors };
	}
	const seen = new Set();
	for (const [index, row] of value.rows.entries()) {
		const label = `row ${index + 1}`;
		if (!row || typeof row !== "object" || Array.isArray(row)) {
			errors.push(`${label}: not an object`);
			continue;
		}
		const problems = [];
		for (const key of Object.keys(row))
			if (!ROW_KEYS.has(key)) problems.push(`unknown key "${key}"`);
		if (!isNormalizedCensusPath(row.file))
			problems.push(
				"`file` must be a normalized repo-relative posix path to a tests/**/*.test.ts(x) file with no empty, `.`, `..`, absolute, drive or backslash component",
			);
		if (!isNonEmptyString(row.title))
			problems.push("`title` must be a non-empty string");
		if (!SKIP_CENSUS_LANES.includes(row.lane))
			problems.push(`\`lane\` must be one of ${SKIP_CENSUS_LANES.join(", ")}`);
		if (
			!isNonEmptyString(row.reason) ||
			row.reason.trim().length < MIN_REASON_LENGTH ||
			!/#\d+/.test(row.reason)
		)
			problems.push(
				`\`reason\` must name an issue (#N) and be at least ${MIN_REASON_LENGTH} characters`,
			);
		if (problems.length === 0) {
			const id = `${row.lane}\0${row.file}\0${row.title}`;
			if (seen.has(id)) problems.push("duplicate row");
			seen.add(id);
		}
		if (problems.length > 0) {
			const name = isNonEmptyString(row.file) ? row.file : label;
			errors.push(`${name}: ${problems.join("; ")}`);
			continue;
		}
		rows.push({
			file: row.file,
			title: row.title,
			lane: row.lane,
			reason: row.reason,
		});
	}
	return { rows, errors };
}

/**
 * Read one lane's vitest JSON report. Returns the per-file test statuses and
 * the skipped assertions it carries; `error` is set when the report is not a
 * readable vitest report or measured zero tests (row 5).
 */
export function readReport(report, options = {}) {
	if (!report || typeof report !== "object" || Array.isArray(report))
		return { error: "report is not a JSON object" };
	if (!Array.isArray(report.testResults))
		return { error: "report has no testResults array" };
	const root =
		typeof report.root === "string" && report.root.trim().length > 0
			? report.root
			: options.root;
	const files = new Map();
	const skipped = [];
	let assertions = 0;
	for (const [entryIndex, result] of report.testResults.entries()) {
		if (!result || typeof result !== "object" || Array.isArray(result))
			return { error: `report testResults[${entryIndex}] is not an object` };
		if (!isNonEmptyString(result.name))
			return {
				error: `report testResults[${entryIndex}] has no string name`,
			};
		if (!Array.isArray(result.assertionResults))
			return {
				error: `report file ${result.name} has no assertionResults array`,
			};
		const resolved = resolveReportFile(result.name, root);
		if (resolved.error) return { error: resolved.error };
		const file = resolved.file;
		const entries = files.get(file) ?? [];
		files.set(file, entries);
		for (const [
			assertionIndex,
			assertion,
		] of result.assertionResults.entries()) {
			if (
				!assertion ||
				typeof assertion !== "object" ||
				Array.isArray(assertion)
			)
				return {
					error: `report file ${file} assertionResults[${assertionIndex}] is not an object`,
				};
			if (!isNonEmptyString(assertion.title))
				return {
					error: `report file ${file} assertionResults[${assertionIndex}] has no string title`,
				};
			if (
				!Array.isArray(assertion.ancestorTitles) ||
				assertion.ancestorTitles.some((name) => typeof name !== "string")
			)
				return {
					error: `report assertion ${file} > ${assertion.title} has no string ancestorTitles array`,
				};
			const title = testTitle(assertion);
			const status = assertion.status;
			if (!REPORT_STATUSES.has(status)) {
				const seen =
					typeof status === "string"
						? `unknown status ${JSON.stringify(status)}`
						: "missing status";
				return {
					error: `report assertion ${file} > ${title} has ${seen}; expected passed, failed, skipped, pending or todo`,
				};
			}
			assertions += 1;
			entries.push({ title, status });
			if (SKIPPED_STATUSES.has(status)) skipped.push({ file, title, status });
		}
	}
	if (files.size === 0) return { error: "report is empty (no test files)" };
	if (assertions === 0)
		return { error: "report is empty (no test assertions)" };
	return { files, assertions, skipped };
}

/**
 * Return the report's scoped view: files (and their title -> status map),
 * assertion count, and executed count (passed + failed), optionally limited to
 * the supplied file subset. Census identity checks apply only to files in the
 * view, and an empty scope (no test assertions) refuses rather than reading
 * clean with zero files.
 */
export function scopeReport(parsed, subset) {
	if (!parsed || typeof parsed !== "object")
		return { error: "report is not parsed" };
	if (parsed.error) return { error: parsed.error };
	if (!(parsed.files instanceof Map)) return { error: "report is not parsed" };
	const scope =
		subset === undefined || subset === null
			? null
			: subset instanceof Set
				? subset
				: new Set(subset);
	const files = new Map();
	const skipped = [];
	let assertions = 0;
	let executed = 0;
	for (const [file, entries] of parsed.files) {
		if (scope && !scope.has(file)) continue;
		const seen = new Map();
		const titles = new Map();
		for (const entry of entries) {
			const { title, status } = entry;
			if (
				seen.has(title) &&
				(SKIPPED_STATUSES.has(status) || SKIPPED_STATUSES.has(seen.get(title)))
			)
				return {
					error: `report file ${file} has colliding assertion titles ${JSON.stringify(title)}; identities involving a skip must have distinct joined titles`,
				};
			seen.set(title, status);
			titles.set(title, status);
			assertions += 1;
			if (status === "passed" || status === "failed") executed += 1;
			if (SKIPPED_STATUSES.has(status)) skipped.push({ file, title, status });
		}
		files.set(file, titles);
	}
	if (assertions === 0)
		return { error: "report has no test assertions in scope" };
	return { files, assertions, executed, skipped };
}

/**
 * Judge one report against the census for `lane`.
 *
 * `files` is the set of test files the shard ran. A census row for this lane is
 * stale only when its file appears in the report and its title is not skipped
 * there (row 6: a file the shard did not run cannot judge its rows).
 */
export function judgeReport({
	report,
	lane,
	census,
	label = "report",
	censusErrors = [],
	root,
	scopeFiles,
}) {
	const findings = [];
	const result = {
		lane,
		label,
		findings,
		unlisted: [],
		stale: [],
		skippedCount: 0,
		fileCount: 0,
		censusRows: census.length,
	};
	if (!SKIP_CENSUS_LANES.includes(lane)) {
		findings.push(`unknown lane ${JSON.stringify(lane)}`);
		return result;
	}
	for (const error of censusErrors) findings.push(`census refused: ${error}`);
	if (findings.length > 0) return result;

	const parsed = readReport(report, { root });
	if (parsed.error) {
		findings.push(`${label}: ${parsed.error}`);
		return result;
	}
	const scoped = scopeReport(parsed, scopeFiles);
	if (scoped.error) {
		findings.push(`${label}: ${scoped.error}`);
		return result;
	}
	const judgedFiles = scoped.files;
	result.fileCount = judgedFiles.size;
	const judgedSkipped = scoped.skipped.filter((skip) =>
		inLaneScope(skip.file, lane),
	);
	result.skippedCount = judgedSkipped.length;

	const rowsByKey = new Map();
	for (const row of census) {
		if (row.lane !== lane) continue;
		rowsByKey.set(`${row.file}\0${row.title}`, row);
	}
	for (const skip of judgedSkipped) {
		if (!rowsByKey.has(`${skip.file}\0${skip.title}`)) {
			const line = `unlisted skip [${lane}] ${skip.file} > ${skip.title}`;
			result.unlisted.push(line);
			findings.push(line);
		}
	}
	const skippedByFile = new Map();
	for (const skip of judgedSkipped) {
		const set = skippedByFile.get(skip.file) ?? new Set();
		set.add(skip.title);
		skippedByFile.set(skip.file, set);
	}
	for (const row of census) {
		if (row.lane !== lane) continue;
		if (!inLaneScope(row.file, lane)) {
			const line = `stale census row [${lane}] ${row.file} > ${row.title} (outside ${lane} scope ${LINUX_SCOPE_PREFIX}**)`;
			result.stale.push(line);
			findings.push(line);
			continue;
		}
		if (!judgedFiles.has(row.file)) continue;
		if (skippedByFile.get(row.file)?.has(row.title)) continue;
		const line = `stale census row [${lane}] ${row.file} > ${row.title}`;
		result.stale.push(line);
		findings.push(line);
	}
	return result;
}

export function formatSummary(verdict, { clean }) {
	const counts = `${verdict.fileCount} files, ${verdict.skippedCount} skipped, ${verdict.censusRows} census rows`;
	if (clean)
		return `skip-census: clean (${verdict.lane}, ${verdict.label}; ${counts})`;
	return `skip-census: refused (${verdict.lane}, ${verdict.label}; ${counts}; ${verdict.findings.length} finding(s))`;
}
