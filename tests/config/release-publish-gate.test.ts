// #6184 / run 49504466749 (v4.6.2): `prepare` set should_publish=true, then
// failed at "Unrolled .changelog entries remain"; `release` was skipped
// because prepare failed; `publish-npm` published anyway. Its `if` read the
// prepare output (survives the failure), admitted needs.release.result ==
// 'skipped' (meant for the manual republish dispatch), and -- because it
// names !cancelled() -- GitHub does not imply success() for its needs, so
// nothing required prepare to have succeeded. The gate must fail closed:
// publish-npm runs only when prepare succeeded, and a skipped release is
// admitted only on the workflow_dispatch republish path, never on a push.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");

type Job = { if?: unknown };
type Workflow = { jobs?: Record<string, Job> };

function publishNpmCondition(): string {
	const workflow = yaml.load(
		readFileSync(resolve(ROOT, ".github/workflows/release.yml"), "utf8"),
	) as Workflow;
	const condition = workflow.jobs?.["publish-npm"]?.if;
	if (typeof condition !== "string" || condition.trim() === "") {
		throw new Error("release.yml publish-npm job has no `if` condition");
	}
	return condition;
}

type Scenario = {
	prepareResult: string;
	releaseResult: string;
	eventName: string;
	republish: string;
	/** #6193: the install-cells result; a scenario that omits it passed. */
	cellsResult?: string;
	/** #6481: the install-gate result, likewise. */
	gateResult?: string;
};

/**
 * Evaluate the job condition with every context reference replaced by the
 * scenario's literal, in longest-first order so
 * `github.event.inputs.republish` is not half-consumed by `github.event_name`'s
 * neighbour spelling. An unreplaced reference stays an identifier and throws,
 * which reds rather than silently passing.
 */
function evaluate(condition: string, scenario: Scenario): boolean {
	const expression = condition
		.replace(/^\s*\$\{\{/, "")
		.replace(/\}\}\s*$/, "")
		.replaceAll("!cancelled()", "true")
		.replaceAll("needs.prepare.outputs.should_publish", JSON.stringify("true"))
		.replaceAll(
			"github.event.inputs.republish",
			JSON.stringify(scenario.republish),
		)
		.replaceAll("needs.prepare.result", JSON.stringify(scenario.prepareResult))
		.replaceAll("needs.release.result", JSON.stringify(scenario.releaseResult))
		.replaceAll(
			"needs.install-cells.result",
			JSON.stringify(scenario.cellsResult ?? "success"),
		)
		.replaceAll(
			"needs.install-gate.result",
			JSON.stringify(scenario.gateResult ?? "success"),
		)
		.replaceAll("github.event_name", JSON.stringify(scenario.eventName))
		.replaceAll("github.ref", JSON.stringify("refs/heads/master"));
	// biome-ignore lint/suspicious/noFunction: test-only evaluation of the workflow's own condition shape, every reference above is a literal
	return new Function(`return (${expression})`)() === true;
}

describe("release.yml publish-npm gate (#6184)", () => {
	const condition = publishNpmCondition();

	it("names the prepare result in the publish-npm condition", () => {
		expect(condition).toContain("needs.prepare.result == 'success'");
	});

	it("does not publish after a failed prepare, release skipped, on a push", () => {
		expect(
			evaluate(condition, {
				prepareResult: "failure",
				releaseResult: "skipped",
				eventName: "push",
				republish: "false",
			}),
		).toBe(false);
	});

	it("does not publish after a failed prepare even on a republish dispatch", () => {
		expect(
			evaluate(condition, {
				prepareResult: "failure",
				releaseResult: "success",
				eventName: "workflow_dispatch",
				republish: "true",
			}),
		).toBe(false);
	});

	it("does not admit a skipped release on a push event", () => {
		expect(
			evaluate(condition, {
				prepareResult: "success",
				releaseResult: "skipped",
				eventName: "push",
				republish: "false",
			}),
		).toBe(false);
	});

	it("does not admit a skipped release on a dispatch without the republish input", () => {
		expect(
			evaluate(condition, {
				prepareResult: "success",
				releaseResult: "skipped",
				eventName: "workflow_dispatch",
				republish: "false",
			}),
		).toBe(false);
	});

	// Recurrence #6481: 4.7.0 published a package no job had installed.
	it.each(["failure", "cancelled", "skipped"])(
		"does not publish when the install gate result is %s",
		(gateResult) => {
			expect(
				evaluate(condition, {
					prepareResult: "success",
					releaseResult: "success",
					eventName: "push",
					republish: "false",
					gateResult,
				}),
			).toBe(false);
		},
	);

	it("publishes after a successful release on a push", () => {
		expect(
			evaluate(condition, {
				prepareResult: "success",
				releaseResult: "success",
				eventName: "push",
				republish: "false",
			}),
		).toBe(true);
	});

	it("publishes on the manual republish dispatch where release is skipped", () => {
		expect(
			evaluate(condition, {
				prepareResult: "success",
				releaseResult: "skipped",
				eventName: "workflow_dispatch",
				republish: "true",
			}),
		).toBe(true);
	});

	// Recurrence (#6193): 4.6.2 published while a `git:` install of it failed
	// under Bun and pnpm. `!cancelled()` drops the implicit success() over
	// needs, so a red, cancelled or skipped install cell must be refused by
	// name, on a push and on the republish dispatch alike.
	it.each(["failure", "cancelled", "skipped"])(
		"does not publish when the install cells are %s",
		(cellsResult) => {
			for (const scenario of [
				{ releaseResult: "success", eventName: "push", republish: "false" },
				{
					releaseResult: "skipped",
					eventName: "workflow_dispatch",
					republish: "true",
				},
			]) {
				expect(
					evaluate(condition, {
						prepareResult: "success",
						cellsResult,
						...scenario,
					}),
				).toBe(false);
			}
		},
	);
});
