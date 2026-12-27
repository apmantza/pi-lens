// The comparison behind the nightly full-suite runs on a non-Linux host (#5981
// windows-latest; #5982 macos-latest reuses it). Those lanes are advisory: a
// red there gates nothing, so the committed known-red baseline is what makes
// the run a signal. A failure the baseline does not name is NEW and is
// reported; a baselined test that no longer fails is reported for removal, so
// the baseline only shrinks on purpose.
//
// Pure: no fs, git, network or process access. scripts/nightly-known-red.mjs
// reads the files and calls in here, so this module is not a workflow writer
// and a test drives it over plain objects.
//
// The input is vitest's JSON report (`--reporter=json`), the same shape
// scripts/lib/test-timeout-headroom.mjs and scripts/test-history-rollup.mjs
// read. The console log needs the ANSI/timestamp/CRLF stripping
// vitest-summary.mjs owns and carries no per-test identity for a skipped test,
// so the CLI reads from it, per shard, only what the JSON report leaves out:
// vitest's own counts, the failed suites and the unhandled errors
// (parseVitestRunRecord). The counts are what the comparison reconciles with.
//
// Row identity: a row names a test file (`file`) or one test of it (`file` +
// `test`, the suite titles and the test title joined by " > "). A file row
// covers every red in that file, a test row only that test. Every row carries
// an `issue` number, a `reason` of at least REASON_MIN_LENGTH characters, or a
// `shape` (an id defined once, with its reason, in the top-level `shapes`
// table, so one cause shared by many files is worded once); a row with none of
// the three is refused, and so is any key this reader does not know (a
// misspelt `issues` is an unowned row, not an extra), a shape the table does
// not define, and a shape no row uses.

import { normalizeTestFile } from "../test-history-rollup.mjs";

/** Platforms that have a nightly full-suite lane and so a baseline file. */
export const NIGHTLY_PLATFORMS = ["windows", "macos"];

export const REASON_MIN_LENGTH = 12;

const ROW_KEYS = new Set([
	"file",
	"test",
	"issue",
	"reason",
	"shape",
	"intermittent",
]);
const TOP_KEYS = new Set(["platform", "rows", "comment", "shapes"]);

/** The baseline file of one platform, repo-relative. Throws for a platform with no lane. */
export function baselinePath(platform) {
	if (!NIGHTLY_PLATFORMS.includes(platform))
		throw new Error(
			`unknown nightly platform ${JSON.stringify(platform)} (expected one of ${NIGHTLY_PLATFORMS.join(", ")})`,
		);
	return `tests/support/${platform}-nightly-known-red.json`;
}

const reasonOk = (text) =>
	typeof text === "string" && text.trim().length >= REASON_MIN_LENGTH;

const FILE_PATTERN = /^tests\/(?:[\w.-]+\/)*[\w.-]+\.test\.tsx?$/;

function validFile(file) {
	return (
		typeof file === "string" &&
		FILE_PATTERN.test(file) &&
		!file.split("/").some((segment) => segment === "." || segment === "..")
	);
}

/**
 * Validate a baseline document. Never throws: `errors` lists every refusal and
 * `rows` holds the rows that parsed, each as `{ id, file, test, issue, reason,
 * shape, intermittent }`.
 */
