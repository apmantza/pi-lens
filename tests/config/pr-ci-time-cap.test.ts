import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

// Recurrence (#5182): `Prove diff` had a 90-minute cap, and one PR run took
// 68.8 minutes from its first job to its last while every gating job was done.
// Every job of a PR run must end inside 15 minutes, so a slow job is reported
// as cancelled, which `CI gate` and ci-verdict do not read as a pass unless a
// shard's gating steps had already succeeded (#4672).

const WORKFLOWS = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../.github/workflows",
);

type Job = {
	needs?: string | string[];
	uses?: string;
	"timeout-minutes"?: unknown;
};
type Workflow = { on?: unknown; jobs?: Record<string, Job> };

const load = (file: string) =>
	yaml.load(readFileSync(join(WORKFLOWS, file), "utf8")) as Workflow;

function runsOnPullRequest(on: unknown): boolean {
	if (on === "pull_request") return true;
	if (Array.isArray(on)) return on.includes("pull_request");
	return typeof on === "object" && on !== null && "pull_request" in on;
}

/** Each job with no literal cap at or under its limit, as `job: cap`. */
function overCap(workflow: Workflow): string[] {
	const jobs = workflow.jobs ?? {};
	const gate = jobs["ci-gate"]?.needs ?? [];
	const gated = new Set([gate].flat());
	// A shard aggregate only reads results, so the job that uses the time is one
	// level further down.
	for (const id of [...gated])
		for (const dependency of [jobs[id]?.needs ?? []].flat())
			gated.add(dependency);
	return Object.entries(jobs).flatMap(([id, job]) => {
		if (job.uses?.startsWith("./.github/workflows/"))
			return overCap(load(job.uses.split("/").at(-1) ?? "")).map(
				(row) => `${id} / ${row}`,
			);
		const cap = job["timeout-minutes"];
		const limit = gated.has(id) ? 13 : 14;
		return typeof cap === "number" && cap <= limit ? [] : [`${id}: ${cap}`];
	});
}

describe("time cap of a PR run (#5182)", () => {
	const files = readdirSync(WORKFLOWS).filter(
		(file) => /\.ya?ml$/.test(file) && runsOnPullRequest(load(file).on),
	);

	it("finds the workflows a PR starts", () => {
		assertNonEmptyScan("workflows a pull request starts", files.length, 6);
		expect(files).toEqual(
			expect.arrayContaining(["ci.yml", "install-smoke.yml", "lint.yml"]),
		);
	});

	it.each(files)("%s: no job may run past 14 minutes", (file) => {
		expect(overCap(load(file))).toEqual([]);
	});

	it("names a job with a high, a computed or no cap", () => {
		expect(
			overCap({
				jobs: {
					"ci-gate": { needs: ["aggregate"], "timeout-minutes": 5 },
					aggregate: { needs: "shards", "timeout-minutes": 5 },
					shards: { "timeout-minutes": 14 },
					advisory: { "timeout-minutes": 14 },
					high: { "timeout-minutes": 15 },
					computed: { "timeout-minutes": "${{ inputs.cap }}" },
					absent: {},
				},
			}),
		).toEqual([
			"shards: 14",
			"high: 15",
			"computed: ${{ inputs.cap }}",
			"absent: undefined",
		]);
	});
});
