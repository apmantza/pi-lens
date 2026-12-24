// Pins .github/workflows/install-smoke-notify.yml (#6238), the workflow that
// reports the scheduled runs of install-smoke.yml, grammar-health.yml and
// (#6293) the scheduled workflows that file no tracker of their own. A
// `workflow_run` workflow cannot be run from a branch, so these tests are the
// only pre-merge read of its gate: they load the REAL file with yaml and
// evaluate the LOADED `if:` string (never a hand-copied restatement) against
// synthetic `workflow_run` contexts, the technique of tests/config/ci-infra-kill-rerun-gate.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const NOTIFY_PATH = ".github/workflows/install-smoke-notify.yml";
// The workflows the notifier reports, by file; their `name:` is what
// `workflow_run.workflows` must hold (#6293). Which scheduled workflow is in
// this list or exempt is tests/config/scheduled-workflow-follow-up.test.ts.
const REPORTED_PATHS = [
	".github/workflows/install-smoke.yml",
	".github/workflows/install-matrix.yml",
	".github/workflows/grammar-health.yml",
	".github/workflows/codeql.yml",
	".github/workflows/lifecycle-smoke.yml",
	".github/workflows/osv-scan.yml",
	".github/workflows/parser-smoke.yml",
	".github/workflows/sonar-coverage.yml",
];

type Step = {
	name?: string;
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
};
type Workflow = {
	name?: string;
	on?: {
		workflow_run?: { workflows?: string[]; types?: string[] };
		[trigger: string]: unknown;
	};
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	permissions?: unknown;
	jobs?: Record<
		string,
		{
			if?: string;
			permissions?: Record<string, string>;
			"timeout-minutes"?: number;
			steps?: Step[];
		}
	>;
};

const load = (path: string): Workflow =>
	yaml.load(readFileSync(resolve(REPO_ROOT, path), "utf8")) as Workflow;
const notify = load(NOTIFY_PATH);
const job = notify.jobs?.notify;

interface Ctx {
	repository: string;
	headRepository: string;
	event: string;
	headBranch: string;
}
const GOOD: Ctx = {
	repository: "apmantza/pi-lens",
	headRepository: "apmantza/pi-lens",
	event: "schedule",
	headBranch: "master",
};

function evaluateIf(expr: string, ctx: Ctx): boolean {
	const paths: Array<[string, string]> = [
		["github.event.workflow_run.head_repository.full_name", ctx.headRepository],
		["github.event.workflow_run.event", ctx.event],
		["github.event.workflow_run.head_branch", ctx.headBranch],
		["github.repository", ctx.repository],
	];
	let out = expr;
	for (const [path, value] of paths) {
		out = out.split(path).join(JSON.stringify(value));
	}
	if (/(^|[^\w./])github\./.test(out)) {
		throw new Error(`unsubstituted github.* reference in: ${out}`);
	}
	return new Function(`return (${out});`)() === true;
}

