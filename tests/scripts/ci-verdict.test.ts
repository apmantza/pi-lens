// flake-shape: real-process-spawn — the final exit line and the process exit
// status are properties of the real `main()` boundary; an in-process call
// cannot observe the spawned CLI's last stdout line or its exit status.
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import {
	ABSENT_REQUIRED_REARM_MINUTES,
	computeVerdict,
	crashExit,
	DEFAULT_GH_TIMEOUT_MS,
	EXIT_DIRTY,
	EXIT_FAILURE,
	EXIT_PENDING,
	EXIT_SUCCESS,
	EXIT_TRANSPORT,
	EXIT_USAGE,
	fetchActionRequiredRuns,
	fetchCheckRunsPayload,
	fetchFailedQueueRuns,
	fetchHeadRuns,
	fetchRerunState,
	formatAbsentRequiredReason,
	formatAbsentRunReason,
	formatExitLine,
	formatVerdictTable,
	HARD_CAP_SECONDS,
	isPrNumber,
	isTransientGhError,
	MIN_GH_TIMEOUT_MS,
	POLL_INTERVAL_SECONDS,
	parseArgs,
	pollVerdict,
	readMergeQueueState,
	readOpenPrs,
	resolveClassification,
	resolveGhTimeoutMs,
	resolveHeadSha,
	resolveRepository,
	resolveRequiredCheckNames,
	resolveWaitCapSeconds,
	run,
	transportExit,
} from "../../scripts/ci-verdict.mjs";
import { greenGateView } from "../support/ci-verdict-gate-view.js";
import {
	ADVISORY_CHECKS,
	isAdvisoryCheck,
	isUnitTestsJobName,
	isUnitTestsShardJobName,
} from "../../scripts/lib/ci-checks.mjs";

describe("formatExitLine — the pipe-safe CLI status contract (#3883)", () => {
	it.each([
		[{ code: EXIT_SUCCESS, kind: "green" }, "0 (green)"],
		[{ code: EXIT_PENDING, kind: "pending" }, "3 (pending)"],
		[{ code: EXIT_FAILURE, kind: "red" }, "1 (red)"],
		[{ code: EXIT_DIRTY, kind: "DIRTY" }, "2 (DIRTY)"],
		[{ code: EXIT_USAGE, kind: "usage" }, "64 (usage)"],
		[{ code: EXIT_TRANSPORT, kind: "transport" }, "70 (transport)"],
		// F4: the kinds `run()` names at its other exit sites, including a
		// crash, which must never print `(red)`.
		[{ code: EXIT_FAILURE, kind: "error" }, "1 (error)"],
		[{ code: EXIT_SUCCESS, kind: "all" }, "0 (all)"],
		[{ code: EXIT_SUCCESS, kind: "approve" }, "0 (approve)"],
		[{ code: EXIT_SUCCESS, kind: "watch" }, "0 (watch)"],
		[{ code: EXIT_SUCCESS, kind: "stream" }, "0 (stream)"],
	] as const)("prints %j as %s", (result, expected) => {
		expect(formatExitLine(result)).toBe(`ci-verdict: exit ${expected}`);
	});

	it("pins the non-verdict exit records the CLI emits itself", () => {
		// The old-Node and unexpected-throw emissions cannot be reached by a
		// spawn, so their records are pinned here and used by `main()`.
		expect(transportExit()).toEqual({
			code: EXIT_TRANSPORT,
			kind: "transport",
		});
		expect(crashExit()).toEqual({ code: EXIT_FAILURE, kind: "error" });
	});
});

// F3 (round 2): the emission itself is the contract, so it is pinned through
// the REAL CLI process on the paths a test can reach without a network. The
// `--all`/`--approve-fork` kinds are pinned through `run()` in the
// orchestrator suite.
describe("ci-verdict CLI — the final exit line on every reachable exit path (#3883)", () => {
	const cli = join(process.cwd(), "scripts", "ci-verdict.mjs");
	const cleanEnv = () => {
		const env = { ...process.env };
		delete env.HTTPS_PROXY;
		delete env.https_proxy;
		delete env.NODE_USE_ENV_PROXY;
		return env;
	};
	const lastLine = (stdout: string) => stdout.trim().split("\n").at(-1) ?? "";

	it("emits `exit 64 (usage)` as its last stdout line with no target", () => {
		const result = spawnSync(process.execPath, [cli], {
			encoding: "utf8",
			env: cleanEnv(),
			timeout: 30_000,
		});
		expect(lastLine(result.stdout)).toBe("ci-verdict: exit 64 (usage)");
		expect(result.status).toBe(EXIT_USAGE);
	});

	it("emits `exit 70 (transport)` as its last stdout line when gh fails", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-ci-verdict-fake-gh-"));
		try {
			const fakeGh = join(dir, "gh");
			writeFileSync(fakeGh, '#!/bin/sh\necho "fake gh: boom" >&2\nexit 1\n');
			chmodSync(fakeGh, 0o755);
			const result = spawnSync(process.execPath, [cli, "2539"], {
				encoding: "utf8",
				env: {
					...cleanEnv(),
					PATH: `${dir}:${process.env.PATH ?? ""}`,
					GH_TOKEN: "",
					GITHUB_TOKEN: "",
				},
				timeout: 30_000,
			});
			expect(lastLine(result.stdout)).toBe("ci-verdict: exit 70 (transport)");
			expect(result.status).toBe(EXIT_TRANSPORT);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("emits `exit 1 (error)` as its last stdout line when main() throws", () => {
		// R1: `main().catch` is the only emitter of `crashExit()`. A preload
		// makes the FIRST `console.error` (run()'s usage branch) throw, so
		// `run()` rejects through to the top-level catch without a real crash.
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-ci-verdict-crash-"));
		try {
			const preload = join(dir, "crash-preload.mjs");
			writeFileSync(
				preload,
				[
					"const original = console.error;",
					"let armed = true;",
					"console.error = (...args) => {",
					"  if (armed) {",
					"    armed = false;",
					"    console.error = original;",
					"    throw new Error('preload: forcing the crash path');",
					"  }",
					"  return original(...args);",
					"};",
					"",
				].join("\n"),
			);
			const result = spawnSync(process.execPath, ["--import", preload, cli], {
				encoding: "utf8",
				env: cleanEnv(),
				timeout: 30_000,
			});
			expect(lastLine(result.stdout)).toBe("ci-verdict: exit 1 (error)");
			expect(result.status).toBe(EXIT_FAILURE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function checkRun({
	name,
	status = "completed",
	conclusion = "success",
	started_at = "2026-09-03T00:00:00Z",
	completed_at,
	id = 1,
	html_url = `https://github.com/apmantza/pi-lens/actions/runs/${id}`,
	details_url = `${html_url}/job/${id}`,
}: {
	name: string;
	status?: string;
	conclusion?: string | null;
	started_at?: string;
	completed_at?: string;
	id?: number;
	html_url?: string;
	details_url?: string;
}) {
	return {
		name,
		status,
		conclusion,
		started_at,
		...(completed_at === undefined ? {} : { completed_at }),
		id,
		html_url,
		details_url,
	};
}

const BOTH_SUCCESS = {
	check_runs: [
		checkRun({ name: "Unit tests", id: 1 }),
		checkRun({ name: "Lint & type-check", id: 2 }),
	],
};

const REAL_CHECK_RUNS = JSON.parse(
	readFileSync(
		join(process.cwd(), "tests/fixtures/ci-verdict/real-check-runs.json"),
		"utf8",
	),
);
const PR_3382_CANCELLED = JSON.parse(
	readFileSync(
		join(process.cwd(), "tests/fixtures/ci-verdict/pr-3382-cancelled.json"),
		"utf8",
	),
);

describe("computeVerdict — the four exit codes (#2539 acceptance criterion)", () => {
	it("#3694 formats the absent-required auto-merge re-arm message", () => {
		expect(formatAbsentRequiredReason("abc123", 12)).toBe(
			"required checks absent for 12 min on abc123 (auto-merge on) — push or merge master to re-arm",
		);
	});
	it("reports an armed infrastructure rerun only while its later attempt runs", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
				],
			},
			["Unit tests"],
			"MERGEABLE",
			"infra-kill",
			{
				originalFailed: true,
				latestAttempt: { status: "queued", conclusion: null, run_attempt: 2 },
			},
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toContain("infra (rerun armed)");
		expect(verdict.kind).toBe("infra-rerun");
	});
	// #3753 recurrence: `Unit tests` became an aggregate over `Unit tests
	// (shard k/3)` matrix rows. The infra-rerun hold matched the literal name
	// `Unit tests`, so a shard kill (the row that actually failed) read as a
	// hard FAILURE while the rerun that would replace it was already queued.
	it("#3753: holds every Unit tests shard row, not only the aggregate, while an armed rerun runs", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
					checkRun({
						name: "Unit tests (shard 2/3)",
						conclusion: "failure",
						id: 2,
					}),
					checkRun({ name: "Lint & type-check", id: 3 }),
				],
			},
			["Unit tests", "Lint & type-check"],
			"MERGEABLE",
			"infra-kill",
			{
				originalFailed: true,
				latestAttempt: { status: "queued", conclusion: null, run_attempt: 2 },
			},
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.kind).toBe("infra-rerun");
		expect(verdict.failingRows).toEqual([]);
	});
	// #3753: the matcher is an exact name or the shard prefix, so it must not
	// swallow the separate Windows lane, which a Linux kill's rerun hold has no
	// business excusing. #4518: that lane is `Unit tests Windows` now and it
	// GATES, so the live spelling is pinned beside the retired one -- the old
	// `(advisory)` spelling alone stopped covering the row CI actually posts.
	it("#3753: recognizes the aggregate and shard rows, never the Windows unit leg", () => {
		expect(isUnitTestsJobName("Unit tests")).toBe(true);
		expect(isUnitTestsJobName("Unit tests (shard 2/3)")).toBe(true);
		expect(isUnitTestsJobName("Unit tests Windows")).toBe(false);
		expect(isUnitTestsJobName("Unit tests Windows (advisory)")).toBe(false);
		expect(isUnitTestsJobName("Lint & type-check")).toBe(false);
		expect(isUnitTestsShardJobName("Unit tests")).toBe(false);
		expect(isUnitTestsShardJobName("Unit tests (shard 1/3)")).toBe(true);
	});
	it("#3753: a red shard fails the verdict and is named beside the aggregate", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
					checkRun({ name: "Unit tests (shard 1/3)", id: 2 }),
					checkRun({
						name: "Unit tests (shard 2/3)",
						conclusion: "failure",
						id: 3,
					}),
					checkRun({ name: "Unit tests (shard 3/3)", id: 4 }),
					checkRun({ name: "Lint & type-check", id: 5 }),
				],
			},
			["Unit tests", "Lint & type-check"],
		);
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
		expect(verdict.failingRows.map((row) => row.name)).toEqual([
			"Unit tests",
			"Unit tests (shard 2/3)",
		]);
	});
	it("#3753: exits 0 only when the aggregate AND every shard concluded success", () => {
		const green = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Unit tests (shard 1/3)", id: 2 }),
				checkRun({ name: "Unit tests (shard 2/3)", id: 3 }),
				checkRun({ name: "Unit tests (shard 3/3)", id: 4 }),
				checkRun({ name: "Lint & type-check", id: 5 }),
			],
		};
		expect(computeVerdict(green).exitCode).toBe(EXIT_SUCCESS);
		const running = {
			check_runs: green.check_runs.map((entry) =>
				entry.name === "Unit tests (shard 3/3)"
					? { ...entry, status: "in_progress", conclusion: null }
					: entry,
			),
		};
		expect(computeVerdict(running).exitCode).toBe(EXIT_PENDING);
	});
	it("reports a concluded rerun failure even when ci:infra remains", () => {
		const verdict = computeVerdict(
			{ check_runs: [checkRun({ name: "Unit tests", conclusion: "failure" })] },
			["Unit tests"],
			"MERGEABLE",
			"infra-net",
			{
				originalFailed: true,
				latestAttempt: {
					status: "completed",
					conclusion: "failure",
					run_attempt: 2,
				},
			},
		);
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
	});
	it("exits 0 when both required checks concluded success", () => {
		const verdict = computeVerdict(BOTH_SUCCESS);
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		expect(verdict.rows.every((row) => row.present)).toBe(true);
	});

	it("exits 1 when a required check completed with a non-success conclusion", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
	});

	it("exits 3 while a required check is still queued or in_progress", () => {
		const payload = {
			check_runs: [
				checkRun({
					name: "Unit tests",
					status: "in_progress",
					conclusion: null,
					id: 1,
				}),
				checkRun({ name: "Lint & type-check", id: 2 }),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
	});
});

// #2539 round 2, F1: absent is not automatically DIRTY. `ci-verdict.mjs:116-120`
// pre-fix exited 2 the instant a required check was absent from the payload,
// without ever asking GitHub whether the PR was actually merge-conflicted --
// the common cause of an absent check is CI not yet registered (a fresh
// push), which `pollVerdict`'s break-on-any-non-pending-verdict loop could
// then never bridge with `--wait`. Fixed via `mergeable` threaded from
// `gh pr view --json headRefOid,mergeable` through to `computeVerdict`.
describe("computeVerdict — absent-check verdict is mergeable-aware (#2539 round 2, F1)", () => {
	it("A1: exits 3 (pending) when a required check is absent but the PR is MERGEABLE", () => {
		const payload = {
			check_runs: [checkRun({ name: "Unit tests", id: 1 })],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		const lint = verdict.rows.find((row) => row.name === "Lint & type-check");
		expect(lint?.present).toBe(false);
	});

	it("A2: exits 2 (DIRTY) when a required check is absent AND the PR is CONFLICTING", () => {
		const payload = {
			check_runs: [checkRun({ name: "Unit tests", id: 1 })],
		};
		const verdict = computeVerdict(payload, undefined, "CONFLICTING");
		expect(verdict.exitCode).toBe(EXIT_DIRTY);
	});

	it("A3: exits 3 (pending) when the target is a bare SHA (mergeable=null, no PR context)", () => {
		const verdict = computeVerdict({ check_runs: [] }, undefined, null);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toMatch(/no PR context/);
	});

	it("also reads UNKNOWN mergeable as pending, not DIRTY", () => {
		const verdict = computeVerdict(
			{ check_runs: [checkRun({ name: "Unit tests", id: 1 })] },
			undefined,
			"UNKNOWN",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
	});

	// #2664: the reported live scenario -- BOTH required rows absent (a base
	// retargeted after open; ci.yml has no `edited` trigger, so neither check
	// ever registers) with a MERGEABLE head. The issue claimed this exited 0;
	// it already exits 3 (see the doc comment above computeVerdict), so this
	// pins that exit code AND the issue's optional hint text, which is the
	// one piece #2664 actually adds. #3861 F2: the hint requires the POSITIVE
	// "no run for the head" answer; a missing run answer is not evidence.
	it("A5 (#2664): both required rows absent + MERGEABLE exits 3 with the retarget hint", () => {
		const verdict = computeVerdict(
			{ check_runs: [] },
			undefined,
			"MERGEABLE",
			null,
			null,
			{
				repository: "acme/repo",
				sha: "a".repeat(40),
				actionRequiredRuns: [],
				autoMerge: false,
				absentMinutes: 5,
				headRun: { state: "none", id: null, ageMinutes: null },
			},
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.rows.every((row) => !row.present)).toBe(true);
		expect(verdict.reason).toContain("mergeable=MERGEABLE");
		expect(verdict.reason).toContain(
			"if the base was retargeted after this PR opened, push a commit or close/reopen to re-arm ci.yml",
		);
	});

	it("DIRTY still takes priority over an independently failed sibling check, when CONFLICTING", () => {
		const payload = {
			check_runs: [
				// Unit tests absent entirely; Lint failed outright. Confirmed
				// conflict must still win over the sibling's concrete failure.
				checkRun({ name: "Lint & type-check", conclusion: "failure", id: 2 }),
			],
		};
		expect(computeVerdict(payload, undefined, "CONFLICTING").exitCode).toBe(
			EXIT_DIRTY,
		);
	});

	it("a non-conflicting absence yields FAILURE, not PENDING, when the sibling concretely failed", () => {
		// Unlike the CONFLICTING case above: with no confirmed conflict, a
		// concrete failure on the other required check is real evidence and
		// must not be masked by an absent check that's merely unregistered.
		const payload = {
			check_runs: [
				checkRun({ name: "Lint & type-check", conclusion: "failure", id: 2 }),
			],
		};
		expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
			EXIT_FAILURE,
		);
	});
});

// #2539 round 3, F1: round 2's DIRTY gate was `anyAbsent && mergeable ===
// "CONFLICTING"`, so the DOMINANT DIRTY shape -- a head that went green and
// only turned conflicted AFTERWARD, same head SHA, old green check-runs
// still attached -- read as a pass. A live probe on #2552 confirmed exit 0
// ("both required checks concluded success") on a present-and-green PR that
// `gh pr view` reported as CONFLICTING. DIRTY must fire from `mergeable`
// alone, independent of whether the required checks are present.
describe("computeVerdict — DIRTY fires on CONFLICTING regardless of check presence (#2539 round 3, F1)", () => {
	it("exits 2 (DIRTY) when both required checks are present and green but the PR is CONFLICTING", () => {
		const verdict = computeVerdict(BOTH_SUCCESS, undefined, "CONFLICTING");
		expect(verdict.exitCode).toBe(EXIT_DIRTY);
		expect(verdict.rows.every((row) => row.present)).toBe(true);
		expect(verdict.rows.every((row) => row.conclusion === "success")).toBe(
			true,
		);
	});

	it("the verdict record always carries mergeState, even off the DIRTY path", () => {
		expect(
			computeVerdict(BOTH_SUCCESS, undefined, "CONFLICTING").mergeState,
		).toBe("CONFLICTING");
		expect(
			computeVerdict(BOTH_SUCCESS, undefined, "MERGEABLE").mergeState,
		).toBe("MERGEABLE");
		// Bare-SHA target: no PR context, mergeable is null -- reported as
		// "n/a", and DIRTY documented as PR-only: null can never equal the
		// literal string "CONFLICTING".
		expect(computeVerdict(BOTH_SUCCESS, undefined, null).mergeState).toBe(
			"n/a",
		);
		expect(computeVerdict(BOTH_SUCCESS, undefined, null).exitCode).toBe(
			EXIT_SUCCESS,
		);
	});

	it("run() prints the merge state line unconditionally, including on a clean pass", async () => {
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
					...greenGateView(),
				});
			return JSON.stringify(BOTH_SUCCESS);
		};
		const stdoutLines: string[] = [];
		const { code: exitCode, kind } = await run({
			argv: ["2539"],
			ghExec,
			stdout: (line: string) => stdoutLines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(kind).toBe("green");
		expect(stdoutLines).toContain("Merge state: MERGEABLE");
	});

	it("run() exits 2 end to end for a present-and-green PR that is CONFLICTING (#2552 live-probe shape)", async () => {
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "CONFLICTING",
				});
			return JSON.stringify(BOTH_SUCCESS);
		};
		const stdoutLines: string[] = [];
		const { code: exitCode, kind } = await run({
			argv: ["2539"],
			ghExec,
			stdout: (line: string) => stdoutLines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_DIRTY);
		expect(kind).toBe("DIRTY");
		expect(stdoutLines).toContain("Merge state: CONFLICTING");
	});
});

