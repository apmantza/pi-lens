import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkNewest,
	findReusableRun,
	main,
	REUSED_RUN_STEP,
	reusedRunId,
	TESTED_COMMIT_STEP,
} from "../../scripts/reuse-pr-run.mjs";

// #3801: a push to master skips the tests when a pull request run passed on the
// same tree. Recurrence each row prevents: untested code on master with a green
// `CI gate`. Only GitHub's HTTP API is a stand-in; the job rows are those of
// the real pull request run 51607685266 (macOS had no runner, an advisory red).

const REPO = "owner/repo";
const PUSHED = "a".repeat(40);
const HEAD = "b".repeat(40);
const TESTED = "c".repeat(40);
const TREE = "d".repeat(40);
const RECORDED = readFileSync(
	resolve(
		import.meta.dirname,
		"../fixtures/reuse-pr-run/pr-run-51607685266-jobs.json",
	),
	"utf8",
);

type Step = { name: string; conclusion: string | null };
type Job = {
	name: string;
	status?: string;
	conclusion: string | null;
	steps: Step[];
};

function github() {
	const listing = JSON.parse(RECORDED) as { total_count: number; jobs: Job[] };
	const job = (name: string) => {
		const found = listing.jobs.find((row) => row.name === name);
		if (!found) throw new Error(`no recorded job ${name}`);
		return found;
	};
	const record = {
		name: `${TESTED_COMMIT_STEP}${TESTED}`,
		conclusion: "success",
	};
	job("Changed files").steps.push(record);
	return {
		listing,
		job,
		record,
		run: {
			id: 77,
			html_url: "https://github.com/owner/repo/actions/runs/77",
			event: "pull_request",
			status: "completed",
			// The run of the recorded rows is red as a whole: its macOS leg found no
			// runner. `CI gate` is green.
			conclusion: "failure",
			run_attempt: 1,
			head_repository: { full_name: REPO } as { full_name: string } | null,
		},
		commits: {
			[PUSHED]: {
				tree: { sha: TREE },
				parents: [{ sha: TESTED }, { sha: HEAD }],
			},
			[TESTED]: { tree: { sha: TREE }, parents: [] },
		} as Record<
			string,
			{ tree?: { sha?: string }; parents: { sha: string }[] }
		>,
		runs: undefined as unknown[] | undefined,
		failing: "",
	};
}
type GitHub = ReturnType<typeof github>;

function serve(state: GitHub): typeof fetch {
	return (async (input: string) => {
		const url = new URL(input);
		const path = url.pathname.replace(`/repos/${REPO}`, "");
		if (state.failing && path.startsWith(state.failing))
			return new Response("{}", { status: 500 });
		if (path === "/actions/workflows/ci.yml/runs") {
			const known = url.searchParams.get("head_sha") === HEAD;
			return Response.json({
				workflow_runs: known ? (state.runs ?? [state.run]) : [],
			});
		}
		if (path === `/actions/runs/${state.run.id}/jobs`)
			return Response.json(state.listing);
		const commit = state.commits[path.replace("/git/commits/", "")];
		return commit ? Response.json(commit) : new Response("{}", { status: 404 });
	}) as typeof fetch;
}

