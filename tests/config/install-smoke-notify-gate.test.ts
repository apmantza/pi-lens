// Pins .github/workflows/install-smoke-notify.yml (#6238), the workflow that
// reports a scheduled install-smoke.yml run. A `workflow_run` workflow cannot
// be run from a branch, so these tests are the only pre-merge read of its
// gate: they load the REAL file with yaml and evaluate the LOADED `if:` string
// (never a hand-copied restatement) against synthetic `workflow_run` contexts,
// the technique of tests/config/ci-infra-kill-rerun-gate.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const NOTIFY_PATH = ".github/workflows/install-smoke-notify.yml";
const SMOKE_PATH = ".github/workflows/install-smoke.yml";

type Step = {
	name?: string;
	run?: string;
	uses?: string;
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
	it("fires on the completion of install-smoke.yml, and on nothing else", () => {
		expect(notify.on?.workflow_run).toEqual({
			workflows: [load(SMOKE_PATH).name],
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

	// Recurrence (#6116 review): two notifiers interleaving let an older clean
	// run close the tracker a newer red run had opened.
	it("serializes notifiers and never cancels one mid-write", () => {
		expect(notify.concurrency).toEqual({
			group: "install-smoke-notify",
			"cancel-in-progress": false,
		});
	});

	// Recurrence: an argument dropped here reaches the notifier as a missing
	// value; the attempt decides the retry, the conclusion decides the close.
	it("hands the notifier the run id, attempt, conclusion and start day through env, not inline", () => {
		const step = job?.steps?.find((s) =>
			s.run?.includes("notify-install-smoke-drift.mjs"),
		);
		expect(step?.run).not.toContain("${{");
		expect(step?.run).toContain("--run");
		expect(step?.run).toContain("--attempt");
		expect(step?.run).toContain("--conclusion");
		expect(step?.run).toContain("--started");
		expect(step?.env).toMatchObject({
			RUN_ID: "${{ github.event.workflow_run.id }}",
			RUN_ATTEMPT: "${{ github.event.workflow_run.run_attempt }}",
			RUN_CONCLUSION: "${{ github.event.workflow_run.conclusion }}",
			RUN_STARTED_AT: "${{ github.event.workflow_run.run_started_at }}",
		});
		for (const name of ["RUN_ID", "RUN_ATTEMPT", "RUN_CONCLUSION"]) {
			expect(step?.run).toContain(`"$${name}"`);
		}
	});

	it("has its own timeout, below GitHub's default", () => {
		expect(job?.["timeout-minutes"]).toBeLessThanOrEqual(10);
	});
});
