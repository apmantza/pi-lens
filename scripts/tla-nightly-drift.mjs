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
 * The endpoint lists completed runs newest first; this run is still in
 * progress, and the workflow's concurrency group runs one at a time, so every
 * listed run is earlier.
 */
function lastReportedRun(runs, jobsFor) {
	return runs.find((run) =>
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

const DAY_MS = 86400000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateMs = (value, what) => {
	if (typeof value !== "string" || !DATE.test(value))
		throw new Error(`sunset: ${what} is not a YYYY-MM-DD date`);
	const ms = Date.parse(`${value}T00:00:00Z`);
	if (Number.isNaN(ms)) throw new Error(`sunset: ${what} is not a real date`);
	return ms;
};

/**
 * Retained families past their sunset (#3878 decision 4): a family that kept
 * its per-PR gate drops to a note after `afterDays` days with no model move
 * that found a defect. The clock for a family starts at the record's
 * `startedOn` or at that family's latest recorded move, whichever is later.
 * A record this cannot read throws, so a bad edit files the tracking issue
 * instead of passing as "nothing due".
 *
 * @param {{ sunset?: unknown }} map
 * @param {Date} today
 * @returns {string[]} one report row per due family
 */
export function sunsetDue(map, today) {
	const sunset = map.sunset;
	if (!sunset || typeof sunset !== "object")
		throw new Error("sunset: the coverage map has no sunset record");
	const { startedOn, afterDays, owner, defectFindingMoves } = sunset;
	if (!Number.isInteger(afterDays) || afterDays < 1)
		throw new Error("sunset: afterDays is not a positive integer");
	if (typeof owner !== "string" || !owner)
		throw new Error("sunset: the record names no owner");
	if (!Array.isArray(defectFindingMoves))
		throw new Error("sunset: defectFindingMoves is not a list");
	const started = dateMs(startedOn, "startedOn");
	const latest = new Map();
	for (const move of defectFindingMoves) {
		if (!GATED_FAMILIES.has(move?.family))
			throw new Error(`sunset: move names no retained family: ${move?.family}`);
		const at = dateMs(move.date, `the ${move.family} move date`);
		latest.set(move.family, Math.max(at, latest.get(move.family) ?? 0));
	}
	const rows = [];
	for (const family of [...GATED_FAMILIES].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	)) {
		const since = Math.max(started, latest.get(family) ?? 0);
		const due = since + afterDays * DAY_MS;
		if (today.getTime() < due) continue;
		const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
		rows.push(
			`- ${family}: no model move found a defect since ${iso(since)} (due ${iso(due)}); owner ${owner}: record the move in formal/coverage-map.json sunset.defectFindingMoves, or drop ${family} from GATED_FAMILIES`,
		);
	}
	return rows;
}

/** The sunset step of the nightly: prints due families, exit 1 when any. */
export function runSunset(env = process.env, today = new Date()) {
	const rows = sunsetDue(loadCoverageMap(), today);
	const report = `## TLA+ family sunset\n\n${rows.join("\n") || "No retained family is past its sunset."}\n`;
	console.log(report);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report);
	return rows.length ? 1 : 0;
}

/** The nightly's two steps share this entry; `--sunset` picks the second. */
export function main(argv, env = process.env, today = new Date()) {
	if (argv.includes("--sunset")) return runSunset(env, today);
	run(env);
	return 0;
}

if (isMainModule(import.meta.url))
	process.exitCode = main(process.argv.slice(2));