// #3373: the real PR #3358 response crossed the REST page boundary. The
// regression is that a complete two-page read must expose all 162 names to
// the production fetch seam, without a synthetic truncation verdict.
describe("fetchCheckRunsPayload — complete pagination (#3373)", () => {
	it("reads every page until total_count is covered", () => {
		const calls: string[] = [];
		const ghExec = (args: string[]) => {
			calls.push(args[1]);
			const page = Number(
				new URLSearchParams(args[1].split("?")[1]).get("page"),
			);
			return JSON.stringify({
				total_count: REAL_CHECK_RUNS.source.total_count,
				check_runs: REAL_CHECK_RUNS.pages[page - 1] ?? [],
			});
		};
		const payload = fetchCheckRunsPayload("apmantza/pi-lens", "head", ghExec);
		expect(calls).toEqual([
			"repos/apmantza/pi-lens/commits/head/check-runs?per_page=100&page=1",
			"repos/apmantza/pi-lens/commits/head/check-runs?per_page=100&page=2",
		]);
		expect(payload.check_runs).toHaveLength(REAL_CHECK_RUNS.source.total_count);
	});
});

describe("computeVerdict — rerun de-duplication (latest-started wins)", () => {
	it("picks the most recently started run when a name appears twice (a rerun)", () => {
		const payload = {
			check_runs: [
				checkRun({
					name: "Unit tests",
					conclusion: "failure",
					started_at: "2026-09-03T00:00:00Z",
					id: 1,
				}),
				checkRun({
					name: "Unit tests",
					conclusion: "success",
					started_at: "2026-09-03T01:00:00Z",
					id: 2,
				}),
				checkRun({ name: "Lint & type-check", id: 3 }),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		const unitTests = verdict.rows.find((row) => row.name === "Unit tests");
		expect(unitTests?.conclusion).toBe("success");
	});

	// #2539 round 2, F5 (reviewer probe): the live REST API returns check-runs
	// NEWEST-FIRST, but the single pre-round-2 fixture above only covered
	// older-then-newer array order. A `matches[matches.length - 1]` ("last
	// wins") tiebreak stays green on that one fixture while getting the real
	// API's order backwards -- it would report the STALE failing run instead
	// of the fix-confirming success. Reversed order must resolve identically.
	it("resolves identically when the rerun array is newest-first (the live API's own order)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Lint & type-check", id: 3 }),
				checkRun({
					name: "Unit tests",
					conclusion: "success",
					started_at: "2026-09-03T01:00:00Z",
					id: 2,
				}),
				checkRun({
					name: "Unit tests",
					conclusion: "failure",
					started_at: "2026-09-03T00:00:00Z",
					id: 1,
				}),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		const unitTests = verdict.rows.find((row) => row.name === "Unit tests");
		expect(unitTests?.conclusion).toBe("success");
	});

	// #2539 round 2, F2/F5: the shared `resolveLatestByName` tie policy
	// (scripts/lib/ci-checks.mjs) is fail-closed, not id-based. A superseded
	// SUCCESS carrying the HIGHER id, or a duplicate with no `started_at` at
	// all, must not read as success -- both are covered here
	// because ci-verdict.mjs is what actually calls it with REST-shaped runs.
	it("does not let a superseded success with the higher id win an unorderable tie (in_progress first)", () => {
		const payload = {
			check_runs: [
				checkRun({
					name: "Unit tests",
					status: "in_progress",
					conclusion: null,
					started_at: "",
					id: 1,
				}),
				checkRun({
					name: "Unit tests",
					status: "completed",
					conclusion: "success",
					started_at: "",
					id: 99,
				}),
				checkRun({ name: "Lint & type-check", id: 3 }),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		const unitTests = verdict.rows.find((row) => row.name === "Unit tests");
		expect(unitTests?.status).toBe("in_progress");
	});

	// #2539 round 3: the case above happens to also put the correct winner
	// (in_progress) FIRST in array order, so it cannot distinguish the real
	// fail-closed policy (non-success wins an unorderable tie, per
	// preferCheckRun in scripts/lib/ci-checks.mjs) from a regression to
	// "array position first wins" -- both would return in_progress there.
	// Swapping the order (success first, in_progress LAST) forces them apart:
	// a first-wins bug would return success here; the real fail-closed policy
	// still returns in_progress regardless of position.
	it("does not let a superseded success with the higher id win an unorderable tie (in_progress last)", () => {
		const payload = {
			check_runs: [
				checkRun({
					name: "Unit tests",
					status: "completed",
					conclusion: "success",
					started_at: "",
					id: 99,
				}),
				checkRun({
					name: "Unit tests",
					status: "in_progress",
					conclusion: null,
					started_at: "",
					id: 1,
				}),
				checkRun({ name: "Lint & type-check", id: 3 }),
			],
		};
		const verdict = computeVerdict(payload);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		const unitTests = verdict.rows.find((row) => row.name === "Unit tests");
		expect(unitTests?.status).toBe("in_progress");
	});
});

// #2609: `ci-verdict.mjs` used to build `rows` ONLY from the fixed
// `["Unit tests", "Lint & type-check"]` pair, so a red "Production install
// build" or "Install test" job on PR #2588's head e32d814e never entered the
// computation -- `run() 2588` printed "both required checks concluded
// success" while the Production install build job was genuinely red (a
// widened peer range with a space, word-split by `read -ra`). Pre-fix, this
// whole describe block's first test reproduces that: RED on
// `git show <pre-#2609 sha>:scripts/ci-verdict.mjs`'s `computeVerdict`,
// because that version never looked at any check-run name outside
// `requiredChecks`.
describe("computeVerdict — every check-run gates unless advisory (#2609)", () => {
	const REAL_PROD_INSTALL_BUILD_NAME =
		"Production install build (--omit=dev, from source)";

	it("exits 1 when a discovered, non-advisory check-run fails even though both required checks pass (PR #2588 shape)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: REAL_PROD_INSTALL_BUILD_NAME,
					conclusion: "failure",
					id: 3,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
		expect(verdict.reason).toContain(REAL_PROD_INSTALL_BUILD_NAME);
		const row = verdict.rows.find(
			(r) => r.name === REAL_PROD_INSTALL_BUILD_NAME,
		);
		expect(row?.gating).toBe(true);
	});

	it("exits 0 when only a name-suffix advisory lane fails (OSV scan (advisory))", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "OSV scan (advisory)",
					conclusion: "failure",
					id: 3,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		const row = verdict.rows.find((r) => r.name === "OSV scan (advisory)");
		expect(row?.gating).toBe(false);
	});

	it("exits 0 when only a static-allowlist advisory vendor check fails (SonarCloud/CodeQL, no suffix)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "SonarCloud Code Analysis",
					conclusion: "failure",
					id: 3,
				}),
			],
		};
		expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
			EXIT_SUCCESS,
		);
	});

	// #3801: the advanced-setup CodeQL jobs report failure on a fork PR (read-only
	// token, SARIF upload refused) and on any new alert; neither may block.
	it("exits 0 when the advanced-setup CodeQL advisory jobs fail", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "CodeQL (actions) (advisory)",
					conclusion: "failure",
					id: 3,
				}),
				checkRun({
					name: "CodeQL (javascript-typescript) (advisory)",
					conclusion: "failure",
					id: 4,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		expect(
			verdict.rows
				.filter((row) => row.name.startsWith("CodeQL"))
				.map((row) => row.gating),
		).toEqual([false, false]);
	});

	it("exits 3 (pending) while a discovered gating check is still queued or in progress", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: REAL_PROD_INSTALL_BUILD_NAME,
					status: "in_progress",
					conclusion: null,
					id: 3,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toContain(REAL_PROD_INSTALL_BUILD_NAME);
	});

	// Not hypothetical: a discovered job can report "skipped" on an ordinary
	// pull_request run (a job-level `if:` that evaluated false, or a skipped
	// `needs:`). A bare `conclusion !== "success"` check (the pre-#2609
	// comparison, applied to a newly-discovered row) would red every PR
	// forever.
	it("a discovered gating check that concluded 'skipped' does not fail the verdict", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "skipped",
					id: 3,
				}),
			],
		};
		expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
			EXIT_SUCCESS,
		);
	});

	it("a discovered gating check that concluded 'neutral' does not fail the verdict", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({ name: "Some neutral tool", conclusion: "neutral", id: 3 }),
			],
		};
		expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
			EXIT_SUCCESS,
		);
	});

	// AGENTS.md shape 38: "the cheapest evasion is adding a real gate to the
	// advisory list." A name GitHub's OWN branch-protection read confirms as
	// required must gate even if it also happens to match the static
	// advisory allowlist -- this is the override `computeVerdict`'s `gating =
	// requiredNameSet.has(name) || !isAdvisoryCheck(name)` provides. Deleting
	// the `requiredNameSet.has(name) ||` half (keeping only
	// `!isAdvisoryCheck(name)`) is the exact mutation this test catches.
	it("a name confirmed required by branch protection always gates, even if it matches the advisory allowlist", () => {
		const payload = {
			check_runs: [
				checkRun({
					name: "SonarCloud Code Analysis",
					conclusion: "failure",
					id: 1,
				}),
			],
		};
		const verdict = computeVerdict(
			payload,
			["SonarCloud Code Analysis"],
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
	});

	it("discovered rows are sorted by name after the required rows, each carrying present:true", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({ name: "Install test (windows-latest)", id: 3 }),
				checkRun({ name: "Install test (macos-latest)", id: 4 }),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.rows.map((r) => r.name)).toEqual([
			"Unit tests",
			"Lint & type-check",
			"Install test (macos-latest)",
			"Install test (windows-latest)",
		]);
		expect(verdict.rows.slice(2).every((r) => r.present)).toBe(true);
	});
});

// #2618 fix-round-2 state-space table (required/discovered x conclusion x
// merge state; the "run current / superseded" axis only produces a distinct
// cell for "cancelled", so it is folded into that row rather than repeated
// for every conclusion). CONFLICTING is tested densely once elsewhere
// (#2539 round 3, F1's "DIRTY fires... regardless of check presence" block)
// and here only for the two NEW cells this round adds (required/cancelled,
// discovered/cancelled-current) -- DIRTY's precedence over every other
// signal is unchanged production code, not re-verified per conclusion.
//
//  row kind    | conclusion | supersession        | exit (MERGEABLE) | exit (CONFLICTING)
//  ------------|------------|----------------------|-------------------|--------------------
//  required    | success    | --                   | 0 (existing)      | 2 (existing)
//  required    | failure    | --                   | 1 (existing)      | 2 (existing)
//  required    | cancelled  | latest              | 3  #3373          | 2  NEW
//  required    | skipped    | --                   | 1  F1             | 2  (covered by table-driven test)
//  required    | neutral    | --                   | 1  F1             | 2  (covered by table-driven test)
//  required    | timed_out  | --                   | 1  (sanity)       | 2  (covered by table-driven test)
//  required    | absent     | --                   | 3 (existing A1)   | 2 (existing A2)
//  discovered  | success    | --                   | 0 (existing)      | 2 (existing)
//  discovered  | failure    | --                   | 1 (existing)      | 2 (existing)
//  discovered  | cancelled  | current (no replacement yet) | 3  F2      | 2  NEW
//  discovered  | cancelled  | superseded (newer row exists)| 0 (dedup drops it; live PR #2607 shape) | 2 (existing precedence)
//  discovered  | skipped    | --                   | 0 (round-1)       | 2 (existing)
//  discovered  | neutral    | --                   | 0 (round-1)       | 2 (existing)
//  discovered  | timed_out  | --                   | 1  (sanity)       | 2 (existing)
//  discovered  | absent     | --                   | impossible by construction -- a discovered row's name, by definition, appeared in the payload
//  advisory    | any incl. failure | --            | 0 (existing)      | 2 (existing)
describe("computeVerdict — required rows reject skip/neutral/failure while latest cancellation reruns (#3373)", () => {
	// The exact reported shape: ci.yml's `Unit tests` aggregate requires the
	// `test` matrix job, and a failed/skipped dependency skips the aggregate
	// outright, so the pre-fix-round-2 code (which exempted EVERY gating row's
	// skipped/neutral conclusion, not just discovered ones) read that as a
	// clean pass.
	it("RED PROOF: a required 'Unit tests' that concluded skipped no longer passes", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", conclusion: "skipped", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
		expect(verdict.reason).toContain("Unit tests (skipped)");
	});

	it.each([
		["failure", EXIT_FAILURE],
		["cancelled", EXIT_PENDING],
		["skipped", EXIT_FAILURE],
		["neutral", EXIT_FAILURE],
		["timed_out", EXIT_FAILURE],
		["success", EXIT_SUCCESS],
	])(
		"a required row concluding %s exits %i regardless of the discovered-row grace",
		(conclusion, expectedExit) => {
			const payload = {
				check_runs: [
					checkRun({ name: "Unit tests", conclusion, id: 1 }),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			};
			expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
				expectedExit,
			);
		},
	);

	it("a required row's cancelled conclusion stays non-zero even under CONFLICTING precedence (table cell: required/cancelled x CONFLICTING)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", conclusion: "cancelled", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
			],
		};
		expect(computeVerdict(payload, undefined, "CONFLICTING").exitCode).toBe(
			EXIT_DIRTY,
		);
	});
});

describe("computeVerdict — a discovered row's cancelled conclusion is uncertain, not failing (#2618 fix-round-2, F2)", () => {
	// RED PROOF against the pre-fix-round-2 code, reproduced with a REAL
	// check_suite id and started_at GitHub returned for PR #2607's oldest
	// (cancelled) run, live-probed 2026-09-06: `gh api repos/apmantza/pi-lens/commits/<sha>/check-runs`
	// returned THREE check-suites for that named job on ONE commit -- 17:21:06
	// cancelled, 17:25:29 skipped, 17:32:15 skipped. This fixture carries
	// ONLY the cancelled one, reproducing the transient window before either
	// replacement had posted (`cancel-in-progress: true`, ci.yml:15-16).
	it("RED PROOF: a lone cancelled discovered row (no replacement posted yet) no longer fails the verdict", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "cancelled",
					started_at: "2026-09-06T17:21:06Z",
					id: 101527303167,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		// #2618 fix round 3: the reason must NOT say "still queued or in
		// progress" for a row the table itself reports as `completed
		// cancelled` -- that reads as a contradiction. It gets its own clause.
		expect(verdict.reason).not.toMatch(/still queued or in progress/);
		expect(verdict.reason).toContain(
			"superseded run cancelled and not replaced: rerun 101527303167 (gh run rerun 101527303167)",
		);
	});

	it("a latest cancelled row gets an explicit rerun even beside a still-running row", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "cancelled",
					id: 3,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toContain(
			"superseded run cancelled and not replaced: rerun 3 (gh run rerun 3)",
		);
	});

	// The SAME live shape once a replacement HAS posted: `resolveLatestByName`
	// already drops the older cancelled check-suite via `started_at`, so the
	// verdict reads whatever the newest row says (here: skipped, exempt) --
	// this is the "superseded" table cell, and it was ALREADY correct before
	// this round (the dedup logic is untouched); pinned here as a live-data
	// regression guard now that a lone cancelled row means something
	// different (pending) than a superseded one (invisible).
	it("a cancelled discovered row already superseded by a newer replacement is invisible, not pending (PR #2607 live shape)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "cancelled",
					started_at: "2026-09-06T17:21:06Z",
					id: 101527303167,
				}),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "skipped",
					started_at: "2026-09-06T17:25:29Z",
					id: 101527918964,
				}),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "skipped",
					started_at: "2026-09-06T17:32:15Z",
					id: 101528845721,
				}),
			],
		};
		const verdict = computeVerdict(payload, undefined, "MERGEABLE");
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		const row = verdict.rows.find(
			(r) => r.name === "Production install build (--omit=dev, from source)",
		);
		expect(row?.conclusion).toBe("skipped");
	});

	it("a discovered row's cancelled conclusion stays uncertain (pending) even under CONFLICTING precedence (table cell: discovered/cancelled-current x CONFLICTING)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "cancelled",
					id: 3,
				}),
			],
		};
		expect(computeVerdict(payload, undefined, "CONFLICTING").exitCode).toBe(
			EXIT_DIRTY,
		);
	});

	it("uses the newer success when an older cancelled lint run is present (#3373)", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs.filter(
						(run) => run.name !== "Lint & type-check",
					),
					...REAL_CHECK_RUNS.cancelledReplacement.check_runs,
				],
			},
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		expect(
			verdict.rows.find((row) => row.name === "Lint & type-check")?.conclusion,
		).toBe("success");
	});

	it("reports the latest cancelled lint run with its rerun command (#3373)", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs,
					...REAL_CHECK_RUNS.cancelledLatest.check_runs,
				],
			},
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toBe(
			"superseded run cancelled and not replaced: rerun 107416999999 (gh run rerun 107416999999)",
		);
	});

	it("uses the workflow run id from the #3382 check-run details URL (#3386)", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs.filter(
						(run) => run.name !== "Lint & type-check",
					),
					...PR_3382_CANCELLED.check_runs,
				],
			},
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toBe(
			"superseded run cancelled and not replaced: rerun 36022234159 (gh run rerun 36022234159)",
		);
	});

	it("uses --job only when details_url verifies the check-run id is the job id", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs.filter(
						(run) => run.name !== "Lint & type-check",
					),
					checkRun({
						name: "Lint & type-check",
						conclusion: "cancelled",
						id: 77,
						details_url: "https://github.com/acme/repo/actions/job/77",
					}),
				],
			},
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toContain("rerun 77 (gh run rerun --job 77)");
	});

	it("names a third-party check that cannot be rerun via gh", () => {
		const detailsUrl = "https://sonarcloud.io/project/status/acme";
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs,
					checkRun({
						name: "CodeQL",
						conclusion: "cancelled",
						id: 88,
						details_url: detailsUrl,
					}),
				],
			},
			["Unit tests", "Lint & type-check", "CodeQL"],
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toBe(
			`superseded run cancelled and not replaced: CodeQL cannot be rerun via gh (not a GitHub Actions job; details: ${detailsUrl})`,
		);
	});

	it("names a mismatched Actions job that cannot be rerun via gh", () => {
		const detailsUrl = "https://github.com/acme/repo/actions/job/88";
		const verdict = computeVerdict(
			{
				check_runs: [
					...BOTH_SUCCESS.check_runs.filter(
						(run) => run.name !== "Lint & type-check",
					),
					checkRun({
						name: "Lint & type-check",
						conclusion: "cancelled",
						id: 77,
						details_url: detailsUrl,
					}),
				],
			},
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toBe(
			`superseded run cancelled and not replaced: Lint & type-check cannot be rerun via gh (not a GitHub Actions job; details: ${detailsUrl})`,
		);
	});

	it("a discovered row's timed_out conclusion still fails (sanity: only cancelled gets the uncertain grace)", () => {
		const payload = {
			check_runs: [
				checkRun({ name: "Unit tests", id: 1 }),
				checkRun({ name: "Lint & type-check", id: 2 }),
				checkRun({
					name: "Production install build (--omit=dev, from source)",
					conclusion: "timed_out",
					id: 3,
				}),
			],
		};
		expect(computeVerdict(payload, undefined, "MERGEABLE").exitCode).toBe(
			EXIT_FAILURE,
		);
	});

	// A required row's cancelled conclusion failing outright (never pending)
	// in the MERGEABLE case is already pinned by the "required row concluding
	// %s exits %i" table-driven test above (its "cancelled" row) -- deleted a
	// near-duplicate here after probing that `pendingGatingRows`' own
	// `requiredNameSet` guard is structurally dead code (removing it changes
	// no test outcome: `failingGatingRows` always wins precedence first for a
	// required row), so there is no separate line left to guard against.
});

