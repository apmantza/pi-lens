// #3878: nightly reports source drift without requiring note-only declarations.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";
import {
	REPORT_JOB,
	main,
	run,
	runSunset,
	sunsetDue,
	driftForFiles,
	collectDrift,
} from "../../scripts/tla-nightly-drift.mjs";
import { loadCoverageMap } from "../../scripts/lib/tla-coverage.mjs";
const map = {
	families: ["file-locks", "read-guard"],
	map: { "clients/a.ts": ["file-locks", "read-guard"] },
};
describe("TLA+ nightly drift", () => {
	it("keeps unmodelled sources out of nightly drift", () => {
		expect(
			driftForFiles(loadCoverageMap(), [
				"clients/installer/index.ts",
				"clients/safe-spawn.ts",
			]),
		).toEqual([["file-locks", ["clients/installer/index.ts"]]]);
	});

	it("reports only note-only families and deduplicates source paths", () => {
		expect(driftForFiles(map, ["clients/a.ts"])).toEqual([
			["file-locks", ["clients/a.ts"]],
		]);
	});
	it("requires a model file in the same family to clear drift", () => {
		expect(
			driftForFiles(map, ["clients/a.ts", "formal/file-locks/M.cfg"]),
		).toEqual([]);
		expect(
			driftForFiles(map, [
				"clients/a.ts",
				"formal/read-guard/M.tla",
				"formal/file-locks/README.md",
			]),
		).toHaveLength(1);
	});
	it("refuses an unknown family and malformed row", () => {
		expect(() =>
			driftForFiles({ ...map, families: [] }, ["clients/a.ts"]),
		).toThrow("unknown family");
		expect(() =>
			driftForFiles({ ...map, map: { "clients/a.ts": [] } }, []),
		).toThrow("unclassifiable");
	});
	it("pages past unmerged and other-base PRs and bounds merges to the run window", () => {
		const pr = (number: number, merged_at: string | null, base = "master") => ({
			number,
			merged_at,
			updated_at: "2026-12-10T02:00:00Z",
			base: { ref: base },
		});
		const pages = [
			[
				pr(1, null),
				pr(2, "2026-12-10T01:00:00Z", "other"),
				pr(3, "2026-12-10T03:00:00Z"),
			],
			[
				pr(4, "2026-12-10T01:00:00Z"),
				pr(5, "2026-12-09T01:00:00Z"),
				pr(6, "2026-12-10T02:00:00Z"),
			],
			[],
		];
		const rows = collectDrift({
			map,
			since: "2026-12-09T02:00:00Z",
			until: "2026-12-10T02:00:00Z",
			listPage: (page) => pages[page - 1],
			filesForPr: () => ["clients/a.ts"],
		});
		expect(rows).toEqual([
			"- #4: file-locks (model: formal/file-locks/); clients/a.ts",
			"- #6: file-locks (model: formal/file-locks/); clients/a.ts",
		]);
	});
});

// The process double preserves the gh API shapes read from workflow runs and
// pull #6021 on 2026-12-10; --jq .[] returns one file object per line.
const gh = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: gh.exec,
}));
afterEach(() => {
	gh.exec.mockReset();
	vi.restoreAllMocks();
});
useTrackedTempDirs("pi-lens-tla-nightly-");

type NightlyRun = {
	id: number;
	created_at: string;
	/** Conclusion of the run's report job; the run's own conclusion is unused. */
	report: "success" | "failure" | "cancelled" | "skipped";
	/** A failing TLC shard fails the run, whatever the report did. */
	runConclusion?: string;
};
const merged = (number: number, merged_at: string) => ({
	number,
	merged_at,
	updated_at: merged_at,
	base: { ref: "master" },
});
function githubReplies(
	runs: NightlyRun[],
	prs = [merged(1, "2026-12-10T01:00:00Z")],
	cap = false,
) {
	gh.exec.mockImplementation((_command: string, args: string[]) => {
		const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
		if (endpoint.includes("/actions/runs/9/"))
			throw new Error("the current run is never asked for its jobs");
		if (endpoint.endsWith("/actions/runs/9"))
			return JSON.stringify({ id: 9, created_at: "2026-12-10T02:00:00Z" });
		const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(endpoint);
		if (jobs)
			return JSON.stringify({
				jobs: [
					{
						name: "TLA+ nightly (shard 1/4) (advisory)",
						conclusion: "success",
					},
					{
						name: REPORT_JOB,
						conclusion: runs.find((run) => run.id === Number(jobs[1]))?.report,
					},
				],
			});
		if (endpoint.includes("/actions/workflows/"))
			return JSON.stringify({
				workflow_runs: runs.map((run) => ({
					id: run.id,
					created_at: run.created_at,
					conclusion: run.runConclusion ?? run.report,
				})),
			});
		if (/\/pulls\/\d+\/files/.test(endpoint))
			return Array.from({ length: cap ? 3000 : 1 }, () =>
				JSON.stringify({ filename: "clients/installer/index.ts" }),
			).join("\n");
		if (endpoint.includes("/pulls?"))
			return JSON.stringify(endpoint.endsWith("page=1") ? prs : []);
		throw new Error(`unexpected gh endpoint: ${endpoint}`);
	});
}