export function parseBaseline(value, { platform }) {
	const errors = [];
	const rows = [];
	if (!value || typeof value !== "object" || Array.isArray(value))
		return { rows, errors: ["baseline is not a JSON object"] };
	for (const key of Object.keys(value))
		if (!TOP_KEYS.has(key)) errors.push(`unknown top-level key "${key}"`);
	if (value.platform !== platform)
		errors.push(
			`baseline platform is ${JSON.stringify(value.platform)}, expected ${JSON.stringify(platform)}`,
		);
	if (!Array.isArray(value.rows)) {
		errors.push("baseline `rows` is not an array");
		return { rows, errors };
	}
	const shapes = new Map();
	if (value.shapes !== undefined) {
		if (
			!value.shapes ||
			typeof value.shapes !== "object" ||
			Array.isArray(value.shapes)
		)
			errors.push("baseline `shapes` is not an object");
		else
			for (const [id, text] of Object.entries(value.shapes)) {
				if (reasonOk(text)) shapes.set(id, text);
				else
					errors.push(
						`shapes.${id}: must be at least ${REASON_MIN_LENGTH} characters of text`,
					);
			}
	}
	const usedShapes = new Set();
	const seen = new Set();
	for (const [index, row] of value.rows.entries()) {
		const label = `row ${index + 1}`;
		if (!row || typeof row !== "object" || Array.isArray(row)) {
			errors.push(`${label}: not an object`);
			continue;
		}
		const name = typeof row.file === "string" ? row.file : label;
		const problems = [];
		for (const key of Object.keys(row))
			if (!ROW_KEYS.has(key)) problems.push(`unknown key "${key}"`);
		if (!validFile(row.file))
			problems.push(
				"`file` must be a repo-relative posix path to a tests/**/*.test.ts file",
			);
		if (row.test !== undefined && (typeof row.test !== "string" || !row.test))
			problems.push("`test` must be a non-empty string when present");
		const hasIssue = row.issue !== undefined;
		const hasReason = row.reason !== undefined;
		const hasShape = row.shape !== undefined;
		if (!hasIssue && !hasReason && !hasShape)
			problems.push("needs an `issue` number, a `reason` or a `shape`");
		if (hasIssue && !(Number.isInteger(row.issue) && row.issue > 0))
			problems.push("`issue` must be a positive integer");
		if (hasReason && !reasonOk(row.reason))
			problems.push(
				`\`reason\` must be at least ${REASON_MIN_LENGTH} characters of text`,
			);
		if (row.intermittent !== undefined && row.intermittent !== true)
			problems.push("`intermittent` must be true when present");
		if (hasShape && !shapes.has(row.shape))
			problems.push(`shape "${row.shape}" is not defined in \`shapes\``);
		else if (hasShape) usedShapes.add(row.shape);
		const id = row.test === undefined ? row.file : `${row.file} > ${row.test}`;
		if (problems.length === 0 && seen.has(id)) problems.push("duplicate row");
		if (problems.length > 0) {
			errors.push(`${name}: ${problems.join("; ")}`);
			continue;
		}
		seen.add(id);
		rows.push({
			id,
			file: row.file,
			test: row.test,
			issue: row.issue,
			reason: row.reason,
			shape: row.shape,
			intermittent: row.intermittent === true,
		});
	}
	for (const id of shapes.keys())
		if (!usedShapes.has(id))
			errors.push(`shapes.${id}: no row uses this shape; remove it`);
	return { rows, errors };
}

const testLabel = (assertion) =>
	[...(assertion.ancestorTitles ?? []), assertion.title].join(" > ");

// A vitest timeout (a test's own budget or a hook's). Its message names the
// budget, never the cause, and on a loaded shared runner the set of tests that
// miss it moves from night to night. The gate admits the one form the pinned
// vitest emits (run.*.js makeTimeoutError: `<Test|Hook>TimeoutError: <Test|Hook>
// timed out in Nms[ while waiting for X].`, 803 "timed out in Nms" lines
// across the 24 probe logs, none with the `while waiting for` clause) and
// refuses every other spelling as a new failure: the whole first line must
// be that sentence, so an assertion that quotes the text ("expected 'Test timed
// out in 5ms' to equal ...") is not read as a timeout.
const TIMEOUT_MESSAGE =
	/^(?:Test|Hook)TimeoutError: (?:Test|Hook) timed out in \d+ms(?: while waiting for .+)?\.$/;
const isTimeout = (message) => TIMEOUT_MESSAGE.test(message);

const firstLine = (text) =>
	String(text ?? "")
		.split(/\r?\n/, 1)[0]
		.trim()
		.slice(0, 300);

/**
 * Fold one shard into `files` (file -> what ran) and return the failures it
 * carries, with `counted`: how many test files, failed test files and failed
 * tests the gate read, for the caller to hold against vitest's own counts.
 *
 * A failed suite named by the log (a file that never loaded, a file-level
 * hook that threw, or a `describe` whose hook threw, which the JSON report
 * never carries: #6018 CR13) is a failure of its file, whether or not tests
 * of the file failed too: a file whose tests timed out can still carry a real
 * afterAll error (CR4). It is never read as a timeout: a hook timeout is a
 * suite's error, not a test's budget (CR5). The report's own file message
 * stands in only for a file the log names no suite of, and a file the report
 * calls failed with nothing else read is a failure with an empty message.
 */