// #4672 V3: the merge policy's own gate step runs THIS tool, and it kept
// reading a cancelled shard row as blocking after #4680 taught the ci.yml
// aggregates that a teardown race is a pass. Reproduced before the fix: green
// aggregates plus one cancelled shard row returned exit 3 / kind `cancelled`,
// so `node scripts/ci-verdict.mjs <pr>` could never return 0 on the very run
// shape the seam makes green.
describe("computeVerdict — a cancelled shard row its aggregate judged green is not blocking (#4672 V3)", () => {
	// Timestamps in the order a real run posts them (run 39481284562: every
	// aggregate starts 2-3 s after its last shard ends). The aggregates start
	// at 00:25, after the cancelled shards (00:10 -> 00:22) have completed.
	const AFTER_SHARDS = "2026-09-03T00:25:00Z";
	const shardShape = () => [
		checkRun({ name: "Unit tests", started_at: AFTER_SHARDS, id: 1 }),
		checkRun({ name: "Lint & type-check", id: 2 }),
		checkRun({ name: "TLA+ models", started_at: AFTER_SHARDS, id: 3 }),
		checkRun({ name: "Unit tests (shard 1/5)", id: 4 }),
		checkRun({ name: "Unit tests (shard 3/5)", id: 5 }),
		checkRun({
			name: "Unit tests (shard 3/5)",
			conclusion: "cancelled",
			started_at: "2026-09-03T00:10:00Z",
			completed_at: "2026-09-03T00:22:00Z",
			id: 6,
		}),
		checkRun({ name: "TLA+ models (shard 1/4)", id: 7 }),
		checkRun({
			name: "TLA+ models (shard 4/4)",
			conclusion: "cancelled",
			started_at: "2026-09-03T00:10:00Z",
			completed_at: "2026-09-03T00:22:00Z",
			id: 8,
		}),
	];

	it("returns green when the cancelled shard's own aggregate concluded success", () => {
		const verdict = computeVerdict(
			{ check_runs: shardShape() },
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(0);
		expect(verdict.kind).toBe("success");
		// The cancellation is still RECORDED -- the judgement is "a teardown
		// race the aggregate already read", not "no cancellation happened".
		expect(verdict.cancelledRows).toEqual([]);
		const rows = new Map(verdict.rows.map((row) => [row.name, row]));
		expect(rows.get("Unit tests (shard 3/5)")?.conclusion).toBe("cancelled");
	});

	// #5505: a renamed shard still belongs to the required models aggregate.
	it.each([
		["TLA+ checks (shard 4/4)", "success"],
		["TLA+ checks", "cancelled"],
		["Other checks (shard 4/4)", "cancelled"],
		["Unit tests (shard 10/12)", "success"],
		["Unit tests (shard 4/4) retry", "cancelled"],
		["Other\nUnit tests (shard 4/4)", "cancelled"],
	])("judges a cancellation of %s as %s", (name, expected) => {
		const runs = shardShape().map((run) =>
			run.id === 8 ? { ...run, name } : run,
		);
		expect(computeVerdict({ check_runs: runs }).kind).toBe(expected);
	});

	it("returns green for a REQUIRED name that has shard rows beside it", () => {
		// `Unit tests` is a required name, so its own row is the only input that
		// decides the required half; the shard rows must not resurrect a pending.
		const verdict = computeVerdict(
			{ check_runs: shardShape() },
			["Unit tests", "Lint & type-check", "TLA+ models"],
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(0);
	});

	it.each([
		["cancelled", "the aggregate was itself cancelled"],
		["failure", "the aggregate concluded a real failure"],
		[null, "the aggregate has not concluded"],
	])("still pends when the aggregate is %s (%s)", (conclusion, _why) => {
		const runs = shardShape().map((run) =>
			run.name === "TLA+ models" ? { ...run, conclusion } : run,
		);
		const verdict = computeVerdict(
			{ check_runs: runs },
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(3);
		expect(verdict.kind).toBe("cancelled");
		expect(verdict.cancelledRows.map((row) => row.name)).toContain(
			"TLA+ models (shard 4/4)",
		);
	});

	// #4680 r4 F2 (greptile "Old success clears new cancellation"): the
	// aggregate was looked up by NAME only, so a green `TLA+ models` from an
	// earlier run excused a shard cancelled LATER, in a run whose own aggregate
	// row did not exist yet. Reproduced before the fix: exit 0. An aggregate
	// judges a shard only when it started at or after that shard completed;
	// anything else, a missing or unparsable timestamp included, judges
	// nothing, so the row keeps its cancelled reading.
	it.each([
		[
			"started before the shard completed",
			{ started_at: "2026-09-03T00:05:00Z" },
		],
		["has no started_at", { started_at: "" }],
		["has an unparsable started_at", { started_at: "not a time" }],
	])(
		"still pends when the green aggregate %s",
		(_why, aggregate: { started_at: string }) => {
			const runs = shardShape().map((run) =>
				run.name === "TLA+ models" ? { ...run, ...aggregate } : run,
			);
			const verdict = computeVerdict(
				{ check_runs: runs },
				undefined,
				"MERGEABLE",
			);
			expect(verdict.exitCode).toBe(3);
			expect(verdict.kind).toBe("cancelled");
			expect(verdict.cancelledRows.map((row) => row.name)).toEqual([
				"TLA+ models (shard 4/4)",
			]);
		},
	);

	it("still pends when the cancelled shard has no completed_at to order by", () => {
		const runs = shardShape().map((run) =>
			run.name === "TLA+ models (shard 4/4)"
				? { ...run, completed_at: undefined }
				: run,
		);
		const verdict = computeVerdict(
			{ check_runs: runs },
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(3);
		expect(verdict.cancelledRows.map((row) => row.name)).toEqual([
			"TLA+ models (shard 4/4)",
		]);
	});

	// The boundary of `>=`: an aggregate that starts in the same second its
	// shard ended has judged it (timestamps are whole seconds).
	it("returns green when the aggregate starts in the second the shard ended", () => {
		const runs = shardShape().map((run) =>
			run.name === "TLA+ models"
				? { ...run, started_at: "2026-09-03T00:22:00Z" }
				: run,
		);
		const verdict = computeVerdict(
			{ check_runs: runs },
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(0);
	});

	it("still pends for a cancelled row that belongs to no aggregate", () => {
		const runs = [
			...shardShape(),
			checkRun({
				name: "Production install build (--omit=dev, from source)",
				conclusion: "cancelled",
				started_at: "2026-09-03T00:10:00Z",
				id: 9,
			}),
		];
		const verdict = computeVerdict(
			{ check_runs: runs },
			undefined,
			"MERGEABLE",
		);
		expect(verdict.exitCode).toBe(3);
		expect(verdict.kind).toBe("cancelled");
		expect(verdict.cancelledRows.map((row) => row.name)).toEqual(
			expect.arrayContaining([
				"Production install build (--omit=dev, from source)",
			]),
		);
	});
});

describe("resolveRequiredCheckNames — live branch-protection read (#2609)", () => {
	it("returns the contexts array when gh api resolves branch protection", () => {
		const ghExec = (args: string[]) => {
			expect(args).toEqual([
				"api",
				"repos/acme/repo/branches/master/protection",
			]);
			return JSON.stringify({
				required_status_checks: {
					contexts: ["Unit tests", "Lint & type-check"],
				},
			});
		};
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toEqual([
			"Unit tests",
			"Lint & type-check",
		]);
	});

	it("returns null when gh api throws (403/404/timeout/not readable)", () => {
		const ghExec = () => {
			throw new Error("HTTP 403: Resource not accessible");
		};
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toBeNull();
	});

	it("returns null when the response has no required_status_checks.contexts array", () => {
		const ghExec = () => JSON.stringify({ some: "other shape" });
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toBeNull();
	});

	// #2618 fix-round-2 reviewer note: `.checks[].context` (the modern,
	// per-app shape) is read in PREFERENCE to the deprecated `.contexts`
	// string array, matching this repo's own live response (probed
	// 2026-09-06: both present and in agreement).
	it("prefers required_status_checks.checks[].context over the legacy .contexts array", () => {
		const ghExec = () =>
			JSON.stringify({
				required_status_checks: {
					// Legacy array deliberately stale/wrong here so the test can
					// only pass if `.checks` won.
					contexts: ["Stale Legacy Name"],
					checks: [
						{ context: "Lint & type-check", app_id: 15368 },
						{ context: "Unit tests", app_id: 15368 },
					],
				},
			});
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toEqual([
			"Lint & type-check",
			"Unit tests",
		]);
	});

	it("falls back to .contexts when .checks is absent (older API response shape)", () => {
		const ghExec = () =>
			JSON.stringify({
				required_status_checks: {
					contexts: ["Unit tests", "Lint & type-check"],
				},
			});
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toEqual([
			"Unit tests",
			"Lint & type-check",
		]);
	});

	it("falls back to .contexts when .checks is present but empty", () => {
		const ghExec = () =>
			JSON.stringify({
				required_status_checks: {
					checks: [],
					contexts: ["Unit tests", "Lint & type-check"],
				},
			});
		expect(resolveRequiredCheckNames("acme/repo", ghExec)).toEqual([
			"Unit tests",
			"Lint & type-check",
		]);
	});

	it("passes the timeoutMs through to ghExec's own options", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return JSON.stringify({ required_status_checks: { contexts: [] } });
		};
		resolveRequiredCheckNames("acme/repo", ghExec, 12_345);
		expect(calls[0]).toEqual({ timeoutMs: 12_345 });
	});
});

// #2618 fix-round-2, F3: `greeting` (greetings.yml, actions/first-interaction)
// was not on the advisory allowlist, so a token or action-version failure in
// a cosmetic welcome bot could block the train. Rather than hand-add that
// one name and hope nothing else was missed, this enumerates every job name
// from every workflow that can actually attach a check-run to an OPEN PR's
// head (has `opened`/`synchronize` in its `pull_request(_target)` types, or
// no `types:` filter at all -- ci.yml, lint.yml, osv-scan.yml, greetings.yml;
// EXCLUDED: close-keyword-verification.yml, `types: [closed]` only, never
// fires on an open PR) and classifies EVERY one of them, so a future new job
// with no `(advisory)` suffix and no allowlist entry fails this test instead
// of silently blocking (or silently NOT blocking) the train.
describe("isAdvisoryCheck — every job name from a PR-triggered workflow is classified explicitly (#2618 fix-round-2, F3)", () => {
	const WORKFLOWS_DIR = resolve(import.meta.dirname, "../../.github/workflows");

	function recordValue(value: unknown): Record<string, unknown> {
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	}

	// True when the workflow's `pull_request` or `pull_request_target`
	// trigger can fire on an open/updated PR -- i.e. `types:` is absent
	// (GitHub's default is [opened, synchronize, reopened]) or explicitly
	// includes `opened` or `synchronize`.
	function firesOnOpenOrSyncPr(doc: Record<string, unknown>): boolean {
		const on = recordValue(doc.on);
		for (const key of ["pull_request", "pull_request_target"]) {
			if (on[key] === undefined) continue;
			const types = recordValue(on[key]).types;
			if (
				!Array.isArray(types) ||
				types.includes("opened") ||
				types.includes("synchronize")
			) {
				return true;
			}
		}
		return false;
	}

	function expandMatrixNames(name: string, matrix: unknown): string[] {
		const matrixRecord = recordValue(matrix);
		let names = [name];
		for (const [key, values] of Object.entries(matrixRecord)) {
			if (!Array.isArray(values)) continue;
			const placeholder = `\${{ matrix.${key} }}`;
			names = names.flatMap((current) =>
				current.includes(placeholder)
					? values.map((value) =>
							current.replaceAll(placeholder, String(value)),
						)
					: [current],
			);
		}
		return names;
	}

	function jobNamesFromPrTriggeredWorkflows(): Set<string> {
		const names = new Set<string>();
		for (const entry of readdirSync(WORKFLOWS_DIR)) {
			if (!/\.ya?ml$/i.test(entry)) continue;
			const doc = recordValue(
				yaml.load(readFileSync(join(WORKFLOWS_DIR, entry), "utf8")),
			);
			if (!firesOnOpenOrSyncPr(doc)) continue;
			for (const [key, job] of Object.entries(recordValue(doc.jobs))) {
				const jobRecord = recordValue(job);
				const rawName = (jobRecord.name as string | undefined) ?? key;
				const matrix = recordValue(jobRecord.strategy).matrix;
				for (const name of expandMatrixNames(rawName, matrix)) names.add(name);
			}
		}
		return names;
	}

	// Names GitHub posts that come from NO committed workflow file, so the
	// YAML-driven enumeration above cannot discover them: the legacy CodeQL
	// default-setup `Analyze (<lang>)` rows (a PR head older than the #3801
	// switch to the committed advanced setup still carries them; they stay
	// gating because a real alert on that head is real) and the third-party
	// SonarCloud GitHub App integration. Live-probed on PR #2588, 2026-09-06.
	const EXTERNAL_GATING_NAMES = [
		"Analyze (actions)",
		"Analyze (go)",
		"Analyze (javascript-typescript)",
		"Analyze (python)",
		"Analyze (ruby)",
		"Analyze (rust)",
	];
	const EXTERNAL_ADVISORY_NAMES = ["CodeQL", "SonarCloud Code Analysis"];

	const EXPECTED_ADVISORY = new Set([
		// #3801: classifies the diff for the docs-only skip; it falls back to the
		// full suite on any doubt and must never gate a merge.
		"Changed files (advisory)",
		"PR body (advisory)",
		"OSV scan (advisory)",
		// #5002: Vale, jscpd, yamllint, typos, taplo, complexity and strictness
		// are steps of this one advisory job.
		"Lint (advisory)",
		"Changed tests shuffled (advisory)",
		// #5857: lists the added lines no selected test runs; continue-on-error,
		// so only the suffix marks it advisory.
		"Diff coverage (advisory)",
		// #5854: runs red-first and diff-scoped mutation per PR; continue-on-error,
		// so only the suffix marks it advisory.
		"Prove diff (advisory)",
		// #4363: the head-against-base latency lane. It is not a required check
		// and keeps a truthful run conclusion, so only the suffix marks it advisory.
		"Hot-path latency (advisory)",
		// #3878: the nightly runner validates its own workflow edit on PRs;
		// the issue writer remains restricted to scheduled/manual master runs.
		...[1, 2, 3, 4].map(
			(shard) =>
				`TLA+ nightly (shard ${shard}/\${{ strategy.job-total }}) (advisory)`,
		),
		"TLA+ nightly report (advisory)",

		"host latest nightly (advisory)",
		// #4077: its tracking-issue writer job, same suffix rule.
		"host latest notify (advisory)",
		"greeting",
		// #2993: stale verdict-label cleanup is metadata bookkeeping, not a
		// change-correctness assertion, so token, API, or already-absent-label
		// failures must never block a merge.
		"Clear stale CI verdict labels",
		// #2700 review round 3: named "oxlint (advisory)" (the `(advisory)`
		// suffix, not a hand-maintained ci-checks.mjs entry like `greeting`
		// above) -- the full categories+plugins+type-aware oxlint sweep
		// (lint.yml), most of whose findings are un-triaged on master today
		// (see the PR body's per-rule table), so this must never gate like
		// `lint:js` does. See the dedicated "classified by the suffix, not
		// an explicit allowlist entry" case below for the proof that this
		// name carries NO entry in `ADVISORY_CHECKS`.
		"oxlint (advisory)",
		// #3087: install-smoke's mise-repro is continue-on-error on every event,
		// so its cells always conclude success; the "(advisory)" suffix makes
		// ci-verdict read them as advisory instead of a gating pass.
		"mise repro (#285) · ubuntu-latest · ${{ matrix.pi_via }} (advisory)",
		"mise repro (#285) · macos-latest · ${{ matrix.pi_via }} (advisory)",
		// #4291: install-smoke's deep-smoke classifier (continue-on-error, fails
		// open to the full matrix) and the PR-time LSP handshake (its check row can
		// read failure while the workflow run stays green).
		"Deep smoke scope (advisory)",
		"LSP handshake (advisory)",
		...EXTERNAL_ADVISORY_NAMES,
	]);

	it("finds a non-empty, real job-name set to classify (the enumeration itself works)", () => {
		const names = jobNamesFromPrTriggeredWorkflows();
		expect(names.size).toBeGreaterThan(5);
		expect(names.has("Unit tests")).toBe(true);
		expect(names.has("Install test (ubuntu-latest)")).toBe(true);
	});

	it("classifies every job name mechanically discovered from ci.yml/lint.yml/osv-scan.yml/greetings.yml, with none left unclassified", () => {
		const names = jobNamesFromPrTriggeredWorkflows();
		const mismatches: string[] = [];
		for (const name of names) {
			const expectedAdvisory = EXPECTED_ADVISORY.has(name);
			if (isAdvisoryCheck(name) !== expectedAdvisory) {
				mismatches.push(
					`${name}: isAdvisoryCheck=${isAdvisoryCheck(name)}, expected=${expectedAdvisory}`,
				);
			}
		}
		expect(mismatches).toEqual([]);
	});

	// The reviewer's explicit gating list, plus the externally-sourced
	// Analyze(<lang>) jobs -- a mutation guard against a future accidental
	// addition of any of these to the advisory allowlist. `Install test (*)`
	// is pinned here exactly like `Production install build` already was in
	// the #2609 (round 1) describe block above.
	it("the reviewer's named gating list is NOT advisory", () => {
		for (const name of [
			...EXTERNAL_GATING_NAMES,
			"PR metadata",
			"actionlint & markdownlint",
			"Changelog fragment (fast-fail)",
			"Install test (ubuntu-latest)",
			"Install test (windows-latest)",
			"Install test (macos-latest)",
			"Production install build (--omit=dev, from source)",
			// #4518: the promoted Windows unit leg. It carries no `(advisory)`
			// suffix and is not on the allowlist, so ci-verdict gates its rows.
			"Unit tests Windows",
			"oxfmt format check",
			"knip",
		]) {
			expect(isAdvisoryCheck(name)).toBe(false);
		}
	});

	it("the reviewer's named advisory list IS advisory, including the newly-added greeting", () => {
		for (const name of [
			...EXTERNAL_ADVISORY_NAMES,
			"greeting",
			"PR body (advisory)",
			"OSV scan (advisory)",
			"oxlint (advisory)",
			"Lint (advisory)",
		]) {
			expect(isAdvisoryCheck(name)).toBe(true);
		}
	});

	// #2700 review round 3: the repo's settled convention for a NEW advisory
	// job is the `(advisory)` name suffix with no continue-on-error (what
	// `Vale prose lint (advisory)` above and
	// osv-scan.yml already do) -- not a hand-maintained ADVISORY_CHECKS
	// entry like `greeting`'s (that shape exists only because `greeting`'s
	// real GitHub Actions job name, from greetings.yml's job KEY, carries no
	// suffix at all and cannot be renamed without losing the upstream
	// action's own posting identity). Proves the classification comes from
	// the suffix, not a copy this file forgot to keep updated.
	it("oxlint (advisory) is classified by the name suffix, not a hand-maintained ADVISORY_CHECKS entry", () => {
		expect(ADVISORY_CHECKS.has("oxlint (advisory)")).toBe(false);
		expect(isAdvisoryCheck("oxlint (advisory)")).toBe(true);
	});

	it("classifies the folded lint job by the suffix, with no allowlist entry (#5002)", () => {
		expect(ADVISORY_CHECKS.has("Lint (advisory)")).toBe(false);
		expect(isAdvisoryCheck("Lint (advisory)")).toBe(true);
		expect(ADVISORY_CHECKS.has("Changed tests shuffled (advisory)")).toBe(true);
	});
});

describe("isAdvisoryCheck — workflow advisory names stay in policy", () => {
	it("classifies every advisory-named job across all workflows", () => {
		const mismatches: string[] = [];
		const discovered: string[] = [];
		for (const entry of readdirSync(
			resolve(import.meta.dirname, "../../.github/workflows"),
		)) {
			if (!/\.ya?ml$/i.test(entry)) continue;
			const document = yaml.load(
				readFileSync(
					resolve(import.meta.dirname, "../../.github/workflows", entry),
					"utf8",
				),
			) as { jobs?: Record<string, { name?: unknown }> };
			for (const [key, job] of Object.entries(document.jobs ?? {})) {
				const name = typeof job?.name === "string" ? job.name : key;
				if (!name.toLowerCase().includes("advisory")) continue;
				discovered.push(`${entry}:${key}=${name}`);
				if (!isAdvisoryCheck(name)) mismatches.push(`${entry}:${key}=${name}`);
			}
		}
		expect(discovered).not.toEqual([]);
		expect(mismatches).toEqual([]);
	});
});

describe("run — prints the gating source and uses a live branch-protection read (#2609)", () => {
	it("#3847/#2664: an empty branch protection and check-runs response stays pending", async () => {
		// #3847 and #2664 are the recurrence: a MERGEABLE PR with no live
		// required-check names and no check runs must remain exit 3, not look
		// merge-ready. This exercises the real run() CLI entry and pins the
		// branch-protection fallback already present on master.
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			if ((args[1] ?? "").endsWith("/protection"))
				return JSON.stringify({ required_status_checks: { contexts: [] } });
			if ((args[1] ?? "").includes("/check-runs"))
				return JSON.stringify({ check_runs: [] });
			throw new Error(`unmocked gh call: ${args.join(" ")}`);
		};
		const { code: exitCode, kind } = await run({
			argv: ["3847"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(kind).toBe("pending");
	});

	it("documents the branch-protection source and threads it into the verdict", async () => {
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			if (args[1] === "repos/acme/repo/branches/master/protection") {
				return JSON.stringify({
					required_status_checks: {
						contexts: ["Unit tests", "Lint & type-check"],
					},
				});
			}
			return JSON.stringify(BOTH_SUCCESS);
		};
		const stdoutLines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["2539"],
			ghExec,
			stdout: (line: string) => stdoutLines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(
			stdoutLines.some((l) => l.startsWith("Gating source: branch protection")),
		).toBe(true);
	});

	it("falls back to the advisory-allowlist wording when branch protection is unreadable", async () => {
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			if (args[1] === "repos/acme/repo/branches/master/protection") {
				throw new Error("HTTP 403");
			}
			return JSON.stringify(BOTH_SUCCESS);
		};
		const stdoutLines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["2539"],
			ghExec,
			stdout: (line: string) => stdoutLines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(
			stdoutLines.some((l) =>
				l.startsWith("Gating source: advisory allowlist only"),
			),
		).toBe(true);
	});
});

describe("formatVerdictTable", () => {
	it("renders a fixed CHECK/STATUS/CONCLUSION/URL table", () => {
		const verdict = computeVerdict(BOTH_SUCCESS);
		const table = formatVerdictTable(verdict.rows);
		const lines = table.split("\n");
		expect(lines[0]).toMatch(/^CHECK\s+STATUS\s+CONCLUSION\s+URL\s*$/);
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain("Unit tests");
		expect(lines[2]).toContain("Lint & type-check");
	});

	it("shows an absent required check as 'absent' with no conclusion or URL", () => {
		const verdict = computeVerdict({ check_runs: [] });
		const table = formatVerdictTable(verdict.rows);
		const lines = table.split("\n").slice(1);
		// The two required rows are the whole table: no deferred advisory row
		// follows (the heavy gate and its deferred rows are retired, #3801).
		expect(lines).toHaveLength(2);
		for (const line of lines) expect(line).toContain("absent");
	});
});

describe("isPrNumber", () => {
	it.each(["2539", "1", "000123"])("treats %s as a PR number", (value) => {
		expect(isPrNumber(value)).toBe(true);
	});

	it.each(["abc1234", "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2", ""])(
		"treats %s as sha-shaped, not a PR number",
		(value) => {
			expect(isPrNumber(value)).toBe(false);
		},
	);
});

describe("resolveWaitCapSeconds — the hard cap", () => {
	it("clamps a requested wait above the hard cap down to the hard cap", () => {
		expect(resolveWaitCapSeconds(HARD_CAP_SECONDS * 10)).toBe(HARD_CAP_SECONDS);
	});

	it("passes a requested wait under the cap through unchanged", () => {
		expect(resolveWaitCapSeconds(60)).toBe(60);
	});

	it("treats a missing/non-positive wait as no waiting at all", () => {
		expect(resolveWaitCapSeconds(null as unknown as number)).toBe(0);
		expect(resolveWaitCapSeconds(0)).toBe(0);
		expect(resolveWaitCapSeconds(-5)).toBe(0);
		expect(resolveWaitCapSeconds(Number.NaN)).toBe(0);
	});
});

describe("pollVerdict", () => {
	it("does exactly ONE fetch by default (no --wait): the issue's baseline promise", async () => {
		let calls = 0;
		const fetchPayload = async () => {
			calls += 1;
			return {
				check_runs: [
					checkRun({
						name: "Unit tests",
						status: "in_progress",
						conclusion: null,
						id: 1,
					}),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			};
		};
		const { verdict, polls } = await pollVerdict({
			fetchPayload,
			waitSeconds: null,
		});
		expect(calls).toBe(1);
		expect(polls).toBe(1);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
	});

	it("stops polling immediately once the verdict is no longer pending", async () => {
		// Fake clock (not real Date.now): a mutant that drops the
		// exitCode!==EXIT_PENDING stop condition would otherwise busy-loop for
		// the full real 300s wait budget before this test could catch it.
		let clock = 0;
		let calls = 0;
		let sleeps = 0;
		const fetchPayload = async () => {
			calls += 1;
			return BOTH_SUCCESS;
		};
		const { polls } = await pollVerdict({
			fetchPayload,
			waitSeconds: 300,
			now: () => clock,
			sleepImpl: async (ms: number) => {
				sleeps += 1;
				clock += ms;
			},
		});
		expect(calls).toBe(1);
		expect(polls).toBe(1);
		expect(sleeps).toBe(0);
	});

	it("polls at the fixed >=30s interval, bounded by the hard cap, while pending", async () => {
		let clock = 0;
		const now = () => clock;
		let sleeps = 0;
		const sleepIntervals: number[] = [];
		const fetchPayload = async () => ({
			check_runs: [
				checkRun({
					name: "Unit tests",
					status: "in_progress",
					conclusion: null,
					id: 1,
				}),
				checkRun({
					name: "Lint & type-check",
					status: "in_progress",
					conclusion: null,
					id: 2,
				}),
			],
		});
		const sleepImpl = async (ms: number) => {
			sleeps += 1;
			sleepIntervals.push(ms);
			clock += ms;
		};
		const requestedWaitSeconds = HARD_CAP_SECONDS * 100; // wildly over the cap
		const { verdict, polls } = await pollVerdict({
			fetchPayload,
			waitSeconds: requestedWaitSeconds,
			sleepImpl,
			now,
		});
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		// Bounded by HARD_CAP_SECONDS, not the wildly larger requested wait.
		const expectedSleeps = Math.floor(HARD_CAP_SECONDS / POLL_INTERVAL_SECONDS);
		expect(sleeps).toBe(expectedSleeps);
		expect(polls).toBe(expectedSleeps + 1);
		expect(
			sleepIntervals.every((ms) => ms === POLL_INTERVAL_SECONDS * 1000),
		).toBe(true);
	});

	// #2539 round 2, F1: `mergeable` must actually reach `computeVerdict`
	// through the poll loop, not just be accepted as a dead parameter.
	it("threads `mergeable` through to computeVerdict on every read", async () => {
		const fetchPayload = async () => ({
			check_runs: [checkRun({ name: "Unit tests", id: 1 })],
		});
		const conflicting = await pollVerdict({
			fetchPayload,
			waitSeconds: null,
			mergeable: "CONFLICTING",
		});
		expect(conflicting.verdict.exitCode).toBe(EXIT_DIRTY);
		const mergeableOne = await pollVerdict({
			fetchPayload,
			waitSeconds: null,
			mergeable: "MERGEABLE",
		});
		expect(mergeableOne.verdict.exitCode).toBe(EXIT_PENDING);
	});

	// #2539 round 2, F4: `fetchPayload` must receive the remaining wait budget
	// so a caller can derive a `gh` call's own timeout from it. `undefined` on
	// a one-shot read (no `--wait` at all); a decreasing number while polling.
	it("passes the remaining wait budget to fetchPayload, undefined with no --wait", async () => {
		const remainingArgs: (number | undefined)[] = [];
		await pollVerdict({
			fetchPayload: async (remainingMs) => {
				remainingArgs.push(remainingMs);
				return BOTH_SUCCESS;
			},
			waitSeconds: null,
		});
		expect(remainingArgs).toEqual([undefined]);

		let clock = 0;
		const waitArgs: (number | undefined)[] = [];
		await pollVerdict({
			fetchPayload: async (remainingMs) => {
				waitArgs.push(remainingMs);
				return clock === 0
					? {
							check_runs: [
								checkRun({
									name: "Unit tests",
									status: "in_progress",
									conclusion: null,
									id: 1,
								}),
								checkRun({ name: "Lint & type-check", id: 2 }),
							],
						}
					: BOTH_SUCCESS;
			},
			waitSeconds: 60,
			now: () => clock,
			sleepImpl: async (ms: number) => {
				clock += ms;
			},
		});
		expect(waitArgs).toEqual([60_000, 30_000]);
	});
});

describe("resolveGhTimeoutMs — the derived per-call gh timeout (#2539 round 2, F4)", () => {
	it("falls back to the flat default with no wait budget (undefined/null, not a number)", () => {
		expect(resolveGhTimeoutMs(undefined)).toBe(DEFAULT_GH_TIMEOUT_MS);
		expect(resolveGhTimeoutMs(null as unknown as number)).toBe(
			DEFAULT_GH_TIMEOUT_MS,
		);
	});

	it("uses the remaining budget when it is between the floor and the default", () => {
		expect(resolveGhTimeoutMs(5_000)).toBe(5_000);
		expect(resolveGhTimeoutMs(30_000)).toBe(30_000);
	});

	it("clamps to the default when the remaining budget is larger", () => {
		expect(resolveGhTimeoutMs(HARD_CAP_SECONDS * 1000)).toBe(
			DEFAULT_GH_TIMEOUT_MS,
		);
	});
});

// #2539 round 3, F2: `resolveGhTimeoutMs` clamped straight to the literal
// remaining budget with no floor. A probe on `--wait 31` derived a 50ms
// timeout for the last poll and killed a healthy ~950ms `gh` call (exit 70
// over a genuinely green head). Separately, a budget already at its deadline
// (remainingMs === 0) fell through the `remainingMs > 0` guard to the FULL
// 60s default -- the opposite failure, on the very call meant to end the
// wait. `MIN_GH_TIMEOUT_MS` floors both.
describe("resolveGhTimeoutMs — floored at MIN_GH_TIMEOUT_MS (#2539 round 3, F2)", () => {
	it("floors a tiny positive remainder up to MIN_GH_TIMEOUT_MS instead of killing a healthy call", () => {
		// `--wait 31` on the last poll: 31s cap, 30.95s already spent sleeping
		// at the fixed 30s interval, ~50ms left -- the exact live-probe shape.
		expect(resolveGhTimeoutMs(50)).toBe(MIN_GH_TIMEOUT_MS);
		expect(resolveGhTimeoutMs(1)).toBe(MIN_GH_TIMEOUT_MS);
	});

	it("floors an exhausted budget (remainingMs === 0) instead of granting the full 60s default", () => {
		// The deadline is already reached -- this is the LAST call before
		// giving up, and it must not itself get a fresh 60s timeout that could
		// blow the `--wait` budget it was derived from.
		expect(resolveGhTimeoutMs(0)).toBe(MIN_GH_TIMEOUT_MS);
	});

	it("MIN_GH_TIMEOUT_MS is well under DEFAULT_GH_TIMEOUT_MS and the hard cap", () => {
		expect(MIN_GH_TIMEOUT_MS).toBeGreaterThan(0);
		expect(MIN_GH_TIMEOUT_MS).toBeLessThan(DEFAULT_GH_TIMEOUT_MS);
	});
});

describe("fetchCheckRunsPayload — timeout wiring (#2539 round 2, F4)", () => {
	it("passes the timeoutMs through to ghExec's own options", () => {
		const calls: Array<{ args: string[]; options: unknown }> = [];
		const ghExec = (args: string[], options: unknown) => {
			calls.push({ args, options });
			return JSON.stringify({ check_runs: [] });
		};
		fetchCheckRunsPayload("acme/repo", "deadbeef", ghExec, 12_345);
		expect(calls).toHaveLength(1);
		expect(calls[0].options).toEqual({ timeoutMs: 12_345 });
		expect(calls[0].args).toEqual([
			"api",
			"repos/acme/repo/commits/deadbeef/check-runs?per_page=100&page=1",
		]);
	});

	it("defaults to DEFAULT_GH_TIMEOUT_MS when no timeout is given", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return JSON.stringify({ check_runs: [] });
		};
		fetchCheckRunsPayload("acme/repo", "deadbeef", ghExec);
		expect(calls[0]).toEqual({ timeoutMs: DEFAULT_GH_TIMEOUT_MS });
	});
});

describe("resolveRepository", () => {
	it("resolves and trims the gh CLI's own nameWithOwner jq output", () => {
		const ghExec = (args: string[]) => {
			expect(args).toEqual([
				"repo",
				"view",
				"--json",
				"nameWithOwner",
				"--jq",
				".nameWithOwner",
			]);
			return "acme/repo\n";
		};
		expect(resolveRepository(ghExec)).toBe("acme/repo");
	});

	// #2539 round 3, F2: this call used to fire with NO options at all, so it
	// fell back to the `gh()` wrapper's own default (a flat 60s) with no
	// relationship whatsoever to `--wait` -- the same gap F4 closed for the
	// check-runs read, just missed here.
	it("passes the timeoutMs through to ghExec's own options", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return "acme/repo";
		};
		resolveRepository(ghExec, 12_345);
		expect(calls[0]).toEqual({ timeoutMs: 12_345 });
	});

	it("defaults to DEFAULT_GH_TIMEOUT_MS when no timeout is given", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return "acme/repo";
		};
		resolveRepository(ghExec);
		expect(calls[0]).toEqual({ timeoutMs: DEFAULT_GH_TIMEOUT_MS });
	});
});

