#!/usr/bin/env node
/**
 * Files the p1 tracking issue for a red post-publish check (#6239).
 *
 * `release.yml`'s `post-publish` job installs the version `publish-npm` just
 * released under npm, pnpm and Bun and requires that pi loads it
 * (`scripts/post-publish-check.mjs`). When any cell is not green, this runs in
 * the one job that holds `issues: write` and opens ONE issue for that version
 * through `upsertTrackingIssue` (`scripts/lib/drift-issue.mjs`, the tracker
 * seam the nightly notifiers use): a second red run of the same version
 * refreshes it, and nothing here closes it. A published version is immutable,
 * so a red one does not resolve itself; the maintainer closes the issue once
 * the fix has shipped (`docs/pi-lens-release.md`, "Post-publish check").
 *
 * The aggregate result of the matrix is the whole input. It is read from env,
 * never interpolated into a command (`GH_TOKEN` aside, every value here is a
 * string a workflow expression produced). Only the literal `success` is a clean
 * run: a failed, cancelled, skipped, empty or unrecognised result files the
 * issue, because the one thing this job may not do is stay quiet about a
 * published package nobody saw load.
 *
 * Required env: POST_PUBLISH_RESULT (`needs.post-publish.result`),
 * PUBLISHED_VERSION (`needs.prepare.outputs.version`).
 * Optional: GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID (the run link),
 * and POST_PUBLISH_OUTCOMES_DIR (the downloaded post-publish outcome files, so
 * a registry timeout is named as a timeout rather than only as a red matrix,
 * and a registry query error is named as its own failure).
 *
 *   node scripts/notify-post-publish.mjs
 *
 * A `gh` failure exits 1: unlike the nightly notifiers, this job is the only
 * thing that tells the maintainer the release is not witnessed.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { upsertTrackingIssue } from "./lib/drift-issue.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { POST_PUBLISH_PMS, PUBLISHED_VERSION } from "./post-publish-check.mjs";

/** p1 ("blocks users or the train") and the installer area, as `gh --label`. */
export const POST_PUBLISH_LABELS = "priority:p1,area:installer";

/** The title the tracker is found by: one issue per published version. */
export function postPublishIssueTitle(version) {
	return `release: published pi-lens@${version} does not install and load`;
}

/** `"file"` for every result but the literal `success`; `"no-action"` for that one. */
export function decidePostPublishAction(result) {
	return result === "success" ? "no-action" : "file";
}

/** The version the issue names: the workflow's own output, or a marker when it is not one. */
function nameVersion(raw) {
	return PUBLISHED_VERSION.test(String(raw ?? ""))
		? String(raw)
		: "(unreadable version)";
}

