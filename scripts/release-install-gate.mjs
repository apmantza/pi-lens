#!/usr/bin/env node
/**
 * The release's verdict on the install matrix (#6481), read from this run's job
 * fields, never from log text. A `needs:` on the matrix would wait for every
 * macOS runner (84 minutes on 2026-12-22), so the release polls instead.
 *
 *   Linux and Windows cells  completed success, or the publish is blocked
 *   macOS cell ran, failed   blocked
 *   macOS cell running       waited for; blocked at the deadline
 *   macOS cell queued        waited for; at the deadline published, and
 *                            printed "not measured on macOS"
 *   no runner took it        published, and printed "not measured on macOS"
 *   no answer about it       waited for; blocked at the deadline
 *   unreadable, missing      blocked
 *
 * Usage: node scripts/release-install-gate.mjs
 *   reads GITHUB_REPOSITORY, GITHUB_RUN_ID and GH_TOKEN. Exit 0 = publish.
 */
import { execFileSync } from "node:child_process";
import * as ciVerdict from "./ci-verdict.mjs";
import { cellJobName, cellsFor } from "./install-matrix-cells.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const PACK_JOB = "install-matrix / pack";
export const GATE_DEADLINE_MS = 45 * 60 * 1000;
const POLL_MS = 30 * 1000;

function ghApi(args) {
	return execFileSync("gh", args, {
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 32 * 1024 * 1024,
	});
}

/**
 * One reading of the run's jobs. `block` ends the gate, `wait` asks for another
 * reading, and neither means publish, with `notMeasured` printed.
 * `readUntested(job)` answers "queued", "no-runner" or null for a macOS job
 * that is queued or was cancelled (#6483). "no-runner" publishes, "queued"
 * does so only `atDeadline`, and null (a failed read, a runner just taken, or
 * an earlier red) is not known yet: waited for, blocked at the deadline.
 */
export function judgeInstallJobs(jobs, readUntested, atDeadline = false) {
	const block = [];
	const wait = [];
	const notMeasured = [];
	const byName = new Map(jobs.map((job) => [job.name, job]));
	const pack = byName.get(PACK_JOB);
	const packFailed =
		pack?.status === "completed" && pack.conclusion !== "success";
	for (const cell of cellsFor({ event: "release" })) {
		const name = cellJobName(cell);
		const job = byName.get(name);
		if (!job) {
			(packFailed ? block : wait).push(`${name}: not in the run`);
			continue;
		}
		const state = `${name}: ${job.status}/${job.conclusion}`;
		if (job.status === "completed" && job.conclusion === "success") continue;
		const mac = cell.os === "macos-latest";
		const mayBeUntested =
			mac &&
			(job.status === "queued" ||
				(job.status === "completed" && job.conclusion === "cancelled"));
		const why = mayBeUntested ? readUntested(job) : null;
		if (why === "no-runner" || (why === "queued" && atDeadline))
			notMeasured.push(`${name} (${why})`);
		else if (job.status === "completed" && !mayBeUntested) block.push(state);
		else wait.push(state);
	}
	return { block, wait, notMeasured };
}

/**
 * #6483 owns the rule for a macOS job without a runner: its
 * `readUntestedLeg`, which reads a check-run row, so the job's `html_url`
 * stands in for `detailsUrl`. A tree without it answers null, which blocks.
 */
// `Reflect.get`: a named import of a missing export does not load.
export const readFromCiVerdict =
	(repository, read = Reflect.get(ciVerdict, "readUntestedLeg")) =>
	(job) =>
		read?.(repository, { ...job, detailsUrl: job.html_url })?.untested ?? null;

export async function runGate({
	repository,
	runId,
	gh = ghApi,
	readUntested = readFromCiVerdict(repository),
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now = Date.now,
	log = console.log,
}) {
	const deadline = now() + GATE_DEADLINE_MS;
	for (;;) {
		// Taken before the read, so the last verdict rests on a reading made at
		// or after the deadline.
		const atDeadline = now() >= deadline;
		let verdict;
		try {
			const listed = JSON.parse(
				gh([
					"api",
					`repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
				]),
			);
			if (
				!Array.isArray(listed.jobs) ||
				listed.total_count > listed.jobs.length
			)
				throw new Error("the job list is incomplete");
			verdict = judgeInstallJobs(listed.jobs, readUntested, atDeadline);
		} catch (error) {
			verdict = {
				block: [],
				wait: [`unreadable: ${error?.message ?? error}`],
				notMeasured: [],
			};
		}
		const { block, wait, notMeasured } = verdict;
		if (block.length || (wait.length && atDeadline)) {
			for (const line of block) log(`BLOCK ${line}`);
			for (const line of wait)
				log(`${atDeadline ? "BLOCK" : "still waiting:"} ${line}`);
			return 1;
		}
		if (!wait.length) {
			for (const name of notMeasured)
				log(`not measured on macOS: ${name}; rerun that job after the publish`);
			log("install matrix passed: publish");
			return 0;
		}
		log(`waiting on ${wait.length} job(s): ${wait[0]}`);
		await sleep(Math.max(0, Math.min(POLL_MS, deadline - now())));
	}
}

if (isMainModule(import.meta.url)) {
	const { GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
	if (!GITHUB_REPOSITORY || !/^\d+$/.test(GITHUB_RUN_ID ?? "")) {
		console.error("GITHUB_REPOSITORY and GITHUB_RUN_ID are required");
		process.exit(2);
	}
	runGate({ repository: GITHUB_REPOSITORY, runId: GITHUB_RUN_ID }).then(
		(code) => process.exit(code),
		(error) => {
			console.log(`BLOCK unreadable: ${error?.stack ?? error}`);
			process.exit(1);
		},
	);
}
