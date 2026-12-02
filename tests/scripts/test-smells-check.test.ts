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
// the static flake-shape census, its reasoned admission and the
// wall-clock lane; the observed promotion queue must not duplicate it.
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	cpSync,
	symlinkSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
function plantAndRun(
	content: string,
	name = "smell.test.ts",
	script = CHECK_SCRIPT,
	auditDisabled = true,
): string {
	writeFileSync(path.join(root, "tests", name), content);
	git(["add", `tests/${name}`]);
	git(["commit", "-q", "-m", "plant"]);
	return execFileSync(
		process.execPath,
		[script, "--base", baseSha, ...(auditDisabled ? ["--audit-disabled"] : [])],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 120_000,
		},
	).toString();
}

beforeEach(() => {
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

afterEach(() => {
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

	it("treats an added line that prints as '+++ ...' as content, not a header", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -0,0 +1,3 @@",
			"+first",
			"+++ counter;",
			"+third",
		].join("\n");
		const added = parseAddedLines(diff);
		expect([...added.keys()]).toEqual(["tests/a.test.ts"]);
		expect([...(added.get("tests/a.test.ts") ?? [])]).toEqual([1, 2, 3]);
	});

	it("keeps '++ b/x' and '++ /dev/null' content lines under the current file", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -0,0 +1,2 @@",
			"+++ b/tests/other.test.ts",
			"+++ /dev/null",
			"@@ -9 +10 @@",
			"+after",
		].join("\n");
		const added = parseAddedLines(diff);
		expect([...added.keys()]).toEqual(["tests/a.test.ts"]);
		expect([...(added.get("tests/a.test.ts") ?? [])]).toEqual([1, 2, 10]);
	});

	it("does not move the position on a '\\ No newline' marker", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -1 +1 @@",
			"-old",
			"\\ No newline at end of file",
			"+new",
			"\\ No newline at end of file",
			"@@ -5 +5 @@",
			"+later",
			"",
		].join("\n");
		expect([...(parseAddedLines(diff).get("tests/a.test.ts") ?? [])]).toEqual([
			1, 5,
		]);
	});

	// V4-1 (#5890 verify r4): deleting `inHunk = false` in the `diff --git`
	// branch kept every test green. Without it, the second file's `+++ b/`
	// header counts as hunk content, and that file's added lines disappear.
	it("leaves the hunk at diff --git, so the next file's headers are not content", () => {
		const diff = [
			"diff --git a/tests/a.test.ts b/tests/a.test.ts",
			"index 0000000..1111111 100644",
			"--- a/tests/a.test.ts",
			"+++ b/tests/a.test.ts",
			"@@ -1 +1,2 @@",
			"-old",
			"+new one",
			"+new two",
			"diff --git a/tests/b.test.ts b/tests/b.test.ts",
			"index 2222222..3333333 100644",
			"--- a/tests/b.test.ts",
			"+++ b/tests/b.test.ts",
			"@@ -3,2 +5,2 @@",
			" context",
			"+added in b",
		].join("\n");
		expect(parseAddedLines(diff)).toEqual(
			new Map([
				["tests/a.test.ts", new Set([1, 2])],
				["tests/b.test.ts", new Set([6])],
			]),
		);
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

describe("--base=<ref> argument form (N2)", () => {
	it("accepts --base=<sha> and scans the same diff as --base <sha>", () => {
		writeFileSync(
			path.join(root, "tests", "smell.test.ts"),
			`${HEADER}test("no assertion", () => {
	computeAnswer();
});
`,
		);
		git(["add", "tests/smell.test.ts"]);
		git(["commit", "-q", "-m", "plant"]);
		const out = execFileSync(
			process.execPath,
			[CHECK_SCRIPT, `--base=${baseSha}`, "--audit-disabled"],
			{ cwd: root, encoding: "utf8", timeout: 120_000 },
		).toString();
		expect(out).toContain("tests/smell.test.ts:3 test-no-assertion");
	});
});

describe("T2 tautology on the test's own setup", () => {
	it("reds on toBe(true) asserted on a value the test set to true", () => {
		const out = plantAndRun(
			`${HEADER}test("own setup", () => {
	const flag = true;
	expect(flag).toBe(true);
});
`,
		);
		expect(out).toContain("tests/smell.test.ts:3 test-tautology-own-setup");
	});

	it("not this if: an async flag is set true by the code under test (N1)", () => {
		const out = plantAndRun(
			`${HEADER}test("async flag", async () => {
	let settled = false;
	delay().then(() => {
		settled = true;
	});
	await tick();
	expect(settled).toBe(true);
});
`,
		);
		expect(out).not.toContain("test-tautology-own-setup");
		expect(out).toContain("no smell hits on added test lines");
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
			[CHECK_SCRIPT, "--base", baseWithSmell, "--audit-disabled"],
			{ cwd: root, encoding: "utf8", timeout: 120_000 },
		).toString();
		expect(out).toContain("no smell hits on added test lines");
	});
});

// Recurrences F1, F3/CR1 and CR4: drive the real diff and YAML rules.
describe("review regression plants", () => {
	it("scans a git-quoted non-ASCII filename", () => {
		expect(
			plantAndRun('test("unicode", () => { run(); });', "smörgås.test.ts"),
		).toContain("test-no-assertion");
	});
	it("reports a smoke assertion added inside an existing test", () => {
		writeFileSync(
			path.join(root, "tests", "existing.test.ts"),
			'test("existing", () => {\n const x = run();\n});\n',
		);
		git(["add", "."]);
		git(["commit", "-qm", "existing"]);
		baseSha = git(["rev-parse", "HEAD"]);
		expect(
			plantAndRun(
				'test("existing", () => {\n const x = run();\n expect(x).toBeDefined();\n});\n',
				"existing.test.ts",
			),
		).toContain("test-smoke-only-assertion");
	});
	it("excludes substantive assertions with a message", () => {
		expect(
			plantAndRun(
				'test("message", () => { expect(x).toBeDefined(); expect(x, "reason").toBe(42); });',
			),
		).not.toContain("test-smoke-only-assertion");
	});
	it("recognizes soft assertions and member expect calls", () => {
		const out = plantAndRun(
			'test("soft", () => { expect.soft(x).toBe(42); });\n' +
				'test("soft message", () => { expect.soft(x, "reason").toBe(42); });\n' +
				'test("member", () => { probe.expect(x).toBe(42); });\n' +
				'test("member message", () => { probe.expect(x, "reason").toBe(42); });\n' +
				'test("smoke soft", () => { expect(x).toBeDefined(); expect.soft(x).toBe(42); });\n' +
				'test("smoke soft message", () => { expect(x).toBeDefined(); expect.soft(x, "reason").toBe(42); });\n' +
				'test("smoke member", () => { expect(x).toBeDefined(); probe.expect(x).toBe(42); });\n' +
				'test("smoke member message", () => { expect(x).toBeDefined(); probe.expect(x, "reason").toBe(42); });',
		);
		expect(out).toContain("no smell hits on added test lines");
	});
	it("recognizes expect-prefixed assertion helpers", () => {
		expect(
			plantAndRun('test("helper", () => { expectProbeKeepsVenv(); });'),
		).toContain("no smell hits on added test lines");
	});
	it.skipIf(process.platform === "win32")(
		"reports an unreadable diff-named file as unavailable",
		() => {
			symlinkSync("absent-target", path.join(root, "tests", "broken.test.ts"));
			git(["add", "tests/broken.test.ts"]);
			const out = plantAndRun(CLEAN_FILE);
			expect(out).toContain("scan failed (no result; not gating)");
			expect(out).not.toContain("no smell hits");
		},
	);
});

// F2: copy the unchanged CLI, keeping its real imports, and substitute only
// its executable boundary. Never touch the linked dependency installation.
describe("scan failure CLI", () => {
	for (const mode of [
		"empty stdout",
		"invalid JSON",
		"missing binary",
		"spawn failure",
	]) {
		it.skipIf(mode === "spawn failure" && process.platform === "win32")(
			`reports ${mode} as unavailable with exit zero`,
			() => {
				const scripts = path.join(root, "scripts");
				const dir = path.join(scripts, "test-smells");
				mkdirSync(dir, { recursive: true });
				cpSync(CHECK_SCRIPT, path.join(dir, "check-test-smells.mjs"));
				symlinkSync(
					path.join(path.dirname(CHECK_SCRIPT), "..", "lib"),
					path.join(scripts, "lib"),
					"junction",
				);
				symlinkSync(
					path.resolve(path.dirname(CHECK_SCRIPT), "../../clients"),
					path.join(root, "clients"),
					"junction",
				);
				const bins = path.join(root, "node_modules", ".bin");
				mkdirSync(bins, { recursive: true });
				if (mode !== "missing binary") {
					const code =
						mode === "invalid JSON" ? 'process.stdout.write("invalid");' : "";
					if (process.platform === "win32") {
						writeFileSync(
							path.join(bins, "ast-grep.cmd"),
							`@echo off\r\n"${process.execPath}" -e ${JSON.stringify(code)}\r\n`,
						);
					} else {
						writeFileSync(
							path.join(bins, "ast-grep"),
							mode === "spawn failure"
								? "#!/no/such/interpreter\n"
								: `#!${process.execPath}\n${code}\n`,
							{ mode: 0o755 },
						);
					}
				}
				const out = plantAndRun(
					CLEAN_FILE,
					"smell.test.ts",
					path.join(dir, "check-test-smells.mjs"),
				);
				expect(out).toContain("scan failed (no result; not gating)");
				expect(out).not.toContain("no smell hits");
				expect(out).toContain(
					mode === "empty stdout"
						? "ast-grep produced no output"
						: mode === "invalid JSON"
							? "failed to parse ast-grep JSON"
							: mode === "missing binary"
								? "ast-grep binary not found"
								: process.platform === "win32"
									? "ast-grep produced no output"
									: "ENOENT",
				);
			},
		);
	}
});

// F1: below-bar rules ship disabled; the audit flag runs their retained probes.
it("disables T1 and T6 in the default CLI", () => {
	const out = plantAndRun(
		'test("no assertion", () => { run(); });\ntest("smoke", () => { expect(run()).toBeDefined(); });',
		"smell.test.ts",
		CHECK_SCRIPT,
		false,
	);
	expect(out).not.toContain("test-no-assertion");
	expect(out).not.toContain("test-smoke-only-assertion");
	expect(out).toContain("T1/T6 disabled");
});
