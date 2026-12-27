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
	runner_name: string | null;
	steps: unknown[];
}
interface Leg {
	check_run: CheckRun;
	job: Job;
	annotations: unknown[];
	attempt_1_jobs?: unknown;
}
const load = (name: string): Leg =>
	JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
const queued = () => load("queued-run-51056068194");
const queuedNull = () => load("queued-null-run-51161783635");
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
	throws?: "job" | "annotations" | "history";
	/** Other runs and attempts of the leg on the same head. */
	history?: { check_run: CheckRun; job: Job }[];
	/** The head's check-run list, as GitHub cuts or garbles it. */
	listed?: (runs: CheckRun[]) => unknown;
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
	const history = () => world.history ?? [];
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
		if (endpoint.includes("check_name=")) {
			if (world.throws === "history") throw new Error("HTTP 502");
			expect(endpoint).toContain(`/commits/${head}/check-runs?`);
			expect(endpoint).toContain("filter=all");
			const runs = [
				current().check_run,
				...history().map((leg) => leg.check_run),
			];
			return JSON.stringify(
				world.listed?.(runs) ?? { total_count: runs.length, check_runs: runs },
			);
		}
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
			const id = Number(endpoint.split("/").at(-1));
			const prior = history().find((leg) => leg.check_run.id === id);
			return JSON.stringify(prior?.job ?? current().job);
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

	// Recurrence: #6486 waited an hour on `cell · macos-latest · npm` (run
	// 51144156866, cancelled with no runner) with every other check green.
	it.each(["npm", "pnpm", "bun"])(
		"judges the %s cell of the install matrix by the same rule",
		async (pm) => {
			const name = `cell · macos-latest · ${pm}`;
			const as = (leg: Leg) => {
				leg.check_run.name = name;
				leg.job.name = name;
				return leg;
			};
			for (const make of [queued, noRunner]) {
				const result = await verdict({ leg: as(make()) });
				expect(result.code).toBe(EXIT_SUCCESS);
				expect(untested(result.lines)).toHaveLength(1);
			}
			const red = await verdict({ leg: as(onRunner("failure")) });
			expect(red.code).toBe(EXIT_FAILURE);
		},
	);

	it("holds a no-runner cell of an operating system that is not listed", async () => {
		const leg = noRunner();
		leg.check_run.name = "cell · windows-latest · npm";
		leg.job.name = "cell · windows-latest · npm";
		const result = await verdict({ leg });
		expect(result.code).toBe(EXIT_PENDING);
	});

	it("does not miss a macOS cell the diff did not need", async () => {
		const result = await verdict({
			leg: queued(),
			others: [
				row("Install test (ubuntu-latest)", "success", 2),
				row("cell · ubuntu-latest · npm", "success", 3),
			],
		});
		expect(result.lines).not.toContain("Untested on macOS (no check ran)");
	});

	const onRunner = (conclusion: string) => {
		const leg = noRunner();
		leg.check_run.conclusion = conclusion;
		Object.assign(leg.job, {
			conclusion,
			runner_id: 1000448936,
			runner_name: "GitHub Actions 1000448936",
			steps: [{ name: "Set up job" }],
		});
		return leg;
	};

	it("reds a failure on a real runner", async () => {
		const result = await verdict({ leg: onRunner("failure") });
		expect(result.code).toBe(EXIT_FAILURE);
		expect(untested(result.lines)).toEqual([]);
	});

	// A job that hits timeout-minutes concludes `cancelled`, not `timed_out`,
	// and its annotations can carry GitHub's macOS capacity notice too (job
	// 157687912939 of the install-smoke matrix, renamed here to the leg).
	const timedOut = () => {
		const leg = load("timeout-run-51067718812");
		leg.check_run.name = MACOS;
		leg.job.name = MACOS;
		return leg;
	};

	it("holds a recorded job timeout on a runner as pending", async () => {
		const result = await verdict({ leg: timedOut() });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});

	it("holds an untested leg beside an earlier run that timed out on a runner", async () => {
		const prior = timedOut();
		prior.check_run.started_at = "2000-01-01T00:00:00Z";
		const result = await verdict({ leg: queued(), history: [prior] });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});

	// Another run or attempt on the same head (close/reopen, dispatch, rerun),
	// started at `at`; the head row is the newest one.
	const other = (state: string, at: string, id = 5) => {
		const leg = onRunner("failure");
		const unstarted = state === "no runner";
		const running = ["queued", "in_progress", "waiting"].includes(state);
		const status = running ? state : "completed";
		const conclusion = running
			? null
			: unstarted || state === "cancelled while running"
				? "cancelled"
				: state === "runner lost"
					? "failure"
					: state;
		Object.assign(leg.check_run, {
			id,
			status,
			conclusion,
			started_at: at,
			check_suite: { id: 1000 + id },
		});
		Object.assign(leg.job, { id, status, conclusion });
		if (unstarted)
			Object.assign(leg.job, { runner_id: 0, runner_name: "", steps: [] });
		return leg;
	};
	const BEFORE = "2000-01-01T00:00:00Z";
	const BEFORE_THAT = "1999-01-01T00:00:00Z";
	const UNTESTED = [
		["queued", queued],
		["not acquired", noRunner],
	] as const;

	it.each([
		"failure",
		"timed_out",
		"cancelled while running",
		"runner lost",
		"in_progress",
		"action_required",
		"waiting",
	])("holds an untested leg beside an earlier run: %s", async (state) => {
		for (const [, make] of UNTESTED) {
			const result = await verdict({
				leg: make(),
				history: [other(state, BEFORE)],
			});
			expect(result.code).toBe(EXIT_PENDING);
			expect(untested(result.lines)).toEqual([]);
		}
	});

	it.each(["success", "queued", "no runner"])(
		"passes an untested leg beside an earlier run: %s",
		async (state) => {
			for (const [, make] of UNTESTED) {
				const result = await verdict({
					leg: make(),
					history: [other(state, BEFORE)],
				});
				expect(result.code).toBe(EXIT_SUCCESS);
				expect(untested(result.lines)).toHaveLength(1);
			}
		},
	);

	it.each([
		["a newer pass answers an older red", "success", EXIT_SUCCESS],
		["a newer queued run does not answer an older red", "queued", EXIT_PENDING],
		["a newer no-runner run does not either", "no runner", EXIT_PENDING],
	])("%s", async (_l, state, code) => {
		const result = await verdict({
			leg: queued(),
			history: [other("failure", BEFORE_THAT, 5), other(state, BEFORE, 6)],
		});
		expect(result.code).toBe(code);
	});

	it("holds a red that shares its start time with a pass", async () => {
		const result = await verdict({
			leg: queued(),
			history: [other("success", BEFORE, 5), other("failure", BEFORE, 6)],
		});
		expect(result.code).toBe(EXIT_PENDING);
	});

	it.each([
		[
			"is cut off",
			(runs: CheckRun[]) => ({
				total_count: runs.length + 1,
				check_runs: runs,
			}),
		],
		["lacks the judged row", () => ({ total_count: 0, check_runs: [] })],
		["has no count", (runs: CheckRun[]) => ({ check_runs: runs })],
	])("is pending when the head's check-run list %s", async (_l, listed) => {
		const result = await verdict({ leg: queued(), listed });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
	});

	const NO_CHECK = "Untested on macOS (no check ran)";

	it.each([
		["ran", "success", 1],
		["was skipped", "skipped", 0],
	])(
		"with no macOS check-run, says so only when another install leg %s",
		async (_l, conclusion, count) => {
			const leg = noRunner();
			leg.check_run.name = "Install test (windows-latest)";
			leg.check_run.conclusion = conclusion;
			const result = await verdict({ leg });
			expect(result.code).toBe(EXIT_SUCCESS);
			expect(result.lines.filter((l) => l === NO_CHECK)).toHaveLength(count);
		},
	);

	it("does not say no check ran when the macOS leg has a check-run", async () => {
		const result = await verdict({
			leg: queued(),
			others: [row("Install test (ubuntu-latest)", "success", 2)],
		});
		expect(result.lines).not.toContain(NO_CHECK);
	});

	it("says nothing about macOS when no install leg is on the head", async () => {
		const leg = noRunner();
		leg.check_run.name = "Lint";
		leg.check_run.conclusion = "success";
		const result = await verdict({ leg });
		expect(result.lines.filter((l) => l.startsWith("Untested"))).toEqual([]);
	});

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
		["the head's check-runs", queued, "history"],
	] as const)("is pending when %s cannot be read", async (_l, make, throws) => {
		const result = await verdict({ leg: make(), throws });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
		expect(result.errors.join("\n")).toContain("HTTP 502");
	});

	// Recurrence: PR #6486 stayed pending on a queued macOS cell, because GitHub
	// answered null for the runner and the rule knew only 0 and "".
	it("does not hold for a queued job whose runner reads null", async () => {
		const result = await verdict({ leg: queuedNull() });
		expect(result.code).toBe(EXIT_SUCCESS);
		expect(untested(result.lines)).toEqual([
			`Untested on macOS: ${MACOS} (queued)`,
		]);
	});

	it.each([
		["id", (l: Leg) => (l.job.runner_id = 7)],
		["name", (l: Leg) => (l.job.runner_name = "r")],
	])("is pending when only the runner %s is null no more", async (_l, edit) => {
		const leg = queuedNull();
		edit(leg);
		const result = await verdict({ leg });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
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
	])("is pending for a queued row whose job %s", async (_l, edit) => {
		const leg = queued();
		edit(leg);
		const result = await verdict({ leg });
		expect(result.code).toBe(EXIT_PENDING);
		expect(untested(result.lines)).toEqual([]);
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

// #3801: the leg now skips on a push and on most pull requests. A skipped row
// passes a discovered check silently; it must read "not tested".
describe("a skipped macOS leg is not tested, never passed (#3801)", () => {
	it.each([
		["expanded", MACOS],
		// What GitHub sends for a matrix job skipped by its `if`.
		["raw template", "Install test (${{ matrix.os }})"],
	])(
		"passes the verdict and names the leg untested (%s name)",
		async (_n, name) => {
			const leg = queued();
			Object.assign(leg.check_run, {
				status: "completed",
				conclusion: "skipped",
				name,
			});
			const result = await verdict({
				leg,
				// A skipped row of another job is not a macOS statement.
				others: [row("TLA+ models (shard 1/4)", "skipped", 2)],
			});
			expect(result.code).toBe(EXIT_SUCCESS);
			expect(untested(result.lines)).toEqual([
				`Untested on macOS: ${MACOS} (skipped; it runs nightly)`,
			]);
		},
	);
});

// #3801: a newer master push cancels the older run's test shards, so its
// aggregate and gate fail. Recurrence: that run read as a red `master`.
describe("a master run a newer push overtook (#3801)", () => {
	it("reads as cancelled: neither red nor passed", async () => {
		const result = await verdict({
			leg: queued(),
			others: [
				row("Unit tests (shard 1/8)", "cancelled", 2),
				row("Unit tests", "failure", 3),
			],
		});
		expect(result.code).toBe(EXIT_PENDING);
	});
});
