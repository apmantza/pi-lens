// Pure helpers behind scripts/notify-install-smoke-drift.mjs (#2613 review
// S2/T3, then round-2 review F1) — kept free of child_process/gh (only
// resolveGhPath reads fs.existsSync) so the body/lookup logic is unit-testable
// without a live `gh` CLI,
// mirroring scripts/lib/drift-issue.mjs's own testing pattern for the SAME
// reason (that file: nightly `tool-smoke` silentOnClean drift; this file:
// nightly `strict-install.yml` host-latest install drift). `findDriftTrackingIssue`
// from drift-issue.mjs is reused directly (its title parameter was
// generalized for this second consumer) rather than a second title-matching
// copy. drift-issue.mjs's OWN close condition is a computed finding COUNT
// (`warnings.length === 0`), not this file's shape — it does not share F1.
//
// F1 (round 2): a real GitHub Actions `steps.<id>.outcome` has FOUR values —
// "success" | "failure" | "cancelled" | "skipped" — not two. The original
// `hasDrift` (some step "failure") was correct for FILING, but the caller
// used "not hasDrift" as the CLOSE condition, so a run with every step
// "cancelled" (concurrency's `cancel-in-progress` interrupting a nightly
// mid-run when a dispatch lands on the same ref) or "skipped" (a step's own
// `if:` never became true) had no "failure" anywhere and closed a live
// tracker as "self-resolved" — it never actually installed anything.
// `isCleanRun` (EVERY step "success") is the only correct close condition; a
// run that is neither drifting nor clean (some cancelled/skipped, nothing
// failed) takes NO action at all.

import { createHash } from "node:crypto";
import * as fs from "node:fs";

/**
 * Fixed absolute candidates for the GitHub CLI (SonarCloud S4036, #6440):
 * resolving `gh` through PATH lets a writable PATH entry shadow the binary.
 * The first existing candidate wins; an unreadable or empty probe falls
 * closed to the first absolute candidate, never a bare name. Same shape as
 * posixPsPath in scripts/lib/process-scan.mjs.
 */
export const GH_PATH_CANDIDATES = Object.freeze([
	"/usr/bin/gh",
	"/usr/local/bin/gh",
	"/opt/homebrew/bin/gh",
]);

/**
 * @param {(candidate: string) => boolean} [exists]
 * @returns {string}
 */
export function resolveGhPath(exists = fs.existsSync) {
	try {
		for (const candidate of GH_PATH_CANDIDATES) {
			if (exists(candidate)) return candidate;
		}
	} catch {
		/* unreadable filesystem — fall through to the absolute default */
	}
	return GH_PATH_CANDIDATES[0];
}

export const INSTALL_SMOKE_DRIFT_TITLE =
	"install-smoke: pi-coding-agent@latest install drift detected";

/** @typedef {"success" | "failure" | "cancelled" | "skipped"} StepOutcome */

/** The complete, real GitHub Actions `steps.<id>.outcome` enum (#2613 F1). */
const VALID_STEP_OUTCOMES = /** @type {const} */ ([
	"success",
	"failure",
	"cancelled",
	"skipped",
]);

/**
 * @typedef {Object} InstallSmokeDriftReport
 * @property {string} version
 * @property {{ name: string, outcome: string }[]} steps
 */

/**
 * A report is only actionable when every step outcome is one of the four
 * real values above. An env var that was never wired up (a workflow edit
 * that dropped it, or this script invoked outside the step that sets it)
 * reads as `undefined`/`""` here, not as a guessed "skipped" — guessing
 * would let a wiring bug quietly masquerade as an ordinary cancelled/skipped
 * run instead of surfacing as the distinct "unknown, took no action"
 * warning it should be (#2613 F1, attack C).
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {boolean}
 */
export function isValidReport(report) {
	return (
		report.steps.length > 0 &&
		report.steps.every((s) =>
			/** @type {readonly string[]} */ (VALID_STEP_OUTCOMES).includes(
				s.outcome,
			),
		)
	);
}

/**
 * The name of the first step whose outcome is "failure", in step order —
 * what the tracking issue names as "the failing step" (#2613 acceptance).
 * Only meaningful on a valid report; callers check `isValidReport` first.
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {string | null}
 */
export function firstFailingStep(report) {
	return report.steps.find((s) => s.outcome === "failure")?.name ?? null;
}

/**
 * FILE/REFRESH condition: at least one step genuinely failed. A cancelled or
 * skipped step is not a failure — see the module doc.
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {boolean}
 */
export function hasDrift(report) {
	return firstFailingStep(report) !== null;
}

/**
 * CLOSE condition (#2613 F1): every step succeeded. This is the ONLY
 * condition that may close an existing tracker — "not hasDrift" is NOT
 * equivalent (a cancelled or all-skipped run is neither a failure nor a
 * clean success, and must take no action either way).
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {boolean}
 */
export function isCleanRun(report) {
	return report.steps.every((s) => s.outcome === "success");
}

