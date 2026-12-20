import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeKeywordPlacementMessage,
	lintCloseKeywordPlacement,
	titleRefsBodyCloses,
	titleRefsBodyClosesMessage,
} from "../../scripts/check-close-keywords.mjs";
import {
	lintLocalPrBody,
	lintPullRequestEvent,
} from "../../scripts/check-pr-body.mjs";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("close-keyword placement (#2640)", () => {
	it("rejects the #2610 incident pair", () => {
		const result = lintCloseKeywordPlacement(
			'test: rename legacy "should" test names to behavior statements (closes #2602)',
			"Summary: rename legacy should test names to behavior statements.",
		);
		expect(result).toMatchObject({ valid: false, missingBodyIssues: [2602] });
	});

	it("accepts the incident after adding the body keyword", () => {
		expect(
			lintCloseKeywordPlacement(
				'test: rename legacy "should" test names to behavior statements (closes #2602)',
				"Summary: rename legacy should test names to behavior statements.\n\nCloses #2602.",
			).valid,
		).toBe(true);
	});

	it("does not require a body keyword for a title without a close keyword", () => {
		expect(
			lintCloseKeywordPlacement(
				"fix(build): isolate build:dist's tsc npx spawn like esbuild's (#2593)",
				"Use `closes #2593` only as an example.",
			),
		).toMatchObject({ valid: true, titleIssues: [] });
		expect(
			lintCloseKeywordPlacement(
				"refactor: preserve merge-train behavior (refs #2591)",
				"",
			),
		).toMatchObject({ valid: true, titleIssues: [] });
	});

	it("refuses a title that names a body-closed issue without (closes #N) (#6371)", () => {
		expect(
			titleRefsBodyCloses(
				"fix(env): read test-only seams through one gated seam (refs #6008)",
				"Summary.\n\nCloses #6008",
			),
		).toEqual([6008]);
		expect(titleRefsBodyClosesMessage([6008])).toContain(
			"PR title names #6008 while the body closes #6008",
		);
		expect(titleRefsBodyClosesMessage([6008])).toContain("(closes #6008)");
		expect(
			titleRefsBodyCloses(
				"fix(env): read test-only seams through one gated seam (closes #6008)",
				"Summary.\n\nCloses #6008",
			),
		).toEqual([]);
		expect(
			titleRefsBodyCloses("fix: x (Closes #6008)", "Summary.\n\nCloses #6008"),
		).toEqual([]);
	});

	it("refuses every other title spelling of a body-closed issue (#6402 F2)", () => {
		for (const title of [
			"fix: x (refs: #6008)",
			"fix: x (refs:#6008)",
			"fix: x (refs #1 and #6008)",
			"fix: x (refs #1; #6008)",
			"fix: x (ref #6008)",
			"fix: x (fixes #6008)",
			"fix: x closes #6008",
			"fix: x (refs #6008) (closes #6008)",
		]) {
			expect(titleRefsBodyCloses(title, "Summary.\n\nCloses #6008")).toEqual([
				6008,
			]);
		}
	});

	it("passes a title that names no issue the body closes (#6402 F2)", () => {
		expect(
			titleRefsBodyCloses("fix: x (refs #1)", "Summary.\n\nCloses #6008"),
		).toEqual([]);
		expect(titleRefsBodyCloses("fix: x", "Summary.\n\nCloses #6008")).toEqual(
			[],
		);
	});

	it("reports every issue in a title refs list (#6371)", () => {
		expect(
			titleRefsBodyCloses(
				"fix: repair syntax (refs #1, #2)",
				"Summary.\n\nCloses #2",
			),
		).toEqual([2]);
		expect(
			titleRefsBodyCloses(
				"fix: repair syntax (refs #1, #2, #3)",
				"Summary.\n\nCloses #3",
			),
		).toEqual([3]);
	});

	it("refuses omitting one body-closed issue beside another it names (#6402 F2)", () => {
		expect(
			titleRefsBodyCloses(
				"fix: repair syntax (closes #1)",
				"Summary.\n\nCloses #1. Closes #2.",
			),
		).toEqual([2]);
		expect(
			titleRefsBodyCloses(
				"fix: repair syntax (closes #1) (closes #2)",
				"Summary.\n\nCloses #1. Closes #2.",
			),
		).toEqual([]);
	});

	it("ignores close keywords in code blocks when comparing title refs (#6371)", () => {
		const title = "fix: document syntax (refs #6008)";
		for (const body of [
			"Summary.\n\n~~~text\nCloses #6008\n~~~",
			"Summary.\n\nExample `Closes #6008`.",
			"Summary.\n\n```text\nCloses #6008\n```",
		]) {
			expect(titleRefsBodyCloses(title, body)).toEqual([]);
		}
		expect(titleRefsBodyCloses(title, "Summary.\n\nCloses #6008")).toEqual([
			6008,
		]);
	});

	it("does not strip indented code, so an indented close still closes (#6402 F1)", () => {
		expect(
			titleRefsBodyCloses(
				"fix: x (refs #6008)",
				"Summary.\n\n    Closes #6008",
			),
		).toEqual([6008]);
		expect(
			titleRefsBodyCloses(
				"fix: x (closes #6008)",
				"Summary line\n    Closes #6008\nDone.",
			),
		).toEqual([]);
	});

	it("accepts a body keyword matching a title reference", () => {
		expect(
			lintCloseKeywordPlacement(
				"fix: address build issue (refs #2604)",
				"Closes #2604.",
			),
		).toMatchObject({ valid: true, titleIssues: [] });
	});

	it("reports each title issue missing from the body", () => {
		expect(
			lintCloseKeywordPlacement("fixes #1 and resolves #2", "Closes #1."),
		).toMatchObject({ valid: false, missingBodyIssues: [2] });
	});

	it("collects every issue in a title comma list", () => {
		expect(
			lintCloseKeywordPlacement("closes #1, #2", "Closes #1."),
		).toMatchObject({
			valid: false,
			titleIssues: [1, 2],
			missingBodyIssues: [2],
		});
	});

	it("handles supported syntax and word boundaries", () => {
		expect(lintCloseKeywordPlacement("FIXES: #7", "").valid).toBe(false);
		expect(lintCloseKeywordPlacement("resolved #7", "").valid).toBe(false);
		expect(lintCloseKeywordPlacement("discloses #1", "").valid).toBe(true);
	});

	it("scans title code formatting as GitHub does", () => {
		expect(
			lintCloseKeywordPlacement("docs: how `closes #1` works", ""),
		).toMatchObject({
			valid: false,
			missingBodyIssues: [1],
		});
	});

	it("explains the platform rule and every repair", () => {
		const message = closeKeywordPlacementMessage([2602, 2604]);
		expect(message).toContain(
			"GitHub only honours closing keywords in the PR body, never in the title",
		);
		expect(message).toContain("#2602");
		expect(message).toContain("Closes #2602.");
		expect(message).toContain("refs #2602");
		expect(message).toContain("#2604");
	});
});

