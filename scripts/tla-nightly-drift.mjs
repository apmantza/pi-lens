#!/usr/bin/env node
/** #3878: report merged source changes whose note-only models did not move. */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
	GATED_FAMILIES,
	MODEL_FILE,
	loadCoverageMap,
	matchGlob,
} from "./lib/tla-coverage.mjs";
import { ghPrFiles, PR_FILES_API_CAP } from "./ci-changed-files.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

export function driftForFiles(map, files) {
	const drift = new Map();
	for (const [glob, families] of Object.entries(map.map ?? {})) {
		if (families === "unmodelled") continue;
		if (!Array.isArray(families) || !families.length)
			throw new Error(`unclassifiable row ${glob}`);
		for (const family of families) {
			if (!map.families.includes(family))
				throw new Error(`unknown family ${family}`);
			if (GATED_FAMILIES.has(family)) continue;
			const matched = files.filter((file) => matchGlob(glob, file));
			if (
				!matched.length ||
				files.some(
					(file) =>
						file.startsWith(`formal/${family}/`) && MODEL_FILE.test(file),
				)
			)
				continue;
			drift.set(family, [
				...new Set([...(drift.get(family) ?? []), ...matched]),
			]);
		}
	}
	return [...drift].sort(([a], [b]) => a.localeCompare(b));
}

/** Page through closed PRs by update time; no search API's 1000-result cap. */
export function collectDrift({ map, since, until, listPage, filesForPr }) {
	const rows = [];
	for (let page = 1; ; page += 1) {
		const prs = listPage(page);
		for (const pr of prs) {
			if (
				!pr.merged_at ||
				pr.base.ref !== "master" ||
				Date.parse(pr.merged_at) <= Date.parse(since) ||
				Date.parse(pr.merged_at) > Date.parse(until)
			)
				continue;
			for (const [family, files] of driftForFiles(map, filesForPr(pr.number)))
				rows.push(
					`- #${pr.number}: ${family} (model: formal/${family}/); ${files.join(", ")}`,
				);
		}
		if (!prs.length || prs.at(-1).updated_at < since) break;
	}
	return rows;
}

function api(path) {
	return JSON.parse(
		execFileSync("gh", ["api", path], {
			encoding: "utf8",
			timeout: 60_000,
			maxBuffer: 64 * 1024 * 1024,
		}),
	);
}

/** The workflow's report job; its success is what advances the window. */
export const REPORT_JOB = "TLA+ nightly report (advisory)";

/**
 * Newest earlier run whose report job succeeded. A run that failed, was
 * cancelled or never reported must not advance the window, or the PRs merged
 * before it are never listed (#3878). The run's own conclusion is the wrong
 * test: a failing TLC shard fails the run while the report still succeeded.
 */
function lastReportedRun(runs, current, jobsFor) {
	return runs
		.filter(
			(run) => run.id !== current.id && run.created_at < current.created_at,
		)
		.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
		.find((run) =>
			jobsFor(run.id).some(
				(job) => job.name === REPORT_JOB && job.conclusion === "success",
			),
		);
}

export function run(env = process.env) {
	const repo = env.GITHUB_REPOSITORY;
	const current = api(`repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}`);
	const runs = api(
		`repos/${repo}/actions/workflows/tla-nightly.yml/runs?branch=master&status=completed&per_page=100`,
	).workflow_runs;
	const previous = lastReportedRun(
		runs,
		current,
		(id) => api(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`).jobs,
	);
	const since =
		previous?.created_at ??
		new Date(Date.parse(current.created_at) - 86400000).toISOString();
	const rows = collectDrift({
		map: loadCoverageMap(),
		since,
		until: current.created_at,
		listPage: (page) =>
			api(
				`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
			),
		filesForPr: (number) => {
			const files = ghPrFiles(repo, String(number));
			if (files.length >= PR_FILES_API_CAP)
				throw new Error(`PR #${number} reaches the file API cap`);
			return files;
		},
	});
	const report = `## TLA+ nightly drift\n\nWindow: (${since}, ${current.created_at}]${previous ? "" : " (bootstrap: previous UTC day)"}\n\n${rows.join("\n") || "No note-only model drift."}\n`;
	console.log(report);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report);
	return report;
}

if (isMainModule(import.meta.url)) run();
