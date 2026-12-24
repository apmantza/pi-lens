// #5854: ci.yml's `Prove diff (advisory)` job runs scripts/prove-diff.mjs on
// every pull request. The job's advisory posture, checkout history, build
// prerequisite, and timeout headroom above MUTATION_BUDGET_MINUTES (#5863
// acceptance addition) are pinned here; the script's own cases are
// tests/scripts/prove-diff.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { escapeRegExp } from "../../clients/string-utils.js";
import { jobCapEntries } from "../../scripts/lib/ci-runtime-cap.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

type Step = {
	name?: string;
	uses?: string;
	with?: Record<string, unknown>;
	run?: string;
	env?: Record<string, string>;
	"timeout-minutes"?: number;
};
type Job = {
	name?: string;
	if?: string;
	permissions?: Record<string, string>;
	needs?: string | string[];
	"continue-on-error"?: boolean;
	"timeout-minutes"?: number;
	steps?: Step[];
};

const file = ".github/workflows/ci.yml";
const workflow = yaml.load(readFileSync(resolve(ROOT, file), "utf8")) as {
	jobs: Record<string, Job>;
};
const job = workflow.jobs["prove-diff"];

describe("ci.yml prove-diff job (#5854)", () => {
	// Recurrence: a new PR-proof lane becoming a merge gate before it has live
	// history, or running on push or dispatch where there is no PR diff. It is
	// advisory by its `(advisory)` suffix (ci-verdict reads that), by
	// continue-on-error, read-only permissions, and pull_request-only trigger.
	it("is advisory: suffixed name, continue-on-error, read-only, pull_request only", () => {
		expect(job?.name).toBe("Prove diff (advisory)");
		expect(job?.["continue-on-error"]).toBe(true);
		// #5182: after a green gate, so it holds no runner a gating job waits for.
		expect(job?.needs).toBe("ci-gate");
		expect(job?.if).toBe(
			"${{ !cancelled() && github.event_name == 'pull_request' && needs.ci-gate.result == 'success' }}",
		);
		// #6254: read scopes only, for the PR's live body and closing-issue labels.
		expect(job?.permissions).toEqual({
			contents: "read",
			issues: "read",
			"pull-requests": "read",
		});
	});

	// Recurrence (#6254): the script reads the PR's title, body and the labels of
	// the issues it closes with the job token, then judges only a bug fix. A step
	// that lost the token would read every PR as unreadable and judge it, the
	// noise this job was changed to remove; one that put the token in `run:` text
	// would open expression injection.
	it("hands the script the job token through its env, never through the run text", () => {
		const step = job?.steps?.find((entry) =>
			entry.run?.includes("node scripts/prove-diff.mjs"),
		);
		expect(step?.env?.GITHUB_TOKEN).toBe("${{ github.token }}");
		expect(step?.run).not.toContain("GITHUB_TOKEN");
	});

	it("keeps proof outside the gate even through indirect dependencies", () => {
		const caps = jobCapEntries(workflow, file, escapeRegExp);
		expect(caps.find((entry) => entry.jobId === "test")?.gate).toBe("CI gate");
		expect(caps.find((entry) => entry.jobId === "prove-diff")).toMatchObject({
			gate: undefined,
		});
	});

	// Recurrence (#5863 / run 36098718085): the runner cancelling the job at
	// timeout-minutes before the script regains control, so no report exists.
	// The script's own deadline has to end it first. The upper bound is #5182:
	// with a 90-minute cap this job held PR runs open for up to 68 minutes.
	it("ends the script by its own deadline, inside the step cap, inside a job cap under 15 minutes", () => {
		const jobCap = Number(job?.["timeout-minutes"]);
		expect(jobCap).toBeLessThan(15);

		const step = job?.steps?.find((entry) =>
			entry.run?.includes("node scripts/prove-diff.mjs"),
		);
		expect(step).toBeDefined();
		const stepCap = Number(step?.["timeout-minutes"]);
		const words = String(step?.run).split(/\s+/);
		const deadline = Number(words[words.indexOf("--deadline-minutes") + 1]);
		expect(deadline).toBeGreaterThan(0);
		expect(stepCap).toBeGreaterThanOrEqual(deadline + 2);
		expect(jobCap).toBeGreaterThanOrEqual(stepCap + 2);
	});

	// Recurrence: a shallow checkout cannot resolve HEAD^1 or the merge base; a
	// bare `node scripts/prove-diff.mjs` without node_modules/.bin on PATH fails
	// CLI lookups inside mutated test runs (#4171); and splicing `${{` into run:
	// opens expression injection.
	it("checks out full history, installs, builds, puts node_modules/.bin on PATH, and diffs HEAD^1", () => {
		const steps = job?.steps ?? [];
		const checkout = steps.find((entry) =>
			entry.uses?.startsWith("actions/checkout@"),
		);
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
		expect(checkout?.with?.ref).toBeUndefined();

		const at = (run: string) => steps.findIndex((entry) => entry.run === run);
		const scriptIndex = steps.findIndex((entry) =>
			entry.run?.includes("node scripts/prove-diff.mjs"),
		);
		expect(scriptIndex).toBeGreaterThan(-1);
		const installIndex = at("npm ci --no-audit --no-fund --ignore-scripts");
		const buildIndex = at("npm run build");
		expect(installIndex).toBeGreaterThan(-1);
		expect(buildIndex).toBeGreaterThan(installIndex);
		expect(scriptIndex).toBeGreaterThan(buildIndex);

		const scriptRun = steps[scriptIndex]?.run ?? "";
		expect(scriptRun).not.toContain("${{");
		expect(scriptRun).toContain(
			'export PATH="$GITHUB_WORKSPACE/node_modules/.bin:$PATH"',
		);
		expect(scriptRun).toContain("node scripts/prove-diff.mjs --base HEAD^1");
		expect(
			scriptRun.indexOf(
				'export PATH="$GITHUB_WORKSPACE/node_modules/.bin:$PATH"',
			),
		).toBeLessThan(
			scriptRun.indexOf("node scripts/prove-diff.mjs --base HEAD^1"),
		);
	});
});
