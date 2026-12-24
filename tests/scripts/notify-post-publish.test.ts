// flake-shape: none — `main` runs against an injected `gh` function, the
// GitHub API boundary, and reads the body file the script writes.
/**
 * #6239 — a red post-publish check files a p1 issue.
 *
 * Recurrence: a published artifact that does not load. The release job cannot
 * undo a publish, so the only remedy it has is to tell the maintainer; a
 * notifier that stays quiet on a result it does not recognise would leave the
 * package unwitnessed again. The tracker seam is `upsertTrackingIssue`
 * (`scripts/lib/drift-issue.mjs`); these cases hold what this caller passes it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildPostPublishIssueBody,
	decidePostPublishAction,
	main,
	POST_PUBLISH_LABELS,
	postPublishIssueTitle,
} from "../../scripts/notify-post-publish.mjs";
import { collectFacts, judge } from "../../scripts/post-publish-check.mjs";

type Call = { args: string[]; body?: string };

/** A `gh` that records every call and reads each `--body-file` when it is passed. */
function fakeGh(existing: Array<{ number: number; title: string }> = []) {
	const calls: Call[] = [];
	const gh = (args: string[]): string => {
		const i = args.indexOf("--body-file");
		calls.push({
			args,
			body: i >= 0 ? readBody(args[i + 1]) : undefined,
		});
		return args[0] === "issue" && args[1] === "list"
			? JSON.stringify(existing)
			: "";
	};
	return { gh, calls };
}
const readBody = (file: string) => fs.readFileSync(file, "utf8");
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0))
		fs.rmSync(d, { recursive: true, force: true });
});

const RUN_ENV = {
	GITHUB_SERVER_URL: "https://github.com",
	GITHUB_REPOSITORY: "apmantza/pi-lens",
	GITHUB_RUN_ID: "123456",
};
const run = (result: string, version = "4.6.3") => ({
	...RUN_ENV,
	POST_PUBLISH_RESULT: result,
	PUBLISHED_VERSION: version,
});
const scratch = () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-notify-pp-"));
	dirs.push(d);
	return d;
};
const verbs = (calls: Call[]) => calls.map((c) => c.args.slice(0, 2).join(" "));