/**
 * Decide the ONE action a report calls for — pure, no I/O, no `gh` needed —
 * so this decision is directly unit-testable (#2613 F1). `"close-if-open"`
 * still needs a caller-side check for an existing tracker; that ambiguity
 * is resolved by the caller, not here.
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {"file-or-refresh" | "close-if-open" | "no-action" | "unknown"}
 */
export function decideAction(report) {
	if (!isValidReport(report)) return "unknown";
	if (hasDrift(report)) return "file-or-refresh";
	if (isCleanRun(report)) return "close-if-open";
	return "no-action";
}

/**
 * Build the tracking issue's Markdown body for a FAILING nightly run. Pure
 * string building — no I/O.
 *
 * @param {InstallSmokeDriftReport} report
 * @param {{ runUrl?: string | null }} [opts]
 * @returns {string}
 */
export function buildInstallSmokeDriftBody(report, opts = {}) {
	const failingStep = firstFailingStep(report);
	const lines = [
		"The nightly `strict-install.yml` workflow's advisory lane installed" +
			` \`@earendil-works/pi-coding-agent@${report.version}\`` +
			" (the `latest` dist-tag, resolved at run time) and hit a failure —" +
			" a pi release outside this repo's declared peerDependencies range" +
			" broke the install path (#2613).",
		"",
		`- Installed version: **${report.version}**`,
		`- Failing step: **${failingStep ?? "unknown"}**`,
		"",
		"| step | outcome |",
		"| --- | --- |",
		...report.steps.map((s) => `| ${s.name} | ${s.outcome} |`),
	];
	if (opts.runUrl) {
		lines.push("", `Workflow run: ${opts.runUrl}`);
	}
	lines.push(
		"",
		"_This issue is auto-refreshed by the nightly `strict-install.yml` workflow's" +
			" advisory lane — do not close it while the check is failing. It is" +
			" closed automatically once a nightly run installs `@latest` cleanly._",
	);
	return lines.join("\n");
}

/**
 * The comment posted when an EXISTING tracking issue is refreshed by
 * another failing run (never a new issue every night).
 *
 * @param {InstallSmokeDriftReport} report
 * @returns {string}
 */
export function buildInstallSmokeDriftComment(report) {
	return `Still failing: installed ${report.version}, failing step: ${firstFailingStep(report) ?? "unknown"}.`;
}

// ── Scheduled-run notice (#6238) ───────────────────────────────────────────
//
// The functions above judge ONE job's step outcomes (strict-install.yml's
// host-latest lane). install-smoke.yml's scheduled run fans out into ~30 jobs
// and had no notifier: 7 of 14 nightly runs were red between 2026-11-30 and
// 2026-12-15 and none was reported. All 7 were red ONLY because a macOS leg was
// `cancelled` with no step run ("The job was not acquired by Runner of type
// hosted even after multiple attempts", a macOS arm64 capacity shortage; runs
// 46479992542 to 49426636794), and the step-outcome table above reads a
// cancelled mix as "no action" by design.
//
// The job table is the opposite shape, because here the failure IS the
// verdict: a job conclusion is admitted as fine only when it is one of the two
// known-good values; every other value (`failure`, `cancelled`, `timed_out`,
// `startup_failure`, `action_required`, a missing or future value) is red.

/**
 * One tracker per scheduled workflow: the title carries the workflow's own
 * name, so two workflows red on the same night never share (or close) one
 * issue. `workflow` is the triggering run's `name`, from the workflow_run
 * event.
 *
 * @param {string} workflow
 * @returns {string}
 */
export function scheduledRedTitle(workflow) {
	return `${workflow}: a scheduled job failed or was cancelled`;
}

/**
 * The label a scheduled-run tracker is FOUND by. Never `priority:*`: triage
 * moved the first two trackers (#6275, #6278) from p2 to p3 within hours, and a
 * lookup that required p2 would have filed a duplicate on the next red night.
 */
export const SCHEDULED_RED_LOOKUP_LABEL = "area:tests";

/** The labels a NEW scheduled-run tracker is filed with (#6293: p2, never p3). */
export const SCHEDULED_RED_CREATE_LABELS = "area:tests,priority:p2";

/** Job conclusions that count as not red. `skipped` is an ordinary `if:`. */
const OK_JOB_CONCLUSIONS = /** @type {const} */ (["success", "skipped"]);

/**
 * @typedef {Object} RunJob
 * @property {string} name
 * @property {string | null | undefined} conclusion
 * @property {number} steps  how many steps the job reported (0 = never started)
 * @property {readonly string[]} labels  the runner labels the job asked for
 */

/**
 * A job GitHub never gave a runner: `cancelled`, no step, on a macOS label.
 * This is the only shape the one automatic retry covers (#6238): all 19
 * cancelled jobs read in 7 runs had zero steps, runner_id 0 and the
 * annotation quoted above.
 *
 * @param {RunJob} job
 * @returns {boolean}
 */
