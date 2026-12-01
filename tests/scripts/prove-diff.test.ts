import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	classifyChanges,
	decideExit,
	isTestFile,
	parseNameStatus,
	survivorsOf,
	summarizeMutation,
	verdictOf,
} from "../../scripts/prove-diff.mjs";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { gitExecFileSync, gitFixtureEnv } from "../support/git-fixture-env.js";

// flake-shape: real-process-spawn — the contract is the CLI over a real Git
// repo: it cuts detached worktrees, runs a real `npm run build` and a real
// vitest in them, and must leave nothing behind on success, a red, a tool
// failure, a timeout and SIGINT. In-process stubs cannot prove any of that.
// The ONLY double is the mutation driver (`scripts/stryker-diff.mjs` in the
// fixture repo, a fake that writes a canned Stryker report): a process
// boundary, and real Stryker costs minutes. The real report shape is pinned in
// tests/fixtures/prove-diff/launch-572.mutation.json.
// lane: ubuntu Unit tests (POSIX sh git shim, TMPDIR-derived scratch root).

const CLI = path.resolve("scripts/prove-diff.mjs");
const REAL_VITEST_REPORT = path.resolve(
	"tests/scripts/fixtures/red-on-base-vitest-report.json",
);
const REAL_MUTATION_REPORT = path.resolve(
	"tests/fixtures/prove-diff/launch-572.mutation.json",
);

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(cwd: string, ...args: string[]) {
	return gitExecFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// -- fixture sources: base state, then what the PR changes --------------------

const BASE: Record<string, string> = {
	"package.json": JSON.stringify({ scripts: { build: "node build.mjs" } }),
	".gitignore": "node_modules\nreports\n",
	"build.mjs": "",
	"src/value.mjs": 'export const value = () => "old";\n',
	"src/stable.mjs": "export const stable = () => 1;\n",
	"src/gone.mjs": 'export const gone = () => "gone";\n',
	"tests/support/helper.mjs": 'export const helperVersion = "base";\n',
	"scripts/stryker-diff.mjs": [
		'import fs from "node:fs";',
		'const spec = JSON.parse(fs.readFileSync("driver.json", "utf8"));',
		"const argv = process.argv.slice(2);",
		"const arg = (name) => argv[argv.indexOf(name) + 1];",
		"// Never in place, and never a second slot: the tool holds the one slot.",
		"if (",
		"\tfs.realpathSync(process.cwd()) === process.env.PROVE_REPO_ROOT ||",
		'\tprocess.env.PI_LENS_TEST_NO_LOCK !== "1"',
		") {",
		'\tconsole.error("driver ran in place or would take a second slot");',
		"\tprocess.exit(9);",
		"}",
		"if (process.env.PROVE_ARGV_OUT)",
		"\tfs.writeFileSync(process.env.PROVE_ARGV_OUT, JSON.stringify(argv));",
		"if (spec.report) {",
		'\tfs.mkdirSync("reports/mutation", { recursive: true });',
		"\tconst meta = { ...spec.report.piLensMutationDiff, base: arg('--base'), headSha: arg('--head-sha') };",
		'\tfs.writeFileSync("reports/mutation/mutation.json", JSON.stringify({ ...spec.report, piLensMutationDiff: meta }));',
		"}",
		"// A driver that outlives the backstop, after its results are on disk.",
		"if (spec.hangMs) await new Promise((r) => setTimeout(r, spec.hangMs));",
		"process.exit(spec.exit ?? 0);",
	].join("\n"),
	"driver.json": "{}",
};

const HEAD_SOURCE: Record<string, string> = {
	"src/value.mjs": 'export const value = () => "new";\n',
	"src/added.mjs": 'export const added = () => "added";\n',
	"tests/support/helper.mjs": 'export const helperVersion = "head";\n',
};

const T = {
	failed: [
		"tests/failed.test.ts",
		'import { expect, it } from "vitest";\nimport { value } from "../src/value.mjs";\nit("returns the new value", () => { expect(value()).toBe("new"); });\nit("keeps the old guarantee", () => { expect(1).toBe(1); });\n',
	],
	still: [
		"tests/still.test.ts",
		'import { expect, it } from "vitest";\nimport { stable } from "../src/stable.mjs";\nit("keeps the stable value", () => { expect(stable()).toBe(1); });\n',
	],
	helper: [
		"tests/helper.test.ts",
		'import { expect, it } from "vitest";\nimport { helperVersion } from "./support/helper.mjs";\nit("sees the head helper", () => { expect(helperVersion).toBe("head"); });\n',
	],
	load: [
		"tests/load.test.ts",
		'import { expect, it } from "vitest";\nimport { added } from "../src/added.mjs";\nit("uses the added file", () => { expect(added()).toBe("added"); });\n',
	],
	// Red for a reason the change did not cause: it reads an ignored local file
	// that the scratch tree (cut from HEAD) does not have.
	local: [
		"tests/local.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit("needs an ignored local file", () => { expect(existsSync(".localfile")).toBe(true); });\n',
	],
	// Imports the added module inside the case: red on the reverted tree because
	// the module is absent there, green at HEAD.
	dynamic: [
		"tests/dynamic.test.ts",
		'import { expect, it } from "vitest";\nit("loads the added module", async () => { const m = await import("../src/added.mjs"); expect(m.added()).toBe("added"); });\n',
	],
	// Red on the reverted tree (no added module), skipped at HEAD (it is there):
	// no case passed at HEAD, so HEAD controls nothing.
	skippedAtHead: [
		"tests/skipped.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit.skipIf(existsSync("src/added.mjs"))("runs only without the added module", () => { expect(1).toBe(2); });\n',
	],
	// Writes its pid, optionally signals the tool under test (PROVE_DIFF_PID is
	// its pid: see `run`), then waits PROVE_HANG_MS. The tool's own kill is what
	// ends it, so no harness timer or poll is needed.
	hang: [
		"tests/hang.test.ts",
		'import { writeFileSync } from "node:fs";\nimport { it } from "vitest";\nit("hangs", async () => { writeFileSync(process.env.PROVE_MARKER!, String(process.pid)); if (process.env.PROVE_SIGNAL) process.kill(Number(process.env.PROVE_DIFF_PID), process.env.PROVE_SIGNAL as NodeJS.Signals); await new Promise((resolve) => setTimeout(resolve, Number(process.env.PROVE_HANG_MS ?? 60000))); }, 130000);\n',
	],
} as const;

type Head = {
	tests?: readonly (readonly [string, string])[];
	extra?: Record<string, string>;
	drop?: string[];
};

function makeRepo(head: Head, baseOverride: Record<string, string> = {}) {
	const env = setupTestEnvironment("pi-lens-prove-diff-test-");
	cleanups.push(env.cleanup);
	const root = path.join(env.tmpDir, "repo");
	const tmp = path.join(env.tmpDir, "tmp");
	const bin = path.join(env.tmpDir, "bin");
	for (const dir of [root, tmp, bin]) fs.mkdirSync(dir);
	const write = (files: Record<string, string>) => {
		for (const [name, text] of Object.entries(files)) {
			fs.mkdirSync(path.join(root, path.dirname(name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), text);
		}
	};
	const commit = (message: string) => {
		git(root, "add", ".");
		git(
			root,
			"-c",
			"user.email=t@example.com",
			"-c",
			"user.name=T",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			message,
		);
	};
	git(root, "init", "-q", "-b", "main");
	write({ ...BASE, ...baseOverride });
	commit("base");
	for (const name of head.drop ?? [])
		fs.rmSync(path.join(root, name), { force: true });
	write({
		...HEAD_SOURCE,
		...Object.fromEntries(head.tests ?? []),
		...head.extra,
	});
	commit("head");
	fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"));
	// The real git behind a PATH shim that refuses `worktree remove --force` while
	// node_modules is still inside the tree (the #3173 hazard: the removal would
	// follow the link into the shared install) and logs each ok one.
	const realGit = spawnSync("sh", ["-c", "command -v git"], {
		encoding: "utf8",
	}).stdout.trim();
	fs.writeFileSync(
		path.join(bin, "git"),
		[
			"#!/bin/sh",
			`real=${realGit}`,
			"if [ \"$1 $2 $3\" = 'worktree remove --force' ]; then",
			'  if [ -e "$4/node_modules" ] || [ -L "$4/node_modules" ]; then echo \'node_modules still present at remove\' >&2; exit 91; fi',
			'  echo unlink-before-remove >> "$CLEANUP_LOG"',
			"fi",
			'exec "$real" "$@"',
		].join("\n"),
		{ mode: 0o755 },
	);
	return {
		root: fs.realpathSync(root),
		tmp,
		bin,
		out: path.join(env.tmpDir, "report.json"),
		marker: path.join(env.tmpDir, "marker"),
		cleanupLog: path.join(env.tmpDir, "cleanup.log"),
		ambientHome: path.join(env.tmpDir, "ambient-home"),
	};
}
type Repo = ReturnType<typeof makeRepo>;

function childEnv(repo: Repo, extra: Record<string, string> = {}) {
	// A hermetic fixture: the runner's own lock bypass must not decide whether
	// the tool takes its slot, and the slot lives in the fixture's TMPDIR.
	const base = mergeWindowsEnvironment(gitFixtureEnv(repo.root), {
		PATH: `${repo.bin}${path.delimiter}${process.env.PATH}`,
		TMPDIR: repo.tmp,
		PI_LENS_HOME: repo.ambientHome,
		CLEANUP_LOG: repo.cleanupLog,
		PROVE_MARKER: repo.marker,
		PROVE_REPO_ROOT: repo.root,
	});
	const env = mergeWindowsEnvironment(base, extra);
	delete env.PI_LENS_TEST_NO_LOCK;
	return env;
}

function run(repo: Repo, argv: string[], extra: Record<string, string> = {}) {
	// `exec` keeps the shell's pid, so PROVE_DIFF_PID names the tool itself: a
	// fixture test can signal it from inside the run, deterministically.
	return spawnSync(
		"sh",
		[
			"-c",
			'PROVE_DIFF_PID=$$ exec "$0" "$@"',
			process.execPath,
			CLI,
			...argv,
			"--json",
			repo.out,
		],
		{
			cwd: repo.root,
			encoding: "utf8",
			timeout: 180_000,
			env: childEnv(repo, extra),
		},
	);
}

const readReport = (repo: Repo) =>
	JSON.parse(fs.readFileSync(repo.out, "utf8"));
const cleanupLines = (repo: Repo) =>
	fs.existsSync(repo.cleanupLog)
		? fs.readFileSync(repo.cleanupLog, "utf8").trim().split("\n")
		: [];
const worktrees = (repo: Repo) =>
	git(repo.root, "worktree", "list", "--porcelain")
		.split("\n")
		.filter((line) => line.startsWith("worktree ")).length;
const scratch = (repo: Repo) => {
	const dir = path.join(repo.tmp, "pi-lens-scratch");
	return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
function expectCleanedUp(repo: Repo) {
	expect(worktrees(repo)).toBe(1);
	expect(scratch(repo)).toEqual([]);
	// The shared install behind the link survived every removal.
	expect(fs.existsSync(path.join(repo.root, "node_modules/.bin/vitest"))).toBe(
		true,
	);
}
const verdicts = (repo: Repo) =>
	Object.fromEntries(
		readReport(repo).revert.tests.map(
			(t: { file: string; verdict: string }) => [t.file, t.verdict],
		),
	);

// -- pure parts, on real vectors ----------------------------------------------

describe("prove-diff verdicts from a real vitest 5.0.2 report", () => {
	const report = JSON.parse(fs.readFileSync(REAL_VITEST_REPORT, "utf8"));
	const entry = (name: string) =>
		report.testResults.find((file: { name: string }) =>
			file.name.endsWith(name),
		);

	it("a file with a failed case is `failed`, naming the case", () => {
		expect(verdictOf(entry("vec.test.ts"))).toEqual({
			verdict: "failed",
			passed: 1,
			failed: 1,
			failedNames: ["suite fails"],
			// F3: a case that passes on the reverted tree is named, so a reviewer
			// can compare it with the cases the diff adds.
			passedNames: ["suite passes"],
		});
	});

	it("a file that did not load is `compile_only`: no case ran, nothing proven", () => {
		const result = verdictOf(entry("load.test.ts"));
		expect(result.verdict).toBe("compile_only");
		expect(result.detail).toContain("Cannot find module './missing.js'");
	});

	it("a file whose cases all passed is `still_passes`; one that ran none says so", () => {
		expect(
			verdictOf({
				status: "passed",
				assertionResults: [{ status: "passed", fullName: "a" }],
			}),
		).toEqual({ verdict: "still_passes", passed: 1, failed: 0 });
		expect(
			verdictOf({
				status: "passed",
				assertionResults: [{ status: "skipped", fullName: "a" }],
			}),
		).toMatchObject({ verdict: "still_passes", detail: "no case executed" });
	});

	it("a hook failure after cases passed is a red, not `compile_only`", () => {
		expect(
			verdictOf({
				status: "failed",
				assertionResults: [{ status: "passed", fullName: "a" }],
			}).verdict,
		).toBe("failed");
	});
});

describe("prove-diff change classification", () => {
	it("tests are the changed `tests/**/*.test.ts` outside fixtures; everything outside `tests/` reverts", () => {
		const rows = parseNameStatus(
			[
				"A\0tests/new.test.ts",
				"M\0tests/old.test.ts",
				"D\0tests/removed.test.ts",
				"M\0tests/support/helper.ts",
				"A\0tests/fixtures/x/case.test.ts",
				"M\0clients/a.ts",
				"A\0docs/b.md",
				"D\0scripts/c.mjs",
				"",
			].join("\0"),
		);
		expect(classifyChanges(rows)).toEqual({
			tests: ["tests/new.test.ts", "tests/old.test.ts"],
			sources: [
				{ status: "M", path: "clients/a.ts" },
				{ status: "A", path: "docs/b.md" },
				{ status: "D", path: "scripts/c.mjs" },
			],
		});
		expect(isTestFile("tests/fixtures/y.test.ts")).toBe(false);
		expect(isTestFile("tests/notes.test.ts.txt")).toBe(false);
	});

	it("refuses a status it does not know, and odd output, rather than guessing", () => {
		expect(() => parseNameStatus("R\0a.ts\0")).toThrow(
			/unrecognized change status/,
		);
		expect(() => parseNameStatus("M\0a.ts\0M\0")).toThrow(/unreadable/);
	});
});

describe("prove-diff mutation summary from a real Stryker report", () => {
	// Recurrence (#4171): the last nightly's one survivor, replayed through the
	// real driver on a diff touching clients/lsp/launch.ts:572.
	const report = JSON.parse(fs.readFileSync(REAL_MUTATION_REPORT, "utf8"));

	it("lists the survivor in the diff's own TypeScript coordinates", () => {
		const survivors = survivorsOf(report);
		expect(survivors).toContainEqual(
			expect.objectContaining({
				file: "clients/lsp/launch.ts",
				line: 572,
				status: "Survived",
				original: expect.stringContaining("[jsPath, ...args]"),
				replacement: "[]",
			}),
		);
	});

	it("a clean driver exit is `ok`; a kill with partial results is `partial`; a crash is `tool_failure`", () => {
		expect(summarizeMutation(0, report).status).toBe("ok");
		const partial = structuredClone(report);
		partial.piLensMutationDiff.partial = { reason: "budget" };
		expect(summarizeMutation(1, partial)).toMatchObject({
			status: "partial",
			reason: "budget",
		});
		expect(summarizeMutation(1, report).status).toBe("tool_failure");
		expect(summarizeMutation(0, undefined).status).toBe("tool_failure");
	});

	it("a zero-mutant run is its own status, never a clean pass", () => {
		const zero = structuredClone(report);
		zero.files = {};
		zero.piLensMutationDiff.zeroMutants = { reason: "no covering test" };
		expect(summarizeMutation(0, zero)).toMatchObject({
			status: "zero_mutants",
			reason: "no covering test",
			survivors: [],
		});
	});
});

describe("prove-diff mutation summary reuses the renderer's classification", () => {
	// Recurrence (#5870 F1): two report shapes scripts/lib/mutation-report-render.mjs
	// calls "not a clean pass" (#3592) read `ok` here and printed `exit 0 (clean)`.
	const real = JSON.parse(fs.readFileSync(REAL_MUTATION_REPORT, "utf8"));

	it("0 total mutants with neither `zeroMutants` nor `partial` is `zero_mutants`, not `ok`", () => {
		const unflagged = structuredClone(real);
		unflagged.files = {};
		unflagged.piLensMutationDiff.counts = {};
		expect(summarizeMutation(0, unflagged)).toMatchObject({
			status: "zero_mutants",
			reason: expect.stringContaining("no zeroMutants explanation"),
			survivors: [],
		});
	});

	it("fewer mutants evaluated than the dry run measured, unsampled and unflagged, is `incomplete`", () => {
		const short = structuredClone(real);
		short.piLensMutationDiff.counts = { Killed: 1 };
		short.piLensMutationDiff.measuredTotalMutants = 5;
		expect(summarizeMutation(0, short)).toMatchObject({
			status: "incomplete",
			reason: expect.stringContaining("evaluated but the dry run measured 5"),
		});
		// A sampled run legitimately evaluates fewer: the renderer exempts it.
		short.piLensMutationDiff.rangesSampled = true;
		expect(summarizeMutation(0, short).status).toBe("ok");
	});

	it("a `partial` report is `partial` whatever the driver's exit status, never `ok`", () => {
		const cut = structuredClone(real);
		cut.piLensMutationDiff.partial = { reason: "budget", evaluated: 1 };
		expect(summarizeMutation(0, cut).status).toBe("partial");
	});

	it("a raw report with no `counts` derives them from the mutants, as the renderer does", () => {
		const raw = structuredClone(real);
		delete raw.piLensMutationDiff.counts;
		delete raw.piLensMutationDiff.measuredTotalMutants;
		expect(summarizeMutation(0, raw)).toMatchObject({
			status: "ok",
			counts: { Survived: 1 },
		});
	});
});

describe("prove-diff exit decision", () => {
	const test = (verdict: string, accepted?: string) => ({ verdict, accepted });
	it("a tool failure in either half outranks a finding; survivors never change it", () => {
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("still_passes")] },
				mutate: { status: "tool_failure" },
			}),
		).toBe(1);
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("failed")] },
				mutate: { status: "ok" },
			}),
		).toBe(0);
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("compile_only", "renamed away")] },
			}),
		).toBe(0);
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("compile_only")] },
			}),
		).toBe(2);
	});
});

