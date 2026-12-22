// #6483: macOS runner capacity held every PR. `CI gate` no longer waits for
// `Install test (macos-latest)`, so scripts/ci-verdict.mjs alone judges it:
// a real failure on a runner gates, a queued or no-runner leg is reported as
// untested and does not hold, everything else is judged as before. Recurrence:
// run 51053068315, job 157631121773 (2026-12-22, `cancelled`, `runner_id` 0,
// no steps), which failed the gate with nothing tested. The API answers are
// recorded under tests/fixtures/ci-verdict/macos-capacity; a test that edits
// one changes the field its name states.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	EXIT_FAILURE,
	EXIT_PENDING,
	EXIT_SUCCESS,
	run,
} from "../../scripts/ci-verdict.mjs";

const DIR = join(process.cwd(), "tests/fixtures/ci-verdict/macos-capacity");
const MACOS = "Install test (macos-latest)";

interface CheckRun {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	started_at: string;
	details_url: string;
	head_sha: string;
	check_suite: { id: number };
}
interface Job {
	id: number;
	run_id: number;
	run_attempt: number;
	name: string;
	status: string;
	conclusion: string | null;
	runner_id: number | null;
	runner_name: string;
	steps: unknown[];
}
interface Leg {
	check_run: CheckRun;
	job: Job;
	annotations: unknown[];
	attempt_1_jobs?: { jobs: Job[] };
}
const load = (name: string): Leg =>
	JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
const queued = () => load("queued-run-51056068194");
const noRunner = () => load("no-runner-run-51053068315");
const running = () => load("rerun-running-run-51053068315");
// The recorded second attempt, edited back to the state before a runner took
// it: the queued shape of queued-run-51056068194.
const rerunQueued = () => {
	const leg = running();
	Object.assign(leg.check_run, { status: "queued" });
	Object.assign(leg.job, {
		status: "queued",
		runner_id: 0,
		runner_name: "",
		steps: [],
	});
	return leg;
};

const row = (
	name: string,
	conclusion: string | null,
	id: number,
	status = "completed",
) => ({
	id,
	name,
	status,
	conclusion,
	started_at: "2026-12-22T12:00:00Z",
	details_url: `https://github.com/apmantza/pi-lens/actions/runs/1/job/${id}`,
});

interface World {
	leg: Leg;
	/** other check-runs beside `CI gate` success. */
	others?: unknown[];
	required?: string[];
	workflowRuns?: unknown[];
	throws?: "job" | "annotations" | "attempt";
	/** Replaces the macOS check-run/job after the first poll. */
	later?: Leg;
	calls?: string[];
}

async function verdict(world: World, argv = ["7"]) {
	const calls: string[] = [];
	world.calls = calls;
	let polls = 0;
	const head = world.leg.check_run.head_sha;
	const current = () => (polls > 1 && world.later ? world.later : world.leg);
	const rows = () => [
		row("CI gate", "success", 1),
		...(world.others ?? []),
		current().check_run,
	];
	const ghExec = (args: string[]) => {
		calls.push(args.join(" "));
		if (args[0] === "repo") return "apmantza/pi-lens";
		if (args[0] === "pr")
			return JSON.stringify({
				headRefOid: head,
				mergeable: "MERGEABLE",
				statusCheckRollup: (world.required ?? ["CI gate"]).map((name) => ({
					__typename: "CheckRun",
					name,
					status: "COMPLETED",
					conclusion: "SUCCESS",
				})),
			});
		const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
		if (endpoint.endsWith("/protection"))
			return JSON.stringify({
				required_status_checks: { contexts: world.required ?? ["CI gate"] },
			});
		if (
			endpoint.includes("/check-runs?") ||
			/\/commits\/\w+\/check-runs/.test(endpoint)
		) {
			polls += 1;
			return JSON.stringify({ check_runs: rows() });
		}
		if (endpoint.includes("/actions/runs?head_sha="))
			return JSON.stringify({ workflow_runs: world.workflowRuns ?? [] });
		if (endpoint.endsWith("/annotations")) {
			if (world.throws === "annotations") throw new Error("HTTP 502");
			return JSON.stringify(current().annotations);
		}
		if (/\/actions\/jobs\/\d+$/.test(endpoint)) {
			if (world.throws === "job") throw new Error("HTTP 502");
			return JSON.stringify(current().job);
		}
		if (/\/actions\/runs\/\d+\/attempts\/1\/jobs/.test(endpoint)) {
			if (world.throws === "attempt") throw new Error("HTTP 502");
			return JSON.stringify(current().attempt_1_jobs);
		}
		throw new Error(`unmocked gh call: ${args.join(" ")}`);
	};
	const lines: string[] = [];
	const errors: string[] = [];
	let t = 0;
	const { code } = await run({
		argv,
		ghExec,
		now: () => t,
		sleepImpl: async (ms: number) => {
			t += ms;
		},
		stdout: (line: string) => lines.push(line),
		stderr: (line: string) => errors.push(line),
	});
	return { code, lines, errors, calls, reason: lines.at(-1) ?? "" };
}

