// Pins the #4363 hot-path latency lane to its workflow-level contract. The real
// YAML is loaded, so each assertion reds on the edit that would break it.
//
// Recurrences this prevents:
//  - the lane's streak (10 consecutive green master push runs before it may
//    gate) reads the RUN conclusion. A `continue-on-error` job concludes success
//    on a regression, so the streak would count a red as green;
//  - an Actions cache added to the lane: the repository sits at its 10 GB cap
//    (#4358) and every cache write evicts an entry CI needs;
//  - the script's own time budget raised past the job cap, which would let a
//    hung sample end as a cancelled run instead of a harness failure;
//  - a push and a PR using different classifiers;
//  - (#4363, required check) a workflow-level `paths:` on pull_request, which
//    leaves the check "Expected" forever on a docs-only PR; a job-level `if:`,
//    which reports `skipped` where ci-verdict demands a literal success; and a
//    timing step left unguarded, which times the lane on every docs PR.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	DEFAULT_BUDGET_MS,
	DEFAULT_RUNS,
} from "../../scripts/check-hot-path-latency.mjs";
import { HOT_PATH_PATHS } from "../../scripts/ci-changed-files.mjs";
import { isAdvisoryCheck } from "../../scripts/lib/ci-checks.mjs";
import { stripSource } from "../support/sweep-kit.js";

const ROOT = resolve(import.meta.dirname, "../..");
type Step = {
	id?: string;
	if?: string;
	env?: Record<string, string>;
	name?: string;
	uses?: string;
	run?: string;
	with?: Record<string, unknown>;
};
const workflow = yaml.load(
	readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"),
) as {
	on: {
		pull_request: { branches: string[]; paths?: string[] };
		push: { branches: string[]; paths?: string[] };
	};
	permissions: unknown;
	concurrency: { group: string; "cancel-in-progress": unknown };
	jobs: Record<
		string,
		{
			name: string;
			needs?: string;
			outputs?: Record<string, string>;
			if?: unknown;
			"continue-on-error"?: unknown;
			"timeout-minutes": number;
			permissions: Record<string, string>;
			steps: Step[];
		}
	>;
};
const job = workflow.jobs.latency;