describe("resolveHeadSha — mergeable resolution (#2539 round 2, F1)", () => {
	it("resolves sha AND mergeable via ONE gh pr view call for a PR number", () => {
		const calls: string[][] = [];
		const ghExec = (args: string[]) => {
			calls.push(args);
			return JSON.stringify({
				headRefOid: "c0ffee123456",
				mergeable: "CONFLICTING",
			});
		};
		const result = resolveHeadSha("2539", ghExec);
		expect(result).toEqual({
			sha: "c0ffee123456",
			mergeable: "CONFLICTING",
			botAuthored: false,
		});
		expect(calls).toEqual([
			["pr", "view", "2539", "--json", "headRefOid,mergeable,author"],
		]);
	});

	it("returns mergeable: null for a bare SHA target, with no gh call at all", () => {
		const ghExec = () => {
			throw new Error("must not call gh for a bare SHA target");
		};
		expect(resolveHeadSha("abc1234", ghExec)).toEqual({
			sha: "abc1234",
			mergeable: null,
			botAuthored: false,
		});
	});

	// #2539 round 3, F2: same gap as resolveRepository above.
	it("passes the timeoutMs through to ghExec's own options for a PR-number target", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return JSON.stringify({
				headRefOid: "c0ffee",
				mergeable: "MERGEABLE",
				...greenGateView(),
			});
		};
		resolveHeadSha("2539", ghExec, 12_345);
		expect(calls[0]).toEqual({ timeoutMs: 12_345 });
	});

	it("defaults to DEFAULT_GH_TIMEOUT_MS when no timeout is given", () => {
		const calls: unknown[] = [];
		const ghExec = (_args: string[], options: unknown) => {
			calls.push(options);
			return JSON.stringify({
				headRefOid: "c0ffee",
				mergeable: "MERGEABLE",
				...greenGateView(),
			});
		};
		resolveHeadSha("2539", ghExec);
		expect(calls[0]).toEqual({ timeoutMs: DEFAULT_GH_TIMEOUT_MS });
	});
});

