// #3878: nightly reports source drift without requiring note-only declarations.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";
import {
	run,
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

function githubReplies(previous: boolean, cap = false) {
	gh.exec.mockImplementation((_command: string, args: string[]) => {
		const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
		if (endpoint.includes("/actions/runs/2"))
			return JSON.stringify({ id: 2, created_at: "2026-12-10T02:00:00Z" });
		if (endpoint.includes("/actions/workflows/"))
			return JSON.stringify({
				workflow_runs: previous
					? [{ id: 1, created_at: "2026-12-09T02:00:00Z" }]
					: [],
			});
		if (endpoint.includes("/pulls/1/files"))
			return Array.from({ length: cap ? 3000 : 1 }, () =>
				JSON.stringify({ filename: "clients/installer/index.ts" }),
			).join("\n");
		if (endpoint.includes("/pulls?"))
			return JSON.stringify(
				endpoint.endsWith("page=1")
					? [
							{
								number: 1,
								merged_at: "2026-12-10T01:00:00Z",
								updated_at: "2026-12-10T01:00:00Z",
								base: { ref: "master" },
							},
						]
					: [],
			);
		throw new Error(`unexpected gh endpoint: ${endpoint}`);
	});
}

describe("nightly CLI reports through its real output sinks", () => {
	it.each([true, false])(
		"prints and stores the drift window (previous run: %s)",
		(previous) => {
			githubReplies(previous);
			const summary = join(
				setupTestEnvironment("pi-lens-tla-nightly-").tmpDir,
				"summary.md",
			);
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			run({
				GITHUB_REPOSITORY: "owner/repo",
				GITHUB_RUN_ID: "2",
				GITHUB_STEP_SUMMARY: summary,
			});
			const output = readFileSync(summary, "utf8");
			expect(output).toContain(
				"#1: file-locks (model: formal/file-locks/); clients/installer/index.ts",
			);
			expect(output).toContain(
				previous
					? "(2026-12-09T02:00:00Z, 2026-12-10T02:00:00Z]"
					: "(2026-12-09T02:00:00.000Z, 2026-12-10T02:00:00Z] (bootstrap: previous UTC day)",
			);
			expect(log).toHaveBeenCalledWith(output);
		},
	);
	it("refuses a capped file listing instead of printing clean drift", () => {
		githubReplies(true, true);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(() =>
			run({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "2" }),
		).toThrow("PR #1 reaches the file API cap");
		expect(log).not.toHaveBeenCalled();
	});
	it("propagates a failed GitHub read instead of printing clean drift", () => {
		gh.exec.mockImplementation(() => {
			throw new Error("gh unavailable");
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(() =>
			run({ GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "2" }),
		).toThrow("gh unavailable");
		expect(log).not.toHaveBeenCalled();
	});
});