/** Clip a diagnostic field to one bounded line of stderr. */
function clip(text, max) {
	const flat = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** The issue body. Pure string building. */
export function buildPostPublishIssueBody({
	version,
	result,
	runUrl,
	timeoutCells = [],
	errorCells = [],
}) {
	const lines = [
		`The post-publish check of \`pi-lens@${version}\` did not pass (matrix result: \`${result || "none"}\`).`,
		"",
		"`release.yml` installs the version `publish-npm` just released with the latest pi, through pi's own installer, under npm, pnpm and Bun, and requires that pi loads it, that it starts within the time and memory budget and that every command runs. At least one of those cells did not: it failed to install or load, was a slow start, used too much memory, or has a command that does not start. The package is already on npm, so users who install it can hit the same failure.",
		"",
	];
	if (timeoutCells.length > 0) {
		lines.push(
			`Registry timeout: npm did not serve \`pi-lens@${version}\` within the wait cap before the install ran in ${timeoutCells.join(", ")}. This is a registry timeout, not an install failure.`,
			"",
		);
	}
	if (errorCells.length > 0) {
		lines.push(
			`Registry query error: \`npm view\` could not query the registry in ${errorCells.join(", ")}. The registry was not shown to lag; this is a failed registry query, not a timeout.`,
			"",
		);
	}
	if (runUrl) lines.push(`Workflow run: ${runUrl}`, "");
	lines.push(
		'What to do: open the run, read each red `post-publish` cell, and follow `docs/pi-lens-release.md` "Post-publish check". Re-run only the red cells first; a cell that passes on the re-run was a registry or runner blip and needs no fix.',
		"",
		"This issue is not closed automatically. A published version cannot change, so close it once the fix has shipped in a later release.",
	);
	return lines.join("\n");
}

function workflowRunUrl(env) {
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
	if (!GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return null;
	return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
}

function realGh(args) {
	return execFileSync("gh", args, { encoding: "utf8" });
}

/** Read every outcome file the matrix jobs uploaded. A malformed one is skipped: the matrix result still files the issue. */
function readPostPublishOutcomes(dir) {
	if (!dir) return [];
	let entries;
	try {
		entries = fs.readdirSync(dir, { recursive: true });
	} catch {
		return [];
	}
	const outcomes = [];
	for (const entry of entries) {
		if (!String(entry).endsWith(".json")) continue;
		try {
			const row = JSON.parse(
				fs.readFileSync(path.join(dir, String(entry)), "utf8"),
			);
			if (row && typeof row === "object") outcomes.push(row);
		} catch (error) {
			// A malformed hand-off must not stop the issue from filing; leave one
			// bounded record so an unreadable hand-off is visible in the job log.
			console.error(
				`[notify-post-publish] skipped unreadable outcome file ${clip(entry, 120)}: ${clip(error?.message ?? error, 160)}`,
			);
		}
	}
	return outcomes;
}

const knownPm = (pm) =>
	typeof pm === "string" && POST_PUBLISH_PMS.includes(pm) ? pm : "unknown";

function cellsWithOutcome(outcomes, outcomeName) {
	return [
		...new Set(
			(outcomes ?? [])
				.filter((o) => o?.outcome === outcomeName)
				.map((o) => knownPm(o.pm)),
		),
	].sort();
}

/** Cell names whose outcome file reads `registry-timeout`, sorted and unique. */
export function timeoutCellsFromOutcomes(outcomes) {
	return cellsWithOutcome(outcomes, "registry-timeout");
}

/** Cell names whose outcome file reads `registry-error`, sorted and unique. */
export function errorCellsFromOutcomes(outcomes) {
	return cellsWithOutcome(outcomes, "registry-error");
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {(args: string[]) => string} [gh]  the GitHub API boundary, injectable
 * @returns {{ action: "created" | "updated" | "closed" | "no-action", issueNumber?: number }}
 */
export function main(env = process.env, gh = realGh) {
	const result = env.POST_PUBLISH_RESULT ?? "";
	if (decidePostPublishAction(result) === "no-action") {
		console.log("[notify-post-publish] the post-publish check passed.");
		return { action: "no-action" };
	}
	const version = nameVersion(env.PUBLISHED_VERSION);
	const runUrl = workflowRunUrl(env);
	const outcomes = readPostPublishOutcomes(env.POST_PUBLISH_OUTCOMES_DIR);
	const timeoutCells = timeoutCellsFromOutcomes(outcomes);
	const errorCells = errorCellsFromOutcomes(outcomes);
	const body = buildPostPublishIssueBody({
		version,
		result,
		runUrl,
		timeoutCells,
		errorCells,
	});
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilens-post-publish-"));
	const bodyFile = path.join(dir, "body.md");
	fs.writeFileSync(bodyFile, body);
	try {
		const action = upsertTrackingIssue({
			title: postPublishIssueTitle(version),
			label: POST_PUBLISH_LABELS,
			body,
			bodyFile,
			comment: `Still red: the post-publish check of pi-lens@${version} failed again (matrix result: ${result || "none"}).${timeoutCells.length ? ` Registry timeout in: ${timeoutCells.join(", ")}.` : ""}${errorCells.length ? ` Registry query error in: ${errorCells.join(", ")}.` : ""}${runUrl ? ` ${runUrl}` : ""}`,
			gh,
		});
		const issue = action.issueNumber ? ` #${action.issueNumber}` : "";
		console.log(
			`[notify-post-publish] ${action.action === "created" ? "filed a new p1 issue" : `updated p1 issue${issue}`} for pi-lens@${version}.`,
		);
		return action;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

if (isMainModule(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`[notify-post-publish] failed: ${error?.message ?? error}`);
		process.exitCode = 1;
	}
}