function observe(report, files, log) {
	const failures = [];
	const failedFiles = new Set();
	const suiteFiles = new Set();
	for (const suite of log?.failedSuites ?? []) {
		const file =
			typeof suite.file === "string" ? normalizeTestFile(suite.file) : null;
		suiteFiles.add(file);
		failedFiles.add(file);
		// A file-level suite reads like the report's own file message: no `suite`.
		failures.push({
			file,
			test: null,
			...(suite.suite === null ? {} : { suite: suite.suite }),
			message: firstLine(suite.message),
			timeout: false,
		});
	}
	let reportFiles = 0;
	let failedTests = 0;
	for (const result of report.testResults) {
		if (!result || typeof result !== "object") continue;
		reportFiles += 1;
		const file = normalizeTestFile(String(result.name ?? ""));
		const entry = files.get(file) ?? {
			tests: new Map(),
			fileFailed: false,
			loaded: false,
		};
		files.set(file, entry);
		const assertions = Array.isArray(result.assertionResults)
			? result.assertionResults
			: [];
		if (assertions.length > 0) entry.loaded = true;
		let anyFailed = false;
		for (const assertion of assertions) {
			if (!assertion || typeof assertion.title !== "string") continue;
			const label = testLabel(assertion);
			entry.tests.set(label, assertion.status);
			if (assertion.status !== "failed") continue;
			anyFailed = true;
			failedTests += 1;
			failedFiles.add(file);
			// A timeout is excused only when EVERY message of the failure is one:
			// a test that times out and then throws in its cleanup carries a second,
			// real error that the first message hides. The report shows the first
			// message that is not a timeout.
			const messages = (
				Array.isArray(assertion.failureMessages)
					? assertion.failureMessages
					: []
			).map(firstLine);
			failures.push({
				file,
				test: label,
				message: messages.find((m) => !isTimeout(m)) ?? messages[0] ?? "",
				timeout: messages.length > 0 && messages.every(isTimeout),
			});
		}
		const message = firstLine(result.message);
		if (suiteFiles.has(file)) entry.fileFailed = true;
		else if (message !== "" || (result.status === "failed" && !anyFailed)) {
			entry.fileFailed = true;
			failedFiles.add(file);
			failures.push({ file, test: null, message, timeout: false });
		}
	}
	return {
		failures,
		counted: { files: reportFiles, failedFiles: failedFiles.size, failedTests },
	};
}

/**
 * The unhandled errors of one shard as failures (#6018 R5). Vitest's JSON
 * report leaves them out; the CLI reads them from the shard's console log
 * (parseVitestRunRecord). Each is a file-level failure of the test file
 * vitest names as its origin, so a file row covers it and the row is not
 * offered for removal while it lasts; one with no named file is always new.
 * Never a timeout.
 */
function unhandled(errors, files) {
	return errors.map((error) => {
		const file =
			typeof error?.file === "string" ? normalizeTestFile(error.file) : null;
		const entry = file === null ? undefined : files.get(file);
		if (entry) entry.fileFailed = true;
		return {
			file,
			test: null,
			message: firstLine(error?.message),
			unhandled: true,
			timeout: false,
		};
	});
}

/**
 * Judge one run against the baseline.
 *
 * `shards` is `[{ name, report, exitCode, log }]` (`report` the parsed vitest
 * JSON, `exitCode` the vitest process status, null when it was not recorded,
 * `log` the shard console's run record from parseVitestRunRecord, null when
 * the log is missing or has no whole summary).
 *
 * The gate does not trust its own readers to have seen every failure: it
 * holds what it read against the counts vitest printed for the shard (test
 * files, failed test files, failed tests, failed suites, unhandled errors),
 * and any difference, either way, is `incomplete` (#6018 CR13, CR14, F3).
 * So is a log with no whole summary, since it has no counts.
 * `expectShards` is how many the workflow started; fewer reports than that, an
 * unreadable report, an exit status vitest does not give (anything but 0 or
 * 1), a non-zero exit with no failing test behind it, and fewer than
 * `minFiles` observed test files are `incomplete` too: the run did not prove
 * what a clean read would claim, and a row is only called gone while nothing
 * is incomplete (a lost shard must not read as "every row in it is fixed").
 *
 * `expectPopulation` (the weekly run, #5981) turns on the population check:
 * each shard carries `population` (`{ runFiles }`, what its own skip list left
 * to run), every shard must carry one, the shards must agree, and the files
 * observed must equal it exactly. A run that leaves files out by a list is
 * only as honest as the count of what it did run: fewer files than the list
 * left is a lost shard, more is a skip list that did not take effect.
 *
 * `maxTimedOut` is the most timed-out tests a clean night may carry (zero
 * when the caller names none): a timeout is never a new failure, so the count
 * is the only thing a hang can move.
 *
 * Statuses: `refused` (the baseline did not parse), `attention` (a new
 * failure, a row to remove, an incomplete run, or more timeouts than the
 * budget) and `clean`.
 */