export function isUnacquiredMacosLeg(job) {
	return (
		job.conclusion === "cancelled" &&
		job.steps === 0 &&
		job.labels.some((label) => label.startsWith("macos"))
	);
}

/**
 * The red job set of a finished run, in the order GitHub reported them. A run
 * the jobs cannot vouch for is red too: no job that succeeded, or a run
 * conclusion other than `success` with no red job to name.
 *
 * @param {RunJob[]} jobs
 * @param {string | null | undefined} runConclusion
 * @returns {{ name: string, conclusion: string, unacquired: boolean }[]}
 */
export function redJobs(jobs, runConclusion) {
	const red = jobs
		.filter(
			(job) =>
				// The raw value, never String(): a one-element array would print as
				// "success" and read clean.
				!(
					/** @type {readonly unknown[]} */ (OK_JOB_CONCLUSIONS).includes(
						job.conclusion,
					)
				),
		)
		.map((job) => ({
			name: job.name,
			conclusion: String(job.conclusion),
			unacquired: isUnacquiredMacosLeg(job),
		}));
	if (red.length > 0) return red;
	if (!jobs.some((job) => job.conclusion === "success")) {
		return [
			{ name: "(no job succeeded)", conclusion: "none", unacquired: false },
		];
	}
	if (runConclusion !== "success") {
		return [
			{
				name: `(run concluded ${String(runConclusion)}, no red job)`,
				conclusion: String(runConclusion),
				unacquired: false,
			},
		];
	}
	return [];
}

/**
 * The ONE action a finished scheduled run calls for. `retry` is issued from
 * attempt 1 only, and only when every red job is an unacquired macOS leg, so a
 * run gets at most one automatic rerun and a real failure is never rerun.
 *
 * @param {{ jobs: RunJob[], runConclusion: string | null | undefined, attempt: number }} run
 * @returns {{ action: "retry" | "file-or-refresh" | "close-if-open", red: ReturnType<typeof redJobs> }}
 */
export function decideRunAction({ jobs, runConclusion, attempt }) {
	const red = redJobs(jobs, runConclusion);
	if (red.length === 0) return { action: "close-if-open", red };
	if (attempt === 1 && red.every((job) => job.unacquired)) {
		return { action: "retry", red };
	}
	return { action: "file-or-refresh", red };
}

/**
 * The dedupe marker: one notice per distinct red set per UTC day. Names are
 * sorted so GitHub's reporting order cannot split one set into two.
 *
 * @param {{ name: string }[]} red
 * @param {string} day  `YYYY-MM-DD`
 * @returns {string}
 */
export function redSetMarker(red, day) {
	const key = createHash("sha256")
		.update(
			red
				.map((job) => job.name)
				.sort((a, b) =>
					String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
				)
				.join("\n"),
		)
		.digest("hex")
		.slice(0, 12);
	return `<!-- scheduled-red set=${key} day=${day} -->`;
}

/** @param {{ conclusion: string, unacquired: boolean }} job */
function causeOf(job) {
	return job.unacquired
		? "cancelled, no runner acquired (macOS capacity)"
		: job.conclusion;
}

/**
 * @param {ReturnType<typeof redJobs>} red
 * @param {{ workflow: string, runUrl?: string | null, attempt: number, day: string, escalated?: { name: string, days: string[] }[] }} opts
 * @returns {string}
 */
export function buildInstallSmokeRedBody(red, opts) {
	const count = `${red.length} red job${red.length === 1 ? "" : "s"}`;
	return [
		`The scheduled \`${opts.workflow}\` run (attempt ${opts.attempt}, ${opts.day}) ended with ${count}: a conclusion other than \`success\` or \`skipped\` (#6238).`,
		"",
		"| job | conclusion |",
		"| --- | --- |",
		...red.map((job) => `| ${job.name} | ${causeOf(job)} |`),
		...(opts.runUrl ? ["", `Workflow run: ${opts.runUrl}`] : []),
		...(opts.escalated && opts.escalated.length > 0
			? [
					"",
					`**No runner for ${opts.escalated[0].days.length} consecutive days:**`,
					...opts.escalated.map(
						(job) => `- ${job.name}: ${job.days.join(", ")}`,
					),
				]
			: []),
		"",
		"A first attempt whose red jobs are all macOS legs that never got a runner is rerun once before it counts; this notice is for an attempt that stayed red after that, or was red for another reason.",
		"",
		redSetMarker(red, opts.day),
		"",
		"_Auto-refreshed by `install-smoke-notify.yml`, once per distinct red set per day. Closed by the next scheduled run whose every job is `success` or `skipped`._",
	].join("\n");
}

/**
 * @param {ReturnType<typeof redJobs>} red
 * @param {{ runUrl?: string | null, attempt: number, day: string }} opts
 * @returns {string}
 */
export function buildInstallSmokeRedComment(red, opts) {
	const names = red.map((job) => job.name).join("; ");
	const link = opts.runUrl ? ` ${opts.runUrl}` : "";
	return `Still red (${opts.day}, attempt ${opts.attempt}): ${names}.${link}`;
}
