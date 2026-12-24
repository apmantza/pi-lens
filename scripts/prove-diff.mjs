#!/usr/bin/env node
/**
 * scripts/prove-diff.mjs (#5854) -- the per-PR proof, in one report.
 *
 *   node scripts/prove-diff.mjs [--base origin/master] [--json out.json]
 *     [--revert-only | --mutate-only] [--accept <test file>=<reason>]...
 *     [--budget-minutes N] [--max-files N] [--test-timeout-minutes N]
 *     [--mutate-slack-minutes N] [--deadline-minutes N]
 *
 * Revert half (red-first). Cuts a detached tree at HEAD, restores every
 * changed path outside `tests/` from the merge base, in the index as on disk
 * (an added path leaves both), builds (`npm run build`, then `build:dist` when
 * the tree declares it, because tests and scripts/lib import `dist/`, #6062),
 * and runs only the changed test files. Everything under `tests/` stays at
 * HEAD, helpers and fixtures included. Per changed test file:
 *   failed        a case failed on the reverted tree, and that case passes at
 *                 HEAD in the same scratch setup, with the file green there:
 *                 the file proves the change
 *   red_at_head   it failed on the reverted tree but is red at HEAD too, so the
 *                 red is the scratch tree's doing: a finding
 *   compile_only  the reverted tree did not build, or the file did not load:
 *                 no case ran, so it proves nothing
 *   still_passes  every case passed on the reverted tree: a finding
 * The unit is the file. A modified file is `failed` when any case fails; the
 * report lists its passed and failed case names and the first failure.
 *
 * HEAD control. Each `failed` file runs once at HEAD, in the HEAD tree the
 * mutate half uses (one build, shared); with `--revert-only` that tree is cut
 * for the control alone, and only when some file is `failed`. Each tree's
 * children get their own empty tmp, home and data dir. A case confirms only
 * when its title names one case in each run.
 *
 * Mutate half. Runs the HEAD tree's own `scripts/stryker-diff.mjs` over the
 * diff in that detached tree (never in place, #3180) and lists the surviving
 * mutants under `mutate.survivors`. Survivors are advisory: they do not change
 * the exit code. A run that evaluated nothing (`zero_mutants`), fewer mutants
 * than it measured (`incomplete`) or was cut short (`partial`) is not a clean
 * pass: the classification is the renderer's (#3592) and the closing line says
 * `not clean`. So is a run with a limit (`mutate.limits`): a range sample, a
 * file or test cap, a file with no covering test, a test the driver left out
 * because it failed the dry run without the diff reaching it (#6062), or a
 * report field this tool does not know. `--mutate-slack-minutes` (default 15)
 * is a test seam for the backstop past the driver's own budget; a value too
 * small for the driver to finish fails safe as `tool_failure` (exit 1), never
 * as a pass.
 *
 * Deadline (#5182). `--deadline-minutes N` bounds the whole run from process
 * start, so a CI job has one number that holds. The revert half goes first and
 * takes what it needs: a lock wait, a build or a test run the deadline ends is a tool
 * failure (exit 1). The mutate half gets what is left, less its slack, and
 * never more than its own budget. With under a minute left it is `not_run`,
 * which reads `not clean`: the report says what was not proven.
 *
 * Who is judged (#6254). Red-first proves a bug fix, so the verdict above
 * counts only for a PR that is one: the title starts `fix`, or the body closes
 * an issue labelled `bug` (scripts/lib/prove-diff-pr.mjs reads both from the
 * CI pull_request event and the API). A PR known to be something else, a
 * conventional title type other than `fix` that closes no bug, is `not judged`:
 * the report prints and the exit is 0. Anything the tool cannot read is judged.
 * A `still_passes` file the PR body lists as `Control: <test file>: <reason>`
 * (a reason of 8+ characters) is accepted as a control; any other `Control:`
 * line, and a control with no reason, is not.
 *
 * Exit 0: every changed test file is `failed` (or accepted, or none changed),
 * or the PR is not judged, or the mutation half could not run (`inconclusive`:
 * a Stryker dry run or tool failure is no evidence about the diff); the closing
 * line says `clean` only when every half was conclusive.
 * Exit 2: a judged PR has a file that is `still_passes`, `red_at_head` or
 * `compile_only` with no accepted reason.
 * Exit 1: a tool failure (bad usage, unknown base, uncommitted tracked edits,
 * a refused `git worktree add`, a build or runner of the revert half that timed
 * out or never ran to an exit, a vitest exit its rows do not explain, no
 * report); it outranks 2 because the report is then incomplete. A signal exits
 * 128 + the signal number.
 *
 * Every run prints one `prove-diff-verdict: {json}` line, last before the
 * closing line, with the verdict and its cause, so the fires can be counted
 * from the job logs (#6254).
 *
 * Every exit path removes both detached trees; a SIGKILLed run is reaped by the
 * next one (scripts/lib/scratch-worktree.mjs).
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { classifyMutationReport } from "./lib/mutation-report-render.mjs";
import { CONTROL_SYNTAX, readPrContext } from "./lib/prove-diff-pr.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./lib/scratch-dir.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import {
	buildTree,
	createGroupRunner,
	Interrupted,
	materializeTree,
	reapStaleRuns,
	removeWorktree,
} from "./lib/scratch-worktree.mjs";
import { MUTATION_BUDGET_MINUTES } from "./lib/stryker-diff.mjs";
import { acquireSharedSlot } from "./lib/suite-lock.mjs";

export const EXIT = { OK: 0, TOOL: 1, FINDING: 2 };

const PREFIX = "pi-lens-prove-diff-";
const TREE = "tree";
const USAGE =
	"usage: node scripts/prove-diff.mjs [--base ref] [--json file] [--revert-only|--mutate-only] [--accept <test file>=<reason>]... [--budget-minutes N] [--max-files N] [--test-timeout-minutes N] [--mutate-slack-minutes N] [--deadline-minutes N]";
const BUILD_TIMEOUT_MS = 20 * 60_000;
// How much of a failed driver's console the report keeps (#6062): the runner
// holds the last 4000 characters, and the dry-run failure excerpt is written last.
const DRIVER_OUTPUT_CHARS = 3500;
// The driver bounds itself by its own budget; the slack past it is the backstop.
const MUTATE_SLACK_MINUTES = 15;
// Below this the driver cannot finish its own dry run, so it does not start.
const MIN_MUTATE_MINUTES = 1;
const SURVIVOR_STATUSES = new Set(["Survived", "NoCoverage"]);
const PASSED_SHOWN = 10;
const MAX_TIMER_MS = 2 ** 31 - 1;

class ToolFailure extends Error {}

/** A changed test file: Vitest collects `tests/**\/*.test.ts` and skips the
 *  fixtures tree. Anything else under `tests/` is a helper and stays at HEAD. */
