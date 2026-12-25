import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

/**
 * `.github/workflows/labels.yml` runs `micnncim/action-label-syncer`. Its
 * `prune` input must be exactly `false`: with `prune: true` the syncer DELETES
 * every live label the manifest does not list, and a deletion takes the label
 * off every issue and pull request and cannot be undone. Recurrences: #2553
 * (run 34042925533 stripped priority:p1..p3 from every open issue), #2614 (the
 * same deletions, logged, while the validation recorded success), and run
 * 51803488041 (2026-12-25, after #6606 touched the manifest: six live labels
 * deleted, review:synopsis and review:final among them, so the bot requests on
 * #6609 failed with "'review:synopsis' not found").
 *
 * The missing check runs after the syncer and fails the job when a manifest
 * label is absent afterwards. The pins below keep it in place: a check that is
 * missing, runs before the syncer, or is demoted by `continue-on-error` lets a
 * broken sync report success.
 */

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_PATH = ".github/workflows/labels.yml";

const SYNCER_USES = "action-label-syncer";
/** The missing check's one failure needle; the sync job must exit non-zero through it. */
const FAILURE_NEEDLE = "::error::label sync missing labels:";

type WorkflowStep = {
	name?: string;
	uses?: string;
	run?: string;
	with?: Record<string, unknown>;
	"continue-on-error"?: boolean;
};

type Workflow = {
	jobs?: Record<string, { steps?: WorkflowStep[] }>;
};

function syncJobSteps(): WorkflowStep[] {
	const workflow = yaml.load(
		readFileSync(resolve(REPO_ROOT, WORKFLOW_PATH), "utf8"),
	) as Workflow;
	return workflow.jobs?.sync?.steps ?? [];
}

describe("label sync never deletes (#2553, #2614, run 51803488041)", () => {
	it("pins the syncer's prune input to exactly false", () => {
		const syncer = syncJobSteps().find((step) =>
			(step.uses ?? "").includes(SYNCER_USES),
		);
		expect(syncer).toBeDefined();
		// The pinned action defaults `prune` to true, so an absent key, or the
		// string "false", would delete again. Only the boolean false passes.
		expect(syncer?.with?.prune).toBe(false);
	});

	it("runs the missing check after the syncer, and fails the job through it", () => {
		const steps = syncJobSteps();
		const syncerIndex = steps.findIndex((step) =>
			(step.uses ?? "").includes(SYNCER_USES),
		);
		const validationIndex = steps.findIndex((step) =>
			(step.run ?? "").includes(FAILURE_NEEDLE),
		);

		expect(syncerIndex).toBeGreaterThan(-1);
		// A manifest label is checked only after the syncer has had its chance
		// to create it.
		expect(validationIndex).toBeGreaterThan(syncerIndex);

		// A `continue-on-error` step records its failure without failing the
		// job, the "silent failure recorded as success" shape of #2614.
		expect(steps[validationIndex]?.["continue-on-error"]).toBeUndefined();

		// Two one-token neuterings survive the pins above (review r1 on #2788):
		// `exit 1` -> `true` defangs the step's only failure path, and comparing
		// the manifest with itself turns the check into a no-op. Pin the needles
		// the check depends on.
		expect(steps[validationIndex]?.run).toContain("manifest-labels.txt");
		expect(steps[validationIndex]?.run).toContain("labels-after.txt");
		expect(steps[validationIndex]?.run).toContain("exit 1");
		expect(steps[validationIndex]?.run).toContain("set -euo pipefail");
	});
});
