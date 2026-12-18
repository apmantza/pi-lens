// The one reader of Vitest console output (#4087). Every script that parses a
// Vitest transcript (pre-push counts, lane-check, mutate, ci-test-diff, the
// Windows failure count, ci-verdict's red-row label, the CI classifier) asks
// `parseVitestSummary`, so ANSI colour, Actions timestamps and CRLF are
// removed in exactly one place. CI runs Vitest with colour: escape codes split
// `Tests` from its counts and `FAIL` from its file, which read as "no tests"
// or "no red" (#4074, #4075, #4079, #4087). Test any new caller with
// FORCE_COLOR=1 output (AGENTS.md shape 63).
//
// Pure: no GitHub, git or process access, so a script that only reads a
// transcript does not become a workflow writer by importing it.

/** Strips the ANSI color/cursor codes vitest's reporter and GitHub Actions
 * both wrap every line in. Every pattern below matches against the stripped
 * text -- matching raw escape-coded text is what makes log heuristics
 * brittle across reporter versions. */
// Every CSI sequence (colour, cursor), not only `m`: `scripts/ci-verdict.mjs`
// reads job logs through this same helper (#3700).
// oxlint-disable-next-line no-control-regex -- ESC (\x1b) is the literal ANSI escape-sequence lead byte this pattern strips, not accidental input.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(text) {
	return text.replace(ANSI_PATTERN, "");
}

/**
 * Strips the GitHub Actions per-line ISO-8601 timestamp prefix (real log,
 * every line): "2026-08-26T00:09:00.9329487Z  FAIL ...". Every job log
 * fetched from the real API is prefixed this way on EVERY line -- discovered
 * the hard way in review round 2 (V4): a `^\s*` line-start anchor added to
 * fix a different false-positive (BARE_FAIL_LINE matching "FAIL" inside a
 * passing test's own title) broke on the very real fixtures it was meant to
 * keep working, because "FAIL" is never actually the first character on a
 * real log line -- the timestamp is. Applied before any anchored pattern
 * below, so "line start" means "start of content", not "start of the raw
 * line".
 */
const LINE_TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ?/gm;
export function stripLineTimestamps(text) {
	return text.replace(LINE_TIMESTAMP_PREFIX, "");
}

const VITEST_TEST_FILE = /\S+\.(?:test|spec)\.[cm]?[jt]sx?/;

/** Extract Vitest failure-banner identities from an already-normalized log. */
function extractVitestFailureIds(log) {
	const ids = new Set();
	for (const rawLine of log.split("\n")) {
		const line = rawLine.match(/^\s*FAIL\b\s+(.*)$/)?.[1];
		if (!line) continue;
		const fileMatch = line.match(VITEST_TEST_FILE);
		if (!fileMatch) continue;
		const file = fileMatch[0];
		const prefix = line.slice(0, fileMatch.index).trim();
		const project = prefix
			? prefix
					.split(/\s+/)
					.at(-1)
					.replace(/^\|+|\|+$/g, "")
			: "";
		const suffix = line.slice(fileMatch.index + file.length);
		const testName = suffix.match(/^\s*>\s*(.+?)\s*$/)?.[1];
		const id = `${project ? `${project}::` : ""}${file}${testName ? ` › ${testName.replace(/\s+/g, " ")}` : ""}`;
		ids.add(id);
	}
	return [...ids].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
}

// A structural summary line: `Tests` followed by a count and a word (or
// `no tests`), never prose. Vitest prints its summary last, so the LAST such
// line is the run's own; an earlier one is a nested transcript a failing
// assertion quoted (this repo's mutate and pre-push tests do), and prose such
// as `Tests are great` is not a summary at all.
const VITEST_TESTS_LINE =
	/^[ \t]*Tests[ \t]+((?:\d+[ \t]+[a-z]+|no tests).*)$/gm;