describe("install-smoke-notify.yml (#6238)", () => {
	// Recurrence: the notifier reading a workflow other than the one it was
	// written for, or an event nobody can start from a branch.
	it("fires on the completion of the reported workflows, and on nothing else", () => {
		expect(notify.on?.workflow_run).toEqual({
			workflows: REPORTED_PATHS.map((path) => load(path).name),
			types: ["completed"],
		});
		expect(Object.keys(notify.on ?? {})).toEqual(["workflow_run"]);
	});

	// Recurrence (#4053): a dispatchable workflow holding `issues: write` lets a
	// branch dispatch write the shared tracker. This one must stay non-dispatchable
	// and write only for a scheduled run of this repository's master.
	it.each([
		["a scheduled master run of this repository starts", GOOD, true],
		[
			"a pull_request run is skipped",
			{ ...GOOD, event: "pull_request" },
			false,
		],
		["a push run is skipped", { ...GOOD, event: "push" }, false],
		[
			"a manual dispatch is skipped",
			{ ...GOOD, event: "workflow_dispatch" },
			false,
		],
		[
			"a fork's scheduled run is skipped",
			{ ...GOOD, headRepository: "x/pi-lens" },
			false,
		],
		[
			"a scheduled run of another branch is skipped",
			{ ...GOOD, headBranch: "dev" },
			false,
		],
	])("job gate: %s", (_label, ctx, expected) => {
		expect(evaluateIf(job?.if as string, ctx)).toBe(expected);
	});

	it("holds exactly the scopes it uses: rerun, checkout, tracking issue", () => {
		expect(notify.permissions).toEqual({});
		expect(job?.permissions).toEqual({
			actions: "write",
			contents: "read",
			issues: "write",
		});
	});

	// Recurrence (#6116 review): two notifiers for one run interleaving let an
	// older clean attempt close the tracker a newer red attempt had opened.
	// Recurrence (CodeRabbit on #6260): one shared group let a pull_request
	// completion replace a pending scheduled notifier, so the group is keyed by
	// the triggering workflow AND run.
	it("serializes the notifiers of one run, never cancels one mid-write, and gives every other run its own group", () => {
		expect(notify.concurrency).toEqual({
			group:
				"scheduled-run-notify-${{ github.event.workflow_run.name }}-${{ github.event.workflow_run.id }}",
			"cancel-in-progress": false,
		});
		const groupOf = (name: string, id: number) =>
			(notify.concurrency?.group ?? "")
				.replace("${{ github.event.workflow_run.name }}", name)
				.replace("${{ github.event.workflow_run.id }}", String(id));
		// attempt 1 and attempt 2 of one run: the same group.
		expect(groupOf("install-smoke", 5)).toBe(groupOf("install-smoke", 5));
		// another run, or another workflow: a different group.
		expect(groupOf("install-smoke", 5)).not.toBe(groupOf("install-smoke", 6));
		expect(groupOf("install-smoke", 5)).not.toBe(
			groupOf("Grammar health (nightly)", 5),
		);
	});

	// Recurrence (review F2 on #6260): `ref: <workflow_run.head_sha>` with
	// persisted credentials on a job that holds `actions: write` and
	// `issues: write` is a pwn request. It passed actionlint and every test
	// under tests/config, so only this pin keeps the next edit from shipping it.
	it("checks out the default branch's scripts with no credentials and runs nothing from the triggering run", () => {
		// Every checkout step is pinned, not the first: a second one with
		// `ref: refs/pull/1/head` passed actionlint and this test (verify r2 N2).
		const checkouts = (job?.steps ?? []).filter((s) =>
			s.uses?.startsWith("actions/checkout@"),
		);
		expect(checkouts.length).toBeGreaterThan(0);
		for (const checkout of checkouts) {
			expect(checkout.with).toEqual({
				"persist-credentials": false,
				"sparse-checkout": "scripts\n",
			});
		}
		// No step takes a workflow_run value inline (`run:` text, `with:` input,
		// `uses:` ref): they reach the script through `env:` only.
		for (const step of job?.steps ?? []) {
			expect(step.run ?? "").not.toContain("github.event.workflow_run");
			expect(JSON.stringify(step.with ?? {})).not.toContain(
				"github.event.workflow_run",
			);
			expect(step.uses ?? "").not.toContain("github.event.workflow_run");
		}
	});

	// Recurrence: an argument dropped here reaches the notifier as a missing
	// value; the attempt decides the retry, the conclusion decides the close.
	it("hands the notifier the run id, attempt, workflow name, conclusion and creation day through env, not inline", () => {
		const step = job?.steps?.find((s) =>
			s.run?.includes("notify-install-smoke-drift.mjs"),
		);
		expect(step?.run).not.toContain("${{");
		expect(step?.run).toContain("--run");
		expect(step?.run).toContain("--attempt");
		expect(step?.run).toContain("--workflow");
		expect(step?.run).toContain("--conclusion");
		expect(step?.run).toContain("--started");
		expect(step?.env).toMatchObject({
			RUN_ID: "${{ github.event.workflow_run.id }}",
			RUN_ATTEMPT: "${{ github.event.workflow_run.run_attempt }}",
			RUN_WORKFLOW: "${{ github.event.workflow_run.name }}",
			RUN_CONCLUSION: "${{ github.event.workflow_run.conclusion }}",
			RUN_CREATED_AT: "${{ github.event.workflow_run.created_at }}",
		});
		expect(step?.env).not.toHaveProperty("RUN_STARTED_AT");
		for (const name of [
			"RUN_ID",
			"RUN_ATTEMPT",
			"RUN_WORKFLOW",
			"RUN_CONCLUSION",
			"RUN_CREATED_AT",
		]) {
			expect(step?.run).toContain(`"$${name}"`);
		}
	});

	it("has its own timeout, below GitHub's default", () => {
		expect(job?.["timeout-minutes"]).toBeLessThanOrEqual(10);
	});
});
