// flake-shape: real-process-spawn — each case commits a planted test file to
// a throwaway git repo and runs the real check CLI (node + git + ast-grep
// children), so the rule YAML, the merge-base diff and the added-line filter
// all run for real; no in-process double can stand in for git diff output.
// #5856: the diff-scoped, advisory test-smell check.
//
// Real children: each case commits a planted or admitted test file to a
// throwaway git repo and runs the real CLI (`node
// scripts/test-smells/check-test-smells.mjs`) against the base commit, so
// the rule YAML, the diff scoping and the added-line filter all run for
// real. The spawned children are admitted through
// tests/support/real-spawn-observed.json (promotion queue), not a
// flake-shape baseline row.
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitExecFileSync } from "../support/git-fixture-env.js";
import { parseAddedLines } from "../../scripts/test-smells/check-test-smells.mjs";

const CHECK_SCRIPT = fileURLToPath(
	new URL("../../scripts/test-smells/check-test-smells.mjs", import.meta.url),
);

const HEADER = `import { expect, test } from "vitest";

`;

const CLEAN_FILE = `${HEADER}test("clean test", () => {
	const result = computeAnswer();
	expect(result).toBe(42);
});
`;

let root: string;
let baseSha: string;

function git(args: string[]): string {
	return gitExecFileSync("git", args, { cwd: root, encoding: "utf8" })
		.toString()
		.trim();
}

/** Commit the planted content as the only change since the base, then run
 * the real check CLI against the base commit from the fixture repo. */
function plantAndRun(content: string): string {
	writeFileSync(path.join(root, "tests", "smell.test.ts"), content);
	git(["add", "tests/smell.test.ts"]);
	git(["commit", "-q", "-m", "plant"]);
	return execFileSync(process.execPath, [CHECK_SCRIPT, "--base", baseSha], {
		cwd: root,
		encoding: "utf8",
		timeout: 120_000,
	}).toString();
}

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "pi-lens-smell-fixture-"));
	mkdirSync(path.join(root, "tests"));
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.name", "fixture"]);
	git(["config", "user.email", "test@example.com"]);
	writeFileSync(path.join(root, "tests", "clean.test.ts"), CLEAN_FILE);
	git(["add", "tests/clean.test.ts"]);
	git(["commit", "-q", "-m", "base"]);
	baseSha = git(["rev-parse", "HEAD"]);
}, 60_000);

afterAll(() => {
	if (root) rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("parseAddedLines", () => {
	it("counts added lines per hunk, including a single-line hunk", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"index 0000000..1111111 100644",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -1,3 +1,5 @@",
			" context",
			"+added one",
			"+added two",
			" context two",
			"- deleted line",
			"@@ -5 +7 @@",
			"+only",
		].join("\n");
		const added = parseAddedLines(diff);
		expect([...(added.get("tests/a.test.ts") ?? [])]).toEqual([2, 3, 7]);
	});

	it("reports no added lines for a context-only hunk", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -1,2 +1,2 @@",
			" context",
			" context two",
		].join("\n");
		expect(parseAddedLines(diff).get("tests/a.test.ts")?.size).toBe(0);
	});
});

describe("T1 no assertion", () => {
	it("reds on a planted test with no assertion", () => {
		const out = plantAndRun(
			`${HEADER}test("no assertion", () => {
	const value = computeAnswer();
});
`,
		);
		expect(out).toContain("tests/smell.test.ts:3 test-no-assertion");
		expect(out).toMatch(/\d+ advisory smell hit\(s\)/);
	});

	it("not this if: the callback delegates to a named assert helper", () => {
		const out = plantAndRun(
			`${HEADER}test("delegates to helper", () => {
	assertOutcome(computeAnswer());
});
`,
		);
		expect(out).not.toContain("test-no-assertion");
		expect(out).toContain("no smell hits on added test lines");
	});
});

describe("T2 tautology on the test's own setup", () => {
	it("reds on toBe(true) asserted on a value the test set to true", () => {
		const out = plantAndRun(
			`${HEADER}test("own setup", () => {
	let flag = false;
	flag = true;
	expect(flag).toBe(true);
});
`,
		);
		expect(out).toContain("tests/smell.test.ts:3 test-tautology-own-setup");
	});

	it("not this if: the asserted value comes from production code", () => {
		const out = plantAndRun(
			`${HEADER}test("production value", () => {
	const ok = runThing();
	expect(ok).toBe(true);
});
`,
		);
		expect(out).not.toContain("test-tautology-own-setup");
		expect(out).toContain("no smell hits on added test lines");
	});
});

describe("T6 smoke-only assertions", () => {
	it("reds on a test whose only assertion is a smoke form", () => {
		const out = plantAndRun(
			`${HEADER}test("smoke only", () => {
	const x = makeThing();
	expect(x).toBeDefined();
});
`,
		);
		expect(out).toContain("tests/smell.test.ts:3 test-smoke-only-assertion");
	});

	it("not this if: the test makes one substantive assertion too", () => {
		const out = plantAndRun(
			`${HEADER}test("smoke plus real", () => {
	const x = makeThing();
	expect(x).toBeDefined();
	expect(x.value).toBe(42);
});
`,
		);
		expect(out).not.toContain("test-smoke-only-assertion");
		expect(out).toContain("no smell hits on added test lines");
	});
});

describe("diff scoping", () => {
	it("reports nothing when the diff adds only a clean test", () => {
		const out = plantAndRun(CLEAN_FILE);
		expect(out).toContain("no smell hits on added test lines");
	});

	it("ignores smells that were already in the base", () => {
		// Put the smell into the base itself, then touch the same file with an
		// added line that is not a smell: the file is in the diff, so the line
		// filter (not just the file list) must keep the old hit out.
		writeFileSync(
			path.join(root, "tests", "old-smell.test.ts"),
			`${HEADER}test("old smoke", () => {
		expect(makeThing()).toBeDefined();
	});
`,
		);
		git(["add", "tests/old-smell.test.ts"]);
		git(["commit", "-q", "-m", "old smell in base"]);
		const baseWithSmell = git(["rev-parse", "HEAD"]);
		const file = path.join(root, "tests", "old-smell.test.ts");
		appendFileSync(file, `// touch so the file is in the diff\n`);
		git(["add", "tests/old-smell.test.ts"]);
		git(["commit", "-q", "-m", "touch"]);
		const out = execFileSync(
			process.execPath,
			[CHECK_SCRIPT, "--base", baseWithSmell],
			{ cwd: root, encoding: "utf8", timeout: 120_000 },
		).toString();
		expect(out).toContain("no smell hits on added test lines");
	});
});