describe("reuse of a pull request run on a push to master (#3801)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-lens-reuse-"));
		vi.stubEnv("GITHUB_TOKEN", "token");
		vi.stubEnv("GITHUB_API_URL", "https://api.github.com");
		vi.stubEnv("GITHUB_REPOSITORY", REPO);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function decide(change: (state: GitHub) => void = () => {}) {
		const state = github();
		change(state);
		const output = join(dir, "output");
		const summary = join(dir, "summary");
		writeFileSync(output, "");
		await main(
			{
				...process.env,
				GITHUB_SHA: PUSHED,
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: summary,
			},
			serve(state),
		);
		return {
			output: readFileSync(output, "utf8"),
			summary: readFileSync(summary, "utf8"),
		};
	}

	it("relies on a green run of the same tree, and names it with a link", async () => {
		const { output, summary } = await decide();
		expect(output).toBe("run_id=77\nfull_ci=false\n");
		expect(summary).toContain(
			"[77](https://github.com/owner/repo/actions/runs/77)",
		);
	});

	it("takes the good run when the same head also has a run that cannot count", async () => {
		const { output } = await decide((s) => {
			s.runs = [{ ...s.run, id: 76, event: "workflow_dispatch" }, s.run];
		});
		expect(output).toBe("run_id=77\nfull_ci=false\n");
	});

	const goingOn = (s: GitHub, name: string, status = "in_progress") => {
		s.run.status = "in_progress";
		Object.assign(s.job(name), { status, conclusion: null });
	};

	// Recurrence: 8 of 40 pushes repeated the suite because a job that the push
	// runs itself, or that never decides a merge, still waited for a runner.
	it.each(["Install test (macos-latest)", "Changed tests shuffled (advisory)"])(
		"relies on a run whose %s job is still queued",
		async (name) => {
			const { output } = await decide((s) => goingOn(s, name, "queued"));
			expect(output).toBe("run_id=77\nfull_ci=false\n");
		},
	);

	it.each<[string, (state: GitHub) => void, string]>([
		[
			"the base moved, so the pushed tree is another one",
			(s) => {
				s.commits[TESTED].tree = { sha: "e".repeat(40) };
			},
			"whose tree is not the pushed tree",
		],
		[
			"a direct push has no merged head",
			(s) => {
				s.commits[PUSHED].parents.pop();
			},
			"is not a merge commit",
		],
		[
			"the merged head has no CI run",
			(s) => {
				s.runs = [];
			},
			"no CI run for merged head",
		],
		[
			"a dispatched run",
			(s) => {
				s.run.event = "workflow_dispatch";
			},
			"is a workflow_dispatch run",
		],
		[
			"a fork's run",
			(s) => {
				s.run.head_repository = { full_name: "someone/repo" };
			},
			"is from a fork",
		],
		[
			"a run whose head repository is gone",
			(s) => {
				s.run.head_repository = null;
			},
			"is from a fork",
		],
		[
			"a Windows job that waits for a runner",
			(s) => goingOn(s, "Unit tests Windows", "queued"),
			'has "Unit tests Windows" queued',
		],
		[
			"a red Windows job",
			(s) => {
				s.job("Unit tests Windows").conclusion = "failure";
			},
			'has "Unit tests Windows" failure',
		],
		[
			"a gate that still waits for its jobs",
			(s) => {
				goingOn(s, "Lint & type-check");
				goingOn(s, "CI gate", "queued");
			},
			'has no green "CI gate"',
		],
		[
			"an open lint job",
			(s) => goingOn(s, "Lint & type-check"),
			'has "Lint & type-check" in_progress',
		],
		[
			"a rerun in progress beside older green jobs",
			(s) => {
				goingOn(s, "Install test (macos-latest)");
				s.run.run_attempt = 2;
			},
			"is attempt 2",
		],
		[
			"a rerun",
			(s) => {
				s.run.run_attempt = 2;
			},
			"is attempt 2",
		],
		[
			"a red CI gate",
			(s) => {
				s.job("CI gate").conclusion = "failure";
			},
			'has no green "CI gate"',
		],
		[
			"no CI gate row",
			(s) => {
				s.job("CI gate").name = "CI gate 2";
			},
			'has no green "CI gate"',
		],
		[
			"a shard cancelled at its cap, which CI gate can still pass",
			(s) => {
				s.job("Unit tests (shard 3/5)").conclusion = "cancelled";
			},
			'has "Unit tests (shard 3/5)" cancelled',
		],
		[
			"a skipped job that is not a known skip",
			(s) => {
				s.job("Unit tests Windows").conclusion = "skipped";
			},
			'has "Unit tests Windows" skipped',
		],
		[
			"a known skip that was cancelled",
			(s) => {
				s.job("TLA+ checks").conclusion = "cancelled";
			},
			'has "TLA+ checks" cancelled',
		],
		[
			"a run from before the commit was recorded",
			(s) => {
				s.job("Changed files").steps.pop();
			},
			"does not record its tested commit",
		],
		[
			"a record whose own checkout check failed",
			(s) => {
				s.record.conclusion = "failure";
			},
			"does not record its tested commit",
		],
		[
			"two records",
			(s) => {
				s.job("Changed files").steps.push({
					name: `${TESTED_COMMIT_STEP}${PUSHED}`,
					conclusion: "success",
				});
			},
			"does not record its tested commit",
		],
		[
			"a job list that is one page of more",
			(s) => {
				s.listing.total_count += 1;
			},
			"incomplete listing",
		],
		[
			"commits that name no tree",
			(s) => {
				s.commits[PUSHED].tree = {};
				s.commits[TESTED].tree = {};
			},
			"names no tree",
		],
		[
			"an unreadable pushed commit",
			(s) => {
				s.failing = `/git/commits/${PUSHED}`;
			},
			": HTTP 5",
		],
		[
			"an unreadable run list",
			(s) => {
				s.failing = "/actions/workflows";
			},
			": HTTP 5",
		],
		[
			"an unreadable job list",
			(s) => {
				s.failing = "/actions/runs/77/jobs";
			},
			"unreadable: ",
		],
		[
			"an unreadable tested commit",
			(s) => {
				s.failing = `/git/commits/${TESTED}`;
			},
			": HTTP 5",
		],
	])("runs the full CI: %s", async (_case, change, reason) => {
		const { output, summary } = await decide(change);
		expect(output).toBe("");
		expect(summary).toContain("Full CI: no pull request run to rely on");
		expect(summary).toContain(reason);
	});

	// Recurrence: a later edit of `MAY_SKIP` drops a job that a green pull
	// request run skips, so every push runs the full suite again with no signal.
	it.each(["Unit tests", "TLA+ models", "Reuse a pull request run"])(
		"relies on a run whose %s job was skipped",
		async (name) => {
			const { output } = await decide((s) => {
				let row = s.listing.jobs.find((job) => job.name === name);
				if (!row) {
					row = { name, conclusion: null, steps: [] };
					s.listing.jobs.push(row);
					s.listing.total_count += 1;
				}
				Object.assign(row, { status: "completed", conclusion: "skipped" });
			});
			expect(output).toBe("run_id=77\nfull_ci=false\n");
		},
	);

	// Recurrence: a stalled job read waited for the 10 minute job cap.
	it("runs the full CI when the job read stalls past its 10 s limit", async () => {
		// The limit has already run out, so no case waits on a real clock.
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() =>
				AbortSignal.abort(new Error("the read timed out")),
			);
		const served = serve(github());
		const summary = join(dir, "summary");
		await main(
			{ ...process.env, GITHUB_SHA: PUSHED, GITHUB_STEP_SUMMARY: summary },
			async (input, init) => {
				if (!String(input).includes("/jobs")) return served(input, init);
				return new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					if (signal?.aborted) reject(signal.reason);
					signal?.addEventListener("abort", () => reject(signal.reason));
				});
			},
		);
		expect(readFileSync(summary, "utf8")).toContain("the read timed out");
		expect(timeout).toHaveBeenLastCalledWith(10_000);
	});

	it("runs the full CI when the network fails", async () => {
		const summary = join(dir, "summary");
		await main(
			{ ...process.env, GITHUB_SHA: PUSHED, GITHUB_STEP_SUMMARY: summary },
			async () => {
				throw new Error("getaddrinfo ENOTFOUND");
			},
		);
		expect(readFileSync(summary, "utf8")).toContain("ENOTFOUND");
	});

	it("reads back the run a master run relied on, and none from a full run", () => {
		const row = (conclusion: string) => [
			{
				name: "Reuse a pull request run",
				conclusion: "success",
				steps: [{ name: `${REUSED_RUN_STEP}77`, conclusion }],
			},
		];
		expect(reusedRunId(row("success"))).toBe("77");
		// GitHub lists the step of a full run under its unexpanded name.
		expect(reusedRunId(row("skipped"))).toBeNull();
		expect(reusedRunId(JSON.parse(RECORDED).jobs)).toBeNull();
	});
});

