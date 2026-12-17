import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../scripts/upsert-tracking-issue.mjs";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";

// `gh` is injected, so nothing but this file owns these roots.
useTrackedTempDirs("pi-lens-upsert-");

function run(args: string[], existing: unknown[] = []) {
	const dir = setupTestEnvironment("pi-lens-upsert-").tmpDir;
	const body = join(dir, "body.md");
	writeFileSync(body, "body");
	const calls: string[][] = [];
	const out = main([...args, "--body-file", body], (call) => {
		calls.push(call);
		return call[1] === "list" ? JSON.stringify(existing) : "ok";
	});
	return {
		out,
		calls,
	};
}

/** The value a `gh` argv carries after `flag`, or undefined when it has no such flag. */
function flagValue(call: string[] | undefined, flag: string) {
	const index = call?.indexOf(flag) ?? -1;
	return index < 0 ? undefined : call?.[index + 1];
}

describe("upsert-tracking-issue.mjs", () => {
	// Recurrence prevented: the CLI maps `--title` and `--label` to the issue
	// lookup and to `gh issue create`. The fake `gh` answers the list call
	// whatever it was asked, so a swapped or dropped `--label` still created,
	// edited and closed "the" issue and no case below saw it: a nightly alert
	// would search and file under the wrong label (scripts/upsert-tracking-issue.mjs).
	it("sends the CLI's title and label to the lookup and to the create argv", () => {
		const created = run(["--title", "tracker", "--label", "area:tests"]);
		const list = created.calls.find((a) => a[1] === "list");
		const create = created.calls.find((a) => a[1] === "create");
		expect(flagValue(list, "--label")).toBe("area:tests");
		expect(flagValue(list, "--search")).toBe('"tracker" in:title');
		expect(flagValue(create, "--title")).toBe("tracker");
		expect(flagValue(create, "--label")).toBe("area:tests");
	});

	it("creates, updates with a recurrence comment, and closes through one argv seam", () => {
		const created = run(["--title", "tracker", "--label", "area:tests"]);
		expect(created.calls.some((a) => a[1] === "create")).toBe(true);

		const updated = run(
			["--title", "tracker", "--label", "area:tests", "--comment", "again"],
			[{ number: 7, title: "tracker" }],
		);
		expect(updated.calls.some((a) => a[1] === "edit")).toBe(true);
		expect(updated.calls.some((a) => a[1] === "comment")).toBe(true);

		const clean = run(
			[
				"--title",
				"tracker",
				"--label",
				"area:tests",
				"--clean",
				"--close-when-clean",
			],
			[{ number: 7, title: "tracker" }],
		);
		expect(clean.calls.some((a) => a[1] === "close")).toBe(true);

		const noClose = run(
			["--title", "tracker", "--label", "area:tests", "--clean"],
			[{ number: 7, title: "tracker" }],
		);
		expect(noClose.calls.some((a) => a[1] === "close")).toBe(false);
	});

	it("propagates the gh failure for the CLI to report", () => {
		const dir = setupTestEnvironment("pi-lens-upsert-failure-").tmpDir;
		const body = join(dir, "body.md");
		writeFileSync(body, "body");
		expect(() =>
			main(
				["--title", "tracker", "--label", "area:tests", "--body-file", body],
				() => {
					throw new Error("gh unavailable");
				},
			),
		).toThrow("gh unavailable");
	});
});

describe("upsert-tracking-issue.mjs --run-id (#6307 CR2)", () => {
	it("records the run id marker in the body written for a failing run", () => {
		const dir = setupTestEnvironment("pi-lens-upsert-run-id-").tmpDir;
		const body = join(dir, "body.md");
		writeFileSync(body, "failure report");
		let written = "";
		main(
			[
				"--title",
				"tracker",
				"--label",
				"area:tests",
				"--body-file",
				body,
				"--run-id",
				"12345",
			],
			(args) => {
				if (args[1] === "create") {
					const file = flagValue(args, "--body-file");
					if (file) written = readFileSync(file, "utf8");
				}
				return args[1] === "list" ? "[]" : "ok";
			},
		);
		expect(written).toContain("<!-- tracking-run id=12345 -->");
	});

	it("passes --run-id to the clean close check and refuses an older run", () => {
		const dir = setupTestEnvironment("pi-lens-upsert-run-id-clean-").tmpDir;
		const body = join(dir, "body.md");
		writeFileSync(body, "body");
		const calls: string[][] = [];
		main(
			[
				"--title",
				"tracker",
				"--label",
				"area:tests",
				"--body-file",
				body,
				"--clean",
				"--close-when-clean",
				"--run-id",
				"100",
			],
			(args) => {
				calls.push(args);
				return args[1] === "list"
					? JSON.stringify([
							{
								number: 7,
								title: "tracker",
								body: "<!-- tracking-run id=200 -->",
							},
						])
					: "ok";
			},
		);
		expect(calls.some((args) => args[1] === "close")).toBe(false);
	});
});
