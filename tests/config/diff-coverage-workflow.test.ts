// #5857: ci.yml's `Diff coverage (advisory)` job runs scripts/ci-diff-coverage.mjs.
// The job's posture and the one build step the script cannot work without are
// pinned here; the script's own cases are tests/scripts/ci-diff-coverage.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { BUDGET_MS } from "../../scripts/ci-diff-coverage.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

type Step = {
	name?: string;
	run?: string;
	env?: Record<string, string>;
	"timeout-minutes"?: number;
};
type Job = {
	name?: string;
	if?: string;
	needs?: string | string[];
	"continue-on-error"?: boolean;
	"timeout-minutes"?: number;
	steps?: Step[];
};

function diffCoverageJob(): Job | undefined {
	const workflow = yaml.load(
		readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"),
	) as { jobs: Record<string, Job> };
	return workflow.jobs["diff-coverage"];
}

const measurements = JSON.parse(
	readFileSync(
		resolve(ROOT, "tests/support/diff-coverage-job-measurements.json"),
		"utf8",
	),
) as {
	runs: Array<{
		vitestLine: string;
		wallLine: string;
		vitestSeconds: number;
		wallSeconds: number;
	}>;
};

describe("ci.yml diff-coverage job (#5857)", () => {
	// Recurrence: a lane that lists "uncovered lines" becoming a merge gate or a
	// required name. It is advisory by the name suffix (ci-verdict reads that),
	// by continue-on-error, and it only runs where a diff exists.
	it("is advisory: suffixed name, continue-on-error, pull_request only", () => {
		const job = diffCoverageJob();
		expect(job?.name).toBe("Diff coverage (advisory)");
		expect(job?.["continue-on-error"]).toBe(true);
		// #5182: after a green gate, so it holds no runner a gating job waits for.
		expect(job?.needs).toBe("ci-gate");
		expect(job?.if).toBe(
			"${{ !cancelled() && github.event_name == 'pull_request' && needs.ci-gate.result == 'success' }}",
		);
	});

	// Recurrence (#4456 shape): a self-bound at or above its step cap ends the
	// run as a kill with no report. The script's budget sits a minute under the
	// step cap, the step cap under the job's.
	it("keeps the script budget under the step cap under the job cap", () => {
		const job = diffCoverageJob();
		const step = job?.steps?.find((entry) =>
			entry.run?.startsWith("node scripts/ci-diff-coverage.mjs"),
		);
		expect(step).toBeDefined();
		const stepCap = step?.["timeout-minutes"] ?? Infinity;
		expect(stepCap * 60_000).toBeGreaterThanOrEqual(BUDGET_MS + 60_000);
		expect(stepCap).toBeLessThan(job?.["timeout-minutes"] ?? 0);
	});

	// Recurrence: coverage of a compiled `.js` without its source map comes back
	// in `.js` line numbers, which are not the diff's; the script then refuses
	// the report. The source-map build, the dist build a selected test may read,
	// and the grammars come before it, and the base is the merge commit's first
	// parent (the tree's own base), never an event field spliced into a shell.
	it("builds with source maps before the script and diffs against HEAD^1", () => {
		const steps = diffCoverageJob()?.steps ?? [];
		const at = (run: string) => steps.findIndex((entry) => entry.run === run);
		const script = steps.findIndex((entry) =>
			entry.run?.startsWith("node scripts/ci-diff-coverage.mjs"),
		);
		expect(steps[script]?.run).toBe(
			"node scripts/ci-diff-coverage.mjs --base HEAD^1 --head HEAD",
		);
		expect(steps[script]?.run).not.toContain("${{");
		const maps = at("node_modules/.bin/tsc --project tsconfig.mutation.json");
		expect(maps).toBeGreaterThan(-1);
		expect(maps).toBeLessThan(script);
		expect(at("npm run build:dist")).toBeGreaterThan(-1);
		expect(at("npm run build:dist")).toBeLessThan(script);
		// A removed prerequisite reads as index -1, which is "before" everything.
		const grammars = at(
			"node scripts/download-grammars.js --core --dest grammars",
		);
		const install = at("npm ci --no-audit --no-fund --ignore-scripts");
		expect(grammars).toBeGreaterThan(-1);
		expect(grammars).toBeLessThan(script);
		expect(install).toBeGreaterThan(-1);
		expect(install).toBeLessThan(maps);
	});

	// Recurrence: a budget set by guess (#4456: the shuffle budget missed the
	// slowest real plan by 30 s). The raw lines of four merged PRs are tracked;
	// the script's budget keeps 25% over the slowest vitest start, the step cap
	// holds that run's whole wall plus the margin.
	it("sizes the budget from the tracked measurements of four merged PRs", () => {
		expect(measurements.runs).toHaveLength(4);
		for (const run of measurements.runs) {
			// The numbers are the raw lines' own, not retyped.
			expect(run.vitestLine).toContain(
				"in " + run.vitestSeconds.toFixed(1) + "s",
			);
			expect(run.wallLine).toContain(
				"wall " + run.wallSeconds.toFixed(2) + "s",
			);
		}
		const slowest = Math.max(
			...measurements.runs.map((run) => run.vitestSeconds),
		);
		expect(BUDGET_MS).toBeGreaterThanOrEqual(slowest * 1.25 * 1000);
		const step = diffCoverageJob()?.steps?.find((entry) =>
			entry.run?.startsWith("node scripts/ci-diff-coverage.mjs"),
		);
		const slowestWall = Math.max(
			...measurements.runs.map((run) => run.wallSeconds),
		);
		expect((step?.["timeout-minutes"] ?? 0) * 60).toBeGreaterThan(slowestWall);
	});
});
