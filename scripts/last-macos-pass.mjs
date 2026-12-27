#!/usr/bin/env node
// #3801: macOS checks run nightly (install-smoke.yml) and a night with no
// machine is not a red, so the release preflight asks this when macOS last
// passed. Prints one line. Exit 0: within MAX_AGE_DAYS. Exit 1: older, or none
// listed (warn, do not block). Exit 2: unreadable.
//
//   node scripts/last-macos-pass.mjs [--repository owner/repo]

import { execFileSync } from "node:child_process";
import { isMainModule } from "./lib/is-main-module.mjs";

const MAX_AGE_DAYS = 3;
const NIGHTLY_LEG = "macos-nightly / Install test (macos-latest)";
const PI_LOAD = "pi-load · macos-latest · ";

/**
 * A pass is the nightly leg and every macOS pi-load cell succeeding. A skipped,
 * cancelled or absent job is not a pass. `mise-repro` is continue-on-error and
 * is not read.
 */
function passed(jobs) {
	const macos = jobs.filter(
		(job) => job.name === NIGHTLY_LEG || job.name.startsWith(PI_LOAD),
	);
	return (
		macos.some((job) => job.name === NIGHTLY_LEG) &&
		macos.some((job) => job.name.startsWith(PI_LOAD)) &&
		macos.every((job) => job.conclusion === "success")
	);
}

/**
 * @param {{ repository: string, ghExec: (args: string[]) => string, now?: () => number, log?: (line: string) => void }} io
 * @returns {number} exit code
 */
export function run({ repository, ghExec, now = Date.now, log = console.log }) {
	try {
		const read = (path) => JSON.parse(ghExec(["api", path]));
		// The event filter is GitHub's: pushes would fill a mixed page.
		const listed = ["schedule", "workflow_dispatch"]
			.flatMap(
				(event) =>
					read(
						`repos/${repository}/actions/workflows/install-smoke.yml/runs?branch=master&status=completed&event=${event}&per_page=30`,
					).workflow_runs,
			)
			.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
		for (const run of listed) {
			const { jobs } = read(
				`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`,
			);
			if (!passed(jobs)) continue;
			log(
				`macOS last passed ${run.created_at.slice(0, 10)} on ${run.head_sha.slice(0, 7)} (run ${run.id})`,
			);
			const age = now() - Date.parse(run.created_at);
			return age <= MAX_AGE_DAYS * 86_400_000 ? 0 : 1;
		}
		log(`macOS: no pass in the last ${listed.length} runs`);
		return 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`macOS: last pass unreadable: ${message.split("\n")[0]}`);
		return 2;
	}
}

if (isMainModule(import.meta.url)) {
	const at = process.argv.indexOf("--repository");
	process.exitCode = run({
		repository:
			at === -1
				? (process.env.GITHUB_REPOSITORY ?? "apmantza/pi-lens")
				: process.argv[at + 1],
		ghExec: (args) =>
			execFileSync("gh", args, {
				encoding: "utf8",
				timeout: 60_000,
				maxBuffer: 16 * 1024 * 1024,
			}),
	});
}
