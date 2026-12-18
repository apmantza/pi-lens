/**
 * Tests for the pure helpers behind scripts/notify-clean-signal-drift.mjs
 * (#594) — scripts/lib/drift-issue.mjs's `buildDriftIssueBody` and
 * `findDriftTrackingIssue`. Mirrors the repo pattern of testing script
 * helpers, not the scripts themselves (tests/scripts/clean-signal.test.ts):
 * shelling out to a live `gh` CLI is out of scope for a unit test, so
 * notify-clean-signal-drift.mjs's `gh` invocations are untested here (same
 * as scripts/backfill-github-releases.mjs's own `gh` calls elsewhere in this
 * repo).
 */

import { describe, expect, it } from "vitest";
import {
	buildDriftIssueBody,
	DRIFT_ISSUE_LABEL,
	DRIFT_ISSUE_TITLE,
	findDriftTrackingIssue,
	upsertTrackingIssue,
} from "../../scripts/lib/drift-issue.mjs";

describe("buildDriftIssueBody (#594)", () => {
	it("includes every warning, telemetry-only framing, and the finding count", () => {
		const body = buildDriftIssueBody({
			generatedAt: "2026-07-13T06:00:00.000Z",
			count: 2,
			warnings: [
				{
					lang: "typescript7",
					kind: "silent-not-marked",
					detail: "alive but silent on clean",
				},
				{
					lang: "python",
					kind: "marked-not-silent",
					detail: "marker too pessimistic",
				},
			],
		});
		expect(body).toContain("telemetry only");
		expect(body).toContain("never gates CI");
		expect(body).toContain("2 findings");
		expect(body).toContain("2026-07-13T06:00:00.000Z");
		expect(body).toContain("[silent-not-marked]");
		expect(body).toContain("`typescript7`");
		expect(body).toContain("alive but silent on clean");
		expect(body).toContain("[marked-not-silent]");
		expect(body).toContain("`python`");
		expect(body).toContain(
			"closed automatically once a nightly run finds no drift",
		);
	});

	it("uses singular 'finding' for a count of exactly one", () => {
		const body = buildDriftIssueBody({
			generatedAt: "2026-07-13T06:00:00.000Z",
			warnings: [{ lang: "yaml", kind: "silent-not-marked", detail: "detail" }],
		});
		expect(body).toContain("1 finding)");
		expect(body).not.toContain("1 findings");
	});

	it("tolerates a missing/malformed warnings array", () => {
		const body = buildDriftIssueBody({ generatedAt: "unknown-run" });
		expect(body).toContain("0 findings");
		expect(() =>
			buildDriftIssueBody(undefined as unknown as { warnings: never[] }),
		).not.toThrow();
	});

	it("appends the workflow run URL only when provided", () => {
		const withUrl = buildDriftIssueBody(
			{ generatedAt: "t", warnings: [] },
			{ runUrl: "https://github.com/apmantza/pi-lens/actions/runs/123" },
		);
		expect(withUrl).toContain(
			"Workflow run: https://github.com/apmantza/pi-lens/actions/runs/123",
		);

		const withoutUrl = buildDriftIssueBody({ generatedAt: "t", warnings: [] });
		expect(withoutUrl).not.toContain("Workflow run:");
	});
});