const untested = (lines: string[]) =>
	lines.filter((line) => line.startsWith("Untested on macOS:"));

describe("the macOS leg does not hold the verdict when no runner tested it (#6483)", () => {
	it.each([
		["queued", "queued", queued],
		["not acquired by a runner", "no-runner", noRunner],
		["a queued rerun of a no-runner cancel", "queued", rerunQueued],
	])("passes a leg %s and names it untested", async (_l, why, make) => {
		const result = await verdict({ leg: make() });
		expect(result.code).toBe(EXIT_SUCCESS);
		expect(untested(result.lines)).toEqual([
			`Untested on macOS: ${MACOS} (${why})`,
		]);
		expect(result.reason).toBe(
			`every gating check concluded success; untested on macOS: ${MACOS} (${why})`,
		);
	});

	it.each(["failure", "timed_out"])(
		"reds a %s on a real runner",
		async (conclusion) => {
			const leg = noRunner();
			leg.check_run.conclusion = conclusion;
			Object.assign(leg.job, {
				conclusion,
				runner_id: 1000448936,
				runner_name: "GitHub Actions 1000448936",
				steps: [{ name: "Set up job" }],
			});
			const result = await verdict({ leg });
			expect(result.code).toBe(EXIT_FAILURE);
			expect(untested(result.lines)).toEqual([]);
		},
	);

	it("is pending while the leg runs, without reading its job", async () => {
		const result = await verdict({ leg: running() });
		expect(result.code).toBe(EXIT_PENDING);
		expect(result.calls.filter((c) => c.includes("/actions/jobs/"))).toEqual(
			[],
		);
	});

	it.each([
		["the queued job", queued, "job"],
		["the no-runner job", noRunner, "job"],
		["the no-runner annotations", noRunner, "annotations"],
		["the earlier attempt", rerunQueued, "attempt"],
	] as const)("is pending when %s cannot be read", async (_l, make, throws) => {
		const result = await verdict({ leg: make(), throws });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
		expect(result.errors.join("\n")).toContain("HTTP 502");
	});

	it.each([
		["holds a runner id", (l: Leg) => (l.job.runner_id = 7)],
		["holds a runner name", (l: Leg) => (l.job.runner_name = "r")],
		["lists a step", (l: Leg) => (l.job.steps = [{ name: "Set up job" }])],
		["is already in progress", (l: Leg) => (l.job.status = "in_progress")],
		["has a conclusion", (l: Leg) => (l.job.conclusion = "failure")],
		[
			"is another job",
			(l: Leg) => (l.job.name = "Install test (ubuntu-latest)"),
		],
		["has no attempt number", (l: Leg) => (l.job.run_attempt = 0)],
	])("is pending for a queued row whose job %s", async (_l, edit) => {
		const leg = queued();
		edit(leg);
		const result = await verdict({ leg });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});

	// A real macOS red, re-run and waiting for a runner, is still a red that
	// was not answered.
	it.each(["failure", "timed_out"])(
		"is pending for a queued rerun of a %s",
		async (conclusion) => {
			const leg = rerunQueued();
			const prior = leg.attempt_1_jobs?.jobs.find((j) => j.name === MACOS);
			Object.assign(prior as Job, {
				conclusion,
				runner_id: 5,
				steps: [{ name: "Set up job" }],
			});
			// Other legs' greens listed first must not answer for this one.
			leg.attempt_1_jobs?.jobs.sort(
				(a, b) => Number(a.name === MACOS) - Number(b.name === MACOS),
			);
			expect(leg.attempt_1_jobs?.jobs[0]?.conclusion).toBe("success");
			const result = await verdict({ leg });
			expect(result.code).toBe(EXIT_PENDING);
			expect(untested(result.lines)).toEqual([]);
		},
	);

	it("passes a queued rerun of a leg that had passed", async () => {
		const leg = rerunQueued();
		const prior = leg.attempt_1_jobs?.jobs.find((j) => j.name === MACOS);
		Object.assign(prior as Job, { conclusion: "success", runner_id: 5 });
		expect((await verdict({ leg })).code).toBe(EXIT_SUCCESS);
	});

	it("says unreadable evidence once across the polls of a --wait", async () => {
		const result = await verdict({ leg: queued(), throws: "job" }, [
			"7",
			"--wait",
			"90",
		]);
		expect(
			result.calls.filter((c) => c.includes("/actions/jobs/")).length,
		).toBeGreaterThan(1);
		expect(
			result.errors.filter((line) => line.startsWith("untested-leg")),
		).toHaveLength(1);
	});

	it("is pending when the earlier attempt does not list the leg", async () => {
		const leg = rerunQueued();
		(leg.attempt_1_jobs as { jobs: Job[] }).jobs = [];
		expect((await verdict({ leg })).code).toBe(EXIT_PENDING);
	});

	it("is pending for a no-runner annotation on a job holding a runner id", async () => {
		const leg = noRunner();
		leg.job.runner_id = 7;
		expect((await verdict({ leg })).code).toBe(EXIT_PENDING);
	});

	it("keeps a cancel without the no-runner annotation on the superseded reading", async () => {
		const leg = noRunner();
		leg.annotations = [];
		const result = await verdict({ leg });
		expect(result.code).toBe(EXIT_PENDING);
		expect(result.reason).toContain(
			"superseded run cancelled and not replaced",
		);
	});

	it("keeps a cancel whose run a newer open run supersedes pending", async () => {
		const leg = noRunner();
		const base = {
			head_sha: leg.check_run.head_sha,
			workflow_id: 3,
			event: "pull_request",
		};
		const result = await verdict({
			leg,
			workflowRuns: [
				{
					...base,
					id: 1,
					check_suite_id: leg.check_run.check_suite.id,
					status: "completed",
					conclusion: "cancelled",
					created_at: "2026-12-22T12:00:00Z",
				},
				{
					...base,
					id: 2,
					check_suite_id: 99,
					status: "in_progress",
					created_at: "2026-12-22T13:00:00Z",
				},
			],
		});
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});

	it.each(["queued", "cancelled"])(
		"keeps any other %s check holding",
		async (state) => {
			const other = noRunner();
			other.check_run.name = "Install test (windows-latest)";
			other.job.name = other.check_run.name;
			if (state === "queued") {
				other.check_run.status = "queued";
				other.check_run.conclusion = null;
			}
			const result = await verdict({ leg: other });
			expect(result.code).toBe(EXIT_PENDING);
			expect(untested(result.lines)).toEqual([]);
		},
	);

	it("does not excuse the leg when branch protection requires it", async () => {
		const result = await verdict({
			leg: queued(),
			required: ["CI gate", MACOS],
		});
		expect(result.code).toBe(EXIT_PENDING);
	});

	it("still reds another gating failure beside an untested leg", async () => {
		const result = await verdict({
			leg: queued(),
			others: [row("Hot-path latency", "failure", 2)],
		});
		expect(result.code).toBe(EXIT_FAILURE);
		expect(untested(result.lines)).toHaveLength(1);
	});

	// A queued answer is not final: a later poll must read the row again.
	it("reads a queued leg again on the next poll of a --wait", async () => {
		const later = queued();
		Object.assign(later.check_run, { status: "in_progress" });
		const result = await verdict(
			{
				leg: queued(),
				later,
				others: [row("Hot-path latency", null, 2, "in_progress")],
			},
			["7", "--wait", "60"],
		);
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});
});
