/**
 * The LSP nightly installs its extra servers with the shared recipe (#6498).
 * What the recipe does with a failure is tested on the script itself, in
 * `tests/scripts/provision-lsp-servers.test.ts`; this file pins only how
 * `tool-smoke.yml` calls it.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");
const RECIPE = "scripts/provision-lsp-servers.sh";

interface Step {
	id?: string;
	run?: string;
	env?: Record<string, string>;
	"timeout-minutes"?: number;
}
const workflow = yaml.load(
	readFileSync(resolve(ROOT, ".github/workflows/tool-smoke.yml"), "utf8"),
) as { jobs: Record<string, { "timeout-minutes": number; steps: Step[] }> };
const job = workflow.jobs["tool-smoke"];
const extra = job.steps.find((step) => step.id === "extra_lsps") as Step;
const recipe = readFileSync(resolve(ROOT, RECIPE), "utf8");

/** Each call of the recipe: its step and the server ids it asks for. */
const calls = job.steps.flatMap((step) =>
	(step.run ?? "")
		.split("\n")
		.filter((line) => line.includes(RECIPE))
		.map((line) => ({
			step,
			ids: line.split(RECIPE)[1].replace("||", "").trim().split(" "),
		})),
);

describe("tool-smoke installs its extra LSP servers with the shared recipe", () => {
	it("asks for the six servers the nightly has today", () => {
		// The local-only servers stay out: each adds its install to a job that is
		// near its time bound.
		expect(calls.map((call) => call.ids)).toEqual([
			["docker-official"],
			["elixir", "lean", "ocaml", "shuck"],
			["java"],
		]);
	});

	it("keeps no second copy of a server's digest", () => {
		// Recurrence: #6498. With a copy in the workflow, GitHub and the local run
		// could judge two versions of one server.
		const digests = recipe.match(/\b[0-9a-f]{64}\b/g) ?? [];
		expect(digests.length).toBeGreaterThan(5);
		const steps = JSON.stringify(job.steps);
		for (const digest of digests) expect(steps).not.toContain(digest);
	});

	it("bounds the installs inside the step, and the step inside the job", () => {
		const bounds = calls
			.filter((call) => call.step === extra)
			.flatMap((call) => call.ids)
			.map((id) => {
				const bound = recipe.split(`\n    ${id}) provision "$id" `)[1];
				// 75 s is the recipe's bound on the link step of each server.
				return Number.parseInt(bound, 10) + 1.25;
			});
		expect(bounds).toHaveLength(4);
		const worst = bounds.reduce((sum, minutes) => sum + minutes, 0);
		const step = extra["timeout-minutes"] as number;
		expect(worst).toBeLessThanOrEqual(step);
		expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(step + 110);
	});

	it("lets the job go on without a server that did not install", () => {
		// Recurrence: #6247 F1, one failed download skipped every later layer.
		expect(extra.run).toMatch(
			/ elixir lean ocaml shuck \|\|\n +echo "::warning::/,
		);
		expect(extra.run).not.toMatch(/set -\w*e/);
	});

	it("keeps the archives out of the cached tool tree", () => {
		expect(extra.env?.PI_LENS_LSP_DOWNLOADS).toContain("runner.temp");
	});
});