function nightly() {
	const summary = join(
		setupTestEnvironment("pi-lens-tla-nightly-").tmpDir,
		"summary.md",
	);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	run({
		GITHUB_REPOSITORY: "owner/repo",
		GITHUB_RUN_ID: "9",
		GITHUB_STEP_SUMMARY: summary,
	});
	const output = readFileSync(summary, "utf8");
	expect(log).toHaveBeenCalledWith(output);
	return output;
}

describe("nightly CLI reports through its real output sinks", () => {
	it.each([true, false])(
		"prints and stores the drift window (previous run: %s)",
		(previous) => {
			githubReplies(
				previous
					? [{ id: 1, created_at: "2026-12-09T02:00:00Z", report: "success" }]
					: [],
			);
			const output = nightly();
			expect(output).toContain(
				"#1: file-locks (model: formal/file-locks/); clients/installer/index.ts",
			);
			expect(output).toContain(
				previous
					? "(2026-12-09T02:00:00Z, 2026-12-10T02:00:00Z]"
					: "(2026-12-09T02:00:00.000Z, 2026-12-10T02:00:00Z] (bootstrap: previous UTC day)",
			);
		},
	);
	// Recurrence: Greptile P1 and CodeRabbit on PR #6036. The window began at the
	// previous run whatever its outcome, so a PR merged during a failed night was
	// never listed by any later run (fake-gh probe: #11 lost).
	it.each(["failure", "cancelled", "skipped"] as const)(
		"starts the window at the last successful report, not at a %s run",
		(report) => {
			githubReplies(
				[
					{ id: 2, created_at: "2026-12-09T02:00:00Z", report },
					{ id: 1, created_at: "2026-12-08T02:00:00Z", report: "success" },
				],
				[
					merged(12, "2026-12-09T12:00:00Z"),
					merged(11, "2026-12-08T12:00:00Z"),
					merged(10, "2026-12-08T01:00:00Z"),
				],
			);
			const output = nightly();
			expect(output).toContain("Window: (2026-12-08T02:00:00Z,");
			expect(output).toContain("- #12:");
			expect(output).toContain("- #11:");
			expect(output).not.toContain("- #10:");
		},
	);
	// A failing TLC shard fails the run while the report job still succeeds. The
	// run's conclusion would widen the window for as long as a model stays red.
	it("advances the window past a run whose models failed but whose report succeeded", () => {
		githubReplies(
			[
				{
					id: 2,
					created_at: "2026-12-09T02:00:00Z",
					report: "success",
					runConclusion: "failure",
				},
				{ id: 1, created_at: "2026-12-08T02:00:00Z", report: "success" },
			],
			[merged(12, "2026-12-09T12:00:00Z"), merged(11, "2026-12-08T12:00:00Z")],
		);
		const output = nightly();
		expect(output).toContain("Window: (2026-12-09T02:00:00Z,");
		expect(output).toContain("- #12:");
		expect(output).not.toContain("- #11:");
	});
	it("bootstraps one day back when no earlier report ever succeeded", () => {
		githubReplies([
			{ id: 1, created_at: "2026-12-08T02:00:00Z", report: "failure" },
		]);
		expect(nightly()).toContain("(bootstrap: previous UTC day)");
	});
	// Recurrence: renaming the workflow's report job would make every run look
	// unreported and silently restart each window one day back (the PRs of a
	// failed night lost again).
	it("names the report job the workflow declares", () => {
		const workflow = readFileSync(
			join(import.meta.dirname, "../../.github/workflows/tla-nightly.yml"),
			"utf8",
		);
		expect(workflow).toContain(`name: ${REPORT_JOB}`);
	});
	it("refuses a capped file listing instead of printing clean drift", () => {
		githubReplies(
			[{ id: 1, created_at: "2026-12-09T02:00:00Z", report: "success" }],
			undefined,
			true,
		);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(() =>
			run({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "9" }),
		).toThrow("PR #1 reaches the file API cap");
		expect(log).not.toHaveBeenCalled();
	});
	it("propagates a failed GitHub read instead of printing clean drift", () => {
		gh.exec.mockImplementation(() => {
			throw new Error("gh unavailable");
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(() =>
			run({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "9" }),
		).toThrow("gh unavailable");
		expect(log).not.toHaveBeenCalled();
	});
});

// #3878 decision 4: a retained family drops to a note after 60 days with no
// model move that found a defect. The record lives in the coverage map and the
// nightly's sunset step reads it; before this the sunset was prose with no date.
describe("retained-family sunset", () => {
	const RETAINED = [
		"blocker-pending",
		"cascade-delivery",
		"lsp-diagnostics-freshness",
		"lsp-server-content",
		"read-guard",
		"session-lifecycle",
	];
	const record = (moves: unknown[] = []) => ({
		sunset: {
			startedOn: "2026-12-10",
			afterDays: 60,
			owner: "maintainer",
			defectFindingMoves: moves,
		},
	});
	const day = (iso: string) => new Date(iso + "T12:00:00Z");

	// Recurrence: review F4 of PR #6036. The sunset had no start date, owner or
	// record, so no run could ever find it due. The real map's record starts it.
	it("starts the real map's clock today and finds nothing due until day 60", () => {
		const real = loadCoverageMap();
		expect(real.sunset?.startedOn).toBe("2026-12-10");
		expect(sunsetDue(real, day("2026-12-10"))).toEqual([]);
		expect(sunsetDue(real, day("2027-02-07"))).toEqual([]);
		const due = sunsetDue(real, day("2027-02-08"));
		expect(due.map((row) => row.split(":")[0].slice(2))).toEqual(RETAINED);
		expect(due[0]).toContain("owner apmantza");
	});

	// Recurrence: a family whose model keeps finding defects must stay gated; a
	// recorded move restarts only that family's clock.
	it("restarts only the family whose model move found a defect", () => {
		const map = record([
			{ family: "read-guard", pr: 6100, date: "2027-01-15" },
		]);
		const due = sunsetDue(map, day("2027-02-08"));
		expect(due.map((row) => row.split(":")[0].slice(2))).toEqual(
			RETAINED.filter((family) => family !== "read-guard"),
		);
		expect(sunsetDue(map, day("2027-03-16")).join("\n")).toContain(
			"read-guard: no model move found a defect since 2027-01-15 (due 2027-03-16)",
		);
	});

	it("never starts a family's clock before the record's own start", () => {
		const map = record([{ family: "read-guard", pr: 5, date: "2026-10-01" }]);
		expect(sunsetDue(map, day("2027-02-07"))).toEqual([]);
	});

	// Recurrence: gates fail closed. A record this cannot read must file the
	// tracking issue, not pass as "nothing due".
	const base = record().sunset;
	const move = (family: string, date: string) => ({ family, pr: 1, date });
	it.each([
		["no record", {}, "no sunset record"],
		[
			"a bad start date",
			{ sunset: { ...base, startedOn: "2026-13-45" } },
			"startedOn",
		],
		[
			"a start date in another format",
			{ sunset: { ...base, startedOn: "12/10/2026" } },
			"startedOn",
		],
		["a zero window", { sunset: { ...base, afterDays: 0 } }, "afterDays"],
		["no owner", { sunset: { ...base, owner: "" } }, "no owner"],
		[
			"moves that are no list",
			{ sunset: { ...base, defectFindingMoves: {} } },
			"not a list",
		],
		[
			"a move for a note-only family",
			{
				sunset: {
					...base,
					defectFindingMoves: [move("file-locks", "2027-01-01")],
				},
			},
			"no retained family",
		],
		[
			"a move with a bad date",
			{ sunset: { ...base, defectFindingMoves: [move("read-guard", "soon")] } },
			"read-guard move date",
		],
	])("refuses %s", (_label, map, message) => {
		expect(() => sunsetDue(map, day("2027-02-08"))).toThrow(message);
	});

	// Recurrence: the workflow's sunset step is the same script as the drift
	// step. A `--sunset` the entry ignored would run the drift report in its
	// place and pass, so a due family would never file the issue.
	it("routes --sunset to the sunset check and anything else to the drift report", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(main(["--sunset"], {}, day("2027-02-08"))).toBe(1);
		expect(log.mock.calls.join("\n")).toContain("## TLA+ family sunset");
		log.mockClear();
		githubReplies([]);
		expect(main([], { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "9" })).toBe(0);
		expect(log.mock.calls.join("\n")).toContain("## TLA+ nightly drift");
		expect(log.mock.calls.join("\n")).not.toContain("family sunset");
	});

	it("exits 1 and prints the due families when one is past its sunset, 0 otherwise", () => {
		const summary = join(
			setupTestEnvironment("pi-lens-tla-nightly-").tmpDir,
			"summary.md",
		);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const env = { GITHUB_STEP_SUMMARY: summary };
		expect(runSunset(env, day("2026-12-11"))).toBe(0);
		expect(readFileSync(summary, "utf8")).toContain(
			"No retained family is past its sunset.",
		);
		expect(runSunset(env, day("2027-02-08"))).toBe(1);
		const output = readFileSync(summary, "utf8");
		expect(output).toContain(
			"- session-lifecycle: no model move found a defect since 2026-12-10",
		);
		expect(log).toHaveBeenLastCalledWith(
			output.slice(output.lastIndexOf("## TLA+ family sunset")),
		);
	});
});