describe("resolveHeadSha — bot authorship (#5062)", () => {
	// Recurrence: a bot-opened PR's checks are all dispatch runs, which #4090
	// reads as advisory; the verdict needs to know who opened the PR.
	it.each([
		["gh is_bot flag", { login: "someone", is_bot: true }, true],
		["an app login", { login: "app/github-actions", is_bot: false }, true],
		["a [bot] login", { login: "dependabot[bot]" }, true],
		["a human", { login: "apmantza", is_bot: false }, false],
		["a missing author", undefined, false],
	])("reads %s", (_name, author, expected) => {
		const ghExec = () =>
			JSON.stringify({ headRefOid: "c0ffee", mergeable: "MERGEABLE", author });
		expect(resolveHeadSha("5066", ghExec).botAuthored).toBe(expected);
	});
});

describe("resolveClassification — label freshness (#2856)", () => {
	it("ignores a verdict label whose classifier marker belongs to an older head", () => {
		const ghExec = () =>
			JSON.stringify({
				headRefOid: "abcdef1234567",
				labels: [{ name: "ci:real" }],
				comments: [
					{
						body: "ci-classifier: real — first failure: old <!-- ci-classifier:sha=0123456789abc rerun=false -->",
					},
				],
			});
		expect(resolveClassification("2856", ghExec)).toBeNull();
	});

	it("accepts a verdict label only when its classifier marker matches the head", () => {
		const ghExec = () =>
			JSON.stringify({
				headRefOid: "abcdef1234567",
				labels: [{ name: "ci:infra" }],
				comments: [
					{
						body: "ci-classifier: infra-kill (detail) <!-- ci-classifier:sha=abcdef1234567 rerun=false -->",
					},
				],
			});
		expect(resolveClassification("2856", ghExec)).toBe("infra-kill");
	});
});

// #2539 round 3, F2: `run()` must derive resolveRepository/resolveHeadSha's
// timeout from the FULL clamped `--wait` budget (nothing spent yet when
// they fire), not the flat default -- otherwise a small `--wait` still lets
// an unbounded 60s hang on either of these two calls blow the whole budget
// before polling even starts.
describe("run — resolveRepository/resolveHeadSha get a --wait-derived timeout (#2539 round 3, F2)", () => {
	it("derives the initial timeout from the full --wait cap, floored at MIN_GH_TIMEOUT_MS", async () => {
		const seenTimeouts: unknown[] = [];
		const ghExec = (args: string[], options?: { timeoutMs?: number }) => {
			seenTimeouts.push(options?.timeoutMs);
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			return JSON.stringify(BOTH_SUCCESS);
		};
		await run({
			argv: ["2539", "--wait", "1"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
		});
		// --wait 1 (1s = 1000ms) is under MIN_GH_TIMEOUT_MS, so both the
		// repository and PR-view calls must floor to MIN_GH_TIMEOUT_MS, not
		// clamp down to 1000ms and not fall back to the 60s default.
		expect(seenTimeouts[0]).toBe(MIN_GH_TIMEOUT_MS);
		expect(seenTimeouts[1]).toBe(MIN_GH_TIMEOUT_MS);
	});

	it("falls back to the flat default with no --wait", async () => {
		const seenTimeouts: unknown[] = [];
		const ghExec = (args: string[], options?: { timeoutMs?: number }) => {
			seenTimeouts.push(options?.timeoutMs);
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			return JSON.stringify(BOTH_SUCCESS);
		};
		await run({
			argv: ["2539"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
		});
		expect(seenTimeouts[0]).toBe(DEFAULT_GH_TIMEOUT_MS);
		expect(seenTimeouts[1]).toBe(DEFAULT_GH_TIMEOUT_MS);
	});
});

describe("run — exit codes distinct from verdict codes (#2539 round 2, F3)", () => {
	it("exits 64 (usage) with no target, before any gh call", async () => {
		const ghExec = () => {
			throw new Error("must not call gh on a usage error");
		};
		const stderrLines: string[] = [];
		const { code: exitCode, kind } = await run({
			argv: [],
			ghExec,
			stdout: () => {},
			stderr: (line: string) => stderrLines.push(line),
		});
		expect(exitCode).toBe(EXIT_USAGE);
		expect(exitCode).not.toBe(EXIT_DIRTY); // 64, never collides with 2
		expect(kind).toBe("usage");
		expect(stderrLines.join("\n")).toMatch(/usage:/);
	});

	it("exits 70 (transport), not 1, when gh itself fails", async () => {
		const ghExec = () => {
			throw new Error("gh: command not found");
		};
		const stderrLines: string[] = [];
		const { code: exitCode, kind } = await run({
			argv: ["2539"],
			ghExec,
			stdout: () => {},
			stderr: (line: string) => stderrLines.push(line),
		});
		expect(exitCode).toBe(EXIT_TRANSPORT);
		expect(exitCode).not.toBe(EXIT_FAILURE); // 70, never collides with 1
		expect(kind).toBe("transport");
		expect(stderrLines.join("\n")).toMatch(/command not found/);
	});

	it("returns the real verdict exit code end to end for a healthy PR", async () => {
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			return JSON.stringify(BOTH_SUCCESS);
		};
		const stdoutLines: string[] = [];
		const { code: exitCode, kind } = await run({
			argv: ["2539"],
			ghExec,
			stdout: (line: string) => stdoutLines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(kind).toBe("green");
		expect(stdoutLines.join("\n")).toContain("acme/repo@c0ffee");
	});
});

describe("parseArgs", () => {
	it("parses the positional target and an optional --wait value", () => {
		expect(parseArgs(["2539"])).toMatchObject({
			target: "2539",
			waitSeconds: null,
		});
		expect(parseArgs(["2539", "--wait", "60"])).toMatchObject({
			target: "2539",
			waitSeconds: 60,
		});
		expect(parseArgs(["abc1234", "--wait", "90"])).toMatchObject({
			target: "abc1234",
			waitSeconds: 90,
		});
	});

	it("returns a null target when no positional argument is given", () => {
		expect(parseArgs([])).toMatchObject({ target: null, waitSeconds: null });
	});
});

// #2935: a GitHub API outage used to kill every armed `--wait` at once with
// exit 70. A transient `gh` failure (network, 5xx, a gh call that hit its own
// timeout) now backs off and keeps waiting inside the remaining budget; an
// auth/repo error still exits 70 on the spot.
describe("run --wait — transient gh errors back off instead of exiting 70 (#2935)", () => {
	function ghError(stderr: string, extra: Record<string, unknown> = {}) {
		return Object.assign(new Error(`Command failed: gh api\n${stderr}`), {
			status: 1,
			stderr,
			...extra,
		});
	}

	// A fake `gh` whose check-runs read throws `failures` in order, then
	// answers green. Every other call answers normally.
	function flakyGh(failures: Error[]) {
		let checkRunsCalls = 0;
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
					labels: [],
					comments: [],
				});
			if (String(args[1]).endsWith("/protection")) throw ghError("HTTP 404");
			// #3754: the green head's one merge-queue read (a repository with no queue).
			if (args[1] === "graphql")
				return JSON.stringify({
					data: {
						repository: {
							mergeQueue: null,
							pullRequest: { isInMergeQueue: false, mergeQueueEntry: null },
						},
					},
				});
			checkRunsCalls += 1;
			const failure = failures[checkRunsCalls - 1];
			if (failure) throw failure;
			return JSON.stringify(BOTH_SUCCESS);
		};
		return { ghExec, checkRunsCalls: () => checkRunsCalls };
	}

	function fakeClock() {
		let clock = 0;
		const sleeps: number[] = [];
		return {
			now: () => clock,
			sleepImpl: async (ms: number) => {
				sleeps.push(ms);
				clock += ms;
			},
			sleeps,
		};
	}

	const CONNECT =
		"error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com";

	it("fails N times, then succeeds: exit 0, one line per retry, 30 s doubling", async () => {
		const { ghExec, checkRunsCalls } = flakyGh([
			ghError(CONNECT),
			ghError("HTTP 502: Bad Gateway (https://api.github.com/repos/acme/repo)"),
			ghError(CONNECT),
		]);
		const clock = fakeClock();
		const stderrLines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "600"],
			ghExec,
			stdout: () => {},
			stderr: (line: string) => stderrLines.push(line),
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(checkRunsCalls()).toBe(4);
		expect(clock.sleeps).toEqual([30_000, 60_000, 120_000]);
		const retryLines = stderrLines.filter((line) => /transient/.test(line));
		expect(retryLines).toHaveLength(3);
		expect(retryLines[0]).toMatch(/retrying in 30s/);
	});

	it("resets the backoff after a successful read", async () => {
		const PENDING = JSON.stringify({
			check_runs: [
				checkRun({
					name: "Unit tests",
					status: "in_progress",
					conclusion: null,
					id: 1,
				}),
				checkRun({ name: "Lint & type-check", id: 2 }),
			],
		});
		const answers: Array<Error | string> = [
			ghError(CONNECT),
			ghError(CONNECT),
			PENDING,
			ghError(CONNECT),
			JSON.stringify(BOTH_SUCCESS),
		];
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") return "acme/repo";
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			if (String(args[1]).endsWith("/protection")) throw ghError("HTTP 404");
			const answer = answers.shift();
			if (answer instanceof Error) throw answer;
			return answer as string;
		};
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "600"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		// 30, 60 (backoff), 30 (poll interval), then 30 again, not 120.
		expect(clock.sleeps).toEqual([
			30_000,
			60_000,
			POLL_INTERVAL_SECONDS * 1000,
			30_000,
		]);
	});

	it("caps the backoff at 5 minutes", async () => {
		const { ghExec } = flakyGh(
			Array.from({ length: 5 }, () => ghError(CONNECT)),
		);
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", String(HARD_CAP_SECONDS)],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(clock.sleeps).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
	});

	it("exits 70 only once the budget is exhausted while still unreachable, never sleeping past it", async () => {
		const { ghExec, checkRunsCalls } = flakyGh(
			Array.from({ length: 100 }, () => ghError(CONNECT)),
		);
		const clock = fakeClock();
		const stderrLines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "100"],
			ghExec,
			stdout: () => {},
			stderr: (line: string) => stderrLines.push(line),
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_TRANSPORT);
		// 30 + 60, then only the 10 s left, then one last read at the deadline.
		expect(clock.sleeps).toEqual([30_000, 60_000, 10_000]);
		expect(checkRunsCalls()).toBe(4);
		expect(stderrLines.at(-1)).toMatch(/error connecting to api\.github\.com/);
	});

	it("keeps the immediate exit 70 for an auth or repo error inside --wait", async () => {
		for (const stderr of [
			"HTTP 401: Bad credentials (https://api.github.com/repos/acme/repo)",
			"HTTP 404: Not Found (https://api.github.com/repos/acme/repo/commits/c0ffee/check-runs)",
			"To get started with GitHub CLI, please run:  gh auth login",
		]) {
			const { ghExec, checkRunsCalls } = flakyGh([ghError(stderr)]);
			const clock = fakeClock();
			const { code: exitCode } = await run({
				argv: ["2935", "--wait", "600"],
				ghExec,
				stdout: () => {},
				stderr: () => {},
				now: clock.now,
				sleepImpl: clock.sleepImpl,
			});
			expect(exitCode, stderr).toBe(EXIT_TRANSPORT);
			expect(checkRunsCalls(), stderr).toBe(1);
			expect(clock.sleeps, stderr).toEqual([]);
		}
	});

	it("a one-shot read (no --wait) still exits 70 on a transient error", async () => {
		const { ghExec, checkRunsCalls } = flakyGh([ghError(CONNECT)]);
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_TRANSPORT);
		expect(checkRunsCalls()).toBe(1);
		expect(clock.sleeps).toEqual([]);
	});

	// #2935 remainder: the two startup lookups (`gh repo view`, `gh pr view`)
	// ran before the retry loop, so a wait armed while GitHub was already
	// down still exited 70 at once.
	function startupFlakyGh(repoFailures: Error[], prFailures: Error[]) {
		const calls = { repo: 0, pr: 0 };
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") {
				calls.repo += 1;
				const failure = repoFailures[calls.repo - 1];
				if (failure) throw failure;
				return "acme/repo";
			}
			if (args[0] === "pr" && args.join(" ").includes("headRefOid,mergeable")) {
				calls.pr += 1;
				const failure = prFailures[calls.pr - 1];
				if (failure) throw failure;
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
				});
			}
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					labels: [],
					comments: [],
					...greenGateView(),
				});
			if (String(args[1]).endsWith("/protection")) throw ghError("HTTP 404");
			return JSON.stringify(BOTH_SUCCESS);
		};
		return { ghExec, calls };
	}

	it("retries the startup lookups on a transient error inside --wait", async () => {
		const { ghExec, calls } = startupFlakyGh(
			[ghError(CONNECT), ghError(CONNECT)],
			[ghError("HTTP 503: Service Unavailable")],
		);
		const clock = fakeClock();
		const stderrLines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "600"],
			ghExec,
			stdout: () => {},
			stderr: (line: string) => stderrLines.push(line),
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(calls).toEqual({ repo: 3, pr: 2 });
		// Each lookup backs off from 30 s on its own.
		expect(clock.sleeps).toEqual([30_000, 60_000, 30_000]);
		expect(stderrLines.filter((line) => /transient/.test(line))).toHaveLength(
			3,
		);
	});

	it("counts startup retries against the same --wait budget", async () => {
		// 100 s budget: 30 + 60 s spent getting the repo leaves 10 s, so the
		// head-SHA lookup gets one 10 s wait and one final try at the deadline.
		const { ghExec, calls } = startupFlakyGh(
			[ghError(CONNECT), ghError(CONNECT)],
			Array.from({ length: 10 }, () => ghError(CONNECT)),
		);
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "100"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_TRANSPORT);
		expect(clock.sleeps).toEqual([30_000, 60_000, 10_000]);
		expect(calls.pr).toBe(2);
	});

	it("startup retries and the poll share one --wait budget", async () => {
		// One 30 s startup retry, then checks that stay pending: every sleep
		// together must fit inside the 120 s asked for, not 30 s + 120 s.
		let repoCalls = 0;
		const ghExec = (args: string[]) => {
			if (args[0] === "repo") {
				repoCalls += 1;
				if (repoCalls === 1) throw ghError(CONNECT);
				return "acme/repo";
			}
			if (args[0] === "pr")
				return JSON.stringify({
					headRefOid: "c0ffee",
					mergeable: "MERGEABLE",
					...greenGateView(),
					labels: [],
					comments: [],
				});
			if (String(args[1]).endsWith("/protection")) throw ghError("HTTP 404");
			return JSON.stringify({
				check_runs: [
					checkRun({
						name: "Unit tests",
						status: "in_progress",
						conclusion: null,
						id: 1,
					}),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			});
		};
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935", "--wait", "120"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(clock.sleeps[0]).toBe(30_000);
		expect(clock.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(
			120_000,
		);
	});

	it("a one-shot read still exits 70 when a startup lookup fails transiently", async () => {
		const { ghExec, calls } = startupFlakyGh([ghError(CONNECT)], []);
		const clock = fakeClock();
		const { code: exitCode } = await run({
			argv: ["2935"],
			ghExec,
			stdout: () => {},
			stderr: () => {},
			now: clock.now,
			sleepImpl: clock.sleepImpl,
		});
		expect(exitCode).toBe(EXIT_TRANSPORT);
		expect(calls.repo).toBe(1);
		expect(clock.sleeps).toEqual([]);
	});
});