const VITEST_FILES_LINE = /^[ \t]*Test Files[ \t]+(\d+[ \t]+[a-z]+.*)$/gm;
// A reporter line naming a failing test FILE: `FAIL <project> <file> > name`
// or the inline `❯ <project> <file> (N tests | M failed)`. A stack frame
// `❯ <file>:5:35` ends in `:line`, which the trailing `\s|\(` rejects.
const VITEST_FAILED_FILE_LINE =
	/^\s*(?:❯|FAIL)\s+(?:\S+\s+)?(\S+?\.test\.tsx?)(?:\s|\()/gm;

// What vitest prints at the end of a run (reportSummary, 5.1.2): the error
// summary (a `⎯ Failed Suites N ⎯` section, a `⎯ Failed Tests N ⎯` section,
// then the unhandled errors), then the counts: `Test Files`, `Tests`,
// `Errors` when there are any, `Start at`, and `Duration` last.
//
// A failed suite (a file, or a `describe` whose hook threw) is printed as one
// ` FAIL  [project] <file> [ <file> ]` or ` FAIL  [project] <file> > <suite>`
// line, then its error. Identical errors share one block under several FAIL
// lines; a suite with two errors gets two blocks, so a suite is counted once.
const FAILED_SUITES = /^⎯+ Failed Suites (\d+) ⎯+$/gm;
const SECTION_AFTER_SUITES = /^⎯+ (?:Failed Tests \d+|Unhandled Errors) ⎯+$/m;
const FAIL_LINE = /^ FAIL +(.*)$/;
const SUITE_NAME =
	/^(?:(?:\|[^|]+\||\S+) +)?(\S+\.test\.[cm]?[jt]sx?)(?: > (.+?))?(?: \(\d+ times\))?(?: \[ \S+ \])?$/;
// The unhandled-error section (printUnhandledErrors): a `⎯ Unhandled Errors ⎯`
// banner, then one `⎯ <type> ⎯` banner per error, its message line first, and
// an origin line after the stack when vitest knows the file. All-`⎯` dividers
// sit inside each error and after the last, so the section runs to the summary.
const UNHANDLED_SECTION = /^⎯+ Unhandled Errors ⎯+$/gm;
const ERROR_BANNER = /^⎯+ .+ ⎯+$/;
const ERROR_ORIGIN = /^This error originated in "([^"]+)" test file\./;
const FILES_TOTAL = /\((\d+)\)\s*$/;
const TESTS_LINE = /^[ \t]*Tests[ \t]+(.*)$/m;
const ERRORS_LINE = /^[ \t]*Errors[ \t]+(\d+)[ \t]+errors?\b/m;
const DURATION_LINE = /^[ \t]*Duration[ \t]+\S.*$/m;
// The only line a whole run prints after `Duration`: the json reporter's.
const KNOWN_TAIL_LINE = /^JSON report written to \S/;

/** The failed suites of the run's own `Failed Suites` section, one per suite. */
function failedSuites(before) {
	const banner = [...before.matchAll(FAILED_SUITES)].at(-1);
	if (!banner) return { count: 0, suites: [] };
	const rest = before.slice(banner.index + banner[0].length);
	const end = rest.search(SECTION_AFTER_SUITES);
	const suites = new Map();
	let waiting = [];
	for (const raw of (end < 0 ? rest : rest.slice(0, end)).split("\n")) {
		const fail = FAIL_LINE.exec(raw.trimEnd());
		if (fail) {
			const name = fail[1].trim();
			// A name this reader does not know keeps its line and a null file:
			// it is still a failed suite, and nobody's row covers it.
			const known = SUITE_NAME.exec(name);
			const suite = suites.get(name) ?? {
				file: known ? known[1] : null,
				suite: known ? (known[2] ?? null) : name,
				message: null,
			};
			suites.set(name, suite);
			waiting.push(suite);
		} else if (waiting.length > 0 && raw.trim()) {
			for (const suite of waiting) suite.message ??= raw.trim();
			waiting = [];
		}
	}
	for (const suite of suites.values()) suite.message ??= "";
	return { count: Number(banner[1]), suites: [...suites.values()] };
}

/** The unhandled errors printed in the run's own section, in order. */
function unhandledErrors(before) {
	const sectionAt = [...before.matchAll(UNHANDLED_SECTION)].at(-1)?.index;
	if (sectionAt === undefined) return [];
	const errors = [];
	let current;
	for (const raw of before.slice(sectionAt).split("\n").slice(1)) {
		const line = raw.trim();
		if (ERROR_BANNER.test(line)) {
			current = { file: null, message: null };
			errors.push(current);
		} else if (current && current.message === null && line)
			current.message = line;
		else if (current && current.file === null)
			current.file = ERROR_ORIGIN.exec(line)?.[1] ?? null;
	}
	for (const error of errors) error.message ??= "";
	return errors;
}