export function isTestFile(path) {
	return /^tests\/(?!fixtures\/).+\.test\.ts$/.test(path);
}

/**
 * Rows of `git diff --name-status -z --no-renames`: `STATUS NUL path NUL ...`.
 * Only the five statuses a rename-free diff holds are admitted; anything else
 * is a tool failure, never a guess.
 */
export function parseNameStatus(text) {
	const fields = text.split("\0");
	if (fields.at(-1) === "") fields.pop();
	if (fields.length % 2 !== 0)
		throw new ToolFailure("unreadable git name-status output");
	const rows = [];
	for (let index = 0; index < fields.length; index += 2) {
		const status = fields[index];
		if (!["A", "M", "D", "T"].includes(status))
			throw new ToolFailure(
				`unrecognized change status ${JSON.stringify(status)} for ${fields[index + 1]}`,
			);
		rows.push({ status, path: fields[index + 1] });
	}
	return rows;
}

/** Test files to prove, and the paths to revert: everything outside `tests/`. */
export function classifyChanges(rows) {
	const tests = rows
		.filter((row) => row.status !== "D" && isTestFile(row.path))
		.map((row) => row.path);
	const sources = rows.filter((row) => !row.path.startsWith("tests/"));
	return { tests, sources };
}

/** Titles more than one case of a file bears, whatever each case's status. */
function repeatedNames(cases) {
	const seen = new Set();
	const repeated = new Set();
	for (const { fullName } of cases)
		(seen.has(fullName) ? repeated : seen).add(fullName);
	return repeated;
}

/**
 * The verdict of one test file from its vitest JSON entry. `undefined` entry
 * means vitest reported nothing for the file, which the caller refuses.
 */
export function verdictOf(entry) {
	const cases = entry.assertionResults ?? [];
	const failed = cases.filter((one) => one.status === "failed");
	const passed = cases.filter((one) => one.status === "passed");
	const counts = { passed: passed.length, failed: failed.length };
	const message = (entry.message ?? "").trim().split("\n")[0];
	const firstFailure = (failed[0]?.failureMessages?.[0] ?? entry.message ?? "")
		.trim()
		.split("\n")[0];
	// A hook that fails after cases ran is a red the change caused as much as a
	// failed case is; only a file where no case ran proves nothing.
	if (failed.length || (entry.status === "failed" && passed.length)) {
		const repeated = repeatedNames(cases);
		return {
			verdict: "failed",
			...counts,
			failedNames: failed.map((one) => one.fullName),
			passedNames: passed.map((one) => one.fullName),
			...(repeated.size ? { repeatedNames: [...repeated] } : {}),
			...(firstFailure ? { firstFailure } : {}),
		};
	}
	if (entry.status === "failed")
		return {
			verdict: "compile_only",
			...counts,
			detail: message || "the file failed to load; no case ran",
		};
	return {
		verdict: "still_passes",
		...counts,
		...(passed.length ? {} : { detail: "no case executed" }),
	};
}