describe("hot-path latency workflow (#4363)", () => {
	it("names the gating check and keeps a truthful run conclusion", () => {
		expect(job?.name).toBe("Hot-path latency");
		expect(isAdvisoryCheck(job.name)).toBe(false);
		expect(job["continue-on-error"]).toBeUndefined();
	});

	it("uses no Actions cache (#4358)", () => {
		for (const step of job.steps) {
			expect(step.uses ?? "").not.toMatch(/actions\/cache/);
			expect(step.with?.cache).toBeUndefined();
		}
	});

	it("bounds the script's own budget at half the job cap", () => {
		expect(DEFAULT_BUDGET_MS / 60_000).toBeLessThanOrEqual(
			job["timeout-minutes"] / 2,
		);
	});

	it("uses the shared classifier instead of filtering the entire workflow", () => {
		expect(workflow.on.push.paths).toBeUndefined();
		expect(workflow.on.push.branches).toEqual(["master"]);
		expect(HOT_PATH_PATHS).toEqual(
			expect.arrayContaining([
				"clients/**",
				"index.ts",
				"scripts/hot-path-sample.mjs",
				"scripts/check-hot-path-latency.mjs",
				".github/workflows/ci.yml",
			]),
		);
		// Recurrence (#4363): a required check from a path-filtered workflow
		// stays "Expected" forever on a PR the filter skips.
		expect(workflow.on.pull_request.paths).toBeUndefined();
		expect(workflow.on.pull_request.branches).toEqual(["master"]);
	});

	it("always reports: no job-level skip, one classify step ahead of every timing step", () => {
		// Recurrence (#4363): a job `if:` that is false reports `skipped`, which
		// GitHub counts as passing but ci-verdict does not read as a literal
		// success (#2618); the check name must stay the required context.
		// #5182: `!cancelled()` also keeps it running after a red `changes`.
		// #3801: a master push that relies on a pull request run is the one skip.
		expect(job.if).toBe(
			"${{ !cancelled() && needs.reuse-pr-run.outputs.full_ci != 'false' && !inputs.macos_only }}",
		);
		expect(job.needs).toEqual(["changes", "reuse-pr-run"]);
		const changes = workflow.jobs.changes;
		expect(changes.outputs?.hotpath).toBe(
			"${{ steps.classify.outputs.hotpath }}",
		);
		const classify = changes.steps.find((s) => s.id === "classify");
		expect(classify?.run).toMatch(/node scripts\/ci-changed-files\.mjs\b/);
		expect(classify?.env?.GH_TOKEN).toBe("${{ github.token }}");
		// Recurrence (review r1 F1): EVENT_NAME hardcoded to `push` classifies
		// every PR as a push, so every docs PR times (3 min) with no red; a
		// dropped PR_NUMBER exits 2 and reds every PR.
		expect(classify?.env?.EVENT_NAME).toBe("${{ github.event_name }}");
		expect(classify?.env?.PR_NUMBER).toBe(
			"${{ github.event.pull_request.number }}",
		);
		expect(classify?.run).toContain('--event "$EVENT_NAME"');
		expect(classify?.run).toContain('--pr "$PR_NUMBER"');
		expect(classify?.if).toBeUndefined();
		expect(changes.permissions["pull-requests"]).toBe("read");
		const timing = [
			"Install dependencies",
			"Build head",
			"Build base",
			"Time the hot paths on base and head",
		];
		for (const name of timing) {
			const step = job.steps.find((s) => s.name === name);
			// `!= 'false'`, not `== 'true'`: an empty output (a doubt) times.
			expect(step?.if, name).toBe("needs.changes.outputs.hotpath != 'false'");
		}
		// Every step after the classifier is either a timing step above or the
		// no-op line: an unguarded newcomer would time every docs PR.
		const after = job.steps.filter((s) => !s.uses);
		const noop = after.find((s) => s.name === "No hot-path files changed");
		expect(noop?.if).toBe("needs.changes.outputs.hotpath == 'false'");
		expect(noop?.run).toContain("no hot-path files changed");
		expect(
			after
				.filter((s) => s !== noop && !timing.includes(s.name ?? ""))
				.map((s) => s.name),
		).toEqual([]);
	});

	it("is read-only and runs the gate script over two built trees", () => {
		expect(job.permissions).toEqual({ contents: "read" });
		const runs = job.steps.map((s) => s.run ?? "").join("\n");
		expect(runs).toMatch(/node scripts\/check-hot-path-latency\.mjs/);
		expect(runs.match(/npm run build/g)).toHaveLength(2);
		// The base is the checked-out commit's first parent: master's tip on a
		// pull request's merge ref, the previous commit on a push.
		expect(runs).toContain("git rev-parse HEAD^1");
	});

	it("pins the sample count the false-red argument rests on", () => {
		// Recurrence (review r1 F1): `--runs 5` survived the suite, and N=5 fails
		// about four times as often as N=15 at 20 percent runner spread.
		const gate = job.steps.find((s) =>
			s.run?.includes("check-hot-path-latency"),
		);
		expect(gate?.run).toContain(`--runs ${DEFAULT_RUNS}`);
		expect(DEFAULT_RUNS).toBe(15);
	});

	it("keeps the lane-defining checkout and install lines", () => {
		// Recurrence (review r1 F4): each of these edits survived the suite.
		// Depth 1 makes `HEAD^1` fail, so the lane would red on every run.
		const checkout = job.steps.find((s) =>
			s.uses?.startsWith("actions/checkout@"),
		);
		expect(checkout?.with?.["fetch-depth"]).toBe(2);
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		const install = job.steps.find((s) => s.name === "Install dependencies");
		expect(install?.run).toContain("npm ci");
		expect(install?.run).toContain("--ignore-scripts");
	});

	it("keys master-push runs on the commit so a merge train cancels none", () => {
		// Recurrence (review r1 F3): GitHub cancels a PENDING run when a newer one
		// queues in the same group, even with cancel-in-progress false. A cancelled
		// master run reads as not green in the 10-green flip command.
		const { group } = workflow.concurrency;
		expect(group).toContain("github.sha");
		expect(group).toContain(
			"github.event_name == 'pull_request' && github.ref",
		);
		expect(workflow.concurrency["cancel-in-progress"]).toBe(
			"${{ github.event_name == 'pull_request' }}",
		);
	});
});

describe("hot-path sampler scope (#4363)", () => {
	const sampler = stripSource(
		readFileSync(resolve(ROOT, "scripts/hot-path-sample.mjs"), "utf8"),
		{ strings: "keep" },
	);

	it("turns the lsp runner and tool installs off for dispatch", () => {
		// Recurrence (review r1 F4, c1): with `no-lsp` false a language server's
		// time enters dispatch_small and dispatch_large, which is neither pi-lens's
		// nor repeatable (5.4 s, 10.4 s and 1.5 s in one probe).
		expect(sampler).toMatch(
			/flags\.set\("no-lsp", true\);\s*const \{ dispatchLint \}/,
		);
		expect(sampler).toContain('process.env.PI_LENS_DISABLE_TOOL_INSTALL = "1"');
	});
});