export function compareToBaseline({
	platform,
	baseline,
	baselineErrors = [],
	shards,
	expectShards,
	minFiles = 0,
	maxTimedOut = 0,
	expectPopulation = false,
}) {
	const verdict = {
		platform,
		status: "clean",
		refused: [...baselineErrors],
		incomplete: [],
		newFailures: [],
		loadOnly: [],
		timedOut: [],
		timeoutBudget: [],
		removable: [],
		stillRed: 0,
		observed: { files: 0, tests: 0, failed: 0 },
	};
	if (baselineErrors.length > 0) {
		verdict.status = "refused";
		return verdict;
	}

	const files = new Map();
	const failures = [];
	for (const shard of shards) {
		const report = shard.report;
		if (
			!report ||
			typeof report !== "object" ||
			!Array.isArray(report.testResults)
		) {
			verdict.incomplete.push(
				`shard ${shard.name}: no readable vitest JSON report`,
			);
			continue;
		}
		const log = shard.log ?? null;
		const { failures: own, counted } = observe(report, files, log);
		if (log === null)
			verdict.incomplete.push(
				`shard ${shard.name}: no vitest log with a whole run summary and nothing after it`,
			);
		else {
			own.push(...unhandled(log.unhandledErrors, files));
			const counts = [
				["test files", log.files, counted.files],
				["failed test files", log.failedFiles, counted.failedFiles],
				["failed tests", log.failedTests, counted.failedTests],
				["failed suites", log.suites, log.failedSuites.length],
				["unhandled errors", log.errors, log.unhandledErrors.length],
			];
			for (const [what, printed, read] of counts)
				if (printed !== read)
					verdict.incomplete.push(
						`shard ${shard.name}: vitest counted ${printed} ${what}, the gate read ${read}`,
					);
		}
		failures.push(...own);
		if (shard.exitCode === null || shard.exitCode === undefined)
			verdict.incomplete.push(`shard ${shard.name}: no exit code recorded`);
		else if (shard.exitCode !== 0 && shard.exitCode !== 1)
			verdict.incomplete.push(
				`shard ${shard.name} exited ${shard.exitCode}, not a vitest verdict (0 or 1)`,
			);
		else if (shard.exitCode !== 0 && own.length === 0)
			verdict.incomplete.push(
				`shard ${shard.name} exited ${shard.exitCode} with no failing test in its report`,
			);
	}
	if (shards.length < expectShards)
		verdict.incomplete.unshift(
			`${shards.length} of ${expectShards} shard results present`,
		);
	if (files.size < minFiles)
		verdict.incomplete.push(
			`${files.size} test files observed, below the floor of ${minFiles}`,
		);
	if (expectPopulation) {
		const counts = new Set();
		for (const shard of shards) {
			const runFiles = shard.population?.runFiles;
			if (Number.isInteger(runFiles) && runFiles >= 0) counts.add(runFiles);
			else
				verdict.incomplete.push(
					`shard ${shard.name}: no population record with a run file count`,
				);
		}
		if (counts.size > 1)
			verdict.incomplete.push(
				`shards disagree on the population: ${[...counts].sort((a, b) => a - b).join(" and ")} files`,
			);
		else if (counts.size === 1) {
			const [runFiles] = counts;
			if (files.size !== runFiles)
				verdict.incomplete.push(
					`${files.size} test files observed, the population holds ${runFiles}`,
				);
		}
	}
	const complete = verdict.incomplete.length === 0;

	verdict.observed = {
		files: files.size,
		tests: [...files.values()].reduce((n, f) => n + f.tests.size, 0),
		failed: failures.length,
	};

	const fileRows = new Set(
		baseline.filter((r) => r.test === undefined).map((r) => r.file),
	);
	const testRows = new Set(
		baseline.filter((r) => r.test !== undefined).map((r) => r.id),
	);
	for (const failure of failures) {
		const covered =
			fileRows.has(failure.file) ||
			(failure.test !== null &&
				testRows.has(`${failure.file} > ${failure.test}`));
		const { timeout, ...record } = failure;
		if (covered) verdict.stillRed += 1;
		else if (timeout) verdict.timedOut.push(record);
		else verdict.newFailures.push(record);
	}
	const byTest = (a, b) =>
		(a.file ?? "").localeCompare(b.file ?? "") ||
		(a.test ?? "").localeCompare(b.test ?? "");
	verdict.newFailures.sort(byTest);
	verdict.timedOut.sort(byTest);
	// A timeout is never new (the set that misses its budget moves nightly), so
	// the count is what is judged: a hang or deadlock shows as a jump. The
	// negated comparison keeps a budget that is not a number (NaN, undefined)
	// from admitting everything.
	if (!(verdict.timedOut.length <= maxTimedOut))
		verdict.timeoutBudget.push(
			`${verdict.timedOut.length} tests timed out, above the budget of ${maxTimedOut}`,
		);

	// A night the gate could not read whole says nothing about whether a row
	// still excuses a failure, so it advises no removal (#6018 B13).
	if (complete)
		for (const row of baseline) {
			const why = removalReason(row, files.get(row.file));
			// An intermittent row stays while its file passes; only a file that is
			// gone from the run is still worth reporting.
			if (why && (!row.intermittent || why === "not-found"))
				verdict.removable.push({
					id: row.id,
					issue: row.issue,
					reason: row.reason,
					shape: row.shape,
					why,
				});
		}

	if (
		verdict.newFailures.length > 0 ||
		verdict.removable.length > 0 ||
		verdict.incomplete.length > 0 ||
		verdict.timeoutBudget.length > 0
	)
		verdict.status = "attention";
	return verdict;
}

