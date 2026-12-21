#!/usr/bin/env node
/**
 * #2613 (review S2/T3): makes a genuine strict-install.yml `host-latest-smoke`
 * nightly failure ACTIONABLE, and closes the tracker once it resolves — the
 * acceptance criterion this PR's first round missed ("closed when green
 * again"). File-or-update a SINGLE persistent tracking issue on failure,
 * found by exact title match (scripts/lib/drift-issue.mjs's
 * `findDriftTrackingIssue`, generalized in this PR to take an explicit
 * title so this is its SECOND consumer, not a third hand-rolled gh-issue-
 * upsert copy — install-smoke.yml previously embedded this logic a third
 * time directly in workflow YAML bash).
 *
 * Reads the run's step outcomes from env (set by the workflow step that
 * invokes this script) rather than argv, so the workflow's own `steps.*.outcome`
 * expressions are the single source of truth for what happened — this
 * script never re-derives success/failure itself.
 *
 * F1 (round 2 review): a real GitHub Actions step outcome is one of FOUR
 * values (success/failure/cancelled/skipped), not two. This script takes
 * FOUR actions depending on which of those the run's steps produced —
 * see scripts/lib/install-smoke-drift.mjs's module doc and
 * isValidReport/hasDrift/isCleanRun for the exact conditions:
 *   - some step "failure"                -> file or refresh the tracker
 *   - EVERY step "success"               -> close an existing tracker
 *   - a mix with no failure, not all success (cancelled/skipped in the mix,
 *     e.g. concurrency's cancel-in-progress interrupting a nightly run)
 *                                         -> NO action (logged, not an error)
 *   - any step outcome missing/not one of the four real values (a wiring
 *     bug: an env var the workflow step forgot to set)
 *                                         -> NO action, but a WARNING (this
 *                                            is a defect in the CALLER, not
 *                                            a normal run state)
 *
 * Required env (each: success | failure | cancelled | skipped, except
 * RESOLVED_VERSION):
 *   RESOLVED_VERSION           the @latest version this run installed
 *   RESOLVE_OUTCOME            resolving that version itself (a registry
 *                              failure here leaves every step below
 *                              "skipped", never "failure" -- this one must
 *                              be in the table or a total resolve failure
 *                              reads as a clean run)
 *   INSTALL_CI_OUTCOME
 *   INSTALL_DEPS_OUTCOME
 *   GRAMMARS_OUTCOME
 *   BUILD_DIST_OUTCOME
 *   PACK_OUTCOME
 *   INSTALL_TARBALL_OUTCOME
 *   SELFTEST_OUTCOME
 * Optional: GITHUB_TOKEN (gh auth), GITHUB_SERVER_URL/GITHUB_REPOSITORY/
 *   GITHUB_RUN_ID (workflow-run link in the issue body).
 *
 *   node scripts/notify-install-smoke-drift.mjs                    # real gh calls
 *   node scripts/notify-install-smoke-drift.mjs --dry-run          # compute + print the plan, no gh calls
 *   node scripts/notify-install-smoke-drift.mjs --run <id> --attempt <n> --workflow <name> --conclusion <c> [--started <iso>] [--dry-run]
 *                                    # judge a finished scheduled run of the named workflow (#6238)
 *
 * Never lets an internal error escape as a nonzero exit — this step's own
 * `continue-on-error`/advisory framing means filing/closing an issue is a
 * side effect, not a build gate, mirroring notify-clean-signal-drift.mjs
 * (whose own close condition is a computed finding COUNT, not this file's
 * step-outcome shape — it does not share this defect).
 */
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { readNoRunnerCancel } from "./ci-verdict.mjs";
import { upsertTrackingIssue } from "./lib/drift-issue.mjs";
import {
	buildInstallSmokeDriftBody,
	buildInstallSmokeDriftComment,
	buildInstallSmokeRedBody,
	buildInstallSmokeRedComment,
	decideAction,
	decideRunAction,
	INSTALL_SMOKE_DRIFT_TITLE,
	isUnacquiredMacosLeg,
	resolveGhPath,
	redSetMarker,
	SCHEDULED_RED_CREATE_LABELS,
	SCHEDULED_RED_LOOKUP_LABEL,
	scheduledRedTitle,
} from "./lib/install-smoke-drift.mjs";