describe("title/body close-keyword conflict callers (#6402 F4, F5)", () => {
	const BODY = "## Summary\n\nCloses #6008\n";
	const MESSAGE =
		"PR title names #6008 while the body closes #6008: name each in the title as (closes #6008) or change the body to Refs (#6371).";

	it("names a title/body close-keyword conflict in the local lint result (#6402 F4)", () => {
		const result = lintLocalPrBody(BODY, process.cwd(), () => "", {
			title: "fix: x (refs #6008)",
		});
		expect(result.valid).toBe(false);
		expect(result.errors).toContain(MESSAGE);
	});

	it("refuses a title/body close-keyword conflict through the CI event entry (#6402 F5)", async () => {
		vi.stubEnv("GITHUB_REPOSITORY", "o/r");
		vi.stubEnv("GITHUB_TOKEN", "t");
		vi.stubEnv("GITHUB_API_URL", "https://api.example");
		const api = vi.fn(async (url: string | URL | Request) => {
			const path = new URL(String(url)).pathname;
			if (path.includes("/files")) return new Response("[]", { status: 200 });
			if (path.includes("/issues/"))
				return new Response(JSON.stringify({ labels: [] }), { status: 200 });
			if (path.includes("/commits")) return new Response("[]", { status: 200 });
			return new Response(JSON.stringify({ body: BODY }), { status: 200 });
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = await lintPullRequestEvent(
				api,
				{
					pull_request: {
						number: 6008,
						body: BODY,
						title: "fix: x (refs #6008)",
					},
				},
				() => "",
			);
			expect(result.valid).toBe(false);
			expect(errors.mock.calls.flat().join("\n")).toContain(MESSAGE);
		} finally {
			errors.mockRestore();
		}
	});
});