describe("notify-post-publish (#6239)", () => {
	// The planted failure, end to end: a published package that installs and
	// does not load turns the check red, the matrix result is `failure`, and
	// the notifier opens a p1 issue naming the version and the run.
	it("files a p1 issue for a planted load failure", () => {
		const work = scratch();
		const facts = collectFacts({
			pm: "bun",
			version: "4.6.3",
			pi: "/tools/pi",
			work,
			run: (command, args) => {
				if (command === "git") return { status: 0, stdout: "", stderr: "" };
				if (command === "npm" && args[0] === "view")
					return { status: 0, stdout: "4.6.3\n", stderr: "" };
				if (args[0] === "install") {
					// What pi's installer leaves behind: the published version.
					const dir = path.join(
						work,
						"home/.pi/agent/npm/node_modules/pi-lens",
					);
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(
						path.join(dir, "package.json"),
						JSON.stringify({ version: "4.6.3" }),
					);
					return { status: 0, stdout: "Installed\n", stderr: "" };
				}
				if (args[0]?.endsWith("install-cell.mjs"))
					return { status: 0, stdout: "PASS\n", stderr: "" };
				return args[0] === "list"
					? { status: 0, stdout: "  npm:pi-lens@4.6.3\n", stderr: "" }
					: { status: 1, stdout: "pi-exit: code=1 signal=null\n", stderr: "" };
			},
		});
		const failing = judge("4.6.3", facts)
			.filter((o) => !o.ok)
			.map((o) => o.name);
		expect(failing).toEqual(["pi-loads"]);
		const red = failing.length > 0;

		const { gh, calls } = fakeGh();
		const result = main(run(red ? "failure" : "success"), gh);

		expect(result.action).toBe("created");
		expect(verbs(calls)).toEqual(["issue list", "issue create"]);
		const create = calls[1];
		expect(create.args).toContain(postPublishIssueTitle("4.6.3"));
		expect(create.args[create.args.indexOf("--label") + 1]).toBe(
			"priority:p1,area:installer",
		);
		expect(create.body).toContain("pi-lens@4.6.3");
		expect(create.body).toContain(
			"https://github.com/apmantza/pi-lens/actions/runs/123456",
		);
		// The tracker lookup carries the same labels, so it finds only p1 issues.
		const list = calls[0].args;
		expect(list[list.indexOf("--label") + 1]).toBe(POST_PUBLISH_LABELS);
	});

	it("names a registry timeout as a timeout, not an install failure", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes", "post-publish-outcome-npm");
		fs.mkdirSync(outcomes, { recursive: true });
		fs.writeFileSync(
			path.join(outcomes, "post-publish-outcome.json"),
			JSON.stringify({
				pm: "npm",
				version: "4.6.3",
				outcome: "registry-timeout",
			}),
		);
		const { gh, calls } = fakeGh();
		const result = main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "outcomes"),
			},
			gh,
		);
		expect(result.action).toBe("created");
		const create = calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain("Registry timeout");
		expect(create?.body).toContain("not an install failure");
	});

	it("names a registry timeout in the refresh comment too", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes", "post-publish-outcome-pnpm");
		fs.mkdirSync(outcomes, { recursive: true });
		fs.writeFileSync(
			path.join(outcomes, "post-publish-outcome.json"),
			JSON.stringify({ pm: "pnpm", outcome: "registry-timeout" }),
		);
		const { gh, calls } = fakeGh([
			{ number: 77, title: postPublishIssueTitle("4.6.3") },
		]);
		const result = main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "outcomes"),
			},
			gh,
		);
		expect(result).toEqual({ action: "updated", issueNumber: 77 });
		expect(calls[2].args.join(" ")).toContain("Registry timeout in: pnpm");
	});

	// Verify r3 F7: the refresh comment carries the registry-error wording too.
	it("names a registry query error in the refresh comment too", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes", "post-publish-outcome-bun");
		fs.mkdirSync(outcomes, { recursive: true });
		fs.writeFileSync(
			path.join(outcomes, "post-publish-outcome.json"),
			JSON.stringify({ pm: "bun", outcome: "registry-error" }),
		);
		const { gh, calls } = fakeGh([
			{ number: 77, title: postPublishIssueTitle("4.6.3") },
		]);
		const result = main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "outcomes"),
			},
			gh,
		);
		expect(result).toEqual({ action: "updated", issueNumber: 77 });
		expect(calls[2].args.join(" ")).toContain("Registry query error in: bun");
		expect(calls[2].args.join(" ")).not.toContain("Registry timeout in:");
	});

	it("names a registry query error as its own failure, not a timeout", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes", "post-publish-outcome-bun");
		fs.mkdirSync(outcomes, { recursive: true });
		fs.writeFileSync(
			path.join(outcomes, "post-publish-outcome.json"),
			JSON.stringify({
				pm: "bun",
				version: "4.6.3",
				outcome: "registry-error",
			}),
		);
		const { gh, calls } = fakeGh();
		main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "outcomes"),
			},
			gh,
		);
		const create = calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain("Registry query error");
		expect(create?.body).toContain("bun");
		expect(create?.body).not.toContain("Registry timeout");
		expect(create?.body).not.toContain("not an install failure");
	});

	it("names only a known package manager from an outcome file, never injected markdown", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes", "post-publish-outcome-npm");
		fs.mkdirSync(outcomes, { recursive: true });
		fs.writeFileSync(
			path.join(outcomes, "post-publish-outcome.json"),
			JSON.stringify({
				pm: "**injected [link](http://x)**, npm",
				version: "4.6.3",
				outcome: "registry-timeout",
			}),
		);
		const { gh, calls } = fakeGh();
		main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "outcomes"),
			},
			gh,
		);
		const create = calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain("before the install ran in unknown.");
		expect(create?.body).not.toContain("injected");
	});

	it("files the issue from the matrix result when the outcome directory is absent", () => {
		const root = scratch();
		const { gh, calls } = fakeGh();
		const result = main(
			{
				...run("failure"),
				POST_PUBLISH_OUTCOMES_DIR: path.join(root, "missing"),
			},
			gh,
		);
		expect(result.action).toBe("created");
		const create = calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain("pi-lens@4.6.3");
		expect(create?.body).not.toContain("Registry timeout");
	});

	it("still files the issue and emits one bounded record for a malformed outcome file", () => {
		const root = scratch();
		const outcomes = path.join(root, "outcomes");
		// A deep artifact path makes the unclipped record exceed the bound, so
		// the test proves the line is clipped rather than only emitted.
		const nested = path.join(
			outcomes,
			...Array.from({ length: 8 }, () => "d".repeat(60)),
		);
		fs.mkdirSync(nested, { recursive: true });
		fs.writeFileSync(
			path.join(nested, "post-publish-outcome-npm.json"),
			"{ not json",
		);
		const errors: string[] = [];
		const originalError = console.error;
		console.error = (...a: unknown[]) => void errors.push(a.join(" "));
		let result: { action: string } | undefined;
		try {
			const { gh, calls } = fakeGh();
			result = main(
				{
					...run("failure"),
					POST_PUBLISH_OUTCOMES_DIR: outcomes,
				},
				gh,
			);
			expect(calls.some((c) => c.args[1] === "create")).toBe(true);
		} finally {
			console.error = originalError;
		}
		expect(result?.action).toBe("created");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain(
			"[notify-post-publish] skipped unreadable outcome file ",
		);
		expect(errors[0].length).toBeLessThan(360);
	});

	it("refreshes the open issue for the same version instead of filing a second", () => {
		const { gh, calls } = fakeGh([
			{ number: 77, title: postPublishIssueTitle("4.6.3") },
			{ number: 78, title: postPublishIssueTitle("4.6.2") },
		]);
		const result = main(run("failure"), gh);
		expect(result).toEqual({ action: "updated", issueNumber: 77 });
		expect(verbs(calls)).toEqual(["issue list", "issue edit", "issue comment"]);
		expect(calls[2].args).toContain("77");
		expect(calls[2].args.join(" ")).toContain("Still red");
	});

	it("opens a new issue for a different version", () => {
		const { gh, calls } = fakeGh([
			{ number: 78, title: postPublishIssueTitle("4.6.2") },
		]);
		expect(main(run("failure"), gh).action).toBe("created");
		expect(verbs(calls)).toContain("issue create");
	});

	it("does nothing on a passing check", () => {
		const { gh, calls } = fakeGh();
		expect(main(run("success"), gh)).toEqual({ action: "no-action" });
		expect(calls).toEqual([]);
	});

	// Fail closed: only the literal `success` is clean. A result nobody planned
	// for must file, never read as a pass.
	it.each([
		"failure",
		"cancelled",
		"skipped",
		"",
		"Success",
		"success ",
		"passed",
		"neutral",
	])("files an issue for the result %j", (result) => {
		expect(decidePostPublishAction(result)).toBe("file");
		const { gh, calls } = fakeGh();
		expect(main(run(result), gh).action).toBe("created");
		expect(verbs(calls)).toContain("issue create");
	});

	it("files for a missing result variable rather than reading it as clean", () => {
		const { gh, calls } = fakeGh();
		const env = { ...RUN_ENV, PUBLISHED_VERSION: "4.6.3" };
		expect(main(env, gh).action).toBe("created");
		expect(verbs(calls)).toContain("issue create");
	});

	it("names a version it cannot read instead of passing it to the title", () => {
		const { gh, calls } = fakeGh();
		main(run("failure", "4.6.3; rm -rf /"), gh);
		const create = calls.find((c) => c.args[1] === "create");
		expect(create?.args.join(" ")).not.toContain("rm -rf");
		expect(create?.args).toContain(
			postPublishIssueTitle("(unreadable version)"),
		);
	});

	it("lets a gh failure through, so the job goes red", () => {
		const gh = () => {
			throw new Error("gh: HTTP 403");
		};
		expect(() => main(run("failure"), gh)).toThrow(/HTTP 403/);
	});

	it("tells the reader what to do and that nothing closes the issue", () => {
		const body = buildPostPublishIssueBody({
			version: "4.6.3",
			result: "failure",
			runUrl: null,
		});
		expect(body).toContain("docs/pi-lens-release.md");
		expect(body).toContain("not closed automatically");
		expect(body).not.toContain("Workflow run:");
	});
});