const STEP_NAMES = /** @type {const} */ ([
	["RESOLVE_OUTCOME", "resolve @latest"],
	["INSTALL_CI_OUTCOME", "install deps (ci)"],
	["INSTALL_DEPS_OUTCOME", "pin devDependency (no-save)"],
	["GRAMMARS_OUTCOME", "download grammars"],
	["BUILD_DIST_OUTCOME", "build:dist"],
	["PACK_OUTCOME", "npm pack"],
	["INSTALL_TARBALL_OUTCOME", "install tarball"],
	["SELFTEST_OUTCOME", "install-selftest"],
]);

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");

function gh(args, { timeoutMs } = {}) {
	const options = { encoding: "utf8" };
	if (timeoutMs) {
		options.timeout = timeoutMs;
		options.killSignal = "SIGTERM";
	}
	// S4036: fixed absolute candidates, never a bare PATH lookup (#6440).
	return execFileSync(resolveGhPath(), args, options);
}

/**
 * Reads each step's RAW env value with no fallback/guess (#2613 F1): an env
 * var the workflow step forgot to wire up must read as "not a real outcome"
 * (isValidReport catches it), never silently become "skipped" — that
 * guess is exactly what let a wiring bug masquerade as an ordinary run.
 */
function readReport(env) {
	const version = env.RESOLVED_VERSION || "unknown";
	const steps = STEP_NAMES.map(([envVar, name]) => ({
		name,
		outcome: env[envVar] ?? "",
	}));
	return { version, steps };
}

