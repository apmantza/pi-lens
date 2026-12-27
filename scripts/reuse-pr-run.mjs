#!/usr/bin/env node
/**
 * scripts/reuse-pr-run.mjs (#3801): may a push to master rely on the CI run a
 * pull request already finished on the same code? `ci.yml`'s `reuse-pr-run` job
 * asks, and skips the test jobs only when this writes `full_ci=false`.
 *
 * This is a gate. Code is the same only when the git tree ids are equal, and a
 * run counts only when it is one this file recognizes. Every other case, a
 * failed read included, writes nothing, and the full CI runs. So the script exits
 * 0 on a refusal and prints the reason.
 *
 * GitHub's run object names the pull request's head, never the merge commit
 * the run tested. `ci.yml` therefore puts that commit in a step name, which the
 * jobs API returns (`TESTED_COMMIT_STEP`). Equal trees mean equal workflow
 * files too: a `pull_request` run takes `ci.yml` from that same merge commit.
 */
import { appendFileSync } from "node:fs";
import { jobsUrl, readJobs } from "./check-shard-verdict.mjs";
import {
	BRANCH_PROTECTION_CONTEXTS,
	CAPACITY_LEGS,
	CI_JOB_NAMES,
	INSTALL_TEST_SKIPPED,
	isAdvisoryCheck,
} from "./lib/ci-checks.mjs";
import { githubGet } from "./lib/github-rest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

/** The step names that carry a value in `ci.yml`; the value follows. */
export const TESTED_COMMIT_STEP = "Tested commit ";
export const REUSED_RUN_STEP = "Reused run ";

/** The jobs a green pull request run leaves out: this decision, a TLA+ matrix
 * whose models did not change, the aggregates that start only on a red, and the
 * macOS leg of a diff that does not select it. */
const MAY_SKIP = new Set([
	CI_JOB_NAMES.REUSE_PR_RUN,
	CI_JOB_NAMES.UNIT_TESTS,
	CI_JOB_NAMES.TLA_CHECKS,
	"TLA+ models",
	INSTALL_TEST_SKIPPED,
]);

/** The one value a successful step's name carries after `prefix`, else null. */
function stepValue(jobs, prefix) {
	const steps = jobs
		.flatMap((job) => job.steps ?? [])
		.filter(
			(step) => step.conclusion === "success" && step.name?.startsWith(prefix),
		);
	return steps.length === 1 ? steps[0].name.slice(prefix.length) : null;
}

/**
 * The run a master run relied on, or null when it ran the full CI. A script
 * that reads master runs as a baseline takes the skipped jobs from that run.
 *
 * @param {object[]} jobs the master run's rows from the jobs API
 * @returns {string | null}
 */
export function reusedRunId(jobs) {
	return stepValue(jobs, REUSED_RUN_STEP);
}

/** Why this run cannot count, from the run object alone, or null. */
function runRefusal(run, repository) {
	if (run.event !== "pull_request") return `is a ${run.event} run`;
	if (run.head_repository?.full_name !== repository) return "is from a fork";
	if (run.run_attempt !== 1) return `is attempt ${run.run_attempt}, a rerun`;
	return null;
}

/**
 * Why these job rows do not vouch for the jobs a push would skip, or null. The
 * run may still be open. A green `CI gate` means that each of those jobs
 * passed, by the gate's own rule for the shard sets, so none can be missing.
 */
function jobsRefusal(jobs) {
	for (const name of BRANCH_PROTECTION_CONTEXTS) {
		if (!jobs.some((job) => job.name === name && job.conclusion === "success"))
			return `has no green "${name}"`;
	}
	// The gate also passes a shard that was cancelled after its tests; this does
	// not. A macOS leg may find no machine, and no push runs or skips an advisory
	// job, so those rows may be red or still open.
	const red = jobs.find(
		(job) =>
			job.conclusion !== "success" &&
			!(job.conclusion === "skipped" && MAY_SKIP.has(job.name)) &&
			!isAdvisoryCheck(job.name) &&
			!CAPACITY_LEGS.has(job.name),
	);
	return red ? `has "${red.name}" ${red.conclusion ?? red.status}` : null;
}

