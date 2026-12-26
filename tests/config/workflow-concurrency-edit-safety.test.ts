import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";
import {
	evaluateCancelInProgress,
	evaluateGroup,
} from "../support/workflow-expression.js";
import { minimatch } from "minimatch";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOWS = resolve(ROOT, ".github/workflows");

type PullRequestTrigger = { types?: string[] };
type PushTrigger = { branches?: string[]; paths?: string[] } | null;
type Workflow = {
	on?:
		| string
		| string[]
		| null
		| { pull_request?: PullRequestTrigger; push?: PushTrigger };
	concurrency?: { group?: unknown; "cancel-in-progress"?: unknown };
	jobs?: Record<string, { concurrency?: Workflow["concurrency"] }>;
};

function loadWorkflow(file: string): Workflow {
	return yaml.load(readFileSync(resolve(WORKFLOWS, file), "utf8")) as Workflow;
}

function pushTrigger(on: Workflow["on"]): PushTrigger | undefined {
	if (on === "push") return null;
	if (Array.isArray(on)) return on.includes("push") ? null : undefined;
	if (on && typeof on === "object") return on.push;
	return undefined;
}

function cancelInProgressOn(eventName: string, value: unknown): boolean {
	return evaluateCancelInProgress(value, eventName);
}

function pushRunsOnMaster(push: PushTrigger | undefined): boolean {
	if (push === undefined) return false;
	if (push === null || push.branches === undefined) return true;
	return push.branches.some((pattern) => minimatch("master", pattern));
}

// #3801: a newer master push overtook 10 of 19 full runs, so these test jobs
// alone (never the whole workflow, never a cache-filling job) cancel.
const OVERTAKEN_JOBS = new Set(["ci.yml#test", "ci.yml#unit-tests-windows"]);

function cancelsMasterPush(workflow: Workflow, file = ""): boolean {
	if (!pushRunsOnMaster(pushTrigger(workflow.on))) return false;
	if (cancelInProgressOn("push", workflow.concurrency?.["cancel-in-progress"]))
		return true;
	return Object.entries(workflow.jobs ?? {}).some(
		([id, job]) =>
			!OVERTAKEN_JOBS.has(`${file}#${id}`) &&
			cancelInProgressOn("push", job.concurrency?.["cancel-in-progress"]),
	);
}