describe("isTransientGhError (#2935)", () => {
	const withStderr = (stderr: string, extra: Record<string, unknown> = {}) =>
		Object.assign(new Error("Command failed: gh"), { stderr, ...extra });

	it.each([
		["connect failure", withStderr("error connecting to api.github.com")],
		["HTTP 500", withStderr("HTTP 500: Internal Server Error")],
		["HTTP 502", withStderr("HTTP 502: Bad Gateway")],
		["HTTP 503", withStderr("HTTP 503: Service Unavailable")],
		["HTTP 504", withStderr("HTTP 504: Gateway Timeout")],
		[
			"connection reset",
			withStderr("read tcp 1.2.3.4:5: connection reset by peer"),
		],
		["i/o timeout", withStderr("dial tcp: i/o timeout")],
		["TLS handshake timeout", withStderr("net/http: TLS handshake timeout")],
		[
			"gh hit its own timeout",
			withStderr("", { code: "ETIMEDOUT", signal: "SIGTERM" }),
		],
		[
			"stderr as a Buffer",
			withStderr(Buffer.from("HTTP 503: x") as unknown as string),
		],
	])("%s is transient", (_label, error) => {
		expect(isTransientGhError(error)).toBe(true);
	});

	it.each([
		["HTTP 401", withStderr("HTTP 401: Bad credentials")],
		[
			"HTTP 403",
			withStderr("HTTP 403: Resource not accessible by integration"),
		],
		["HTTP 404", withStderr("HTTP 404: Not Found")],
		["gh auth login", withStderr("please run:  gh auth login")],
		[
			"gh not on PATH",
			Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }),
		],
		[
			"malformed JSON",
			new SyntaxError("Unexpected token < in JSON at position 0"),
		],
		["a non-Error value", "boom"],
		["undefined", undefined],
	])("%s is not transient", (_label, error) => {
		expect(isTransientGhError(error)).toBe(false);
	});
});

// #3694: fork approval and the absent-required message, driven through run()
// with the REAL GitHub shapes. Round 1 matched `status === "action_required"`
// and shipped green against a hand-shaped check-run row; the real API reports
// `status: "completed", conclusion: "action_required"` on a WORKFLOW RUN, and
// that head has no CI check-run rows at all. The fixture below is the live
// payload of apmantza/pi-lens PR #3443's head, fetched 2026-09-30.
const FORK_APPROVAL = JSON.parse(
	readFileSync(
		join(process.cwd(), "tests/fixtures/ci-verdict/pr-3443-fork-approval.json"),
		"utf8",
	),
);
const NO_CI_ROWS = FORK_APPROVAL.checkRuns;
// Live check suites of PR #3679's head (the retargeted stacked PR), fetched
// 2026-09-30: the push clock the absent-required message reads (round 3).
const PR_3679_SUITES = JSON.parse(
	readFileSync(
		join(process.cwd(), "tests/fixtures/ci-verdict/pr-3679-check-suites.json"),
		"utf8",
	),
);

interface Gh3694Options {
	sha?: string;
	mergeable?: string;
	checkRuns?: { total_count?: number; check_runs: unknown[] };
	workflowRuns?: unknown[];
	autoMergeRequest?: unknown;
	committedAt?: string | null;
	checkSuites?: unknown[] | null;
	runsThrow?: boolean;
	/** A raw `actions/runs` body, for the malformed-shape contract (#3861 F1). */
	runsApiBody?: string | null;
}

function gh3694({
	sha = FORK_APPROVAL.sha,
	mergeable = "MERGEABLE",
	checkRuns = NO_CI_ROWS,
	workflowRuns = FORK_APPROVAL.workflowRuns.workflow_runs,
	autoMergeRequest = null,
	committedAt = null,
	checkSuites = null,
	runsThrow = false,
	runsApiBody = null,
}: Gh3694Options = {}) {
	const calls: string[] = [];
	const ghExec = (args: string[]) => {
		calls.push(args.join(" "));
		if (args[0] === "repo") return "acme/repo";
		if (args[0] === "pr" && args.includes("autoMergeRequest"))
			return JSON.stringify({ autoMergeRequest });
		if (args[0] === "pr" && args.includes("headRefOid,labels,comments"))
			return JSON.stringify({ headRefOid: sha, labels: [], comments: [] });
		if (args[0] === "pr")
			return JSON.stringify({
				headRefOid: sha,
				mergeable,
				...greenGateView(),
			});
		const endpoint = args[1] ?? "";
		if (endpoint.includes("/check-runs")) return JSON.stringify(checkRuns);
		if (endpoint.includes("/actions/runs")) {
			if (runsThrow) throw new Error("HTTP 502");
			return runsApiBody ?? JSON.stringify({ workflow_runs: workflowRuns });
		}
		if (endpoint.includes(`/commits/${sha}/check-suites`)) {
			if (checkSuites === null) throw new Error("HTTP 502");
			return JSON.stringify({
				total_count: checkSuites.length,
				check_suites: checkSuites,
			});
		}
		if (endpoint.endsWith(`/commits/${sha}`)) {
			if (committedAt === null) throw new Error("HTTP 404");
			return JSON.stringify({ commit: { committer: { date: committedAt } } });
		}
		throw new Error(`unmocked gh call: ${args.join(" ")}`);
	};
	return { ghExec, calls };
}

const NOW = Date.parse("2026-09-30T12:00:00Z");
const minutesBefore = (minutes: number) =>
	new Date(NOW - minutes * 60_000).toISOString();
/** Check suites opened at these times (the push clock, #3694 round 3). */
const suitesAt = (...createdAt: string[]) =>
	createdAt.map((created_at, id) => ({ id, created_at }));

async function runVerdict(
	argv: string[],
	options: Gh3694Options = {},
	nowMs = NOW,
) {
	const { ghExec, calls } = gh3694(options);
	const lines: string[] = [];
	const { code: exitCode } = await run({
		argv,
		ghExec,
		now: () => nowMs,
		stdout: (line: string) => lines.push(line),
		stderr: () => {},
	});
	return { exitCode, out: lines.join("\n"), reason: lines.at(-1) ?? "", calls };
}

describe("run — fork approval from the real workflow-run shape (#3694)", () => {
	it("reports the six action_required runs of a real fork head, with the real owner/repo, and never approves", async () => {
		const { exitCode, reason, calls } = await runVerdict(["3443"]);
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain("awaiting fork approval");
		for (const id of [
			36566476498, 36566476511, 36566476557, 36566476485, 36566476600,
			36566477020,
		]) {
			expect(reason).toContain(
				`gh api -X POST repos/acme/repo/actions/runs/${id}/approve`,
			);
		}
		expect(reason).not.toContain("<repo>");
		// One command per run, separated (not fused into one unusable string).
		expect(reason.match(/gh api -X POST/g)).toHaveLength(6);
		expect(reason).toContain("/approve, gh api -X POST");
		// The one non-action_required run (`PR #3443`, success) is not an approval.
		expect(reason).not.toContain("36566498452");
		// Report only: no call ever POSTs.
		expect(calls.some((call) => call.includes("POST"))).toBe(false);
	});

	it("falls back to the plain absent text, not a transport error, when the runs read fails", async () => {
		const { exitCode, reason } = await runVerdict(["3443"], {
			runsThrow: true,
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain("CI likely hasn't registered yet");
	});

	it("ignores an action_required run that belongs to another head", async () => {
		const { reason } = await runVerdict(["3443"], {
			workflowRuns: [
				{
					id: 1,
					name: "CI",
					head_sha: "0".repeat(40),
					status: "completed",
					conclusion: "action_required",
				},
			],
		});
		expect(reason).not.toContain("awaiting fork approval");
	});

	it("keeps a head green when a success run coexists with stale action_required runs", async () => {
		const { exitCode, out } = await runVerdict(["3443"], {
			checkRuns: BOTH_SUCCESS,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(out).not.toContain("awaiting fork approval");
	});

	it("does not let an approval message hide a real failure", async () => {
		const { exitCode, reason } = await runVerdict(["3443"], {
			checkRuns: {
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			},
		});
		expect(exitCode).toBe(EXIT_FAILURE);
		expect(reason).toContain("non-success conclusion");
	});

	it("keeps the merge-conflict reason when the PR is CONFLICTING, even with action_required runs", async () => {
		const { exitCode, reason } = await runVerdict(["3443"], {
			mergeable: "CONFLICTING",
			autoMergeRequest: { enabledAt: minutesBefore(60) },
			checkSuites: suitesAt(minutesBefore(60)),
		});
		expect(exitCode).toBe(EXIT_DIRTY);
		expect(reason).toContain("merge-conflicted");
		expect(reason).not.toContain("awaiting fork approval");
		expect(reason).not.toContain("re-arm");
	});
});

describe("run — absent-required re-arm message (#3694)", () => {
	const noRuns = { workflowRuns: [], checkRuns: { check_runs: [] } };

	it("reports the real elapsed minutes and armed auto-merge, not a constant", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: { enabledAt: minutesBefore(45) },
			checkSuites: suitesAt(minutesBefore(45)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(formatAbsentRequiredReason(FORK_APPROVAL.sha, 45));
		expect(reason).toContain("absent for 45 min");
	});

	it("switches to the re-arm text exactly at the threshold", async () => {
		const at = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: {},
			checkSuites: suitesAt(minutesBefore(ABSENT_REQUIRED_REARM_MINUTES)),
		});
		expect(at.reason).toContain("push or merge master to re-arm");
		const below = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: {},
			checkSuites: suitesAt(minutesBefore(ABSENT_REQUIRED_REARM_MINUTES - 1)),
		});
		expect(below.reason).toContain("CI likely hasn't registered yet");
		expect(below.reason).not.toContain("(auto-merge on)");
	});

	it("keeps the original text when auto-merge is not armed, however old the head", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: null,
			checkSuites: suitesAt(minutesBefore(600)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain(
			"the PR is not merge-conflicted (mergeable=MERGEABLE)",
		);
		expect(reason).not.toContain("(auto-merge on)");
	});

	// Round 3, finding A: the clock is the PUSH (the head's first check suite),
	// never the commit date. Recurrence: round 2 read the commit date, so an
	// old commit pushed just now (a rebase that kept dates, a retarget, a
	// cherry-pick onto a new branch) printed "push or merge master to re-arm"
	// on the very first read.
	it("stays quiet for an old commit pushed just now (fresh check suites)", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: {},
			committedAt: minutesBefore(3 * 24 * 60),
			checkSuites: suitesAt(minutesBefore(2)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain("CI likely hasn't registered yet");
		expect(reason).not.toContain("(auto-merge on)");
	});

	it("measures absence from the head's first check suite, not its commit date", async () => {
		const { reason } = await runVerdict(["3679"], {
			...noRuns,
			autoMergeRequest: {},
			committedAt: minutesBefore(2),
			checkSuites: suitesAt(minutesBefore(45)),
		});
		expect(reason).toBe(formatAbsentRequiredReason(FORK_APPROVAL.sha, 45));
	});

	// The real PR #3679 head: 14 suites, the first 22 s after the push and a
	// rerun's suite 20 min later. The EARLIEST is the push; the latest (or the
	// first in whatever order the API returns) would restart the clock.
	it("takes the earliest suite of the real #3679 payload, in either order", async () => {
		const { checkSuites } = PR_3679_SUITES;
		const firstMs = Date.parse("2026-09-30T10:17:14Z");
		const at = firstMs + 30 * 60_000;
		for (const suites of [
			checkSuites.check_suites,
			[...checkSuites.check_suites].reverse(),
		]) {
			const { reason } = await runVerdict(
				["3679"],
				{
					...noRuns,
					sha: PR_3679_SUITES.sha,
					autoMergeRequest: {},
					checkSuites: suites,
				},
				at,
			);
			expect(reason).toBe(formatAbsentRequiredReason(PR_3679_SUITES.sha, 30));
		}
	});

	it("keeps the quiet text, not the commit date, when the check suites cannot be read or are empty", async () => {
		for (const checkSuites of [null, []]) {
			const { reason } = await runVerdict(["3679"], {
				...noRuns,
				autoMergeRequest: {},
				committedAt: minutesBefore(600),
				checkSuites,
			});
			expect(reason).toContain("CI likely hasn't registered yet");
			expect(reason).not.toContain("(auto-merge on)");
		}
	});

	it("keeps the bare-SHA text for a SHA target", async () => {
		// A SHA target has no PR to ask: even a gh that would answer an
		// auto-merge query must not turn it into a re-arm message.
		const { exitCode, reason } = await runVerdict([FORK_APPROVAL.sha], {
			...noRuns,
			autoMergeRequest: {},
			checkSuites: suitesAt(minutesBefore(600)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain("no PR context (bare-SHA target)");
	});

	it("keeps the merge-conflict reason for an absent-required CONFLICTING PR", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...noRuns,
			mergeable: "CONFLICTING",
			autoMergeRequest: {},
			checkSuites: suitesAt(minutesBefore(600)),
		});
		expect(exitCode).toBe(EXIT_DIRTY);
		expect(reason).toContain("merge-conflicted (mergeable=CONFLICTING)");
		expect(reason).not.toContain("re-arm");
	});

	it("names fork approval, not re-arm, when both apply", async () => {
		const { reason } = await runVerdict(["3443"], {
			autoMergeRequest: {},
			checkSuites: suitesAt(minutesBefore(600)),
		});
		expect(reason).toContain("awaiting fork approval");
		expect(reason).not.toContain("re-arm");
	});

	it("reads neither the approval runs, the auto-merge state nor the check suites for a healthy head", async () => {
		const { exitCode, calls } = await runVerdict(["3679"], {
			checkRuns: BOTH_SUCCESS,
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(calls.some((call) => call.includes("/actions/runs"))).toBe(false);
		expect(calls.some((call) => call.includes("autoMergeRequest"))).toBe(false);
		expect(calls.some((call) => call.includes("/check-suites"))).toBe(false);
	});
});

// #3861: the absent-required re-arm advice is WRONG when a `ci.yml` run for
// the exact head is already registered -- the usual cause is runner
// starvation or the concurrency group holding a cancelled run's `if:
// always()` job, and an empty re-arm commit only adds a run to a saturated
// queue (observed on PR #3842, 2026-09-30). The run lookup is one read of
// the same `actions/runs?head_sha=` endpoint the fork-approval read already
// uses; only a POSITIVE no-run answer authorizes re-arm, and an unreadable
// lookup never does.
const headRun = (overrides: Record<string, unknown> = {}) => ({
	id: 4242,
	name: "CI",
	event: "pull_request",
	head_sha: FORK_APPROVAL.sha,
	status: "queued",
	conclusion: null,
	run_attempt: 1,
	created_at: minutesBefore(45),
	run_started_at: minutesBefore(45),
	...overrides,
});

const armedAbsent = {
	checkRuns: { check_runs: [] },
	autoMergeRequest: {},
	checkSuites: suitesAt(minutesBefore(45)),
};

describe("run — a registered ci.yml run suppresses the re-arm advice (#3861)", () => {
	// N1: pin the exact rendered lines, never the formatter under test, so a
	// formatter regression reds here.
	const REARM_LINE = `required checks absent for 45 min on ${FORK_APPROVAL.sha} (auto-merge on) — push or merge master to re-arm`;
	// Recurrence: a queued or in-progress run was described only by the
	// negative fact that re-arm was unnecessary, leaving the operator without
	// the action that matches the live state: wait for CI.
	const REGISTERED_TAIL =
		"wait for the registered run to finish; no re-arm is needed";
	const TERMINAL_TAIL =
		"the run is terminal and cannot produce the missing check-runs -- inspect it or re-run it manually (gh run rerun 4242); the verdict never re-arms automatically";
	const UNKNOWN_LINE = `required checks absent for 45 min on ${FORK_APPROVAL.sha} and the ci.yml run lookup was unreadable: no re-arm advice without a run answer`;
	// The same literal through the fallback branch (auto-merge off or under the
	// threshold) and the over-threshold branch: one rendered run line.
	const QUEUED_LINE = `ci.yml run 4242 is queued (45 min old) for ${FORK_APPROVAL.sha}: ${REGISTERED_TAIL}`;

	it.each([
		["queued", "queued", REGISTERED_TAIL],
		["in_progress", "in progress", REGISTERED_TAIL],
		["completed", "completed", TERMINAL_TAIL],
	] as const)(
		"a %s run for the head prints run id and age, never re-arm",
		async (status, label, tail) => {
			const run_ = headRun({ status, run_started_at: minutesBefore(45) });
			const { exitCode, reason } = await runVerdict(["3679"], {
				...armedAbsent,
				workflowRuns: [run_],
			});
			expect(exitCode).toBe(EXIT_PENDING);
			expect(reason).toBe(
				`ci.yml run 4242 is ${label} (45 min old) for ${FORK_APPROVAL.sha}: ${tail}`,
			);
			expect(reason).toContain(`run 4242 is ${label}`);
			expect(reason).not.toContain("push or merge master to re-arm");
		},
	);

	// F3: a terminal run cannot produce the missing check-runs, so it names the
	// manual rerun instead of the false-comfort "no re-arm is needed", and it
	// never fires an automatic re-arm (#3795 item 3 stays held).
	it("a terminal run names the manual rerun and never says no re-arm is needed", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ status: "completed", conclusion: "success" })],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toContain("gh run rerun 4242");
		expect(reason).toContain("never re-arms automatically");
		expect(reason).not.toContain("no re-arm is needed");
	});

	it("a cancelled attempt for the head still suppresses the re-arm advice", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ status: "completed", conclusion: "cancelled" })],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(
			`ci.yml run 4242 is cancelled (45 min old) for ${FORK_APPROVAL.sha}: ${TERMINAL_TAIL}`,
		);
		expect(reason).not.toContain("no re-arm is needed");
		expect(reason).not.toContain("push or merge master to re-arm");
	});

	// F1: a 200 body that violates the documented `workflow_runs` shape is a
	// contract violation, not the positive "none" that authorizes a re-arm.
	it.each([
		["an empty object", "{}"],
		["a JSON null", "null"],
		["a JSON array", "[]"],
		["a bare total_count without workflow_runs", '{"total_count":0}'],
		["a Not Found message", '{"message":"Not Found","documentation_url":"x"}'],
		["an object where the array belongs", '{"workflow_runs":{}}'],
		["a truncated body", '{"workflow_runs":['],
	])(
		"a %s actions/runs body is unreadable, never a positive none",
		async (_label, body) => {
			const { exitCode, reason } = await runVerdict(["3679"], {
				...armedAbsent,
				runsApiBody: body,
			});
			expect(exitCode).toBe(EXIT_PENDING);
			expect(reason).toBe(UNKNOWN_LINE);
			expect(reason).not.toContain("push or merge master to re-arm");
		},
	);

	it("a valid empty workflow_runs array stays the positive none that re-arms", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			runsApiBody: JSON.stringify({ total_count: 0, workflow_runs: [] }),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(REARM_LINE);
	});

	// F2: the fallback branch (auto-merge off, or under the threshold) used to
	// append the same retarget clause while a run for the head was registered.
	it("auto-merge off with a registered run prints the run line, not the retarget clause", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			workflowRuns: [headRun({ status: "queued" })],
			checkRuns: { check_runs: [] },
			autoMergeRequest: null,
			checkSuites: suitesAt(minutesBefore(45)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(QUEUED_LINE);
		expect(reason).not.toContain("push a commit or close/reopen to re-arm");
	});

	it("under the re-arm threshold with a registered run prints the run line, not the retarget clause", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ status: "queued" })],
			checkSuites: suitesAt(minutesBefore(2)),
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(QUEUED_LINE);
		expect(reason).not.toContain("push a commit or close/reopen to re-arm");
	});

	// F2: a context with no head-run answer (the REST transport, or a legacy
	// caller) is NOT evidence of a missing run: it must not re-arm.
	it.each([
		["null", null],
		["absent", undefined],
	] as const)(
		"a %s head-run answer never authorizes a re-arm",
		(_label, value) => {
			const verdict = computeVerdict(
				{ check_runs: [] },
				undefined,
				"MERGEABLE",
				null,
				null,
				{
					repository: "acme/repo",
					sha: FORK_APPROVAL.sha,
					actionRequiredRuns: [],
					autoMerge: true,
					absentMinutes: 45,
					headRun: value,
				},
			);
			expect(verdict.kind).toBe("pending");
			expect(verdict.reason).not.toContain("push or merge master to re-arm");
			expect(verdict.reason).not.toContain(
				"push a commit or close/reopen to re-arm",
			);
		},
	);

	it("no run for the head still advises the re-arm", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(REARM_LINE);
	});

	it("an unreadable run lookup never advises the re-arm", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			runsThrow: true,
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(UNKNOWN_LINE);
		expect(reason).not.toContain("push or merge master to re-arm");
	});

	it("a run for another head does not suppress the re-arm", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ head_sha: "0".repeat(40) })],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(REARM_LINE);
	});

	it("a merge_group run never counts as the head's ci.yml run", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ event: "merge_group", id: 7 })],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(REARM_LINE);
	});

	it("another workflow's run does not count as the head's ci.yml run", async () => {
		const { exitCode, reason } = await runVerdict(["3679"], {
			...armedAbsent,
			workflowRuns: [headRun({ name: "CodeQL", id: 9 })],
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(reason).toBe(REARM_LINE);
	});
});