// -- the CLI, on fixture repos -------------------------------------------------

describe("prove-diff revert half on a fixture repo", () => {
	it("`failed`: a new test red on the reverted source exits 0; sources are restored or removed, helpers stay", () => {
		const repo = makeRepo({ tests: [T.failed], drop: ["src/gone.mjs"] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("prove-diff: exit 0 (clean)");
		const report = readReport(repo);
		expect(report.outcome).toBe(0);
		expect(report.revert.tests).toEqual([
			expect.objectContaining({
				file: "tests/failed.test.ts",
				verdict: "failed",
				failed: 1,
				passed: 1,
				failedNames: ["returns the new value"],
			}),
		]);
		expect(report.revert.reverts).toEqual(
			expect.arrayContaining([
				{ path: "src/value.mjs", action: "restored" },
				{ path: "src/added.mjs", action: "removed" },
				{ path: "src/gone.mjs", action: "restored" },
			]),
		);
		expect(report.baseSha).toBe(git(repo.root, "rev-parse", "HEAD~1"));
		expect(report.headSha).toBe(git(repo.root, "rev-parse", "HEAD"));
		expectCleanedUp(repo);
		// The revert tree, and the HEAD tree the control for a `failed` file runs in.
		expect(cleanupLines(repo)).toEqual([
			"unlink-before-remove",
			"unlink-before-remove",
		]);
	});

	it("`still_passes`: a test the reverted source still satisfies is a finding, exit 2; a helper reverted would turn the helper test `failed`", () => {
		const repo = makeRepo({ tests: [T.still, T.helper] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(result.stdout).toContain("prove-diff: exit 2 (finding)");
		expect(verdicts(repo)).toEqual({
			"tests/still.test.ts": "still_passes",
			// tests/support/helper.mjs stays at HEAD ("head"); reverted to base
			// ("base") this test would fail and read `failed`.
			"tests/helper.test.ts": "still_passes",
		});
		expectCleanedUp(repo);
	});

	it("`compile_only`: a test that cannot load on the reverted tree proves nothing, exit 2", () => {
		const repo = makeRepo({ tests: [T.load] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(verdicts(repo)).toEqual({ "tests/load.test.ts": "compile_only" });
		expect(readReport(repo).revert.tests[0].detail).toMatch(/added\.mjs/);
		expectCleanedUp(repo);
	});

	it("`compile_only` for every file when the reverted tree does not build; no test runs", () => {
		const repo = makeRepo(
			{ tests: [T.failed, T.still] },
			// HEAD builds (the PR adds src/added.mjs); the reverted tree has no such
			// file, so the base's build script fails there.
			{
				"build.mjs":
					'import { existsSync } from "node:fs";\nprocess.exit(existsSync("src/added.mjs") ? 0 : 3);\n',
			},
		);
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(verdicts(repo)).toEqual({
			"tests/failed.test.ts": "compile_only",
			"tests/still.test.ts": "compile_only",
		});
		expect(readReport(repo).revert.tests[0].detail).toContain("build exited 3");
		expectCleanedUp(repo);
	});

	it("a mix is judged per file: one `failed`, one `still_passes`, exit 2", () => {
		const repo = makeRepo({ tests: [T.failed, T.still] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(verdicts(repo)).toEqual({
			"tests/failed.test.ts": "failed",
			"tests/still.test.ts": "still_passes",
		});
	});

	it("an accepted reason keeps the verdict and clears the exit; a stray or reasonless accept is a tool failure", () => {
		const repo = makeRepo({ tests: [T.failed, T.still] });
		const accepted = run(repo, [
			"--base",
			"HEAD~1",
			"--revert-only",
			"--accept",
			"tests/still.test.ts=guards the unchanged path against the refactor",
		]);
		expect(accepted.status).toBe(0);
		expect(readReport(repo).revert.tests).toContainEqual(
			expect.objectContaining({
				file: "tests/still.test.ts",
				verdict: "still_passes",
				accepted: "guards the unchanged path against the refactor",
			}),
		);
		const stray = run(repo, [
			"--base",
			"HEAD~1",
			"--revert-only",
			"--accept",
			"tests/nope.test.ts=not in the diff at all",
		]);
		expect(stray.status).toBe(1);
		expect(stray.stderr).toContain("not a changed test file");
		const reasonless = run(repo, [
			"--base",
			"HEAD~1",
			"--accept",
			"tests/still.test.ts=ok",
		]);
		expect(reasonless.status).toBe(1);
		expectCleanedUp(repo);
	});

	it("no changed test file is `no_tests`, exit 0, and no tree is cut", () => {
		const repo = makeRepo({});
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(0);
		// F5: nothing was proven, so the closing line must not say `clean`.
		expect(result.stdout).toContain("exit 0 (not clean: revert no_tests)");
		expect(result.stdout).not.toContain("(clean)");
		expect(readReport(repo).revert).toMatchObject({
			status: "no_tests",
			tests: [],
		});
		expect(cleanupLines(repo)).toEqual([]);
		expectCleanedUp(repo);
	});
});

describe("prove-diff HEAD control: `failed` needs the file green at HEAD (#5870 F2)", () => {
	// Recurrence: a test red for a scratch-tree reason (an ignored local file the
	// tree cut from HEAD lacks) read `failed` and exited 0 as proof.
	const ignoreLocal = { ".gitignore": "node_modules\nreports\n.localfile\n" };
	const withLocalFile = (repo: Repo) =>
		fs.writeFileSync(path.join(repo.root, ".localfile"), "present");

	it("a file that is red at HEAD too is `red_at_head`, with the failure it shows; exit 2", () => {
		const repo = makeRepo({ tests: [T.failed, T.local] }, ignoreLocal);
		withLocalFile(repo);
		// The file is in the checkout and ignored by Git: only the scratch tree,
		// cut from HEAD, lacks it.
		expect(git(repo.root, "check-ignore", ".localfile")).toBe(".localfile");
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(verdicts(repo)).toEqual({
			"tests/failed.test.ts": "failed",
			"tests/local.test.ts": "red_at_head",
		});
		const row = readReport(repo).revert.tests.find(
			(t: { file: string }) => t.file === "tests/local.test.ts",
		);
		expect(row.detail).toContain("expected false to be true");
		expect(result.stdout).toContain("red_at_head");
		expectCleanedUp(repo);
	});

	it("an accepted reason clears the exit and keeps the verdict", () => {
		const repo = makeRepo({ tests: [T.local] }, ignoreLocal);
		withLocalFile(repo);
		const result = run(repo, [
			"--base",
			"HEAD~1",
			"--revert-only",
			"--accept",
			"tests/local.test.ts=reads a file only the checkout has",
		]);
		expect(result.status).toBe(0);
		expect(readReport(repo).revert.tests[0]).toMatchObject({
			verdict: "red_at_head",
			accepted: "reads a file only the checkout has",
		});
		expect(result.stdout).toContain("exit 0 (not clean: 1 accepted)");
	});

	it("a case that imports the added module is green at HEAD, so it stays `failed`, with its first failure shown", () => {
		// An absent module is the same red-first absence as an absent export, which
		// the control must keep as proof; the first failure line lets a reader see it.
		const repo = makeRepo({ tests: [T.dynamic] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(0);
		expect(verdicts(repo)).toEqual({ "tests/dynamic.test.ts": "failed" });
		expect(readReport(repo).revert.tests[0].firstFailure).toMatch(/added\.mjs/);
	});

	it("a HEAD tree that does not build leaves `failed` unproven: tool failure, exit 1", () => {
		const repo = makeRepo(
			{ tests: [T.failed] },
			// The reverted tree builds (no added.mjs); HEAD does not.
			{
				"build.mjs":
					'import { existsSync } from "node:fs";\nprocess.exit(existsSync("src/added.mjs") ? 3 : 0);\n',
			},
		);
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(1);
		expect(readReport(repo).revert).toMatchObject({
			status: "tool_failure",
			reason: expect.stringContaining("HEAD control"),
		});
		expectCleanedUp(repo);
	});

	it("a file that ran no case at HEAD controls nothing: `red_at_head`", () => {
		const repo = makeRepo({ tests: [T.skippedAtHead] });
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(2);
		expect(verdicts(repo)).toEqual({ "tests/skipped.test.ts": "red_at_head" });
		expect(readReport(repo).revert.tests[0].detail).toContain(
			"no case executed",
		);
	});

	it("no `failed` file means no HEAD tree is cut", () => {
		const repo = makeRepo({ tests: [T.still] });
		run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
	});
});

describe("prove-diff tool failures are exit 1, never a verdict", () => {
	it("an unknown base and a dirty tracked tree refuse before any tree is cut", () => {
		const repo = makeRepo({ tests: [T.failed] });
		const unknown = run(repo, ["--base", "no-such-ref", "--revert-only"]);
		expect(unknown.status).toBe(1);
		expect(unknown.stderr).toContain("--base no-such-ref is not a commit");
		fs.appendFileSync(path.join(repo.root, "src/value.mjs"), "// edit\n");
		const dirty = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(dirty.status).toBe(1);
		expect(dirty.stderr).toContain("commit them first");
		expect(fs.existsSync(repo.out)).toBe(false);
		expectCleanedUp(repo);
	});

	it("a file vitest reports nothing for is exit 1, and the cut tree is still removed", () => {
		const repo = makeRepo(
			{ tests: [T.failed, ["tests/hidden.test.ts", T.still[1]] as const] },
			// In the base, so the revert keeps it: vitest collects tests/failed only.
			{
				"vitest.config.mjs":
					'export default { test: { exclude: ["tests/hidden.test.ts", "node_modules/**"] } };\n',
			},
		);
		const result = run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain(
			"vitest reported no result for tests/hidden.test.ts",
		);
		expect(result.stdout).toContain("exit 1 (tool failure)");
		expectCleanedUp(repo);
		expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
	});
});

describe("prove-diff interruption and timeout", () => {
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const hangPid = (repo: Repo) => Number(fs.readFileSync(repo.marker, "utf8"));

	it("a runner past --test-timeout-minutes is killed with its group: exit 1, cleaned up", () => {
		const repo = makeRepo({ tests: [T.hang] });
		const result = run(repo, [
			"--base",
			"HEAD~1",
			"--revert-only",
			"--test-timeout-minutes",
			"0.25",
		]);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("vitest timed out");
		expectCleanedUp(repo);
		expect(alive(hangPid(repo))).toBe(false);
	}, 60_000);

	it.each([
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const)(
		"%s mid test run kills the runner, removes the tree, exits %i, writes no report",
		(signal, code) => {
			const repo = makeRepo({ tests: [T.hang] });
			const result = run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_SIGNAL: signal,
			});
			expect(result.signal).toBeNull();
			expect(result.status).toBe(code);
			expect(fs.existsSync(repo.out)).toBe(false);
			expect(result.stdout).not.toContain("prove-diff: exit");
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
			expect(alive(hangPid(repo))).toBe(false);
		},
		60_000,
	);

	it("a SIGKILLed run leaves a tree the next run reaps, unlinking first", () => {
		const repo = makeRepo({ tests: [T.hang] });
		const killed = run(repo, ["--base", "HEAD~1", "--revert-only"], {
			PROVE_SIGNAL: "SIGKILL",
			// The orphaned runner ends by itself, so nothing outlives the test.
			PROVE_HANG_MS: "1500",
		});
		expect(killed.signal).toBe("SIGKILL");
		// The leftover is real: a registered tree, still holding the link.
		expect(worktrees(repo)).toBe(2);
		expect(cleanupLines(repo)).toEqual([]);

		// The next run's fixture test returns at once: a finding, after the reap.
		const next = run(repo, ["--base", "HEAD~1", "--revert-only"], {
			PROVE_HANG_MS: "0",
		});
		expect(next.status).toBe(2);
		expectCleanedUp(repo);
		// One removal for the reaped leftover, one for the second run's own tree.
		expect(cleanupLines(repo)).toEqual([
			"unlink-before-remove",
			"unlink-before-remove",
		]);
	}, 120_000);
});

describe("prove-diff mutate half on a fixture repo", () => {
	const mutant = (
		status: string,
		tsLine: number,
		extra: Record<string, unknown> = {},
	) => ({
		id: String(tsLine),
		mutatorName: "ArrayDeclaration",
		replacement: "[]",
		status,
		location: { start: { line: tsLine - 30, column: 5 } },
		tsLocation: { fileName: "src/value.ts", line: tsLine },
		original: "[a, ...b]",
		...extra,
	});
	const tally = (mutants: unknown[]) =>
		(mutants as { status: string }[]).reduce<Record<string, number>>(
			(out, one) => ({ ...out, [one.status]: (out[one.status] ?? 0) + 1 }),
			{},
		);
	const report = (mutants: unknown[], meta: Record<string, unknown> = {}) => ({
		schemaVersion: "mutation-testing-report-schema/1",
		files: { "src/value.js": { mutants } },
		piLensMutationDiff: {
			counts: tally(mutants),
			score: "50.00",
			testsRun: ["tests/failed.test.ts"],
			rangesTotal: 1,
			rangesEvaluated: 1,
			rangesSampled: false,
			zeroMutants: null,
			partial: null,
			...meta,
		},
	});
	const driver = (spec: Record<string, unknown>) => ({
		tests: [T.failed] as const,
		extra: { "driver.json": JSON.stringify(spec) },
	});

	it("runs the HEAD tree's driver in a detached tree with the merge base, lists survivors, and exits 0 (advisory)", () => {
		const repo = makeRepo(
			driver({
				report: report([mutant("Survived", 572), mutant("Killed", 580)]),
			}),
		);
		const result = run(repo, ["--base", "HEAD~1"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("exit 0 (clean)");
		const out = readReport(repo);
		expect(out.mutate).toMatchObject({
			status: "ok",
			score: "50.00",
			survivors: [
				{
					file: "src/value.ts",
					line: 572,
					status: "Survived",
					mutator: "ArrayDeclaration",
					original: "[a, ...b]",
					replacement: "[]",
				},
			],
		});
		// Both halves land in one JSON report.
		expect(out.revert.tests[0].verdict).toBe("failed");
		expect(out.mutate.base).toBe(git(repo.root, "rev-parse", "HEAD~1"));
		expect(out.mutate.headSha).toBe(git(repo.root, "rev-parse", "HEAD"));
		expect(result.stdout).toContain("Survived src/value.ts:572");
		// Never in place: the driver would have exited 9 had it run in the repo.
		expect(fs.existsSync(path.join(repo.root, "reports"))).toBe(false);
		expectCleanedUp(repo);
		expect(cleanupLines(repo)).toEqual([
			"unlink-before-remove",
			"unlink-before-remove",
		]);
	});

	it("NoCoverage mutants are listed too, and only Killed ones are not", () => {
		const repo = makeRepo(
			driver({
				report: report([mutant("NoCoverage", 10), mutant("Killed", 11)]),
			}),
		);
		run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(
			readReport(repo).mutate.survivors.map(
				(s: { status: string }) => s.status,
			),
		).toEqual(["NoCoverage"]);
	});

	it("a zero-mutant report is `zero_mutants` with its reason, exit 0, not a clean `ok`", () => {
		const repo = makeRepo(
			driver({
				report: report([], { zeroMutants: { reason: "no covering test" } }),
			}),
		);
		const result = run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(result.status).toBe(0);
		expect(readReport(repo).mutate).toMatchObject({
			status: "zero_mutants",
			reason: "no covering test",
			survivors: [],
		});
		// F5: no mutant was evaluated, so there is no clean verdict and no survivor
		// count to read as one.
		expect(result.stdout).toContain("mutate: zero_mutants (no covering test)");
		expect(result.stdout).not.toContain("survivor(s)");
		expect(result.stdout).toContain("exit 0 (not clean: mutate zero_mutants)");
	});

	it("F1: a driver report of 0 mutants with no `zeroMutants` flag is `zero_mutants`, not `ok`", () => {
		const repo = makeRepo(driver({ report: report([]) }));
		const result = run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(readReport(repo).mutate.status).toBe("zero_mutants");
		expect(result.stdout).not.toContain("mutate: ok");
		expect(result.stdout).toContain("exit 0 (not clean: mutate zero_mutants)");
	});

	it("F1: fewer mutants evaluated than measured, no `partial` flag, is `incomplete`, not `ok`", () => {
		const repo = makeRepo(
			driver({
				report: report([mutant("Killed", 3)], { measuredTotalMutants: 5 }),
			}),
		);
		const result = run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(readReport(repo).mutate).toMatchObject({
			status: "incomplete",
			reason: expect.stringContaining("dry run measured 5"),
		});
		expect(result.stdout).not.toContain("mutate: ok");
		expect(result.stdout).toContain("exit 0 (not clean: mutate incomplete)");
	});

	// Recurrence (#5870 verify r2, F10): a run that sampled 1 of 22 ranges
	// printed `mutate: ok` and `exit 0 (clean)` with no sample named, so a
	// reader took one range for the whole diff.
	it("F10: a sampled mutate run names its sample on the mutate line and the closing line, never a plain `clean`", () => {
		const repo = makeRepo(
			driver({
				report: report([mutant("Survived", 572), mutant("Killed", 580)], {
					rangesTotal: 22,
					rangesEvaluated: 1,
					rangesSampled: true,
				}),
			}),
		);
		const result = run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(result.status).toBe(0);
		expect(readReport(repo).mutate.status).toBe("ok");
		expect(result.stdout).toContain(
			"mutate: ok, score 50.00, 1 survivor(s) (sampled 1 of 22 ranges)",
		);
		expect(result.stdout).not.toContain("(clean)");
		expect(result.stdout).toContain(
			"prove-diff: exit 0 (not clean: mutate sampled 1 of 22 ranges)",
		);
	});

	it("F4: a driver killed at the backstop is a tool failure naming the cause, even with a partial report on disk", () => {
		// Recurrence: e2601cd2f dropped the branch as dead; a killed driver that had
		// left a `partial` report then read `partial` and exited 0.
		const repo = makeRepo(
			driver({
				hangMs: 60_000,
				exit: 1,
				report: report([mutant("Survived", 7)], {
					partial: { reason: "budget ran out", evaluated: 1, total: 9 },
				}),
			}),
		);
		const result = run(repo, [
			"--base",
			"HEAD~1",
			"--mutate-only",
			"--budget-minutes",
			"0.001",
			"--mutate-slack-minutes",
			"0.05",
		]);
		expect(result.status).toBe(1);
		expect(readReport(repo).mutate).toMatchObject({
			status: "tool_failure",
			reason: "the mutation driver outlived its budget and was killed",
		});
		expectCleanedUp(repo);
	}, 60_000);

	it("F8: --budget-minutes and --max-files reach the driver, and only when given", () => {
		const repo = makeRepo(driver({ report: report([mutant("Killed", 3)]) }));
		const argvOut = path.join(path.dirname(repo.marker), "driver-argv.json");
		const driverArgv = () => JSON.parse(fs.readFileSync(argvOut, "utf8"));
		const base = git(repo.root, "rev-parse", "HEAD~1");
		const head = git(repo.root, "rev-parse", "HEAD");
		run(
			repo,
			[
				"--base",
				"HEAD~1",
				"--mutate-only",
				"--budget-minutes",
				"7",
				"--max-files",
				"3",
			],
			{ PROVE_ARGV_OUT: argvOut },
		);
		expect(driverArgv()).toEqual([
			"--base",
			base,
			"--head-sha",
			head,
			"--budget-minutes",
			"7",
			"--max-files",
			"3",
		]);
		run(repo, ["--base", "HEAD~1", "--mutate-only"], {
			PROVE_ARGV_OUT: argvOut,
		});
		expect(driverArgv()).toEqual(["--base", base, "--head-sha", head]);
	});

	it("a budget kill that left results is `partial`, keeping the survivors seen", () => {
		const repo = makeRepo(
			driver({
				exit: 1,
				report: report([mutant("Survived", 7)], {
					partial: { reason: "budget ran out", evaluated: 1, total: 9 },
				}),
			}),
		);
		const result = run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("exit 0 (not clean: mutate partial)");
		expect(readReport(repo).mutate).toMatchObject({
			status: "partial",
			reason: "budget ran out",
			survivors: [expect.objectContaining({ line: 7 })],
		});
	});

	it("a driver crash, and a driver that wrote no report, are exit 1 with the reason", () => {
		const crash = makeRepo(
			driver({
				exit: 1,
				report: report([], { zeroMutants: { reason: "dry run failed" } }),
			}),
		);
		const crashed = run(crash, ["--base", "HEAD~1", "--mutate-only"]);
		expect(crashed.status).toBe(1);
		expect(readReport(crash).mutate).toMatchObject({
			status: "tool_failure",
			reason: "dry run failed",
		});
		expectCleanedUp(crash);
		const silent = makeRepo(driver({}));
		const none = run(silent, ["--base", "HEAD~1", "--mutate-only"]);
		expect(none.status).toBe(1);
		expect(readReport(silent).mutate.status).toBe("tool_failure");
		expectCleanedUp(silent);
	});
});