// #3801: GitHub orders a concurrency group by when a job starts waiting, not by
// push order. Recurrence prevented: a slow older run cancels the newest
// commit's test jobs, which then has no result.
describe("only master's head may join the master test group (#3801)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-lens-newest-"));
		vi.stubEnv("GITHUB_TOKEN", "token");
		vi.stubEnv("GITHUB_API_URL", "https://api.github.com");
		vi.stubEnv("GITHUB_REPOSITORY", REPO);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function newest(response: () => Response) {
		const output = join(dir, "output");
		writeFileSync(output, "");
		await checkNewest({ GITHUB_SHA: PUSHED, GITHUB_OUTPUT: output }, (async (
			input: string,
		) => {
			expect(new URL(input).pathname).toBe(
				`/repos/${REPO}/git/ref/heads/master`,
			);
			return response();
		}) as typeof fetch);
		return readFileSync(output, "utf8");
	}

	it("says newest when master's head is this commit", async () => {
		expect(await newest(() => Response.json({ object: { sha: PUSHED } }))).toBe(
			"newest=true\n",
		);
	});

	it.each([
		["master moved on", () => Response.json({ object: { sha: HEAD } })],
		["the read fails", () => new Response("{}", { status: 502 })],
		["the reply names no commit", () => Response.json({})],
	])("says nothing when %s", async (_case, response) => {
		expect(await newest(response)).toBe("");
	});
});

// #3801 F2: a skipped matrix job is named by its raw template, so a pull request
// run that skipped its macOS leg read as red and the push ran everything again.
describe("a pull request run whose macOS leg was skipped (#3801)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("is still relied on", async () => {
		vi.stubEnv("GITHUB_TOKEN", "token");
		vi.stubEnv("GITHUB_API_URL", "https://api.github.com");
		vi.stubEnv("GITHUB_REPOSITORY", REPO);
		const listing = JSON.parse(
			readFileSync(
				resolve(
					import.meta.dirname,
					"../fixtures/reuse-pr-run/pr-run-51810988286-jobs.json",
				),
				"utf8",
			),
		) as { total_count: number; jobs: Job[] };
		const leg = listing.jobs.find(
			(row) => row.name === "Install test (macos-latest)",
		);
		if (!leg) throw new Error("no recorded macOS leg");
		Object.assign(leg, {
			name: "Install test (${{ matrix.os }})",
			conclusion: "skipped",
			steps: [],
		});
		const state = github();
		state.listing = listing;
		const tested = listing.jobs
			.flatMap((row) => row.steps)
			.find((step) => step.name.startsWith(TESTED_COMMIT_STEP));
		if (!tested) throw new Error("no recorded tested commit");
		state.commits[tested.name.slice(TESTED_COMMIT_STEP.length)] = {
			tree: { sha: TREE },
			parents: [],
		};
		const found = await findReusableRun({
			sha: PUSHED,
			repository: REPO,
			token: "token",
			fetchImpl: serve(state),
		});
		expect(found.reason).toBe("");
		expect(found.run?.id).toBe(77);
	});
});
