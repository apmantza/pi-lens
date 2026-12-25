// #5182: `Changed tests shuffled`, `Diff coverage` and `Prove diff` run once, on
// the head that the label `ci:final` names. What each job does is pinned by
// targeted-tests-, diff-coverage- and prove-diff-workflow.test.ts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	FINAL_CHECKS,
	FINAL_CHECKS_LABEL,
	isAdvisoryCheck,
} from "../../scripts/lib/ci-checks.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const load = (file: string) =>
	yaml.load(readFileSync(resolve(ROOT, file), "utf8"));

type Job = {
	name?: string;
	if?: string;
	needs?: unknown;
	strategy?: { matrix?: Record<string, string[]> };
	permissions?: Record<string, string>;
};
type Workflow = {
	on: Record<string, unknown>;
	concurrency: Record<string, unknown>;
	jobs: Record<string, Job>;
};

const FINAL = load(".github/workflows/final-checks.yml") as Workflow;
const CI = load(".github/workflows/ci.yml") as Workflow;
const RAW_NAME = "${{ matrix.check }} (advisory)";

describe("final-checks.yml (#5182)", () => {
	// Recurrence: a trigger on `synchronize` puts the 16 runner minutes back on
	// every push, and `pull_request_target` would run a fork's code with a write
	// token.
	it("starts from a label on a pull request, and from nothing else", () => {
		expect(FINAL.on).toEqual({
			pull_request: { types: ["labeled"], branches: ["master"] },
		});
		for (const [id, job] of Object.entries(FINAL.jobs)) {
			expect(job.if, id).toBe(
				`\${{ github.event.label.name == '${FINAL_CHECKS_LABEL}' }}`,
			);
			expect(job.needs, id).toBeUndefined();
			for (const access of Object.values(job.permissions ?? { all: "write" }))
				expect(access, id).toBe("read");
		}
	});

	// Recurrence: the syncer creates only the labels its manifest lists, and it
	// never deletes (#2553). A label left out of the manifest is never created,
	// and an absent `ci:final` starts no checks, so no pull request can merge.
	it("uses a label that the manifest declares", () => {
		const labels = load(".github/labels.yml") as Array<{ name: string }>;
		expect(labels.map((label) => label.name)).toContain(FINAL_CHECKS_LABEL);
	});

	// Recurrence: a renamed job leaves the readers waiting for a check that never
	// comes, and a constant name lets the `skipped` row of the next label hide a
	// red result.
	it("posts the names the readers look for, and none of them for a skipped job", () => {
		const names = Object.values(FINAL.jobs).map((job) => {
			expect(job.name).toBe(RAW_NAME);
			expect(Object.keys(job.strategy?.matrix ?? {})).toEqual(["check"]);
			expect(job.strategy?.matrix?.check).toHaveLength(1);
			return RAW_NAME.replace(
				"${{ matrix.check }}",
				job.strategy?.matrix?.check[0] ?? "",
			);
		});
		expect(names.sort((a, b) => (a < b ? -1 : 1))).toEqual([...FINAL_CHECKS]);
		for (const name of [...names, RAW_NAME])
			expect(isAdvisoryCheck(name), name).toBe(true);
	});

	// Recurrence: a bot label that arrives while the checks run would cancel them
	// through a shared group, and the land would find no result.
	it("lets only a second request cancel a run", () => {
		expect(FINAL.concurrency).toEqual({
			group: `final-checks-\${{ github.ref }}-\${{ github.event.label.name == '${FINAL_CHECKS_LABEL}' && 'run' || github.run_id }}`,
			"cancel-in-progress": true,
		});
	});

	it("leaves none of the checks on ci.yml, which runs on every push", () => {
		const names = Object.values(CI.jobs).map((job) => job.name);
		expect(names).toContain("CI gate");
		expect(names.filter((name) => FINAL_CHECKS.includes(name ?? ""))).toEqual(
			[],
		);
	});
});