/**
 * The pull request run that tested the tree of `sha`, or the reason there is
 * none. Rejects when GitHub cannot be read.
 *
 * @param {{ sha: string, repository: string, token?: string, fetchImpl?: typeof fetch }} args
 * @returns {Promise<{ run: { id: number, html_url: string } | null, reason: string }>}
 */
export async function findReusableRun({
	sha,
	repository,
	token,
	fetchImpl = globalThis.fetch,
}) {
	const read = async (path) => {
		const response = await githubGet(path, fetchImpl);
		if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
		return response.json();
	};
	const commitOf = async (ref) => {
		const commit = await read(`/git/commits/${ref}`);
		if (!commit.tree?.sha) throw new Error(`commit ${ref} names no tree`);
		return commit;
	};

	const pushed = await commitOf(sha);
	// The merged head only finds the candidates. The tree decides.
	const head = pushed.parents[1]?.sha;
	if (!head) return { run: null, reason: `${sha} is not a merge commit` };
	const { workflow_runs: runs } = await read(
		`/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=100`,
	);
	const refusals = [];
	for (const run of runs) {
		let refusal = runRefusal(run, repository);
		if (!refusal) {
			const url = jobsUrl({ repository, run: String(run.id) });
			// The other reads carry `githubGet`'s limit; `readJobs` sets none.
			const jobs = await readJobs({
				url,
				token,
				fetchImpl: (input, init) =>
					fetchImpl(input, { ...init, signal: AbortSignal.timeout(10_000) }),
			});
			refusal = jobsRefusal(jobs);
			const tested = stepValue(jobs, TESTED_COMMIT_STEP);
			if (!refusal && !tested) refusal = "does not record its tested commit";
			if (!refusal && (await commitOf(tested)).tree.sha !== pushed.tree.sha)
				refusal = `tested ${tested}, whose tree is not the pushed tree`;
		}
		if (!refusal) return { run, reason: "" };
		refusals.push(`run ${run.id} ${refusal}`);
	}
	return {
		run: null,
		reason: refusals.join("; ") || `no CI run for merged head ${head}`,
	};
}

/**
 * The CI step: decide for GITHUB_SHA, write the outputs and the job summary.
 *
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} [fetchImpl]
 */
export async function main(env, fetchImpl = globalThis.fetch) {
	const { run, reason } = await findReusableRun({
		sha: env.GITHUB_SHA,
		repository: env.GITHUB_REPOSITORY,
		token: env.GITHUB_TOKEN,
		fetchImpl,
	}).catch((error) => ({ run: null, reason: `unreadable: ${error.message}` }));
	const line = run
		? `Tests skipped: this push relies on pull request run [${run.id}](${run.html_url}), which passed on the same git tree.`
		: `Full CI: no pull request run to rely on (${reason}).`;
	console.log(line);
	appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
	if (run)
		appendFileSync(env.GITHUB_OUTPUT, `run_id=${run.id}\nfull_ci=false\n`);
}

/**
 * The last step of the decision job: `newest=true` only when master's head is
 * this commit. The test jobs share the cancelling `master` group only then, so
 * an older run that is slow to reach them cannot cancel the newest one. Any
 * other answer, a failed read included, writes nothing: the run gets its own
 * group.
 *
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} [fetchImpl]
 */
export async function checkNewest(env, fetchImpl = globalThis.fetch) {
	let head;
	try {
		const response = await githubGet("/git/ref/heads/master", fetchImpl);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		head = (await response.json()).object?.sha;
	} catch (error) {
		console.log(`master's head is unreadable: ${error.message}`);
		return;
	}
	console.log(`master is at ${head}; this run tests ${env.GITHUB_SHA}.`);
	if (head && head === env.GITHUB_SHA)
		appendFileSync(env.GITHUB_OUTPUT, "newest=true\n");
}

if (isMainModule(import.meta.url)) {
	if (process.argv.includes("--newest")) await checkNewest(process.env);
	else await main(process.env);
}