/**
 * The unique new-failure files to rerun alone, deterministic by name, cut to
 * `cap`: only a valid repo-relative test path can be rerun, and everything
 * past the cap is returned in `cut` so its failures stay new (#6305). On
 * Windows a case-only spelling is one physical file (#6307 F3): keys fold
 * case-insensitively, keeping the first display spelling.
 */
export function rerunFilesFor(newFailures, cap, { platform } = {}) {
	if (!Number.isInteger(cap) || cap < 0)
		throw new Error("rerun cap must be a non-negative integer");
	const keyOf = (file) => (platform === "windows" ? file.toLowerCase() : file);
	const byKey = new Map();
	for (const failure of newFailures) {
		if (typeof failure?.file !== "string" || !validFile(failure.file)) continue;
		const key = keyOf(failure.file);
		if (!byKey.has(key)) byKey.set(key, failure.file);
	}
	const files = [...byKey.values()].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
	return { files: files.slice(0, cap), cut: files.slice(cap) };
}

/**
 * Apply the alone-rerun outcomes to a verdict (#6305): a new failure whose
 * file passed alone moves to `loadOnly`, while a failing file, a failure with
 * no rerunnable file name, and every file cut by the cap stay in
 * `newFailures`. Only an exact `true` pass moves a file; everything else fails
 * closed and stays new.
 */
export function applyAloneReruns(verdict, { cap, passed = [], platform } = {}) {
	const keyOf = (file) => (platform === "windows" ? file.toLowerCase() : file);
	const passedSet = new Set(
		(Array.isArray(passed) ? passed : [])
			.filter((file) => typeof file === "string")
			.map(keyOf),
	);
	const { files, cut } = rerunFilesFor(verdict.newFailures, cap, { platform });
	const attempted = new Set(files.map(keyOf));
	const loadOnly = [];
	const newFailures = [];
	for (const failure of verdict.newFailures) {
		if (
			typeof failure.file === "string" &&
			attempted.has(keyOf(failure.file)) &&
			passedSet.has(keyOf(failure.file))
		)
			loadOnly.push(failure);
		else newFailures.push(failure);
	}
	const next = {
		...verdict,
		newFailures,
		loadOnly,
		rerun: {
			cap,
			attempted: files,
			passed: files.filter((file) => passedSet.has(keyOf(file))),
			failed: files.filter((file) => !passedSet.has(keyOf(file))),
			cut,
		},
	};
	if (
		next.status === "attention" &&
		next.newFailures.length === 0 &&
		next.incomplete.length === 0 &&
		next.removable.length === 0 &&
		next.timeoutBudget.length === 0
	)
		next.status = "clean";
	return next;
}

/**
 * Does one alone Vitest report prove the reran file ran at least one passing
 * test and no failure (#6307 F1/CR3)? Exit 0 alone is not enough: an
 * all-skipped, todo-only or zero-executed run exits 0. The intended file must
 * also appear in the report, case-insensitively on Windows (#6307 F3).
 */