describe("findDriftTrackingIssue (#594)", () => {
	it("finds a tracker beyond the first 20 label-matched issues", () => {
		const issues = Array.from({ length: 20 }, (_, number) => ({
			number,
			title: `unrelated-${number}`,
		}));
		issues.push({ number: 21, title: DRIFT_ISSUE_TITLE });
		let listArgs: string[] = [];
		const result = upsertTrackingIssue({
			title: DRIFT_ISSUE_TITLE,
			label: DRIFT_ISSUE_LABEL,
			body: "body",
			bodyFile: "/tmp/body.md",
			gh: (args) => {
				if (args[1] === "list") listArgs = args;
				return JSON.stringify(issues);
			},
		});
		expect(result).toEqual({ action: "updated", issueNumber: 21 });
		expect(listArgs).toEqual([
			"issue",
			"list",
			"--state",
			"open",
			"--label",
			DRIFT_ISSUE_LABEL,
			"--search",
			`"${DRIFT_ISSUE_TITLE}" in:title`,
			"--json",
			"number,title",
			"--limit",
			"100",
		]);
	});

	// Recurrence (verify r2 N1 on #6260): GitHub issue search returns nothing for
	// an unquoted title shaped `Name (word): rest`, so the grammar-health
	// tracker was never found and every red night filed a new issue. A real
	// `gh issue list --search` on closed #6035 `Known gaps (p3): archive 6`:
	// unquoted -> [], quoted phrase -> [6035]. The phrase is quoted, `"` is
	// backslash-escaped (a real search of #5873's quoted title finds it), and
	// the exact-title match after the search still decides which issue it is.
	it.each([
		[
			"the grammar-health title",
			"Grammar health (nightly): a scheduled job failed or was cancelled",
			'"Grammar health (nightly): a scheduled job failed or was cancelled" in:title',
		],
		[
			"the install-smoke title",
			"install-smoke: a scheduled job failed or was cancelled",
			'"install-smoke: a scheduled job failed or was cancelled" in:title',
		],
		[
			"a title with a double quote",
			'lsp_navigation uses array-valued "type"; GitHub',
			'"lsp_navigation uses array-valued \\"type\\"; GitHub" in:title',
		],
	])("searches the quoted title phrase: %s", (_label, title, search) => {
		let listArgs: string[] = [];
		const result = upsertTrackingIssue({
			title,
			label: DRIFT_ISSUE_LABEL,
			body: "body",
			bodyFile: "/tmp/body.md",
			gh: (args) => {
				if (args[1] === "list") listArgs = args;
				// A near-miss title shares the phrase; only the exact one is chosen.
				return JSON.stringify([
					{ number: 1, title: ` (older)` },
					{ number: 2, title },
				]);
			},
		});
		expect(listArgs[listArgs.indexOf("--search") + 1]).toBe(search);
		expect(result).toEqual({ action: "updated", issueNumber: 2 });
	});

	it("finds the tracking issue by exact title match among label-filtered issues", () => {
		const issues = [
			{ number: 10, title: "some unrelated open issue" },
			{ number: 42, title: DRIFT_ISSUE_TITLE },
		];
		const found = findDriftTrackingIssue(issues);
		expect(found).toEqual({ number: 42, title: DRIFT_ISSUE_TITLE });
	});

	it("returns null when no issue matches the fixed title", () => {
		expect(
			findDriftTrackingIssue([{ number: 1, title: "unrelated" }]),
		).toBeNull();
	});

	it("tolerates null/undefined/empty issue lists", () => {
		expect(findDriftTrackingIssue(null)).toBeNull();
		expect(findDriftTrackingIssue(undefined)).toBeNull();
		expect(findDriftTrackingIssue([])).toBeNull();
	});

	// #2613 review S2/T3: generalized to take an explicit title so a second
	// consumer (scripts/lib/install-smoke-drift.mjs) reuses this ONE finder
	// instead of a second title-matching copy. The single-arg form above
	// (this module's OWN DRIFT_ISSUE_TITLE) must keep working unchanged.
	it("matches an EXPLICIT title, ignoring this module's own DRIFT_ISSUE_TITLE", () => {
		const issues = [
			{ number: 1, title: DRIFT_ISSUE_TITLE },
			{
				number: 2,
				title: "install-smoke: pi-coding-agent@latest install drift detected",
			},
		];
		expect(
			findDriftTrackingIssue(
				issues,
				"install-smoke: pi-coding-agent@latest install drift detected",
			),
		).toEqual({
			number: 2,
			title: "install-smoke: pi-coding-agent@latest install drift detected",
		});
	});

	// The nightly job finds and closes its live tracker by this title; a rename
	// would leave that issue orphaned and file a duplicate (#5177 review F1).
	it("keeps the live tracker's title fixed", () => {
		expect(DRIFT_ISSUE_TITLE).toBe("nightly: silentOnClean drift detected");
	});
});

describe("upsertTrackingIssue run ordering (#6307 CR2)", () => {
	const existingWith = (body: string) => [
		{ number: 7, title: "tracker", body },
	];
	const marker = (id: string) => `<!-- tracking-run id=${id} -->`;

	it("refuses to close a tracker whose body records a newer run than the clean verdict", () => {
		const calls: string[][] = [];
		const result = upsertTrackingIssue({
			title: "tracker",
			label: DRIFT_ISSUE_LABEL,
			clean: true,
			closeWhenClean: true,
			runId: "100",
			gh: (args) => {
				calls.push(args);
				return args[1] === "list"
					? JSON.stringify(existingWith(`Run\n${marker("200")}`))
					: "ok";
			},
		});
		expect(result).toEqual({ action: "no-action" });
		expect(calls.some((args) => args[1] === "close")).toBe(false);
		expect(calls.find((args) => args[1] === "list")).toEqual(
			expect.arrayContaining(["number,title,body"]),
		);
	});

	it("closes when the clean verdict's run is newer than the recorded run", () => {
		const calls: string[][] = [];
		const result = upsertTrackingIssue({
			title: "tracker",
			label: DRIFT_ISSUE_LABEL,
			clean: true,
			closeWhenClean: true,
			runId: "200",
			gh: (args) => {
				calls.push(args);
				return args[1] === "list"
					? JSON.stringify(existingWith(`Run\n${marker("100")}`))
					: "ok";
			},
		});
		expect(result).toEqual({ action: "closed", issueNumber: 7 });
		expect(calls.some((args) => args[1] === "close")).toBe(true);
	});

	it("refuses to close when the recorded run id equals the clean verdict's run", () => {
		const calls: string[][] = [];
		const result = upsertTrackingIssue({
			title: "tracker",
			label: DRIFT_ISSUE_LABEL,
			clean: true,
			closeWhenClean: true,
			runId: "200",
			gh: (args) => {
				calls.push(args);
				return args[1] === "list"
					? JSON.stringify(existingWith(`Run\n${marker("200")}`))
					: "ok";
			},
		});
		expect(result).toEqual({ action: "no-action" });
		expect(calls.some((args) => args[1] === "close")).toBe(false);
	});

	it("refuses to close a tracker whose body records no run id", () => {
		const calls: string[][] = [];
		const result = upsertTrackingIssue({
			title: "tracker",
			label: DRIFT_ISSUE_LABEL,
			clean: true,
			closeWhenClean: true,
			runId: "200",
			gh: (args) => {
				calls.push(args);
				return args[1] === "list"
					? JSON.stringify(existingWith("Run\nno marker here"))
					: "ok";
			},
		});
		expect(result).toEqual({ action: "no-action" });
		expect(calls.some((args) => args[1] === "close")).toBe(false);
	});
});