// N2 (#3861): `readOpenPrs` names a malformed open-PR list instead of leaking a
// bare SyntaxError; `run()`'s message-only catch then prints the named form.
describe("readOpenPrs guards its JSON parse (#3861 N2)", () => {
	it("throws a named error on a malformed open-PR list", () => {
		expect(() => readOpenPrs(() => "not json")).toThrow(
			/could not parse the open PR list JSON/,
		);
	});

	it("returns the parsed list for a valid payload", () => {
		expect(
			readOpenPrs(() => JSON.stringify([{ number: 1, headRefOid: "abc" }])),
		).toEqual([{ number: 1, headRefOid: "abc" }]);
	});
});

// ---------------------------------------------------------------------------
// #3754: the GitHub merge queue. The fixture is REAL: the `merge_group` runs
// and jobs of github/docs (a public repo with a queue on `main`), fetched
// 2026-09-30, so `head_branch` is the real `gh-readonly-queue/<base>/pr-<N>-<sha>`
// shape and `mergeQueue{id}` is the real GraphQL answer. The queue was empty
// when fetched, so the entry's `state`/`position` come from schema
// introspection of MergeQueueEntry (see the fixture's own `graphqlNote`).
// ---------------------------------------------------------------------------
const MERGE_GROUP = JSON.parse(
	readFileSync(
		join(process.cwd(), "tests/fixtures/ci-verdict/merge-group-runs.real.json"),
		"utf8",
	),
);
const QUEUE_PR = "43130";
const QUEUE_SHA = "c0ffee".padEnd(40, "0");
const FAILED_JOB = MERGE_GROUP.failedRunJobs.find(
	(job: { conclusion: string }) => job.conclusion === "failure",
);
// github/docs queues onto `main`; this repository's queue is on `master`, so
// only the base segment of the real branch name is rewritten.
const QUEUE_RUNS = MERGE_GROUP.workflow_runs.map(
	(candidate: { head_branch: string }) => ({
		...candidate,
		head_branch: candidate.head_branch.replace(
			"gh-readonly-queue/main/",
			"gh-readonly-queue/master/",
		),
	}),
);

interface QueueFake {
	enabled?: boolean;
	/** The authoritative `isInMergeQueue` flag; defaults to `entry !== null`. */
	inQueue?: boolean;
	entry?: unknown;
	runs?: unknown[];
	pushedAt?: string;
	checkRuns?: unknown;
}
function ghQueue({
	enabled = true,
	inQueue,
	entry = null,
	runs = [],
	pushedAt = "2026-02-26T20:00:00Z",
	checkRuns = BOTH_SUCCESS,
}: QueueFake = {}) {
	const isInMergeQueue = inQueue ?? entry !== null;
	const calls: string[] = [];
	const ghExec = (args: string[]) => {
		calls.push(args.join(" "));
		if (args[0] === "repo") return "acme/repo";
		if (args[0] === "pr" && args.includes("autoMergeRequest"))
			return JSON.stringify({ autoMergeRequest: {} });
		if (args[0] === "pr" && args.includes("headRefOid,labels,comments"))
			return JSON.stringify({
				headRefOid: QUEUE_SHA,
				labels: [],
				comments: [],
			});
		if (args[0] === "pr")
			return JSON.stringify({
				headRefOid: QUEUE_SHA,
				mergeable: "MERGEABLE",
				...greenGateView(),
			});
		if (args[1] === "graphql")
			return JSON.stringify({
				data: {
					repository: {
						mergeQueue: enabled ? { id: "MQ_kwDOC01lZ80xjw" } : null,
						pullRequest: {
							isInMergeQueue,
							mergeQueueEntry: entry,
						},
					},
				},
			});
		const endpoint = String(args.at(-1));
		if (endpoint.endsWith("/protection")) throw new Error("HTTP 404");
		if (endpoint.includes("/check-runs")) return JSON.stringify(checkRuns);
		if (endpoint.includes("/check-suites"))
			return JSON.stringify({ check_suites: [{ created_at: pushedAt }] });
		if (endpoint.includes("/actions/runs?event=merge_group"))
			return JSON.stringify({ workflow_runs: runs });
		if (
			endpoint.endsWith(`/actions/runs/${QUEUE_RUNS[0].id}/jobs?per_page=100`)
		)
			return JSON.stringify({ jobs: MERGE_GROUP.failedRunJobs });
		if (/\/actions\/runs\/\d+\/jobs/.test(endpoint))
			return JSON.stringify({ jobs: [] });
		if (endpoint.endsWith(`/actions/jobs/${FAILED_JOB.id}`))
			return JSON.stringify({
				steps: [{ name: "Run content linter", conclusion: "failure" }],
			});
		if (endpoint.endsWith(`/actions/jobs/${FAILED_JOB.id}/logs`))
			return " FAIL  default  tests/content/linter.test.ts > flags a broken link\n";
		throw new Error(`unmocked gh call: ${args.join(" ")}`);
	};
	return { ghExec, calls };
}
async function runQueue(options: QueueFake = {}) {
	const { ghExec, calls } = ghQueue(options);
	const lines: string[] = [];
	const { code: exitCode, kind } = await run({
		argv: [QUEUE_PR],
		ghExec,
		stdout: (line: string) => lines.push(line),
		stderr: () => {},
	});
	return {
		exitCode,
		kind,
		out: lines.join("\n"),
		reason: lines.at(-1) ?? "",
		calls,
	};
}
const graphqlCalls = (calls: string[]) =>
	calls.filter((call) => call.startsWith("api graphql")).length;