export function aloneReportProvesPass(report, file, { platform } = {}) {
	if (!report || typeof report !== "object" || Array.isArray(report))
		return false;
	if (report.success !== true) return false;
	if (report.numFailedTests !== 0 || report.numFailedTestSuites !== 0)
		return false;
	if (!Number.isInteger(report.numPassedTests) || report.numPassedTests < 1)
		return false;
	if (!Array.isArray(report.testResults)) return false;
	const same = (name) =>
		platform === "windows"
			? name.toLowerCase() === file.toLowerCase()
			: name === file;
	return report.testResults.some(
		(result) =>
			result &&
			typeof result.name === "string" &&
			same(normalizeTestFile(result.name)) &&
			Array.isArray(result.assertionResults) &&
			result.assertionResults.some(
				(assertion) => assertion?.status === "passed",
			),
	);
}

/** Why a row no longer excuses anything, or undefined while it still does (or cannot be judged). Only a complete night asks. */
function removalReason(row, entry) {
	if (!entry) return "not-found";
	if (row.test === undefined) {
		if (entry.fileFailed) return undefined;
		const statuses = [...entry.tests.values()];
		if (statuses.includes("failed")) return undefined;
		return statuses.includes("passed") ? "passed" : "skipped";
	}
	const status = entry.tests.get(row.test);
	if (status === undefined)
		// A file that never loaded says nothing about its tests.
		return entry.loaded ? "not-found" : undefined;
	if (status === "failed") return undefined;
	return status === "passed" ? "passed" : "skipped";
}

const WHY = {
	passed: "now passes",
	skipped: "now only skips",
	"not-found":
		"is not in the run (renamed, deleted, or left out of the run's population)",
};

/** The Markdown body of the tracking issue and the job summary. */
export function renderReport(
	verdict,
	{ runUrl, limit = 100, scope = "full-suite" } = {},
) {
	const lines = [];
	const head =
		verdict.status === "clean"
			? `The ${verdict.platform} ${scope} run matches its known-red baseline: clean.`
			: `The ${verdict.platform} ${scope} run differs from its known-red baseline.`;
	lines.push(head);
	if (runUrl) lines.push("", `Run: ${runUrl}`);
	const { files, tests, failed } = verdict.observed;
	lines.push(
		"",
		`Observed ${files} test files, ${tests} tests, ${failed} failures (${verdict.stillRed} baselined).`,
	);
	const section = (title, items, render) => {
		if (items.length === 0) return;
		lines.push("", `### ${title} (${items.length})`, "");
		for (const item of items.slice(0, limit)) lines.push(render(item));
		if (items.length > limit)
			lines.push(`- ... ${items.length - limit} more not listed`);
	};
	section("Baseline refused", verdict.refused, (e) => `- ${e}`);
	section("Incomplete run", verdict.incomplete, (e) => `- ${e}`);
	const where = (f) =>
		`${f.file === null ? "no test file named" : `\`${f.file}\``}${f.unhandled ? " (unhandled error)" : f.suite ? ` > ${f.suite} (suite)` : f.test === null ? " (file level)" : ` > ${f.test}`}`;
	section(
		"New failures",
		verdict.newFailures,
		(f) => `- ${where(f)}${f.message ? `: ${f.message}` : ""}`,
	);
	section(
		"Load-only (passed alone)",
		verdict.loadOnly ?? [],
		(f) => `- ${where(f)}${f.message ? `: ${f.message}` : ""}`,
	);
	const cut = verdict.rerun?.cut ?? [];
	if (cut.length > 0)
		lines.push(
			"",
			`Rerun cap (${verdict.rerun.cap}) reached: ${cut.length} file(s) kept as new: ${cut
				.slice(0, limit)
				.map((file) => `\`${file}\``)
				.join(
					", ",
				)}${cut.length > limit ? `, ... ${cut.length - limit} more` : ""}`,
		);
	section(
		"Timed out (not counted as new)",
		verdict.timedOut,
		(f) => `- ${where(f)}`,
	);
	section("Timeouts over the budget", verdict.timeoutBudget, (e) => `- ${e}`);
	section(
		"Baseline rows to remove",
		verdict.removable,
		(r) =>
			`- \`${r.id}\` ${WHY[r.why]} (${r.issue === undefined ? (r.shape ?? r.reason) : `#${r.issue}`})`,
	);
	if (verdict.status !== "clean")
		lines.push(
			"",
			"Fix a new failure, or baseline it with an issue or a reason in the platform's known-red file. Remove each listed row in the same change that fixes it.",
		);
	return `${lines.join("\n")}\n`;
}