describe("workflow concurrency edit safety", () => {
	it("never cancels a push to master", () => {
		// Recurrence #3798: every merge cancelled the master CI run before it
		// could finish, hiding the post-merge result behind the next merge.
		const findings: string[] = [];
		let scanned = 0;
		for (const file of readdirSync(WORKFLOWS)) {
			if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
			const workflow = loadWorkflow(file);
			if (!pushRunsOnMaster(pushTrigger(workflow.on))) continue;
			scanned++;
			if (cancelsMasterPush(workflow, file)) {
				findings.push(file);
			}
		}
		assertNonEmptyScan("master-push concurrency workflows", scanned, 4);
		expect(
			findings,
			"master-push workflows must let their runs finish",
		).toEqual([]);
	});

	// Recurrence #3801: the older run's test jobs must stop, the newest push
	// must keep its own run, and a rerun of an old run must not cancel it.
	it("cancels only an older first-attempt push of the same test job", () => {
		const jobs = loadWorkflow("ci.yml").jobs ?? {};
		for (const id of ["test", "unit-tests-windows"]) {
			const concurrency = jobs[id]?.concurrency;
			const group = String(concurrency?.group);
			const value = concurrency?.["cancel-in-progress"];
			expect(cancelInProgressOn("push", value), id).toBe(true);
			expect(cancelInProgressOn("pull_request", value), id).toBe(false);
			expect(cancelInProgressOn("workflow_dispatch", value), id).toBe(false);
			// Every clause: push, first attempt, and master's head when its
			// decision job looked. Anything else gets the run's own group.
			expect(group, id).toContain(
				"${{ github.event_name == 'push' && github.run_attempt == 1 && needs.reuse-pr-run.outputs.newest == 'true' && 'master' || github.run_id }}-",
			);
		}
		// The matrix shards must not cancel one another.
		expect(String(jobs.test?.concurrency?.group)).toContain(
			"-test-${{ matrix.shard }}",
		);
		expect(Object.keys(jobs).filter((id) => jobs[id]?.concurrency)).toEqual([
			"test",
			"unit-tests-windows",
		]);
	});

	it("reads newest from the last step of the decision job", () => {
		const job = loadWorkflow("ci.yml").jobs?.["reuse-pr-run"] as {
			outputs?: Record<string, string>;
			steps?: Array<{ id?: string; run?: string }>;
		};
		expect(job.outputs?.newest).toBe("${{ steps.head.outputs.newest }}");
		expect(job.steps?.at(-1)).toMatchObject({
			id: "head",
			run: "node scripts/reuse-pr-run.mjs --newest",
		});
	});

	// The nightly calls ci.yml on master's head: sharing the push run's group
	// would let one cancel or queue the other.
	it("gives a called (nightly) ci.yml its own workflow group", () => {
		expect(String(loadWorkflow("ci.yml").concurrency?.group)).toContain(
			"inputs.macos_only && 'macos-'",
		);
	});

	it("keeps edited PR groups distinct without splitting pushed groups", () => {
		// Recurrence #3716: an edit must not cancel the pushed head, while
		// opened, synchronize, and reopened must retain their existing latch.
		const eligible: Array<{ file: string; group: string }> = [];
		for (const file of readdirSync(WORKFLOWS)) {
			if (!file.endsWith(".yml") && !file.endsWith(".yaml")) continue;
			const workflow = loadWorkflow(file);
			const trigger =
				workflow.on &&
				typeof workflow.on === "object" &&
				!Array.isArray(workflow.on)
					? workflow.on.pull_request
					: undefined;
			if (
				!trigger?.types?.includes("edited") ||
				!cancelInProgressOn(
					"pull_request",
					workflow.concurrency?.["cancel-in-progress"],
				)
			) {
				continue;
			}
			const group = workflow.concurrency?.group;
			if (typeof group === "string") eligible.push({ file, group });
		}

		// Floor 1, was 2: #3838 moved the only other `edited` workflow
		// (close-keywords.yml) into pr-metadata.yml and dropped `edited` from
		// lint.yml, so pr-metadata.yml is the one workflow this sweep reads.
		assertNonEmptyScan(
			"edited pull-request concurrency workflows",
			eligible.length,
			1,
		);
		const findings = eligible.flatMap(({ file, group }) => {
			const opened = evaluateGroup(group, "opened", "run-opened");
			const synchronize = evaluateGroup(group, "synchronize", "run-sync-a");
			const edited = evaluateGroup(group, "edited", "run-edited");
			return [
				...(synchronize !== evaluateGroup(group, "synchronize", "run-sync-b")
					? [`${file}: synchronize vs synchronize differs`]
					: []),
				...(synchronize === edited
					? [`${file}: synchronize and edited share ${synchronize}`]
					: []),
				...(opened !== synchronize
					? [`${file}: opened and synchronize differ`]
					: []),
			];
		});
		expect(findings, "edited groups must preserve push cancellation").toEqual(
			[],
		);
	});

	it("keeps PR cancellation for every master-push workflow", () => {
		for (const file of [
			"ci.yml",
			"lint.yml",
			"install-smoke.yml",
			"labels.yml",
		]) {
			const value = loadWorkflow(file).concurrency?.["cancel-in-progress"];
			expect(cancelInProgressOn("pull_request", value)).toBe(true);
		}
	});

	it("fails closed on unsupported cancellation expression terms", () => {
		expect(
			cancelInProgressOn("push", "${{ github.event_name != 'pull_request' }}"),
		).toBe(true);
		expect(() =>
			cancelInProgressOn("push", "${{ github.ref == 'refs/heads/master' }}"),
		).toThrow(/unsupported workflow expression term/);
		expect(() =>
			cancelInProgressOn("push", "${{ startsWith(github.ref, 'refs/heads') }}"),
		).toThrow(/unsupported workflow expression term/);
		expect(pushTrigger("push")).toBeNull();
		expect(pushTrigger(["push", "pull_request"])).toBeNull();
		expect(pushTrigger({ push: null })).toBeNull();
	});

	it("treats absent concurrency controls as GitHub's non-cancelling default", () => {
		// Probe A/A2: adding a master-push workflow without a concurrency block or
		// cancel-in-progress key must not create a false review finding.
		expect(cancelsMasterPush({ on: "push" })).toBe(false);
		expect(cancelsMasterPush({ on: "push", concurrency: {} })).toBe(false);
	});

	it("checks path-only and globbed master push triggers", () => {
		// Probe B/B2: a paths-only push and a glob matching master both run there.
		expect(
			cancelsMasterPush({
				on: { push: { paths: ["src/**"] } },
				concurrency: { "cancel-in-progress": true },
			}),
		).toBe(true);
		expect(
			cancelsMasterPush({
				on: { push: { branches: ["**"] } },
				concurrency: { "cancel-in-progress": true },
			}),
		).toBe(true);
	});

	it("checks job-level concurrency for master push workflows", () => {
		expect(
			cancelsMasterPush({
				on: "push",
				jobs: { build: { concurrency: { "cancel-in-progress": true } } },
			}),
		).toBe(true);
	});
});
