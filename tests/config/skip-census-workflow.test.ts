// #6122 round 6: the skip census watches the real vitest JSON reports of both
// wired unit lanes. The Linux shards already write one; the Windows unit cell
// must add the JSON reporter and its own census step. A missing report is a
// refusal, so the steps run even when the test run went red.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { workflowDocument } from "../../scripts/dispatch-safety.mjs";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

const ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = "check-skip-census.mjs";
type Step = {
	name?: unknown;
	if?: unknown;
	run?: unknown;
	shell?: unknown;
	env?: Record<string, unknown>;
	"continue-on-error"?: unknown;
};
type Doc = {
	jobs?: Record<string, { steps?: Step[] }>;
};

const doc = workflowDocument(
	readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"),
) as Doc;

function steps(job: string): Step[] {
	return doc.jobs?.[job]?.steps ?? [];
}

function censusStep(job: string, lane: string): Step | undefined {
	return steps(job).find(
		(step) =>
			step.name === "Skip census" &&
			typeof step.run === "string" &&
			step.run.includes(SCRIPT) &&
			step.run.includes(`--lane ${lane}`),
	);
}

describe("ci.yml skip census steps (#6122)", () => {
	it("runs the linux census from each shard's own JSON report", () => {
		const step = censusStep("test", "linux");
		expect(step).toBeDefined();
		expect(step?.if).toBe("always()");
		expect(String(step?.run)).toContain(
			'--report "${RUNNER_TEMP}/vitest-results.json"',
		);
		const run = steps("test").find(
			(entry) =>
				typeof entry.run === "string" &&
				entry.run.includes("npm test") &&
				entry.run.includes("--shard"),
		);
		expect(String(run?.run)).toContain("--reporter=json");
		expect(String(run?.run)).toContain("vitest-results.json");
	});

	it("writes and judges a Windows JSON report in the Windows unit cell", () => {
		const runner = steps("unit-tests-windows").find(
			(entry) => entry.name === "Run Windows Vitest subset",
		);
		const run = String(runner?.run ?? "");
		expect(run).toContain("--reporter=json");
		expect(run).toContain("windows-vitest-results.json");
		const step = censusStep("unit-tests-windows", "win32");
		expect(step).toBeDefined();
		expect(step?.if).toBe("always()");
		expect(String(step?.run)).toContain(
			'--report "$RUNNER_TEMP/windows-vitest-results.json"',
		);
		expect(step?.env?.EVENT_NAME).toBe("${{ github.event_name }}");
		const runText = String(step?.run ?? "");
		expect(runText).toContain('if [[ "$EVENT_NAME" == "pull_request" ]]; then');
		expect(runText).toContain(
			'node scripts/check-skip-census.mjs --lane win32 --report "$RUNNER_TEMP/windows-vitest-results.json" --shard windows-unit --metadata "$RUNNER_TEMP/windows-vitest-pr-selection.json"',
		);
		expect(runText).toContain(
			'node scripts/check-skip-census.mjs --lane win32 --report "$RUNNER_TEMP/windows-vitest-results.json" --shard windows-unit\n',
		);
		expect(
			steps("unit-tests-windows").filter(
				(entry) => entry["continue-on-error"] !== undefined,
			),
		).toEqual([]);
	});

	it("names one census step per wired lane", () => {
		const all = [...steps("test"), ...steps("unit-tests-windows")].filter(
			(step) =>
				step.name === "Skip census" &&
				typeof step.run === "string" &&
				step.run.includes(SCRIPT),
		);
		assertNonEmptyScan("skip census steps", all.length, 2);
		expect(all).toHaveLength(2);
	});
});
