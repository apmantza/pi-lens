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

describe("ci.yml diff-coverage job (#5857)", () => {
	// Recurrence: a lane that lists "uncovered lines" becoming a merge gate or a
	// required name. It is advisory by the name suffix (ci-verdict reads that),
	// by continue-on-error, and it only runs where a diff exists.
	it("is advisory: suffixed name, continue-on-error, pull_request only", () => {
		const job = diffCoverageJob();
		expect(job?.name).toBe("Diff coverage (advisory)");
		expect(job?.["continue-on-error"]).toBe(true);
		expect(job?.if).toBe("github.event_name == 'pull_request'");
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
		expect(
			at("node scripts/download-grammars.js --core --dest grammars"),
		).toBeLessThan(script);
		expect(at("npm ci --no-audit --no-fund --ignore-scripts")).toBeLessThan(
			maps,
		);
	});
});