function workflowRunUrl(env) {
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
	if (!GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return null;
	return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
}

function main(env) {
	const report = readReport(env);
	const action = decideAction(report);

	if (action === "unknown") {
		const msg =
			`[notify-install-smoke-drift] one or more step outcomes are missing or not a real ` +
			`GitHub Actions outcome (success/failure/cancelled/skipped) — this is a wiring bug, ` +
			`not a normal run state; taking NO action. Steps: ${JSON.stringify(report.steps)}`;
		console.error(dryRun ? msg : `::warning::${msg}`);
		return;
	}

	if (dryRun) {
		const body = buildInstallSmokeDriftBody(report, {
			runUrl: workflowRunUrl(env),
		});
		console.log(
			`[notify-install-smoke-drift] DRY RUN — action=${action}. Plan body:\n`,
		);
		console.log(body);
		return;
	}

	if (action === "no-action") {
		console.log(
			"[notify-install-smoke-drift] run was cancelled/skipped (no failure, not fully clean) — taking no action.",
		);
		return;
	}

	if (action === "file-or-refresh") {
		const body = buildInstallSmokeDriftBody(report, {
			runUrl: workflowRunUrl(env),
		});
		const dir = fs.mkdtempSync(`${tmpdir()}/pilens-install-drift-`);
		const bodyFile = `${dir}/body.md`;
		fs.writeFileSync(bodyFile, body);
		try {
			const result = upsertTrackingIssue({
				title: INSTALL_SMOKE_DRIFT_TITLE,
				label: "area:installer,area:tests",
				body,
				bodyFile,
				comment: buildInstallSmokeDriftComment(report),
				gh,
			});
			const issue = result.issueNumber ? ` #${result.issueNumber}` : "";
			const message =
				result.action === "created"
					? "filed a new tracking issue"
					: `updated tracking issue${issue}`;
			console.log(`[notify-install-smoke-drift] ${message}.`);
		} catch (e) {
			console.error(
				`[notify-install-smoke-drift] gh issue create/edit failed: ${e?.message ?? e}`,
			);
		}
		return;
	}

	// action === "close-if-open"
	try {
		const result = upsertTrackingIssue({
			title: INSTALL_SMOKE_DRIFT_TITLE,
			label: "area:installer,area:tests",
			clean: true,
			closeWhenClean: true,
			closeComment: `Nightly strict-install.yml ran \`@latest\` (${report.version}) cleanly — self-resolved, closing (#2613).`,
			gh,
		});
		if (result.action === "closed") {
			console.log(
				`[notify-install-smoke-drift] closed tracking issue #${result.issueNumber} (drift resolved).`,
			);
		} else {
			console.log(
				"[notify-install-smoke-drift] no drift, no open tracking issue — nothing to do.",
			);
		}
	} catch (e) {
		console.error(
			`[notify-install-smoke-drift] gh issue close failed: ${e?.message ?? e}`,
		);
	}
}

/** The value after `flag` in argv, or `undefined`. */
function flagValue(flag) {
	const at = argv.indexOf(flag);
	return at >= 0 ? argv[at + 1] : undefined;
}

/**
 * One job per line, as `gh api --jq` prints it: the job table #6238 judges,
 * read from the attempt the completed event names (the plain `/jobs` endpoint
 * answers for the LATEST attempt, which a rerun can have moved on from before
 * this notice is processed). A non-JSON line throws, so a malformed answer is
 * an error, never an empty job list.
 */
function readRunJobs(repo, runId, attempt) {
	const out = gh([
		"api",
		"--paginate",
		`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
		"--jq",
		".jobs[] | {id, name, conclusion, labels, steps: (.steps | length)}",
	]);
	return out
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line));
}

/**
 * Consecutive calendar days without a runner before a capacity cancel notifies
 * (maintainer decision, #6238). The notice is keyed to the scheduled run that
 * first reaches this third day: a leg already on its fourth or later day is
 * counted and silent, never notified a second time.
 */
const NO_RUNNER_DAYS = 3;

/** Previous scheduled runs read to count a no-runner streak; also `gh run list --limit`. */
const SCHEDULED_RUN_LIST_LIMIT = 14;

function utcDayOf(value) {
	const ms = Date.parse(value ?? "");
	return Number.isNaN(ms) ? "" : new Date(ms).toISOString().slice(0, 10);
}

function shiftDay(day, delta) {
	const d = new Date(`${day}T00:00:00Z`);
	if (Number.isNaN(d.getTime())) return "";
	d.setUTCDate(d.getUTCDate() + delta);
	return d.toISOString().slice(0, 10);
}

function appendSummary(env, line) {
	if (env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

/**
 * #6284's no-runner classification, called through the ci-verdict seam rather
 * than re-derived from the step count. Returns "capacity" only when the
 * evidence proves a no-runner cancel, "unknown" when the read failed, and
 * "not-capacity" for every other job. Failure is fail-closed: unknown
 * evidence makes the set an ordinary red notice, never a silently broken
 * streak.
 */
function makeNoRunnerChecker(repo, warnings) {
	const cache = new Map();
	return (runId, job) => {
		if (!isUnacquiredMacosLeg(job) || job.id == null) return "not-capacity";
		const key = `${runId}:${job.id}`;
		if (cache.has(key)) return cache.get(key);
		const row = {
			id: job.id,
			detailsUrl: `https://github.com/${repo}/actions/runs/${runId}/job/${job.id}`,
		};
		const { noRunner, note } = readNoRunnerCancel(repo, row, gh);
		if (note) {
			if (!warnings.has(key)) {
				warnings.add(key);
				console.log(
					`::warning::[notify-install-smoke-drift] no-runner evidence unreadable for ${job.name} (run ${runId}): ${note}; treating the set as an ordinary red notice.`,
				);
			}
			cache.set(key, "unknown");
			return "unknown";
		}
		const result = noRunner === true ? "capacity" : "not-capacity";
		cache.set(key, result);
		return result;
	};
}

function readScheduledRunMap(repo, workflow, currentRunId) {
	const out = gh([
		"run",
		"list",
		"--repo",
		repo,
		"--workflow",
		workflow,
		"--event",
		"schedule",
		"--branch",
		"master",
		"--limit",
		String(SCHEDULED_RUN_LIST_LIMIT),
		"--json",
		"databaseId,createdAt,attempt,conclusion",
	]);
	const runs = JSON.parse(out);
	if (!Array.isArray(runs))
		throw new Error("gh run list did not return an array");
	const byDay = new Map();
	for (const run of runs) {
		if (String(run.databaseId) === String(currentRunId)) continue;
		const day = utcDayOf(run.createdAt);
		if (day && !byDay.has(day)) byDay.set(day, run);
	}
	return byDay;
}

function dayNoRunner(repo, runsByDay, jobsCache, checkNoRunner, legName, day) {
	const run = runsByDay.get(day);
	if (!run) return "not-capacity";
	const runId = String(run.databaseId);
	const attempt = Number(run.attempt) || 1;
	const key = `${runId}:${attempt}`;
	let jobs = jobsCache.get(key);
	if (!jobs) {
		jobs = readRunJobs(repo, runId, attempt);
		jobsCache.set(key, jobs);
	}
	const job = jobs.find((candidate) => candidate.name === legName);
	return job ? checkNoRunner(runId, job) : "not-capacity";
}

/** Consecutive no-runner days ending on `day`, capped by the run-list window. */
function noRunnerStreak(
	repo,
	runsByDay,
	jobsCache,
	checkNoRunner,
	legName,
	day,
) {
	const days = [day];
	for (let offset = 1; offset < SCHEDULED_RUN_LIST_LIMIT; offset++) {
		const date = shiftDay(day, -offset);
		const verdict = dayNoRunner(
			repo,
			runsByDay,
			jobsCache,
			checkNoRunner,
			legName,
			date,
		);
		if (verdict === "unknown") return { days, unknown: true };
		if (verdict !== "capacity") break;
		days.push(date);
	}
	return { days, unknown: false };
}

/**
 * `--run <id> --attempt <n> --workflow <name> --conclusion <c> [--started <iso>]`
 * (#6238, #6293): judge a finished SCHEDULED run of the named workflow (any
 * workflow `.github/workflows/install-smoke-notify.yml` lists) from its job
 * conclusions, the mode that file calls. `--started` is the run's creation
 * time (`workflow_run.created_at`), the same basis history uses for
 * `createdAt`; `run_started_at` resets on a rerun and shifts the day. Returns
 * the exit code. Unlike the step-outcome mode, failing to read or write is
 * the verdict here (nothing else reports a run this notifier could not
 * judge), so it exits 1 and the notify run itself goes red.
 */
function mainRun(env) {
	const runId = flagValue("--run");
	const attempt = Number(flagValue("--attempt"));
	const workflow = flagValue("--workflow") ?? "";
	const repo = env.GITHUB_REPOSITORY;
	if (
		!/^\d+$/.test(runId ?? "") ||
		!Number.isInteger(attempt) ||
		attempt < 1 ||
		!/^[^\r\n]{1,100}$/.test(workflow) ||
		!repo
	) {
		console.error(
			"::error::[notify-install-smoke-drift] --run needs a numeric run id, --attempt (>= 1), a one-line --workflow name and GITHUB_REPOSITORY",
		);
		return 1;
	}
	const createdAt = Date.parse(flagValue("--started") ?? "");
	const day = new Date(Number.isNaN(createdAt) ? Date.now() : createdAt)
		.toISOString()
		.slice(0, 10);
	const runUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${runId}`;

	const rawJobs = readRunJobs(repo, runId, attempt);
	const decision = decideRunAction({
		jobs: rawJobs,
		runConclusion: flagValue("--conclusion"),
		attempt,
	});
	let { red } = decision;
	let { action } = decision;
	const names = red.map((job) => job.name).join("; ");
	const title = scheduledRedTitle(workflow);
	const opts = { workflow, runUrl, attempt, day };
	if (dryRun) {
		console.log(
			`[notify-install-smoke-drift] DRY RUN (run ${runId}, attempt ${attempt}) — action=${action}\n`,
		);
		console.log(
			red.length > 0 ? buildInstallSmokeRedBody(red, opts) : "(no red job)",
		);
		return 0;
	}

	const warnings = new Set();
	const checkNoRunner = makeNoRunnerChecker(repo, warnings);
	let capacityOnly = false;
	if (red.length > 0 && red.every((job) => job.unacquired)) {
		const rawByName = new Map(rawJobs.map((job) => [job.name, job]));
		red = red.map((job) => {
			const raw = rawByName.get(job.name);
			return {
				...job,
				capacityCancel: raw ? checkNoRunner(runId, raw) === "capacity" : false,
			};
		});
		capacityOnly = red.every((job) => job.capacityCancel);
	}

	if (action === "retry") {
		try {
			gh(["run", "rerun", runId, "--failed", "--repo", repo]);
		} catch (e) {
			// A retry that never started must not swallow the notice: no second
			// attempt will exist to report this run.
			console.log(
				`::warning::[notify-install-smoke-drift] rerun of ${runId} failed (${e?.message ?? e}); filing the notice instead.`,
			);
			action = "file-or-refresh";
			capacityOnly = false;
		}
		if (action === "retry") {
			if (capacityOnly) {
				appendSummary(
					env,
					`- ${workflow}: ${red.length} macOS capacity cancel${red.length === 1 ? "" : "s"} (no runner); reran the failed jobs once.`,
				);
			}
			console.log(
				`[notify-install-smoke-drift] run ${runId}: every red job is a macOS leg that never got a runner (${names}); reran the failed jobs once, no notice yet.`,
			);
			return 0;
		}
	}

	if (action === "file-or-refresh" && capacityOnly) {
		const runsByDay = readScheduledRunMap(repo, workflow, runId);
		const jobsCache = new Map();
		const streaks = [];
		for (const job of red) {
			const streak = noRunnerStreak(
				repo,
				runsByDay,
				jobsCache,
				checkNoRunner,
				job.name,
				day,
			);
			if (streak.unknown) {
				capacityOnly = false;
				break;
			}
			streaks.push({ name: job.name, days: [...streak.days].reverse() });
		}
		if (capacityOnly) {
			const escalated = streaks.filter(
				(job) => job.days.length === NO_RUNNER_DAYS,
			);
			if (escalated.length === 0) {
				const streakDay = Math.max(...streaks.map((job) => job.days.length));
				const reason =
					streakDay < NO_RUNNER_DAYS
						? `below ${NO_RUNNER_DAYS} consecutive days`
						: `streak day ${streakDay}; notification is keyed to the run that first reached ${NO_RUNNER_DAYS}`;
				appendSummary(
					env,
					`- ${workflow}: ${red.length} macOS capacity cancel${red.length === 1 ? "" : "s"} (no runner); no notice (${reason}).`,
				);
				console.log(
					`[notify-install-smoke-drift] run ${runId}: every red job is a macOS leg that never got a runner (${names}); no notice (${reason}).`,
				);
				return 0;
			}
			opts.escalated = escalated;
		}
	}

	if (action === "file-or-refresh") {
		const body = buildInstallSmokeRedBody(red, opts);
		const dir = fs.mkdtempSync(`${tmpdir()}/pilens-install-red-`);
		const bodyFile = `${dir}/body.md`;
		fs.writeFileSync(bodyFile, body);
		const result = upsertTrackingIssue({
			title,
			label: SCHEDULED_RED_LOOKUP_LABEL,
			createLabel: SCHEDULED_RED_CREATE_LABELS,
			body,
			bodyFile,
			comment: buildInstallSmokeRedComment(red, opts),
			unchangedMarker: redSetMarker(red, day),
			gh,
		});
		if (opts.escalated && opts.escalated.length > 0) {
			appendSummary(
				env,
				`- ${workflow}: ${red.length} macOS capacity cancel${red.length === 1 ? "" : "s"} (no runner); notice filed (${opts.escalated.map((job) => `${job.name} on ${job.days.join(", ")}`).join("; ")}).`,
			);
		}
		const issue = result.issueNumber ? ` #${result.issueNumber}` : "";
		console.log(
			`[notify-install-smoke-drift] red set (${names}): tracking issue ${result.action}${issue}.`,
		);
		return 0;
	}

	const result = upsertTrackingIssue({
		title,
		label: SCHEDULED_RED_LOOKUP_LABEL,
		clean: true,
		closeWhenClean: true,
		closeComment: `Scheduled ${workflow} run ${runUrl} finished with every job \`success\` or \`skipped\` — closing (#6238).`,
		gh,
	});
	console.log(
		result.action === "closed"
			? `[notify-install-smoke-drift] closed tracking issue #${result.issueNumber} (every job green).`
			: "[notify-install-smoke-drift] every job green, no open tracking issue — nothing to do.",
	);
	return 0;
}

if (argv.includes("--run")) {
	let code;
	try {
		code = mainRun(process.env);
	} catch (e) {
		console.error(
			`::error::[notify-install-smoke-drift] could not judge the run: ${e?.message ?? e}`,
		);
		code = 1;
	}
	process.exit(code);
}

try {
	main(process.env);
} catch (e) {
	console.error(
		`[notify-install-smoke-drift] unexpected error (never fails the job): ${e?.message ?? e}`,
	);
}
process.exit(0);
