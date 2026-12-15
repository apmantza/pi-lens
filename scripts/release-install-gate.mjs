#!/usr/bin/env node
/**
 * Release install gate (#6193): `release.yml`'s publish job runs this before
 * `npm publish`. It waits for the strict install cells on the exact commit
 * being published and passes only when every one of them concluded `success`.
 *
 * WHY THIS EXISTS
 * 4.6.2 published while a `git:` install of it failed under Bun (#6193) and
 * pnpm (#6194). The cells that judge those installs ran in other workflows,
 * and nothing tied the publish to their result. This gate does: a cell that is
 * absent, still running at the deadline, cancelled, skipped or failed means
 * no publish. Only a concluded `success` passes (a known-good list, never a
 * list of bad conclusions).
 *
 * USAGE
 *   node scripts/release-install-gate.mjs --repo <owner/name> --sha <sha>
 *     [--deadline-minutes 35] [--poll-seconds 30]
 * Reads the token from GH_TOKEN. Exit 0 = every cell passed; 1 = no publish.
 */

import { restFetchCheckRunsPayload } from "./ci-verdict.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { resolveLatestByName } from "./lib/ci-checks.mjs";

/**
 * The strict install cells, by check-run name: ci.yml `prod-install-build`
 * (npm git install), install-smoke.yml `npm-strict` (the packed tarball under
 * npm's strict script policy) and `git-install` (Bun and pnpm git installs).
 * tests/config/release-install-gate.test.ts derives the same names from the
 * workflows, so a renamed job reds there instead of blocking every release.
 */
export const REQUIRED_INSTALL_CHECKS = Object.freeze([
	"Production install build (--omit=dev, from source)",
	"npm strict lifecycle policy · packed tarball",
	"git install · bun (strict)",
	"git install · pnpm (strict)",
]);

/**
 * Judge the check-runs of one commit. Pure.
 * @param {Array<{ name: string, status?: string, conclusion?: string | null, started_at?: string }>} checkRuns
 * @param {{ final: boolean }} opts `final`: the deadline passed, so a cell
 *   that is absent or still running is a failure, not a wait.
 * @returns {{ verdict: "pass" | "wait" | "fail", lines: string[] }}
 */
export function judgeInstallChecks(
	checkRuns,
	{ final },
	required = REQUIRED_INSTALL_CHECKS,
) {
	const latest = resolveLatestByName(checkRuns);
	const lines = [];
	let failed = false;
	let waiting = false;
	for (const name of required) {
		const run = latest.get(name);
		if (!run) {
			lines.push(`${name}: absent`);
			if (final) failed = true;
			else waiting = true;
		} else if (run.status !== "completed") {
			lines.push(`${name}: ${run.status ?? "unknown status"}`);
			if (final) failed = true;
			else waiting = true;
		} else if (String(run.conclusion ?? "").toLowerCase() === "success") {
			lines.push(`${name}: success`);
		} else {
			lines.push(`${name}: ${run.conclusion ?? "no conclusion"}`);
			failed = true;
		}
	}
	return { verdict: failed ? "fail" : waiting ? "wait" : "pass", lines };
}

function parseArgs(argv) {
	const opts = { deadlineMinutes: 35, pollSeconds: 30 };
	for (let i = 0; i < argv.length; i += 2) {
		const [key, value] = [argv[i], argv[i + 1]];
		if (value === undefined) return null;
		if (key === "--repo") opts.repo = value;
		else if (key === "--sha") opts.sha = value;
		else if (key === "--deadline-minutes") opts.deadlineMinutes = Number(value);
		else if (key === "--poll-seconds") opts.pollSeconds = Number(value);
		else return null;
	}
	return opts.repo && /^[0-9a-f]{40}$/.test(opts.sha ?? "") ? opts : null;
}

export async function main(
	argv = process.argv.slice(2),
	{
		fetchRuns = (repo, sha) =>
			restFetchCheckRunsPayload(repo, sha, { token: process.env.GH_TOKEN }),
		now = () => Date.now(),
		sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		log = console.log,
	} = {},
) {
	const opts = parseArgs(argv);
	if (!opts) {
		log(
			"usage: node scripts/release-install-gate.mjs --repo <owner/name> --sha <40-hex sha> [--deadline-minutes N] [--poll-seconds N]",
		);
		return 1;
	}
	const deadline = now() + opts.deadlineMinutes * 60_000;
	for (;;) {
		const final = now() >= deadline;
		let runs;
		try {
			runs = (await fetchRuns(opts.repo, opts.sha))?.check_runs;
		} catch (err) {
			log(`could not read check-runs: ${err?.message ?? err}`);
			runs = undefined;
		}
		if (!Array.isArray(runs)) {
			if (final) {
				log("no publish: the check-runs of this commit could not be read");
				return 1;
			}
		} else {
			const { verdict, lines } = judgeInstallChecks(runs, { final });
			if (verdict !== "wait") {
				for (const line of lines) log(`  ${line}`);
				log(
					verdict === "pass"
						? `install cells passed on ${opts.sha}`
						: `no publish: an install cell did not pass on ${opts.sha}`,
				);
				return verdict === "pass" ? 0 : 1;
			}
			log(`waiting: ${lines.join("; ")}`);
		}
		await sleep(opts.pollSeconds * 1000);
	}
}

if (isMainModule(import.meta.url)) {
	main().then(
		(code) => process.exit(code),
		(err) => {
			console.log(`no publish: ${err?.stack ?? err}`);
			process.exit(1);
		},
	);
}