/** Survivors of a Stryker report, in the diff's own (TypeScript) coordinates. */
export function survivorsOf(report) {
	const rows = [];
	for (const [fileName, file] of Object.entries(report.files ?? {})) {
		for (const mutant of file.mutants ?? []) {
			if (!SURVIVOR_STATUSES.has(mutant.status)) continue;
			rows.push({
				file: mutant.tsLocation?.fileName ?? fileName,
				line: mutant.tsLocation?.line ?? mutant.location?.start?.line ?? null,
				status: mutant.status,
				mutator: mutant.mutatorName ?? null,
				original: mutant.original ?? null,
				replacement: mutant.replacement ?? null,
			});
		}
	}
	return rows.sort(
		(a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
	);
}

/** A list field: complete when empty, else a limit naming its members. */
const listed = (label) => (value) => {
	if (!Array.isArray(value)) return undefined;
	if (value.length === 0) return null;
	// A reason says why the run left the file out; a reader of the limit line
	// needs it, as the renderer's own table shows it (#6062).
	const items = value.map((one) => {
		if (typeof one === "string") return one;
		const file = String(one?.file ?? JSON.stringify(one));
		return typeof one?.reason === "string" ? `${file} (${one.reason})` : file;
	});
	return { label: `${value.length} ${label}`, items };
};

/**
 * Every field the driver's report meta carries, by what it says about how much
 * of the diff the run covered. `null`: descriptive, never a limit. A judge
 * returns `null` when the run covered everything on its axis, a limit when it
 * did not, and `undefined` for a value it does not recognize. A field this
 * table does not name, and a value its judge does not recognize, is a limit
 * too: a reader that cannot tell what a field means cannot call the run
 * complete (#5870: three rounds each found one more field a per-field caveat
 * had missed). An absent or null field is an axis the driver did not record.
 */
const META_FIELDS = {
	generatedAt: null,
	base: null,
	headSha: null,
	budgetMinutes: null,
	maxFiles: null,
	totalMaxFiles: null,
	maxRanges: null,
	measuredTotalMutants: null,
	filesSelected: null,
	testsRun: null,
	counts: null,
	score: null,
	rangesTotal: null,
	rangesEvaluated: null,
	shardIndex: null,
	// The status already says the run is short (`partial`, `zero_mutants`).
	partial: null,
	zeroMutants: null,
	// Reused results belong to the same code: the driver keys reuse on content.
	incremental: null,
	// Changed lines that compile to no code: nothing there to mutate.
	filesNoMutableLines: null,
	rangesSampled: (sampled, meta) => {
		if (sampled === false) return null;
		if (sampled !== true) return undefined;
		return {
			label: `sampled ${meta.rangesEvaluated ?? "?"} of ${meta.rangesTotal ?? "?"} ranges`,
		};
	},
	filesSkippedOverCap: listed("file(s) over the file cap"),
	filesUncovered: listed("file(s) with no covering test"),
	filesNoSourceMap: listed("file(s) with no source map"),
	testsExcluded: listed("test file(s) excluded"),
	// A failure drop, not a registry exclusion: the reader must tell them apart.
	testsDroppedAfterFailure: listed(
		"test file(s) dropped after failing the dry run",
	),
	testSelection: (selection) => {
		const dropped = selection?.dropped;
		const overBudget = selection?.overBudget ?? 0;
		if (!Number.isInteger(dropped) || !Number.isInteger(overBudget))
			return undefined;
		const labels = [];
		if (dropped > 0) labels.push(`${dropped} test(s) dropped by the test cap`);
		if (overBudget > 0)
			labels.push(`${overBudget} test(s) dropped by the runtime cap`);
		return labels.length ? labels.map((label) => ({ label })) : null;
	},
	shardCount: (count, meta) => {
		if (count === 1) return null;
		if (!Number.isInteger(count) || count < 1) return undefined;
		return { label: `shard ${(meta.shardIndex ?? 0) + 1} of ${count}` };
	},
	dryRunTimeout: () => ({ label: "the dry run timed out" }),
};

/** What the run left out, from every field of the report meta. */
function limitsOf(meta) {
	const limits = [];
	for (const [field, value] of Object.entries(meta)) {
		if (!Object.hasOwn(META_FIELDS, field)) {
			limits.push({ label: `unrecognized report field ${field}` });
			continue;
		}
		const judge = META_FIELDS[field];
		if (!judge || value === null || value === undefined) continue;
		const limit = judge(value, meta);
		if (limit === undefined)
			limits.push({ label: `unrecognized ${field} value` });
		else if (limit) limits.push(...[limit].flat());
	}
	return limits;
}

/**
 * What an `ok` report must state for `clean` to mean full coverage: every
 * judged extent field present (the driver's ok path writes them all; only
 * `dryRunTimeout` is absent when nothing timed out), every range evaluated
 * unless it says it sampled, and at least one test run (#5870 F12). A missing
 * field or a shortfall is a limit: `clean` needs positive proof, not the
 * absence of a known gap.
 */
const OK_REQUIRED = [
	...Object.keys(META_FIELDS).filter(
		(field) => META_FIELDS[field] && field !== "dryRunTimeout",
	),
	"rangesTotal",
	"rangesEvaluated",
	"testsRun",
];
function okCoverageGaps(meta) {
	const gaps = [];
	const missing = OK_REQUIRED.filter((field) => meta[field] == null);
	if (missing.length)
		gaps.push({
			label: `${missing.length} coverage field(s) missing from the report`,
			items: missing,
		});
	const { rangesEvaluated: done, rangesTotal: total } = meta;
	if (
		meta.rangesSampled !== true &&
		done != null &&
		total != null &&
		!(Number.isInteger(done) && done === total)
	)
		gaps.push({ label: `evaluated ${done} of ${total} ranges, unsampled` });
	if (meta.testsRun != null) {
		if (!Array.isArray(meta.testsRun))
			gaps.push({ label: "unrecognized testsRun value" });
		else if (meta.testsRun.length === 0) gaps.push({ label: "no test ran" });
	}
	return gaps;
}

/**
 * The `mutate` section from the driver's exit status and its report.
 * `driverStatus` is the driver's exit code; null means it was killed.
 */
export function summarizeMutation(driverStatus, report) {
	const meta = report?.piLensMutationDiff;
	// A meta that is not a non-empty plain object describes no run (#5870 F12).
	if (
		meta &&
		(typeof meta !== "object" ||
			Array.isArray(meta) ||
			Object.keys(meta).length === 0)
	)
		return {
			status: "tool_failure",
			reason:
				"the mutation report's piLensMutationDiff is not a non-empty object",
			survivors: [],
		};
	if (!meta)
		return {
			status: "tool_failure",
			reason: "the driver wrote no mutation report",
			survivors: [],
		};
	// The renderer's own verdict on the report (#3592), never a second one here.
	const classified = classifyMutationReport(report);
	const common = {
		// The diff the driver mutated, so a reader can match the survivors to it.
		base: meta.base ?? null,
		headSha: meta.headSha ?? null,
		counts: classified.counts,
		score: meta.score ?? null,
		rangesTotal: meta.rangesTotal ?? null,
		rangesEvaluated: meta.rangesEvaluated ?? null,
		rangesSampled: meta.rangesSampled ?? false,
		testsRun: (meta.testsRun ?? []).length,
		limits: limitsOf(meta),
		survivors: survivorsOf(report),
	};
	// A budget kill exits non-zero but leaves real results: partial, not failure.
	if (meta.partial)
		return { status: "partial", reason: meta.partial.reason, ...common };
	if (driverStatus !== 0)
		return {
			status: "tool_failure",
			reason: meta.zeroMutants?.reason ?? `the driver exited ${driverStatus}`,
			...common,
		};
	if (classified.zeroMutants)
		return {
			status: "zero_mutants",
			reason: classified.zeroMutants.reason,
			...common,
		};
	if (classified.evaluatedMismatch)
		return {
			status: "incomplete",
			reason: `${classified.total} mutant(s) were evaluated but the dry run measured ${meta.measuredTotalMutants}, and the report carries no partial explanation`,
			...common,
		};
	return {
		status: "ok",
		...common,
		limits: [...common.limits, ...okCoverageGaps(meta)],
	};
}

/**
 * A PR is judged unless its metadata says it is not a bug fix (#6254); a report
 * with no `pr` is judged, so a caller that never read the PR fails closed.
 */
const isJudged = (report) => report.pr?.judged !== false;

/** Test files with an open finding: no `failed` verdict and no accepted reason. */
const openTests = (report) =>
	(report.revert?.tests ?? []).filter(
		(test) => test.verdict !== "failed" && !test.accepted,
	);

/**
 * Fold the halves into the exit code. A revert-half tool failure outranks a
 * finding, because the report is then incomplete. A mutate-half tool failure
 * (a Stryker dry run or the driver failing) is no evidence about the diff, so
 * it is `inconclusive`, never red: it moves no exit. A PR that is not judged
 * has no verdict to fail: only a setup failure, which throws before here, is
 * exit 1 for it.
 */
export function decideExit(report) {
	if (!isJudged(report)) return EXIT.OK;
	if (report.revert?.status === "tool_failure") return EXIT.TOOL;
	return openTests(report).length ? EXIT.FINDING : EXIT.OK;
}

/** The findings a judged run can hold, in the order that names the cause. */
const FINDING_CAUSES = ["still_passes", "red_at_head", "compile_only"];

/**
 * The run's one verdict and its cause (#6254), so the fires can be counted:
 * `tool_failure` (exit 1), `red` (exit 2, caused by the first finding kind the
 * run holds), `not_judged`, `inconclusive`, `not_clean` and `clean` (exit 0).
 * `counts` holds every finding kind whatever the cause named.
 */
export function proofVerdict(report) {
	const tests = report.revert?.tests ?? [];
	const count = (verdict) =>
		tests.filter((test) => test.verdict === verdict).length;
	const common = {
		schema: 1,
		exit: report.outcome,
		judged: isJudged(report),
		via: report.pr?.via ?? "undetermined",
		source: report.pr?.source ?? "none",
		revert: report.revert?.status ?? null,
		mutate: report.mutate?.status ?? null,
		counts: {
			failed: count("failed"),
			still_passes: count("still_passes"),
			red_at_head: count("red_at_head"),
			compile_only: count("compile_only"),
			accepted: tests.filter((test) => test.accepted).length,
		},
	};
	const verdict = (name, cause) => ({ verdict: name, cause, ...common });
	if (report.outcome === EXIT.TOOL)
		return verdict("tool_failure", "revert_tool_failure");
	if (report.outcome === EXIT.FINDING) {
		const open = new Set(openTests(report).map((test) => test.verdict));
		return verdict(
			"red",
			FINDING_CAUSES.find((cause) => open.has(cause)),
		);
	}
	if (!isJudged(report)) return verdict("not_judged", "not_a_fix");
	if (report.mutate?.status === "tool_failure")
		return verdict("inconclusive", "mutate_tool_failure");
	return caveatsOf(report).length
		? verdict("not_clean", "caveats")
		: verdict("clean", "proved");
}

/**
 * What a non-failing run did not establish, for the closing line: exit 0 says
 * `clean` only when this is empty. It admits two conclusive states per half
 * and names everything else: a half that did not run (its flag excluded it),
 * or a revert half `ok` with no accepted file and a mutate half `ok` with no
 * limit. Any other status, known or not, is a caveat (gates fail closed).
 */
export function caveatsOf(report) {
	const out = [];
	const { revert, mutate } = report;
	if (revert && revert.status !== "ok") out.push(`revert ${revert.status}`);
	const accepted = (revert?.tests ?? []).filter((test) => test.accepted);
	if (accepted.length) out.push(`${accepted.length} accepted`);
	if (mutate && mutate.status !== "ok") out.push(`mutate ${mutate.status}`);
	for (const limit of mutate?.limits ?? []) out.push(`mutate ${limit.label}`);
	return out;
}

/**
 * The HEAD control: a `failed` file proves the change only when the same file
 * passes at HEAD in the same scratch setup. `control` is `{ entries }` (vitest
 * entries by file) or `{ failure }`; a failure leaves `failed` unestablished.
 */
export function applyControl(revert, control) {
	if (control.failure)
		return {
			...revert,
			status: "tool_failure",
			reason: `HEAD control: ${control.failure}`,
		};
	return {
		...revert,
		tests: revert.tests.map((test) => {
			if (test.verdict !== "failed") return test;
			const entry = control.entries[test.file];
			const atHead = verdictOf(entry);
			const greenAtHead =
				atHead.verdict === "still_passes" && atHead.passed > 0;
			// HEAD confirms per case: each case the reverted tree failed passes at
			// HEAD. A red with no case name (a hook) needs the whole file green there.
			// The title is the only key across the two runs, so a title more than
			// one case bears in either run names no one case (#5870 S6).
			const cases = entry.assertionResults ?? [];
			const passed = new Set(
				cases
					.filter((one) => one.status === "passed")
					.map((one) => one.fullName),
			);
			const ambiguous = new Set([
				...(test.repeatedNames ?? []),
				...repeatedNames(cases),
			]);
			const unconfirmed = test.failedNames.filter(
				(name) => !passed.has(name) || ambiguous.has(name),
			);
			if (greenAtHead && unconfirmed.length === 0) return test;
			const label = (name) =>
				ambiguous.has(name) ? `${name} (title not unique)` : name;
			return {
				...test,
				verdict: "red_at_head",
				detail: greenAtHead
					? `did not pass at HEAD: ${unconfirmed.map(label).join(", ")}`
					: `red at HEAD too: ${atHead.firstFailure ?? atHead.detail ?? "no case passed"}`,
			};
		}),
	};
}

const VERDICT_PREFIX = "prove-diff-verdict:";

/** The verdict line of a run that ended before it had a report to judge. */
function emitFailureVerdict(cause, reason, exit = EXIT.TOOL) {
	const line = {
		verdict: "tool_failure",
		cause,
		exit,
		reason: reason.split("\n")[0].slice(0, 300),
	};
	console.log(`${VERDICT_PREFIX} ${JSON.stringify(line)}`);
}

function parseArgs(argv) {
	const args = {
		base: "origin/master",
		json: undefined,
		revert: true,
		mutate: true,
		accept: new Map(),
		budgetMinutes: undefined,
		maxFiles: undefined,
		testTimeoutMinutes: 30,
		mutateSlackMinutes: MUTATE_SLACK_MINUTES,
		deadlineMinutes: undefined,
	};
	const value = (index, flag) => {
		const next = argv[index + 1];
		if (next === undefined) throw new ToolFailure(`${flag} needs a value`);
		return next;
	};
	const positive = (text, flag) => {
		const number = Number(text);
		if (!(number > 0))
			throw new ToolFailure(`${flag} must be a positive number`);
		return number;
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--base") args.base = value(index++, arg);
		else if (arg === "--json") args.json = value(index++, arg);
		else if (arg === "--revert-only") args.mutate = false;
		else if (arg === "--mutate-only") args.revert = false;
		else if (arg === "--budget-minutes")
			args.budgetMinutes = positive(value(index++, arg), arg);
		else if (arg === "--max-files")
			args.maxFiles = positive(value(index++, arg), arg);
		else if (arg === "--test-timeout-minutes")
			args.testTimeoutMinutes = positive(value(index++, arg), arg);
		else if (arg === "--mutate-slack-minutes")
			args.mutateSlackMinutes = positive(value(index++, arg), arg);
		else if (arg === "--deadline-minutes")
			args.deadlineMinutes = positive(value(index++, arg), arg);
		else if (arg === "--accept") {
			const text = value(index++, arg);
			const at = text.indexOf("=");
			const reason = text.slice(at + 1).trim();
			if (at < 1 || reason.length < 8)
				throw new ToolFailure(
					"--accept needs <test file>=<reason> with a reason of 8+ characters",
				);
			args.accept.set(text.slice(0, at), reason);
		} else throw new ToolFailure(`unknown argument ${arg}`);
	}
	// A longer delay makes Node fire the timer at once, killing the child it
	// bounds (#5870 T8).
	const timerLimit = (minutes, flags) => {
		if (minutes * 60_000 > MAX_TIMER_MS)
			throw new ToolFailure(
				`${flags} must be at most ${Math.floor(MAX_TIMER_MS / 60_000)} minutes, the longest timer Node keeps`,
			);
	};
	timerLimit(args.testTimeoutMinutes, "--test-timeout-minutes");
	timerLimit(
		(args.budgetMinutes ?? MUTATION_BUDGET_MINUTES) + args.mutateSlackMinutes,
		"--budget-minutes plus --mutate-slack-minutes",
	);
	if (!args.revert && !args.mutate)
		throw new ToolFailure("--revert-only and --mutate-only exclude each other");
	return args;
}

function git(args, cwd) {
	return gitExecFileSync(args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function tail(text) {
	return text.slice(-1500).trim();
}

const verb = { A: "removed", M: "restored", D: "restored", T: "restored" };

/**
 * Put the tree's changed non-test paths back to the merge base, in the index
 * as on disk: a path the base lacks leaves both, so a test reading
 * `git ls-files` sees the base's list (#5870 S1).
 */
function revertSources(tree, mergeBase, sources) {
	// Literal: a path holding `[`, `*` or `?` would match other paths as a glob.
	for (let at = 0; at < sources.length; at += 100)
		git(
			[
				"--literal-pathspecs",
				"restore",
				`--source=${mergeBase}`,
				"--staged",
				"--worktree",
				"--",
				...sources.slice(at, at + 100).map((one) => one.path),
			],
			tree,
		);
	return sources.map((row) => ({ path: row.path, action: verb[row.status] }));
}

function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

export async function main(argv = process.argv.slice(2)) {
	const cwd = process.cwd();
	let args;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (!(error instanceof ToolFailure)) throw error;
		console.error(`prove-diff: ${error.message}\n${USAGE}`);
		emitFailureVerdict("usage", error.message);
		return EXIT.TOOL;
	}

	const report = {
		tool: "prove-diff",
		schema: 1,
		base: args.base,
		baseSha: null,
		mergeBase: null,
		headSha: null,
		untracked: [],
		revert: undefined,
		mutate: undefined,
		pr: undefined,
		verdict: undefined,
		outcome: EXIT.TOOL,
	};

	// Who this run judges, before any tree is cut (#6254). The token reads the
	// PR and no more: the proof runs the PR's own code, which must not see it.
	const pr = await readPrContext();
	delete process.env.GITHUB_TOKEN;
	report.pr = {
		judged: pr.judged,
		via: pr.via,
		reason: pr.reason,
		source: pr.source,
		controls: [...pr.controls].map(([file, reason]) => ({ file, reason })),
		malformed: pr.malformed,
	};

	// `performance.now()` counts from process start. A cut below 1 ms would read
	// as "no timeout" to the runner.
	const remainingMs = () =>
		args.deadlineMinutes === undefined
			? Number.POSITIVE_INFINITY
			: args.deadlineMinutes * 60_000 - performance.now();
	const withinDeadline = (ms) => Math.max(1, Math.min(ms, remainingMs()));
	/** Names the limit that ended a child: its own, or the run's deadline. */
	const timeoutCause = (own) =>
		remainingMs() <= 0
			? `was ended by the run's ${args.deadlineMinutes}-minute deadline`
			: own;

	let runner;
	let lock = null;
	let runRoot;
	const tree = () => join(runRoot, TREE);
	try {
		// Everything that can refuse comes before the first tree is cut.
		try {
			report.baseSha = git(
				["rev-parse", "--verify", `${args.base}^{commit}`],
				cwd,
			).trim();
		} catch {
			throw new ToolFailure(`--base ${args.base} is not a commit`);
		}
		report.headSha = git(["rev-parse", "HEAD"], cwd).trim();
		try {
			report.mergeBase = git(
				["merge-base", report.baseSha, report.headSha],
				cwd,
			).trim();
		} catch {
			throw new ToolFailure(`${args.base} and HEAD share no merge base`);
		}
		// The trees are cut from HEAD: a tracked edit would be proven by nothing.
		// Every later step names the recorded sha, never HEAD, so all of them
		// read one commit (#5870 R6).
		if (git(["diff", "--name-only", report.headSha], cwd).trim() !== "")
			throw new ToolFailure(
				"tracked files differ from HEAD; commit them first, the proof covers HEAD",
			);
		report.untracked = git(["ls-files", "--others", "--exclude-standard"], cwd)
			.split("\n")
			.filter(Boolean);
		if (!existsSync(join(cwd, "node_modules")))
			throw new ToolFailure("node_modules is missing; the trees link to it");
		const { tests, sources } = classifyChanges(
			parseNameStatus(
				git(
					[
						"diff",
						"--name-status",
						"-z",
						"--no-renames",
						report.mergeBase,
						report.headSha,
					],
					cwd,
				),
			),
		);
		for (const file of args.accept.keys())
			if (!tests.includes(file))
				throw new ToolFailure(`--accept ${file}: not a changed test file`);

		// #3853: one shared test-suite slot for the whole run, so the driver below
		// is told not to take a second one. The wait comes before anything needs
		// cleaning up and before the runner owns SIGINT, so a signal while the
		// slot is busy ends the tool at once (#5870 T4).
		if (process.env.PI_LENS_TEST_NO_LOCK !== "1")
			lock = await acquireSharedSlot({
				// With a deadline the wait gets only what is left of it (#5182).
				...(args.deadlineMinutes === undefined
					? {}
					: {
							timeoutMs: withinDeadline(
								Number(process.env.PI_LENS_TEST_LOCK_TIMEOUT_MS) || Infinity,
							),
						}),
				log: (message) => console.error(`prove-diff: ${message}`),
			});
		reapStaleRuns(cwd, PREFIX, TREE, "prove-diff");
		runRoot = realpathSync(claimScratchDir(SCRATCH_DIR_ROOT, PREFIX));
		runner = createGroupRunner();

		/**
		 * A detached tree at HEAD with the shared install linked in, and the env
		 * its children run under: its own empty tmp, home and data dir, so the
		 * reverted run and the HEAD control read nothing the other left
		 * (#5870 S3, S4; red-on-base keeps one home per side the same way).
		 */
		async function withTree(side, body) {
			const tmp = join(runRoot, side, "tmp");
			const home = join(runRoot, side, "home");
			mkdirSync(tmp, { recursive: true });
			mkdirSync(home);
			const env = {
				...process.env,
				TMPDIR: tmp,
				...scratchHomeEnv(home),
				// The caller's project data stays out of the proof (#5870 T3).
				PILENS_DATA_DIR: join(home, ".pilens-data"),
				PI_LENS_TEST_MAX_WORKERS: "6",
				PI_LENS_TEST_NO_LOCK: "1",
			};
			try {
				const form = materializeTree({
					cwd,
					worktree: tree(),
					sha: report.headSha,
					tarFile: join(runRoot, "head.tar"),
					ref: "HEAD",
					tool: "prove-diff",
					label: "HEAD tree",
				});
				// Both halves read the merge base from the tree's history, and an
				// archive tree has none (#5870 T1).
				if (form !== "worktree")
					throw new ToolFailure(
						"git worktree add was refused; the proof needs a linked worktree, whose history holds the merge base",
					);
				symlinkSync(
					resolve(cwd, "node_modules"),
					join(tree(), "node_modules"),
					"dir",
				);
				return await body(env);
			} finally {
				removeWorktree(cwd, tree(), "prove-diff");
			}
		}
		// The limit is read per command: `build:dist` gets what `build` left.
		const build = (env) =>
			buildTree(
				(command, argv, options) =>
					runner.run(command, argv, {
						...options,
						timeoutMs: withinDeadline(BUILD_TIMEOUT_MS),
					}),
				{ cwd: tree(), env },
			);
		// Changed test files through vitest in the current tree: the entries by
		// file, or the reason there is no verdict to read.
		let vitestRuns = 0;
		const runTests = async (files, env) => {
			vitestRuns += 1;
			const outputFile = join(runRoot, `vitest-${vitestRuns}.json`);
			const ran = await runner.run(
				resolve(tree(), "node_modules/.bin/vitest"),
				["run", "--reporter=json", `--outputFile=${outputFile}`, ...files],
				{
					cwd: tree(),
					env,
					timeoutMs: withinDeadline(args.testTimeoutMinutes * 60_000),
				},
			);
			// A report written before the kill is still no verdict (#5870 R1).
			if (ran.timedOut)
				return {
					failure: `vitest ${timeoutCause(`timed out after ${args.testTimeoutMinutes} minute(s)`)}`,
				};
			const parsed = readJson(outputFile);
			if (!parsed)
				return {
					failure: `vitest wrote no report (status ${ran.status}): ${tail(ran.output)}`,
				};
			const byFile = new Map(
				(parsed.testResults ?? []).map((entry) => [
					relative(tree(), entry.name).split(sep).join("/"),
					entry,
				]),
			);
			const entries = {};
			for (const file of files) {
				entries[file] = byFile.get(file);
				if (!entries[file])
					return { failure: `vitest reported no result for ${file}` };
			}
			// Vitest exits 1 when a file is red and 0 when none is. Any other pair,
			// such as a teardown that threw after every row passed, leaves the rows
			// unproven (#5870 R2; red-on-base's `broken` is the same rule).
			const red = files.some(
				(file) => verdictOf(entries[file]).verdict !== "still_passes",
			);
			if (ran.status !== (red ? 1 : 0))
				return {
					failure: `vitest exited ${ran.status ?? ran.signal} with ${red ? "a" : "no"} failing file: ${tail(ran.output)}`,
				};
			return { entries };
		};

		/** The mutation driver, in the built HEAD tree. */
		const runDriver = async (env) => {
			const left = remainingMs() / 60_000 - args.mutateSlackMinutes;
			if (left < MIN_MUTATE_MINUTES)
				return {
					status: "not_run",
					reason: `the run's ${args.deadlineMinutes}-minute deadline left no time for it; no mutant was evaluated`,
					survivors: [],
				};
			const budget = Math.min(
				args.budgetMinutes ?? MUTATION_BUDGET_MINUTES,
				Math.floor(left * 10) / 10,
			);
			const ran = await runner.run(
				process.execPath,
				[
					"scripts/stryker-diff.mjs",
					"--base",
					report.mergeBase,
					"--head-sha",
					report.headSha,
					...(args.budgetMinutes || args.deadlineMinutes
						? ["--budget-minutes", String(budget)]
						: []),
					...(args.maxFiles ? ["--max-files", String(args.maxFiles)] : []),
				],
				{
					cwd: tree(),
					env,
					timeoutMs: (budget + args.mutateSlackMinutes) * 60_000,
				},
			);
			// A driver killed at the backstop is a tool failure naming the cause,
			// whatever it left on disk: a partial report from a hung driver is not a
			// budget stop.
			if (ran.timedOut)
				return {
					status: "tool_failure",
					reason: "the mutation driver outlived its budget and was killed",
					survivors: [],
				};
			const section = summarizeMutation(
				ran.status,
				readJson(join(tree(), "reports", "mutation", "mutation.json")),
			);
			// The driver's console never reaches the job log; a tool failure whose
			// cause was in it left a reader with the reason line alone (#6062).
			return section.status === "tool_failure"
				? {
						...section,
						driverOutput: ran.output.slice(-DRIVER_OUTPUT_CHARS).trim(),
					}
				: section;
		};

		if (args.revert) {
			if (tests.length === 0) {
				report.revert = { status: "no_tests", tests: [], reverted: 0 };
			} else {
				report.revert = await withTree("revert", async (env) => {
					const reverted = revertSources(tree(), report.mergeBase, sources);
					const built = await build(env);
					if (built.timedOut)
						return {
							status: "tool_failure",
							reason: `the reverted build ${timeoutCause("timed out")}`,
						};
					// A build that never ran to an exit (a spawn error, a signal) says
					// nothing about the reverted source (#5870 S5).
					if (built.status === null)
						return {
							status: "tool_failure",
							reason: `the reverted build did not run to an exit${built.signal ? ` (${built.signal})` : ""}: ${tail(built.output)}`,
						};
					const section = {
						status: "ok",
						reverted: reverted.length,
						reverts: reverted,
					};
					const finish = (results) => ({
						...section,
						tests: tests.map((file) => ({ file, ...results[file] })),
					});
					if (built.status !== 0)
						return finish(
							Object.fromEntries(
								tests.map((file) => [
									file,
									{
										verdict: "compile_only",
										detail: `the reverted tree's build exited ${built.status}: ${tail(built.output)}`,
									},
								]),
							),
						);
					const ran = await runTests(tests, env);
					if (ran.failure)
						return { status: "tool_failure", reason: ran.failure };
					return finish(
						Object.fromEntries(
							tests.map((file) => [file, verdictOf(ran.entries[file])]),
						),
					);
				});
			}
		}

		// The HEAD tree, built once: the control for every `failed` file runs in
		// it, then the mutation driver.
		const controlFiles =
			report.revert?.status === "ok"
				? report.revert.tests
						.filter((test) => test.verdict === "failed")
						.map((test) => test.file)
				: [];
		if (args.mutate || controlFiles.length) {
			const atHead = await withTree("head", async (env) => {
				const built = await build(env);
				if (built.timedOut || built.status !== 0)
					return {
						failure: `the HEAD build ${built.timedOut ? timeoutCause("timed out") : `exited ${built.status}`}: ${tail(built.output)}`,
					};
				const out = {};
				if (controlFiles.length)
					out.control = await runTests(controlFiles, env);
				if (args.mutate) out.mutate = await runDriver(env);
				return out;
			});
			if (controlFiles.length)
				report.revert = applyControl(
					report.revert,
					atHead.control ?? { failure: atHead.failure },
				);
			if (args.mutate)
				report.mutate = atHead.mutate ?? {
					status: "tool_failure",
					reason: atHead.failure,
					survivors: [],
				};
		}
		for (const test of report.revert?.tests ?? []) {
			if (test.verdict !== "failed" && args.accept.has(test.file))
				test.accepted = args.accept.get(test.file);
			// A control clears a file that still passes and nothing else: a file
			// that did not load or was red at HEAD proves nothing a reason excuses.
			else if (test.verdict === "still_passes" && pr.controls.has(test.file)) {
				test.accepted = pr.controls.get(test.file);
				test.acceptedBy = "pr-body";
			}
		}

		report.outcome = decideExit(report);
		report.verdict = proofVerdict(report);
	} catch (error) {
		if (error instanceof Interrupted) {
			const signal = runner.interrupted();
			emitFailureVerdict("interrupted", `signal ${signal}`, 128 + signal);
			return 128 + signal;
		}
		if (!(error instanceof ToolFailure)) {
			console.error(`prove-diff: ${error.stack ?? error.message}`);
			emitFailureVerdict("internal", error.message);
			return EXIT.TOOL;
		}
		console.error(`prove-diff: ${error.message}`);
		emitFailureVerdict("setup", error.message);
		return EXIT.TOOL;
	} finally {
		runner?.dispose();
		if (runRoot) rmSync(runRoot, { recursive: true, force: true });
		if (lock) await lock.release();
	}

	if (args.json)
		writeFileSync(
			resolve(cwd, args.json),
			`${JSON.stringify(report, null, 2)}\n`,
		);
	print(report);
	return report.outcome;
}

function print(report) {
	const lines = [
		`prove-diff: base ${report.baseSha} merge-base ${report.mergeBase} head ${report.headSha}`,
	];
	if (report.untracked.length)
		lines.push(
			`warning: ${report.untracked.length} untracked file(s) are not in the proof: ${report.untracked.join(", ")}`,
		);
	const pr = report.pr;
	if (pr) {
		lines.push(
			`pr: ${pr.judged ? "judged" : "not judged"}: ${pr.reason} (${pr.via}, ${pr.source} metadata)`,
		);
		if (pr.malformed.length)
			lines.push(
				`pr: ${pr.malformed.length} Control: line(s) are not \`${CONTROL_SYNTAX}\` and count for nothing: ${pr.malformed.join(" | ")}`,
			);
	}
	const revert = report.revert;
	if (revert) {
		lines.push(
			revert.status === "ok"
				? `revert: ${revert.reverted} source path(s) restored to the merge base`
				: `revert: ${revert.status}${revert.reason ? ` (${revert.reason})` : ""}`,
		);
		for (const test of revert.tests ?? []) {
			lines.push(
				`  ${test.verdict.padEnd(12)} ${test.file} (${test.failed ?? 0} failed, ${test.passed ?? 0} passed)${test.accepted ? ` accepted: ${test.accepted}` : ""}${test.detail ? ` ${test.detail.split("\n")[0]}` : ""}`,
			);
			// A reader compares the passing cases with the ones the diff adds: a
			// new case that passes on the reverted tree proves nothing.
			if (test.firstFailure)
				lines.push(`    first failure: ${test.firstFailure}`);
			for (const name of (test.passedNames ?? []).slice(0, PASSED_SHOWN))
				lines.push(`    passed on the reverted tree: ${name}`);
			if ((test.passedNames ?? []).length > PASSED_SHOWN)
				lines.push(
					`    ... ${test.passedNames.length - PASSED_SHOWN} more passed cases in the JSON report`,
				);
		}
	}
	const mutate = report.mutate;
	if (mutate) {
		// A survivor count belongs to a run that evaluated mutants.
		const counted = mutate.status === "ok" || mutate.status === "partial";
		// What the run left out, here and on the closing line (#5870 F10, M1-M3).
		const limits = mutate.limits ?? [];
		const scope = limits.length
			? ` (${limits.map((limit) => limit.label).join("; ")})`
			: "";
		lines.push(
			`mutate: ${mutate.status}${mutate.reason ? ` (${mutate.reason})` : ""}${mutate.score ? `, score ${mutate.score}` : ""}${counted ? `, ${mutate.survivors.length} survivor(s)` : ""}${scope}`,
		);
		if (mutate.status === "tool_failure" && mutate.driverOutput) {
			lines.push("  driver output, last lines:");
			for (const row of mutate.driverOutput.split("\n"))
				lines.push(`    ${row}`);
		}
		for (const limit of limits)
			if (limit.items)
				lines.push(`  ${limit.label}: ${limit.items.join(", ")}`);
		for (const survivor of mutate.survivors.slice(0, 30))
			lines.push(
				`  ${survivor.status} ${survivor.file}:${survivor.line} ${survivor.mutator ?? ""} ${survivor.original ?? ""} -> ${survivor.replacement ?? ""}`,
			);
		if (mutate.survivors.length > 30)
			lines.push(
				`  ... ${mutate.survivors.length - 30} more in the JSON report`,
			);
	}
	let kind = "finding";
	if (report.outcome === EXIT.OK) {
		const caveats = caveatsOf(report);
		const name = report.verdict.verdict;
		if (name === "clean") kind = "clean";
		else if (name === "not_judged") kind = `not judged: ${report.pr.reason}`;
		else if (name === "inconclusive")
			kind = `inconclusive: ${caveats.join(", ")}`;
		else kind = `not clean: ${caveats.join(", ")}`;
	} else if (report.outcome === EXIT.TOOL) kind = "tool failure";
	lines.push(`${VERDICT_PREFIX} ${JSON.stringify(report.verdict)}`);
	lines.push(`prove-diff: exit ${report.outcome} (${kind})`);
	console.log(lines.join("\n"));
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