/**
 * Vitest's own record of one run, from its console transcript: the counts it
 * prints last and the failures its error summary names (#6018). The JSON
 * reporter leaves out the unhandled errors and the error of a `describe`
 * whose hook threw, so the console is their only record, and its counts are
 * what a reader of either record must account for.
 *
 * Null unless the transcript ends in a whole summary: the last `Test Files`
 * line with its total, a `Tests` line, and the closing `Duration` line, so a
 * log cut anywhere before that has no counts (#6018 CR14), followed by
 * nothing but blank lines and the json reporter's `JSON report written to`
 * line: any other tail line is a failure printed after the counts (#6018 N1).
 * Every count and section is read from the run's own summary and the text before it, so a
 * transcript a failing test quoted cannot set them. A count the summary
 * omits is zero (vitest prints no `Errors` line and no `N failed` for none).
 * The lists are what was printed: a caller compares their length with the
 * counts, so a section printed short is a mismatch, not a silent gap. The
 * unhandled-error section is read only when the summary counts any.
 *
 * @param {string} output raw console output, coloured or not
 * @returns {{
 *   files: number, failedFiles: number, failedTests: number,
 *   suites: number, errors: number,
 *   failedSuites: { file: string | null, suite: string | null, message: string }[],
 *   unhandledErrors: { file: string | null, message: string }[],
 * } | null}
 */
export function parseVitestRunRecord(output) {
	const text = normalizeVitestOutput(String(output));
	const filesLine = [...text.matchAll(VITEST_FILES_LINE)].at(-1);
	if (filesLine === undefined) return null;
	const summary = text.slice(filesLine.index);
	const files = FILES_TOTAL.exec(filesLine[1])?.[1];
	const testsLine = TESTS_LINE.exec(summary)?.[1];
	if (files === undefined || testsLine === undefined) return null;
	const duration = DURATION_LINE.exec(summary);
	if (duration === null) return null;
	// Vitest closes after `Duration`: a throwing globalSetup teardown prints
	// `error during close` there and exits 1, outside every count above. The
	// tail admits only the known line and blanks; anything else is a failure
	// this record does not hold, so the log has no whole summary (#6018 N1).
	const tail = summary.slice(duration.index + duration[0].length);
	if (
		tail
			.split("\n")
			.some((line) => line.trim() !== "" && !KNOWN_TAIL_LINE.test(line))
	)
		return null;
	const failed = (line) => Number(/(\d+) failed\b/.exec(line)?.[1] ?? 0);
	const before = text.slice(0, filesLine.index);
	const errors = Number(ERRORS_LINE.exec(summary)?.[1] ?? 0);
	const { count: suites, suites: printedSuites } = failedSuites(before);
	return {
		files: Number(files),
		failedFiles: failed(filesLine[1]),
		failedTests: failed(testsLine),
		suites,
		errors,
		failedSuites: printedSuites,
		unhandledErrors: errors === 0 ? [] : unhandledErrors(before),
	};
}

/** A Vitest transcript with ANSI, Actions timestamps and CRLF removed. */
export function normalizeVitestOutput(text) {
	return stripLineTimestamps(stripAnsi(text)).replace(/\r\n?/g, "\n");
}

/**
 * Counts and failure identities of one Vitest transcript. A count is `null`
 * when the transcript does not print it (the reporter omits a zero), so a
 * caller can tell "0" from "no summary".
 *
 * @param {string} output raw console output, coloured or not
 */
export function parseVitestSummary(output) {
	const text = normalizeVitestOutput(String(output));
	const lastLine = (pattern) => [...text.matchAll(pattern)].at(-1)?.[1] ?? "";
	const testsLine = lastLine(VITEST_TESTS_LINE);
	const filesLine = lastLine(VITEST_FILES_LINE);
	const count = (source, pattern) => {
		const value = source.match(pattern)?.[1];
		return value === undefined ? null : Number(value);
	};
	const inLine = (line, word) =>
		count(line, new RegExp(`(\\d+)\\s+${word}\\b`));
	return {
		noTests: /^(?:no tests|0 tests)\b/.test(testsLine),
		testsFailed: inLine(testsLine, "failed"),
		testsPassed: inLine(testsLine, "passed"),
		testsSkipped: inLine(testsLine, "skipped"),
		testsTodo: inLine(testsLine, "todo"),
		failedTestsHeader: count(text, /\bFailed Tests\s+(\d+)\b/i),
		suitesFailed: count(text, /\bFailed Suites\s+(\d+)\b/i),
		filesFailed: inLine(filesLine, "failed"),
		unhandledErrors: count(text, /\bErrors\s+(\d+)\s+error(?:s)?\b/i),
		failureIds: extractVitestFailureIds(text),
		failedFiles: [
			...new Set(
				[...text.matchAll(VITEST_FAILED_FILE_LINE)].map((match) => match[1]),
			),
		],
	};
}