describe("run — merge queue states (#3754)", () => {
	// Recurrence it prevents: with the queue on, a PR that was enqueued still
	// shows a green head, so a reader concluded "done" (exit 0) while the
	// merge_group run, the thing that actually merges it, was still running.
	it("reports a PR in the queue as pending with its queue state, not as success", async () => {
		const { exitCode, kind, reason } = await runQueue({
			entry: { state: "AWAITING_CHECKS", position: 2 },
		});
		expect(exitCode).toBe(EXIT_PENDING);
		// F2: the plain `ci-verdict <pr>` line must carry this kind, not `pending`.
		expect(kind).toBe("in-queue");
		expect(reason).toContain(
			"in the merge queue (awaiting_checks, position 2)",
		);
		expect(reason).toContain("neither absent nor done");
	});

	// #3765 F1: `isInMergeQueue` is the authoritative state; a null
	// `mergeQueueEntry` (or absent/garbage metadata) must not read green again.
	it("reports a queued PR as in-queue when the entry object is absent", async () => {
		const { exitCode, kind, reason } = await runQueue({
			inQueue: true,
			entry: null,
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(kind).toBe("in-queue");
		expect(reason).toContain("in the merge queue (queued)");
	});

	it("reads broken entry metadata defensively without leaving the queue", async () => {
		const { exitCode, kind, reason } = await runQueue({
			inQueue: true,
			entry: { state: 42, position: "behind" },
		});
		expect(exitCode).toBe(EXIT_PENDING);
		expect(kind).toBe("in-queue");
		expect(reason).toContain("in the merge queue (queued)");
		expect(reason).not.toContain("position");
	});

	it("ignores a stray entry object when the flag is false", async () => {
		const { exitCode, kind } = await runQueue({
			inQueue: false,
			entry: { state: "AWAITING_CHECKS", position: 2 },
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
		expect(kind).toBe("green");
	});

	// #3765 F2: the named `in-queue` kind is the one exception to the coarse
	// exit-code table; `cancelled` and `infra-rerun` still read `pending`.
	it("keeps the coarse exit-line kind for non-queue verdicts", async () => {
		const pending = await runQueue({
			checkRuns: {
				check_runs: [
					checkRun({
						name: "Unit tests",
						status: "in_progress",
						conclusion: null,
					}),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			},
		});
		expect(pending.kind).toBe("pending");
		const red = await runQueue({
			checkRuns: {
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			},
		});
		expect(red.kind).toBe("red");
	});

	// Recurrence: a failed queue run ejects the PR, leaving a green head and no
	// queue entry -- indistinguishable from "eligible" without reading the
	// merge_group run. It must be a FAIL event that names the failing job and
	// test, like any red PR run.
	it("reports a failed queue run of this head as FAIL, naming the failing job and test", async () => {
		const { exitCode, out, reason } = await runQueue({
			runs: QUEUE_RUNS.filter(
				(candidate: { conclusion: string }) =>
					candidate.conclusion === "failure",
			),
		});
		expect(exitCode).toBe(EXIT_FAILURE);
		expect(reason).toContain("merge queue run failed and ejected the PR");
		expect(reason).toContain(QUEUE_RUNS[0].html_url);
		expect(out).toContain(
			`${FAILED_JOB.name} (job ${FAILED_JOB.id}): failed step: Run content linter`,
		);
		expect(out).toContain("  FAIL  default  tests/content/linter.test.ts");
	});

	// Recurrence: a queue failure from BEFORE the head's last push belongs to an
	// earlier head; counting it would fail every PR that was ever ejected.
	it("ignores a failed queue run that began before this head was pushed", async () => {
		const { exitCode } = await runQueue({
			runs: QUEUE_RUNS,
			pushedAt: "2026-09-30T00:00:00Z",
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
	});

	// Recurrence: a PR queued twice (ejected, fixed, re-queued) has failed runs
	// on TWO queue branches; naming the older attempt's run as current sends the
	// reader to a log the latest head never produced.
	it("names only the latest queue attempt's failed runs", async () => {
		const older = {
			...QUEUE_RUNS[1],
			id: 1,
			html_url: "https://github.com/acme/repo/actions/runs/1",
			head_branch: "gh-readonly-queue/master/pr-43130-aaaaaaaa",
			created_at: "2026-02-26T20:10:00Z",
		};
		const { exitCode, reason } = await runQueue({
			runs: [older, QUEUE_RUNS[0]],
		});
		expect(exitCode).toBe(EXIT_FAILURE);
		expect(reason).toContain(QUEUE_RUNS[0].html_url);
		expect(reason).not.toContain(older.html_url);
	});

	// Recurrence: branch-prefix matching by bare `pr-<N>`: `pr-4313` must not
	// claim PR 43130's queue run.
	it("does not claim another PR's queue run (pr-4313 vs pr-43130)", async () => {
		const { ghExec } = ghQueue({ runs: QUEUE_RUNS });
		const lines: string[] = [];
		const { code: exitCode } = await run({
			argv: ["4313"],
			ghExec: (args: string[]) =>
				args[0] === "pr" && args.includes("headRefOid,labels,comments")
					? JSON.stringify({ headRefOid: QUEUE_SHA, labels: [], comments: [] })
					: ghExec(args),
			stdout: (line: string) => lines.push(line),
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
	});

	// #3694's cost guard, kept: a repository with no queue pays exactly the one
	// GraphQL read on a green head, and nothing on a red or pending one.
	it("costs one GraphQL read on a green head without a queue, and none on a red or pending head", async () => {
		const green = await runQueue({ enabled: false });
		expect(green.exitCode).toBe(EXIT_SUCCESS);
		expect(graphqlCalls(green.calls)).toBe(1);
		expect(green.calls.some((call) => call.includes("/actions/runs"))).toBe(
			false,
		);
		expect(green.calls.some((call) => call.includes("/check-suites"))).toBe(
			false,
		);
		const red = await runQueue({
			checkRuns: {
				check_runs: [
					checkRun({ name: "Unit tests", conclusion: "failure", id: 1 }),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			},
		});
		expect(red.exitCode).toBe(EXIT_FAILURE);
		expect(graphqlCalls(red.calls)).toBe(0);
		const pending = await runQueue({
			checkRuns: {
				check_runs: [
					checkRun({
						name: "Unit tests",
						status: "in_progress",
						conclusion: null,
					}),
					checkRun({ name: "Lint & type-check", id: 2 }),
				],
			},
		});
		expect(pending.exitCode).toBe(EXIT_PENDING);
		expect(graphqlCalls(pending.calls)).toBe(0);
	});

	// Recurrence: an unreadable queue answer must not turn a green head red or
	// pending: every queue read fails open to the pre-queue verdict.
	it("fails open to success when the queue read is unreadable", async () => {
		const { ghExec } = ghQueue();
		const { code: exitCode } = await run({
			argv: [QUEUE_PR],
			ghExec: (args: string[]) => {
				if (args[1] === "graphql") throw new Error("HTTP 502");
				return ghExec(args);
			},
			stdout: () => {},
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
	});

	// Same guard for the second queue read: a failed `merge_group` runs lookup
	// must not turn a green head into a transport error (exit 70).
	it("fails open to success when the merge_group runs read fails", async () => {
		const { ghExec } = ghQueue({ runs: QUEUE_RUNS });
		const { code: exitCode } = await run({
			argv: [QUEUE_PR],
			ghExec: (args: string[]) => {
				if (String(args.at(-1)).includes("event=merge_group"))
					throw new Error("HTTP 502");
				return ghExec(args);
			},
			stdout: () => {},
			stderr: () => {},
		});
		expect(exitCode).toBe(EXIT_SUCCESS);
	});

	// The real GraphQL answer of a repository whose queue is empty must parse to
	// "enabled, not in the queue".
	it("parses the real GraphQL mergeQueue answer", () => {
		const state = readMergeQueueState(QUEUE_PR, "acme/repo", () =>
			JSON.stringify(MERGE_GROUP.graphqlMergeQueue),
		);
		expect(state).toEqual({ enabled: true, entry: null });
		expect(readMergeQueueState("abc1234", "acme/repo", () => "{}")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// #3754: the two queue reads and the queue branch as units. The `run`-level
// cases above prove the verdict; these pin the internal contract of each read
// (its exact argv and record shape) and the queue branch's `kind`, so a mutant
// that only changes a field, a flag, or a boundary has a witness.
// ---------------------------------------------------------------------------
const NONE_QUEUE = { failedRuns: [], failedRows: [] };
const QUEUE_RUN_URL = "https://github.com/acme/repo/actions/runs/555";
const queueRun = (overrides: Record<string, unknown> = {}) => ({
	id: 555,
	html_url: QUEUE_RUN_URL,
	head_branch: `gh-readonly-queue/master/pr-${QUEUE_PR}-abc`,
	conclusion: "failure",
	created_at: "2026-02-26T20:30:00Z",
	...overrides,
});
const QUEUE_JOBS = [
	{
		id: 9,
		name: "Unit tests",
		conclusion: "failure",
		html_url: "https://github.com/acme/repo/actions/runs/555/job/9",
	},
	{
		id: 10,
		name: "Lint",
		conclusion: "success",
		html_url: "https://github.com/acme/repo/actions/runs/555/job/10",
	},
];

interface ArgCall {
	args: string[];
	options?: { timeoutMs?: number; maxBuffer?: number };
}

function argCaptured(answer: (args: string[]) => string): {
	calls: ArgCall[];
	ghExec: (args: string[], options?: { timeoutMs?: number }) => string;
} {
	const calls: ArgCall[] = [];
	return {
		calls,
		ghExec: (args, options) => {
			calls.push({ args, options });
			return answer(args);
		},
	};
}

describe("readMergeQueueState — the queue read's exact shape (#3754)", () => {
	it("asks one GraphQL read with typed -F numbers and -f strings", () => {
		const { calls, ghExec } = argCaptured(() =>
			JSON.stringify({
				data: {
					repository: {
						mergeQueue: { id: "MQ_x" },
						pullRequest: { isInMergeQueue: false, mergeQueueEntry: null },
					},
				},
			}),
		);
		readMergeQueueState(QUEUE_PR, "acme/repo", ghExec, 1234);
		expect(calls).toHaveLength(1);
		const { args, options } = calls[0];
		expect(args.slice(0, 3)).toEqual(["api", "graphql", "-f"]);
		expect(args[3].startsWith("query=")).toBe(true);
		expect(args[3]).toContain("mergeQueue(branch:");
		expect(args.slice(4)).toEqual([
			"-f",
			"owner=acme",
			"-f",
			"name=repo",
			"-f",
			"branch=master",
			"-F",
			"number=43130",
		]);
		expect(options).toEqual({ timeoutMs: 1234 });
	});

	it("returns null without a read for a non-PR target", () => {
		const { calls, ghExec } = argCaptured(() => "{}");
		expect(readMergeQueueState("abc1234", "acme/repo", ghExec)).toBeNull();
		expect(calls).toEqual([]);
	});

	it("returns null for unreadable, shapeless, and null-repository answers", () => {
		expect(
			readMergeQueueState(QUEUE_PR, "acme/repo", () => "not json"),
		).toBeNull();
		expect(
			readMergeQueueState(QUEUE_PR, "acme/repo", () =>
				JSON.stringify({ data: {} }),
			),
		).toBeNull();
		expect(
			readMergeQueueState(QUEUE_PR, "acme/repo", () =>
				JSON.stringify({ data: { repository: null } }),
			),
		).toBeNull();
	});

	it("reads an enabled queue and a PR's entry", () => {
		const state = readMergeQueueState(QUEUE_PR, "acme/repo", () =>
			JSON.stringify({
				data: {
					repository: {
						mergeQueue: { id: "MQ_x" },
						pullRequest: {
							isInMergeQueue: true,
							mergeQueueEntry: { state: "AWAITING_CHECKS", position: 2 },
						},
					},
				},
			}),
		);
		expect(state).toEqual({
			enabled: true,
			entry: { state: "AWAITING_CHECKS", position: 2 },
		});
	});

	// #3765 F1: the entry is derived from the authoritative `isInMergeQueue`
	// flag, never gated on the nullable `mergeQueueEntry` object.
	it("derives the entry from isInMergeQueue, not from mergeQueueEntry", () => {
		const answer = (pullRequest: unknown) =>
			JSON.stringify({
				data: { repository: { mergeQueue: { id: "MQ_x" }, pullRequest } },
			});
		expect(
			readMergeQueueState(QUEUE_PR, "acme/repo", () =>
				answer({ isInMergeQueue: true, mergeQueueEntry: null }),
			),
		).toEqual({ enabled: true, entry: { state: null, position: null } });
		expect(
			readMergeQueueState(QUEUE_PR, "acme/repo", () =>
				answer({
					isInMergeQueue: false,
					mergeQueueEntry: { state: "AWAITING_CHECKS", position: 1 },
				}),
			),
		).toEqual({ enabled: true, entry: null });
	});
});

describe("fetchFailedQueueRuns — the failed-queue-run read (#3754)", () => {
	const pushMs = Date.parse("2026-02-26T20:00:00Z");
	const runsAnswer = (runs: unknown[]) => (args: string[]) =>
		String(args.at(-1)).includes("event=merge_group")
			? JSON.stringify({ workflow_runs: runs })
			: JSON.stringify({ jobs: QUEUE_JOBS });

	it("returns the exact empty record and makes no call for a non-PR or unreadable age", () => {
		const { calls, ghExec } = argCaptured(() => "{}");
		expect(
			fetchFailedQueueRuns("abc1234", "acme/repo", pushMs, ghExec),
		).toEqual(NONE_QUEUE);
		expect(
			fetchFailedQueueRuns(QUEUE_PR, "acme/repo", Number.NaN, ghExec),
		).toEqual(NONE_QUEUE);
		expect(calls).toEqual([]);
	});

	it("reads the merge_group runs and the failed job names, with exact argv", () => {
		const { calls, ghExec } = argCaptured(runsAnswer([queueRun()]));
		const result = fetchFailedQueueRuns(
			QUEUE_PR,
			"acme/repo",
			pushMs,
			ghExec,
			4321,
		);
		expect(result.failedRuns).toEqual([{ id: 555, url: QUEUE_RUN_URL }]);
		expect(result.failedRows).toHaveLength(1);
		expect(result.failedRows[0]).toEqual({
			name: "Unit tests",
			present: true,
			id: 9,
			status: "completed",
			conclusion: "failure",
			url: "https://github.com/acme/repo/actions/runs/555/job/9",
			detailsUrl: "https://github.com/acme/repo/actions/runs/555/job/9",
			gating: true,
		});
		expect(calls[0].args).toEqual([
			"api",
			"repos/acme/repo/actions/runs?event=merge_group&status=completed&per_page=50",
		]);
		expect(calls[0].options).toEqual({ timeoutMs: 4321 });
		expect(calls[1].args).toEqual([
			"api",
			"repos/acme/repo/actions/runs/555/jobs?per_page=100",
		]);
		expect(calls[1].options).toEqual({ timeoutMs: 4321 });
	});

	it("excludes a run that succeeded and returns no rows when every job succeeded", () => {
		const successRun = argCaptured(
			runsAnswer([queueRun({ conclusion: "success" })]),
		);
		expect(
			fetchFailedQueueRuns(QUEUE_PR, "acme/repo", pushMs, successRun.ghExec),
		).toEqual(NONE_QUEUE);
		// A failing run whose every job succeeded yields no failing rows, so the
		// function returns the exact empty record, not a run with empty rows.
		const noFailedJobs = argCaptured((args) =>
			String(args.at(-1)).includes("event=merge_group")
				? JSON.stringify({ workflow_runs: [queueRun()] })
				: JSON.stringify({
						jobs: [{ ...QUEUE_JOBS[1], conclusion: "success" }],
					}),
		);
		expect(
			fetchFailedQueueRuns(QUEUE_PR, "acme/repo", pushMs, noFailedJobs.ghExec),
		).toEqual(NONE_QUEUE);
	});

	it("includes a failure created at exactly the push time and excludes an earlier one", () => {
		const atPush = queueRun({ created_at: new Date(pushMs).toISOString() });
		const before = queueRun({
			id: 556,
			created_at: new Date(pushMs - 1).toISOString(),
		});
		const { ghExec } = argCaptured(runsAnswer([atPush, before]));
		const result = fetchFailedQueueRuns(QUEUE_PR, "acme/repo", pushMs, ghExec);
		expect(result.failedRuns.map((run) => run.id)).toEqual([555]);
	});

	it("returns the exact empty record when the read throws", () => {
		expect(
			fetchFailedQueueRuns(QUEUE_PR, "acme/repo", pushMs, () => {
				throw new Error("HTTP 502");
			}),
		).toEqual(NONE_QUEUE);
	});
});

describe("computeVerdict — queue context shapes (#3754)", () => {
	const verdictWith = (
		queueContext:
			| { entry?: { state: string | null; position: number | null } }
			| { failedRows?: unknown[] }
			| (() => unknown)
			| null,
	) =>
		computeVerdict(
			BOTH_SUCCESS,
			["Unit tests", "Lint & type-check"],
			"MERGEABLE",
			null,
			null,
			null,
			null,
			queueContext as never,
		);

	it("names the in-queue kind", () => {
		const verdict = verdictWith(() => ({
			entry: { state: "AWAITING_CHECKS", position: 2 },
		}));
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.kind).toBe("in-queue");
		expect(verdict.reason).toContain("position 2");
	});

	it("names the failed kind, carries the queue rows, and joins runs and names", () => {
		const failedRows = [
			{
				name: "Unit tests",
				present: true,
				id: 9,
				status: "completed",
				conclusion: "failure",
				url: "u",
				gating: true,
			},
			{
				name: "Lint & type-check",
				present: true,
				id: 10,
				status: "completed",
				conclusion: "failure",
				url: "v",
				gating: true,
			},
		];
		const verdict = verdictWith(() => ({
			failedRuns: [
				{ id: 1, url: "r1" },
				{ id: 2, url: "r2" },
			],
			failedRows,
		}));
		expect(verdict.exitCode).toBe(EXIT_FAILURE);
		expect(verdict.kind).toBe("failed");
		expect(verdict.failingRows).toBe(failedRows);
		expect(verdict.reason).toContain("r1, r2");
		expect(verdict.reason).toContain("Unit tests, Lint & type-check");
	});

	it("treats a queue context with no entry and no failed rows as success", () => {
		const verdict = verdictWith(() => ({}));
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		expect(verdict.kind).toBe("success");
	});

	it("formats a null queue state without a position", () => {
		const verdict = verdictWith(() => ({
			entry: { state: null, position: null },
		}));
		expect(verdict.reason).toContain("in the merge queue (queued)");
	});

	it("joins multiple post-merge noise rows", () => {
		const verdict = computeVerdict(
			{
				check_runs: [
					checkRun({ name: "flake watch", id: 11 }),
					checkRun({ name: "nightly smoke", id: 12 }),
				],
			},
			[],
			"MERGEABLE",
			null,
			null,
			null,
			new Set([11, 12]),
		);
		expect(verdict.exitCode).toBe(EXIT_SUCCESS);
		expect(verdict.reason).toContain("flake watch, nightly smoke");
	});
});

// ---------------------------------------------------------------------------
// #3861 added-line mutation coverage (direct unit seams)
//
// The `run`-level #3861 suites above drive the whole path with one run at a
// time; they leave the formatter ternaries, the multi-run head selection, the
// status mapping, the malformed-response direction, and the argv contract
// unnamed. Each block below drives the REAL exported seam and pins the literal
// result, so the mutation it names cannot survive.
// ---------------------------------------------------------------------------

const HEAD_SHA = "a".repeat(40);

const workflowRun = (
	overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
	id: 1,
	name: "CI",
	event: "pull_request",
	head_sha: HEAD_SHA,
	status: "completed",
	conclusion: "success",
	run_attempt: 1,
	created_at: "2026-01-01T00:00:00Z",
	run_started_at: "2026-01-01T00:00:00Z",
	...overrides,
});

const headRunsBody = (runs: Array<Record<string, unknown> | null>) =>
	JSON.stringify({ total_count: runs.length, workflow_runs: runs });

describe("formatAbsentRunReason — unnamed run, omitted age, terminal rerun text (#3861)", () => {
	it("names an unnamed terminal run and appends no rerun command", () => {
		const text = formatAbsentRunReason({
			state: "completed",
			id: null,
			ageMinutes: null,
			sha: "abc123",
		});
		expect(text).toBe(
			"ci.yml an unnamed run is completed for abc123: the run is terminal and cannot produce the missing check-runs -- inspect it; the verdict never re-arms automatically",
		);
		expect(text).not.toContain("Stryker");
		expect(text).not.toContain("gh run rerun");
	});

	it("names an unnamed registered run with no age text", () => {
		const text = formatAbsentRunReason({
			state: "queued",
			id: null,
			ageMinutes: null,
			sha: "abc123",
		});
		expect(text).toBe(
			"ci.yml an unnamed run is queued for abc123: wait for the registered run to finish; no re-arm is needed",
		);
		expect(text).not.toContain("Stryker");
	});
});

describe("computeVerdict — the absent-required re-arm threshold is inclusive (#3861 C2)", () => {
	it("at exactly the threshold a registered unknown run names the unreadable lookup", () => {
		const verdict = computeVerdict(
			{ check_runs: [] },
			undefined,
			"MERGEABLE",
			null,
			null,
			{
				repository: "acme/repo",
				sha: HEAD_SHA,
				actionRequiredRuns: [],
				autoMerge: true,
				absentMinutes: ABSENT_REQUIRED_REARM_MINUTES,
				headRun: { state: "unknown", id: null, ageMinutes: null },
			},
		);
		expect(verdict.exitCode).toBe(EXIT_PENDING);
		expect(verdict.reason).toBe(
			`required checks absent for ${ABSENT_REQUIRED_REARM_MINUTES} min on ${HEAD_SHA} and the ci.yml run lookup was unreadable: no re-arm advice without a run answer`,
		);
	});
});

describe("resolveHeadSha — malformed PR view JSON (#3861 D)", () => {
	it("throws a named error rather than returning a fallback object", () => {
		expect(() => resolveHeadSha("2539", () => "not json")).toThrow(
			/could not parse the PR view JSON for 2539/,
		);
	});
});

describe("fetchCheckRunsPayload — malformed check-runs JSON (#3861 E)", () => {
	it("throws a named error rather than returning an empty payload", () => {
		expect(() =>
			fetchCheckRunsPayload("acme/repo", "deadbeef", () => "not json"),
		).toThrow(/could not parse the check-runs JSON for deadbeef \(page 1\)/);
	});
});

describe("fetchHeadRuns — the head's latest ci.yml run (#3861 F)", () => {
	const attemptRun = (
		id: number,
		run_attempt: number,
		created_at: string,
		run_started_at: string,
	) =>
		workflowRun({
			id,
			run_attempt,
			created_at,
			run_started_at,
			status: "completed",
			conclusion: "success",
		});
	const orderedRuns = [
		attemptRun(1, 1, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
		attemptRun(2, 2, "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
		// The latest run's run_started_at deliberately differs from its
		// created_at: `startedAtMs` must prefer run_started_at.
		attemptRun(3, 3, "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z"),
	];

	it("picks the latest attempt from every input order", () => {
		for (const order of [
			[0, 1, 2],
			[0, 2, 1],
			[1, 0, 2],
			[1, 2, 0],
			[2, 0, 1],
			[2, 1, 0],
		]) {
			const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
				headRunsBody(order.map((index) => orderedRuns[index]!)),
			);
			expect(result.headRun.id, `input order ${order}`).toBe(3);
			expect(result.headRun.startedAtMs, `input order ${order}`).toBe(
				Date.parse("2026-01-04T00:00:00Z"),
			);
		}
	});

	// The tie-break: two runs for the SAME attempt (GitHub can report a rerun
	// this way) resolve by ascending created_at, never by input order.
	const sameAttempt = [
		workflowRun({
			id: 11,
			run_attempt: 1,
			created_at: "2026-01-01T00:00:00Z",
			run_started_at: "2026-01-01T00:00:00Z",
		}),
		workflowRun({
			id: 12,
			run_attempt: 1,
			created_at: "2026-01-02T00:00:00Z",
			run_started_at: "2026-01-02T00:00:00Z",
		}),
	];

	it("breaks a same-attempt tie by created_at from either input order", () => {
		for (const order of [
			[0, 1],
			[1, 0],
		]) {
			const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
				headRunsBody(order.map((index) => sameAttempt[index]!)),
			);
			expect(result.headRun.id, `input order ${order}`).toBe(12);
		}
	});

	it("orders by run_attempt first, never by created_at when attempts differ", () => {
		// A rerun (attempt 2) created EARLIER than its original (attempt 1): the
		// attempt ladder, not the clock, chooses the latest.
		const original = workflowRun({
			id: 21,
			run_attempt: 1,
			created_at: "2026-01-02T00:00:00Z",
			run_started_at: "2026-01-02T00:00:00Z",
		});
		const rerun = workflowRun({
			id: 22,
			run_attempt: 2,
			created_at: "2026-01-01T00:00:00Z",
			run_started_at: "2026-01-01T00:00:00Z",
		});
		const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
			headRunsBody([original, rerun]),
		);
		expect(result.headRun.id).toBe(22);
	});
});

describe("fetchHeadRuns — status mapping (#3861 G)", () => {
	it.each([
		["queued", "queued"],
		["waiting", "queued"],
		["requested", "queued"],
		["in_progress", "in_progress"],
		["completed", "completed"],
		["pending", "unknown"],
	])("maps a %j status to %s", (status, expected) => {
		const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
			headRunsBody([workflowRun({ status, conclusion: null })]),
		);
		expect(result.headRun.state).toBe(expected);
	});

	it("maps a completed cancelled run to cancelled", () => {
		const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
			headRunsBody([
				workflowRun({ status: "completed", conclusion: "cancelled" }),
			]),
		);
		expect(result.headRun.state).toBe("cancelled");
	});
});

describe("fetchHeadRuns — off-schema responses and null elements (#3861 H)", () => {
	it.each([
		["an empty object", "{}"],
		["a JSON null", "null"],
		["an object where the array belongs", '{"workflow_runs":{}}'],
	])("rethrows the named malformed error for %s", (_label, body) => {
		expect(() =>
			fetchActionRequiredRuns(
				"acme/repo",
				HEAD_SHA,
				() => body,
				undefined,
				false,
			),
		).toThrow(
			/malformed actions\/runs response: workflow_runs is not an array/,
		);
	});

	it("keeps the real run when the head's list carries a null element", () => {
		const real = workflowRun({
			id: 77,
			status: "in_progress",
			conclusion: null,
		});
		const result = fetchHeadRuns("acme/repo", HEAD_SHA, () =>
			headRunsBody([null, real]),
		);
		expect(result.headRun.id).toBe(77);
		expect(result.headRun.state).toBe("in_progress");
	});
});

describe("fetchRerunState — the exact ci.yml head runs form the ladder (#3861 I)", () => {
	it("keeps only the CI workflow's exact-head runs and reports the latest attempt", () => {
		const result = fetchRerunState("acme/repo", HEAD_SHA, () =>
			JSON.stringify({
				total_count: 5,
				workflow_runs: [
					workflowRun({
						id: 10,
						run_attempt: 1,
						status: "completed",
						conclusion: "failure",
					}),
					workflowRun({
						id: 11,
						run_attempt: 2,
						status: "in_progress",
						conclusion: null,
					}),
					workflowRun({
						id: 20,
						name: "CodeQL",
						run_attempt: 5,
						status: "completed",
						conclusion: "failure",
					}),
					workflowRun({
						id: 30,
						head_sha: "b".repeat(40),
						run_attempt: 6,
						status: "completed",
						conclusion: "failure",
					}),
					null,
				],
			}),
		);
		expect(result).toEqual({
			originalFailed: true,
			latestAttempt: {
				status: "in_progress",
				conclusion: null,
				run_attempt: 2,
			},
		});
	});
});

describe("readOpenPrs — the exact pr list argv and caller timeout (#3861 K)", () => {
	it("passes the exact argv and the caller's timeoutMs", () => {
		const calls: Array<{ args: string[]; options: unknown }> = [];
		const ghExec = (args: string[], options: unknown) => {
			calls.push({ args, options });
			return "[]";
		};
		expect(readOpenPrs(ghExec, 12_345)).toEqual([]);
		expect(calls).toEqual([
			{
				args: [
					"pr",
					"list",
					"--state",
					"open",
					"--limit",
					"100",
					"--json",
					"number,author,headRefOid,autoMergeRequest",
				],
				options: { timeoutMs: 12_345 },
			},
		]);
	});
});
