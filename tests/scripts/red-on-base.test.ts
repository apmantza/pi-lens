import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
	failedTestIds,
	HEAD_GREEN_MESSAGE,
} from "../../scripts/red-on-base.mjs";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { gitExecFileSync, gitFixtureEnv } from "../support/git-fixture-env.js";
import { acquireTestLock, getLockPath } from "../../scripts/lib/suite-lock.mjs";
import { spawnResult } from "../support/spawn-result.js";

// flake-shape: real-process-spawn — the real CLI, Git worktree lifecycle,
// signal delivery and child-process cleanup ordering are the contract;
// in-process stubs cannot prove them. The ONLY seam is --test-command, a fake
// `vitest run --reporter=json` (tests/support/red-on-base-fake-vitest.mjs)
// whose report shape is pinned to a real vitest 5.0.2 report below.
// lane: ubuntu Unit tests (POSIX sh git shim, TMPDIR-derived scratch root).
// win32-skip: the fixture cuts a POSIX sh git/tar shim and runs the CLI through
// sh; only the cases that failed in the Windows weekly run carry the per-test skip.

const CLI = path.resolve("scripts/red-on-base.mjs");
const FAKE = path.resolve("tests/support/red-on-base-fake-vitest.mjs");
const REAL_REPORT = path.resolve(
	"tests/scripts/fixtures/red-on-base-vitest-report.json",
);

/**
 * The real red-on-base CLI cuts worktrees, builds the HEAD and base trees
 * (including build:dist when declared) and runs child vitest processes.
 * Measured on master at ambient load average 32-37 on Linux: 1.9-4.7 s per
 * CLI case, with 14 of 38 cases past 60% of the 5 s default; the #6062 dist
 * case measured 4.0 s and the load-failure case 4.7 s. Eight busy loops pace
 * the same two-tree work above the default cap, so this file shares the same
 * 60 s default as prove-diff.test.ts (#6328, #6309).
 */
const CLI_SUITE_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: CLI_SUITE_TIMEOUT_MS });

type TestSpec = {
	name: string;
	status: "passed" | "failed";
	failOnRuns?: number[];
};
type Scenario = {
	files: Record<
		string,
		{ tests: TestSpec[] } | { suiteFailure: true | string }
	>;
	buildExit?: number;
	// The tree declares `build:dist`, which exits `distExit` (default 0).
	distBuild?: boolean;
	distExit?: number;
	noReport?: boolean;
	failExit?: boolean;
	signalParent?: boolean;
	// Every test reds unless `git ls-files` lists the tree's files (a governance
	// test that reads Git state).
	needsGitIndex?: boolean;
	// Every test reds and leaves `TMPDIR/leftover` behind (a change that leaks
	// scratch), or reds only when `TMPDIR/leftover` already exists (a test that
	// asserts an empty scratch dir).
	leaksTmp?: boolean;
	needsEmptyTmp?: boolean;
};
type Repo = ReturnType<typeof makeRepo>;

const cleanups: (() => void)[] = [];
afterAll(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const pass = (name: string): TestSpec => ({ name, status: "passed" });
const red = (name: string, failOnRuns?: number[]): TestSpec => ({
	name,
	status: "failed",
	failOnRuns,
});
const file = (...tests: TestSpec[]) => ({ tests });

function git(cwd: string, ...args: string[]) {
	return gitExecFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeRepo(base: Scenario, head: Scenario) {
	const env = setupTestEnvironment("pi-lens-red-on-base-test-");
	cleanups.push(env.cleanup);
	const root = path.join(env.tmpDir, "repo");
	const tmp = path.join(env.tmpDir, "tmp");
	const bin = path.join(env.tmpDir, "bin");
	for (const dir of [root, tmp, bin]) fs.mkdirSync(dir);
	const commit = (scenario: Scenario, message: string) => {
		fs.rmSync(path.join(root, "tests"), { recursive: true, force: true });
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({
				scripts: {
					build: `node ${FAKE} --build`,
					...(scenario.distBuild
						? { "build:dist": `node ${FAKE} --build-dist` }
						: {}),
				},
			}),
		);
		fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
		fs.writeFileSync(path.join(root, ".gitattributes"), "*.mjs text eol=lf\n");
		fs.writeFileSync(
			path.join(root, "scenario.json"),
			JSON.stringify(scenario),
		);
		for (const name of Object.keys(scenario.files)) {
			fs.mkdirSync(path.join(root, path.dirname(name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), `// ${message}\n`);
		}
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
	commit(base, "base");
	commit(head, "head");
	fs.mkdirSync(path.join(root, "node_modules"));
	// The real git behind a PATH shim that refuses `worktree remove --force` while
	// node_modules is still inside the tree (the #3173 hazard) and logs each ok one.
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
			"if [ \"$1 $2\" = 'worktree add' ] && [ -n \"$FAIL_WORKTREE_ADD\" ]; then echo 'add refused' >&2; exit 92; fi",
			"if [ \"$1\" = 'archive' ] && [ -n \"$FAIL_ARCHIVE\" ]; then echo 'archive refused' >&2; exit 93; fi",
			'exec "$real" "$@"',
		].join("\n"),
		{ mode: 0o755 },
	);
	// `tar` that, on request, drops .gitattributes after extracting: an archive
	// that loses a file a future `export-ignore` or ignore rule would lose.
	const realTar = spawnSync("sh", ["-c", "command -v tar"], {
		encoding: "utf8",
	}).stdout.trim();
	fs.writeFileSync(
		path.join(bin, "tar"),
		[
			"#!/bin/sh",
			`"${realTar}" "$@" || exit $?`,
			'if [ -n "$DROP_GITATTRIBUTES" ]; then for a; do dir=$a; done; rm -f "$dir/.gitattributes"; fi',
		].join("\n"),
		{ mode: 0o755 },
	);
	return {
		root,
		tmp,
		bin,
		probeLog: path.join(env.tmpDir, "probe.log"),
		cleanupLog: path.join(env.tmpDir, "cleanup.log"),
		ambientHome: path.join(env.tmpDir, "ambient-home"),
	};
}

function childEnv(repo: Repo, extraEnv: Record<string, string> = {}) {
	const base = mergeWindowsEnvironment(gitFixtureEnv(repo.root), {
		PATH: `${repo.bin}${path.delimiter}${process.env.PATH}`,
		TMPDIR: repo.tmp,
		PI_LENS_HOME: repo.ambientHome,
		PROBE_LOG: repo.probeLog,
		CLEANUP_LOG: repo.cleanupLog,
	});
	const env = mergeWindowsEnvironment(base, extraEnv);
	// A hermetic fixture: the ambient runner's test-lock bypass (CI sets
	// `PI_LENS_TEST_NO_LOCK=1` for an isolated box) must not leak into the
	// child, or the #3853 exclusive-holder arm silently skips the lock it
	// exists to prove. The bypass stays production behavior; a test that wants
	// it passes it through `extraEnv`.
	if (!("PI_LENS_TEST_NO_LOCK" in extraEnv)) delete env.PI_LENS_TEST_NO_LOCK;
	return env;
}

function run(
	repo: Repo,
	argv: string[],
	extraEnv: Record<string, string> = {},
) {
	return spawnResult(process.execPath, [CLI, ...argv, "--test-command", FAKE], {
		cwd: repo.root,
		timeout: 120_000,
		env: childEnv(repo, extraEnv),
	});
}

type Probe = {
	phase: string;
	cwd: string;
	pid: number;
	home: string;
	data?: string;
	tmp: string;
	files?: string[];
};
const probes = (repo: Repo): Probe[] =>
	fs.existsSync(repo.probeLog)
		? fs
				.readFileSync(repo.probeLog, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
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
}
const verdictLine = (stdout: string) =>
	stdout.split("\n").find((line) => line.startsWith("VERDICT: "));
const baseTests = (repo: Repo) =>
	probes(repo).filter((e) => e.phase === "test" && e.cwd !== repo.root);
const headTests = (repo: Repo) =>
	probes(repo).filter((e) => e.phase === "test" && e.cwd === repo.root);

const A = "tests/a.test.mjs";

describe("red-on-base report parsing", () => {
	it("reads the failed tests and the failed suite out of a real vitest 5.0.2 report", () => {
		// The vector was generated by running the repo's vitest (5.0.2) with
		// --reporter=json over a passing/failing/skipped test and an unloadable
		// file, paths rewritten to /repo. A hand-shaped double would encode a guess.
		const report = JSON.parse(fs.readFileSync(REAL_REPORT, "utf8"));
		expect(failedTestIds(report, "/repo")).toEqual([
			"tests/scripts/zz/load.test.ts > (suite failed to run)",
			"tests/scripts/zz/vec.test.ts > suite fails",
		]);
	});
});

describe.concurrent("red-on-base CLI verdicts", () => {
	it.skipIf(process.platform === "win32")(
		"CAUSED-BY-CHANGE: red on HEAD, green on base, exit 1, both SHAs and both builds",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(
				`HEAD ${git(repo.root, "rev-parse", "HEAD")}`,
			);
			expect(result.stdout).toContain(
				`BASE HEAD~1 ${git(repo.root, "rev-parse", "HEAD~1")}`,
			);
			expect(result.stdout).toContain(`CAUSED-BY-CHANGE  ${A} > t`);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
			// HEAD and base are both built and both tested, the base one elsewhere.
			const builds = probes(repo).filter((e) => e.phase === "build");
			expect(builds.map((e) => e.cwd === repo.root)).toEqual([true, false]);
			expect(headTests(repo)).toHaveLength(1);
			expect(baseTests(repo)).toHaveLength(1);
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"RED-ON-BASE: red on both sides, exit 0",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(red("t")) } },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain(`RED-ON-BASE  ${A} > t`);
			expect(verdictLine(result.stdout)).toBe("VERDICT: RED-ON-BASE");
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"per test, not per file: a base-red test does not hide a change-broken sibling",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(red("X pre-existing"), pass("Y")) } },
				{ files: { [A]: file(red("X pre-existing"), red("Y")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(`RED-ON-BASE  ${A} > X pre-existing`);
			expect(result.stdout).toContain(`CAUSED-BY-CHANGE  ${A} > Y`);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"a test file the change adds is CAUSED-BY-CHANGE, not red on a base that lacks it",
		async () => {
			const B = "tests/new.test.mjs";
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")), [B]: file(red("new feature")) } },
			);
			const result = await run(repo, [A, B, "--base", "HEAD~1"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(`CAUSED-BY-CHANGE  ${B} > new feature`);
			// Base is only asked about the file it has.
			expect(baseTests(repo).map((e) => e.files)).toEqual([[A]]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a run over only new test files never runs the base tests and is CAUSED-BY-CHANGE",
		async () => {
			const B = "tests/new.test.mjs";
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")), [B]: file(red("new feature")) } },
			);
			const result = await run(repo, [B, "--base", "HEAD~1"]);
			expect(result.status).toBe(1);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
			expect(baseTests(repo)).toEqual([]);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a suite that fails to load is a red with its own id, compared across sides",
		async () => {
			const caused = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: { suiteFailure: true } } },
			);
			const causedResult = await run(caused, [A, "--base", "HEAD~1"]);
			expect(causedResult.status).toBe(1);
			expect(causedResult.stdout).toContain(
				`CAUSED-BY-CHANGE  ${A} > (suite failed to run)`,
			);
			const onBase = makeRepo(
				{ files: { [A]: { suiteFailure: true } } },
				{ files: { [A]: { suiteFailure: true } } },
			);
			const onBaseResult = await run(onBase, [A, "--base", "HEAD~1"]);
			expect(onBaseResult.status).toBe(0);
			expect(onBaseResult.stdout).toContain(
				`RED-ON-BASE  ${A} > (suite failed to run)`,
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: a suite that fails to load on both sides with different causes is not red-on-base",
		async () => {
			// The verifier's probe (verify-3729-r2 6a): base cannot load the file for
			// cause A, HEAD for cause B; one id per file made that RED-ON-BASE, exit 0.
			const repo = makeRepo(
				{ files: { [A]: { suiteFailure: "Cannot find module './a'" } } },
				{ files: { [A]: { suiteFailure: "SyntaxError: cause B" } } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(3);
			expect(result.stdout).toContain(
				`INCONCLUSIVE  ${A} > (suite failed to run) (suite failed to load on both sides with different errors)`,
			);
			expect(result.stdout).toContain(
				"The suite failed to load on both HEAD and base with different errors. Not evidence of unrelated.",
			);
			// #3748 item 4: the concurrency hint misattributes a load failure.
			expect(result.stdout).not.toContain("HEAD green when run alone");
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: mixed load failure and flaky test print both applicable messages",
		async () => {
			// #3748 F1: a load failure must not suppress the concurrency hint for a
			// separate flaky test in the same CLI run.
			const B = "tests/b.test.mjs";
			const repo = makeRepo(
				{
					files: {
						[A]: { suiteFailure: "Cannot find module './a'" },
						[B]: file(pass("flaky")),
					},
				},
				{
					files: {
						[A]: { suiteFailure: "SyntaxError: cause B" },
						[B]: file(red("flaky", [1])),
					},
				},
			);
			const result = await run(repo, [
				A,
				B,
				"--base",
				"HEAD~1",
				"--repeat",
				"3",
			]);
			expect(result.status).toBe(3);
			expect(result.stdout).toContain(
				"The suite failed to load on both HEAD and base with different errors. Not evidence of unrelated.",
			);
			expect(result.stdout).toContain(HEAD_GREEN_MESSAGE);
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"a suite load error that differs only by the tree path is the same cause: RED-ON-BASE",
		async () => {
			const message =
				"Cannot find module './x' imported from %CWD%/tests/a.test.mjs";
			const repo = makeRepo(
				{ files: { [A]: { suiteFailure: message } } },
				{ files: { [A]: { suiteFailure: message } } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(0);
			expect(verdictLine(result.stdout)).toBe("VERDICT: RED-ON-BASE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"ALL-GREEN: nothing fails anywhere, exit 0, and says it is not evidence of unrelated",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(0);
			expect(verdictLine(result.stdout)).toBe("VERDICT: ALL-GREEN");
			expect(result.stdout).toContain("Not evidence of unrelated");
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: a test red in some HEAD runs but not all, with counts (--repeat)",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("flaky")) } },
				{ files: { [A]: file(red("flaky", [1])) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1", "--repeat", "3"]);
			expect(result.status).toBe(3);
			expect(result.stdout).toContain(
				`INCONCLUSIVE  ${A} > flaky (red in 1/3 HEAD runs)`,
			);
			expect(result.stdout).toContain(
				"HEAD green when run alone; the red may be concurrency OR a flaky change. Not evidence of unrelated.",
			);
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
			expect(headTests(repo)).toHaveLength(3);
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: HEAD green while base is red is not a HEAD verdict",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(red("t")) } },
				{ files: { [A]: file(pass("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(3);
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"CAUSED-BY-CHANGE outranks INCONCLUSIVE when a run has both a flaky and a broken test",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("flaky"), pass("Y")) } },
				{ files: { [A]: file(red("flaky", [1]), red("Y")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1", "--repeat", "3"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(`INCONCLUSIVE  ${A} > flaky`);
			expect(result.stdout).toContain(`CAUSED-BY-CHANGE  ${A} > Y`);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: a nonzero exit whose report names no failing test is not attributable",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) }, failExit: true },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(3);
			expect(result.stdout).toContain("HEAD run 1: no per-test report");
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
		},
	);

	it.skipIf(process.platform === "win32")(
		"INCONCLUSIVE: a run with no per-test report is never counted as red",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) }, noReport: true },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(3);
			expect(result.stdout).toContain("HEAD run 1: no per-test report");
			expect(verdictLine(result.stdout)).toBe("VERDICT: INCONCLUSIVE");
		},
	);
});

describe.concurrent("red-on-base usage and build failures", () => {
	it("a typo'd test path is a usage error (exit 2), builds nothing and prints no verdict", async () => {
		const repo = makeRepo(
			{ files: { [A]: file(pass("t")) } },
			{ files: { [A]: file(pass("t")) } },
		);
		const result = await run(repo, ["tests/typo.test.mjs", "--base", "HEAD~1"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("tests/typo.test.mjs does not exist");
		expect(result.stdout).not.toContain("VERDICT");
		expect(probes(repo)).toEqual([]);
	});

	it.each([
		[[], "no test files given"],
		[[A, "--repeat", "0"], "--repeat must be a positive integer"],
		[[A, "--bogus"], "unknown flag --bogus"],
	])(
		"bad arguments %j are a usage error (exit 2) before anything runs",
		async (argv, message) => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) } },
			);
			const result = await run(repo, argv);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain(message);
			expect(probes(repo)).toEqual([]);
		},
	);

	it("a --base that is not a commit is a usage error (exit 2)", async () => {
		const repo = makeRepo(
			{ files: { [A]: file(pass("t")) } },
			{ files: { [A]: file(pass("t")) } },
		);
		const result = await run(repo, [A, "--base", "no-such-ref"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--base no-such-ref is not a commit");
		expect(probes(repo)).toEqual([]);
	});

	it("a HEAD build failure is exit 4 before any test runs", async () => {
		const repo = makeRepo(
			{ files: { [A]: file(pass("t")) } },
			{ files: { [A]: file(red("t")) }, buildExit: 1 },
		);
		const result = await run(repo, [A, "--base", "HEAD~1"]);
		expect(result.status).toBe(4);
		expect(result.stderr).toContain("HEAD build failed");
		expect(result.stdout).not.toContain("VERDICT");
		expect(probes(repo).filter((e) => e.phase === "test")).toEqual([]);
		expectCleanedUp(repo);
	});

	// Recurrence (#4047 review H1): a plegma lane refuses `git worktree add`, so
	// every comparison was INCONCLUSIVE and the gate above read it as success.
	it.skipIf(process.platform === "win32")(
		"a lane that refuses `git worktree add` still gets a real verdict from an archive base tree",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAIL_WORKTREE_ADD: "1",
			});
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("git worktree add refused");
			expect(result.stdout).toContain("BASE-TREE git-archive");
			expect(result.stdout).toContain(`CAUSED-BY-CHANGE  ${A} > t`);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
			// Nothing registered, nothing left behind, the shared install untouched.
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual([]);
			expect(fs.existsSync(path.join(repo.root, "node_modules"))).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")(
		"the archive base tree is a Git index, or a Git-reading governance test reds on base and masks a real red",
		async () => {
			// The review measured 5 false reds in 4 governance files on a bare
			// archive tree; each would have read RED-ON-BASE (unrelated) for a head red.
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) }, needsGitIndex: true },
				{ files: { [A]: file(red("t")) }, needsGitIndex: true },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAIL_WORKTREE_ADD: "1",
			});
			expect(result.status).toBe(1);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
			expect(result.stdout).not.toContain("RED-ON-BASE");
		},
	);

	// Recurrence (#4074 verify r2 F2b): the archive tree's fidelity was true
	// only by luck; a tar that drops a file left all 33 tests green.
	it.skipIf(process.platform === "win32")(
		"an archive base tree whose Git tree differs from the base's is exit 3 naming both tree ids, never a verdict",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAIL_WORKTREE_ADD: "1",
				DROP_GITATTRIBUTES: "1",
			});
			const expected = git(repo.root, "rev-parse", "HEAD~1^{tree}");
			expect(result.status).toBe(3);
			expect(result.stderr).toMatch(
				new RegExp(
					`archive base tree [0-9a-f]{40} differs from HEAD~1\\^\\{tree\\} ${expected}`,
				),
			);
			expect(result.stdout).not.toContain("VERDICT");
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a lane that refuses both `git worktree add` and `git archive` is exit 3, never 0, with no verdict",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAIL_WORKTREE_ADD: "1",
				FAIL_ARCHIVE: "1",
			});
			expect(result.status).toBe(3);
			expect(result.stderr).toContain("red-on-base:");
			expect(result.stdout).not.toContain("VERDICT");
			expectCleanedUp(repo);
		},
	);

	// Recurrence (#6062, the Prove diff jobs of #6056 and #6059): a tree cut here
	// has no dist/, so a test that imports it failed to load on the base side
	// while HEAD, the caller's own checkout, ran it. HEAD keeps its own dist/.
	it.skipIf(process.platform === "win32")(
		"builds dist/ in the base tree after its build, and leaves the HEAD checkout's alone (#6062)",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) }, distBuild: true },
				{ files: { [A]: file(red("t")) }, distBuild: true },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(1);
			expect(
				probes(repo)
					.filter((e) => e.phase !== "test")
					.map((e) => [e.phase, e.cwd === repo.root]),
			).toEqual([
				["build", true],
				["build", false],
				["build-dist", false],
			]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a base dist build failure is exit 4 like a base build failure: no verdict, no test (#6062)",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) }, distBuild: true, distExit: 1 },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(4);
			expect(result.stderr).toContain("base build failed");
			expect(result.stdout).not.toContain("VERDICT");
			expect(probes(repo).filter((e) => e.phase === "test")).toEqual([]);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a base build failure is exit 4, no verdict, and the worktree is unlinked then removed",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) }, buildExit: 1 },
				{ files: { [A]: file(red("t")) } },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.status).toBe(4);
			expect(result.stderr).toContain("base build failed");
			expect(result.stdout).not.toContain("VERDICT");
			expect(probes(repo).filter((e) => e.phase === "test")).toEqual([]);
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
		},
	);
});

describe("red-on-base hygiene pins", () => {
	it.skipIf(process.platform === "win32")(
		"pins TMPDIR, a separate PI_LENS_HOME and PILENS_DATA_DIR for every HEAD and base child",
		async () => {
			const repo = makeRepo(
				{ files: { [A]: file(pass("t")) } },
				{ files: { [A]: file(pass("t")) } },
			);
			// An ambient data dir must not reach a child (#5870 T3).
			const ambientData = path.join(repo.tmp, "ambient-data");
			await run(repo, [A, "--base", "HEAD~1"], {
				PILENS_DATA_DIR: ambientData,
			});
			const log = probes(repo);
			expect(log).toHaveLength(4); // head build, base build, head test, base test
			const scratchRoot = fs.realpathSync(
				path.join(repo.tmp, "pi-lens-scratch"),
			);
			for (const entry of log) {
				expect(entry.home).not.toBe(repo.ambientHome);
				expect(entry.home.startsWith(scratchRoot)).toBe(true);
				expect(entry.tmp.startsWith(scratchRoot)).toBe(true);
				expect(entry.data?.startsWith(entry.home)).toBe(true);
			}
			const homeOf = (phase: string, onBase: boolean) =>
				log.find((e) => e.phase === phase && (e.cwd !== repo.root) === onBase)
					?.home;
			expect(homeOf("test", false)).toBe(homeOf("build", false));
			expect(homeOf("test", true)).toBe(homeOf("build", true));
			expect(homeOf("test", false)).not.toBe(homeOf("test", true));
			// #5884: tmp splits per side too, not only home.
			const tmpOf = (phase: string, onBase: boolean) =>
				log.find((e) => e.phase === phase && (e.cwd !== repo.root) === onBase)
					?.tmp;
			expect(tmpOf("test", false)).toBe(tmpOf("build", false));
			expect(tmpOf("test", true)).toBe(tmpOf("build", true));
			expect(tmpOf("test", false)).not.toBe(tmpOf("test", true));
		},
	);
});

describe.concurrent("red-on-base per-side TMPDIR (#5884)", () => {
	// Recurrence: red-on-base split home and data per side but shared one
	// TMPDIR, so a change that leaked a file there reddened the base run too and
	// the verdict read RED-ON-BASE (exit 0) for a regression the change caused.
	it.skipIf(process.platform === "win32")(
		"a file HEAD leaves in its TMPDIR does not red the base run: CAUSED-BY-CHANGE, exit 1",
		async () => {
			const tests = file(pass("scratch is empty"));
			const repo = makeRepo(
				{ files: { [A]: tests }, needsEmptyTmp: true },
				{ files: { [A]: tests }, needsEmptyTmp: true, leaksTmp: true },
			);
			const result = await run(repo, [A, "--base", "HEAD~1"]);
			expect(result.stdout).toContain(
				["CAUSED-BY-CHANGE ", A, "> scratch is empty"].join(" "),
			);
			expect(verdictLine(result.stdout)).toBe("VERDICT: CAUSED-BY-CHANGE");
			expect(result.status).toBe(1);
			expectCleanedUp(repo);
		},
	);
});

describe.concurrent("red-on-base interruption", () => {
	const interrupted = { files: { [A]: file(pass("t")) }, signalParent: true };
	const green = { files: { [A]: file(pass("t")) } };

	it.skipIf(process.platform === "win32").each([
		["SIGINT", 130],
		["SIGTERM", 143],
	])(
		"%s mid base-run kills the child, cleans up, exits %i and prints no verdict",
		async (signal, code) => {
			const repo = makeRepo(interrupted, green);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAKE_SIGNAL_PARENT: signal,
			});
			expect(result.signal).toBeNull();
			expect(result.status).toBe(code);
			expect(result.stdout).not.toContain("VERDICT");
			expect(result.stdout).not.toMatch(
				/CAUSED-BY-CHANGE|RED-ON-BASE|ALL-GREEN/,
			);
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
			const [child] = baseTests(repo);
			expect(() => process.kill(child.pid, 0)).toThrow(/ESRCH/);
			// The runner's own child died with the process group (no marker).
			expect(fs.existsSync(`${repo.probeLog}.grandchild`)).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a runner that ignores SIGTERM is SIGKILLed rather than waited out",
		async () => {
			const repo = makeRepo(interrupted, green);
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				FAKE_SIGNAL_PARENT: "SIGTERM",
				FAKE_IGNORE_SIGTERM: "1",
			});
			expect(result.status).toBe(143);
			// Waited out, the ignoring runner would reach its own 8s exit and write this.
			expect(fs.existsSync(`${repo.probeLog}.survived`)).toBe(false);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a SIGKILLed run leaves a worktree that the next run reaps, unlinking first",
		async () => {
			const repo = makeRepo(interrupted, green);
			const killed = await run(repo, [A, "--base", "HEAD~1"], {
				FAKE_SIGNAL_PARENT: "SIGKILL",
			});
			expect(killed.signal).toBe("SIGKILL");
			const [stranded] = baseTests(repo);
			// Precondition: the leftover is real (registered, symlink still in place).
			expect(worktrees(repo)).toBe(2);
			expect(
				fs.lstatSync(path.join(stranded.cwd, "node_modules")).isSymbolicLink(),
			).toBe(true);
			expect(cleanupLines(repo)).toEqual([]);

			const next = await run(repo, [A, "--base", "HEAD~1"]);
			expect(next.status).toBe(0);
			expectCleanedUp(repo);
			expect(fs.existsSync(stranded.cwd)).toBe(false);
			// One removal for the reaped leftover, one for the second run's own worktree.
			expect(cleanupLines(repo)).toEqual([
				"unlink-before-remove",
				"unlink-before-remove",
			]);
		},
	);

	// An archive base tree is not a registered worktree: the reaper must not ask
	// Git to remove it (a "worktree remove failed" line on every stale run) and
	// must still unlink the shared node_modules before deleting the directory.
	it.skipIf(process.platform === "win32")(
		"a SIGKILLed archive-tree run is reaped by the next run without a git worktree remove",
		async () => {
			const repo = makeRepo(interrupted, green);
			const killed = await run(repo, [A, "--base", "HEAD~1"], {
				FAKE_SIGNAL_PARENT: "SIGKILL",
				FAIL_WORKTREE_ADD: "1",
			});
			expect(killed.signal).toBe("SIGKILL");
			const [stranded] = baseTests(repo);
			expect(worktrees(repo)).toBe(1);
			expect(
				fs.lstatSync(path.join(stranded.cwd, "node_modules")).isSymbolicLink(),
			).toBe(true);

			const next = await run(repo, [A, "--base", "HEAD~1"], {
				FAIL_WORKTREE_ADD: "1",
			});
			expect(next.status).toBe(0);
			expect(next.stderr).not.toContain("worktree remove failed");
			expectCleanedUp(repo);
			expect(fs.existsSync(stranded.cwd)).toBe(false);
			expect(fs.existsSync(path.join(repo.root, "node_modules"))).toBe(true);
			expect(cleanupLines(repo)).toEqual([]);
		},
	);
});

describe("shared test-suite slot (#3853)", () => {
	it("waits behind a live exclusive holder and refuses to run vitest", async () => {
		// The whole red-on-base run takes one shared slot. A full-suite
		// (exclusive) holder must make it wait and then refuse, never run
		// concurrently: a real in-process store plus the real spawned CLI, no
		// mocked lock.
		const repo = makeRepo(
			{ files: { [A]: file(pass("t")) } },
			{ files: { [A]: file(pass("t")) } },
		);
		fs.mkdirSync(repo.ambientHome, { recursive: true });
		const previousHome = process.env.PI_LENS_HOME;
		process.env.PI_LENS_HOME = repo.ambientHome;
		const exclusive = await acquireTestLock({
			lockPath: getLockPath(),
			slots: 2,
			pollIntervalMs: 10,
			heartbeatIntervalMs: 5_000,
		});
		try {
			const result = await run(repo, [A, "--base", "HEAD~1"], {
				PI_LENS_TEST_LOCK_TIMEOUT_MS: "250",
			});
			expect(result.status).toBe(3);
			expect(result.stderr).toContain("exclusive test-suite lock held by PID");
			// The slot was never free: no test process ran.
			expect(probes(repo).filter((entry) => entry.phase === "test")).toEqual(
				[],
			);
		} finally {
			await exclusive.release();
			if (previousHome === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = previousHome;
		}
	});

	it("SIGINT while the slot is busy ends the wait: no build, no tree (#5870 T4)", async () => {
		// Recurrence: the runner swallowed the signal while the slot was busy, so
		// the tool kept waiting, then built and ran after the user had stopped it.
		const repo = makeRepo(
			{ files: { [A]: file(pass("t")) } },
			{ files: { [A]: file(pass("t")) } },
		);
		fs.mkdirSync(repo.ambientHome, { recursive: true });
		// The exclusive suite lock, held by this live test process.
		fs.writeFileSync(
			path.join(repo.ambientHome, "test-suite.lock"),
			JSON.stringify({
				pid: process.pid,
				startedIso: new Date().toISOString(),
			}),
		);
		const child = spawn(
			process.execPath,
			[CLI, A, "--base", "HEAD~1", "--test-command", FAKE],
			{ cwd: repo.root, env: childEnv(repo) },
		);
		cleanups.push(() => child.kill("SIGKILL"));
		let stderr = "";
		await new Promise<void>((waiting) => {
			child.stderr.on("data", (chunk) => {
				stderr += chunk;
				if (stderr.includes("waiting for a shared test-suite slot")) waiting();
			});
		});
		child.kill("SIGINT");
		// Ends on the exit; a tool that keeps waiting runs into the case's own
		// timeout, which the cleanup above then kills.
		const ended = await new Promise<string>((settle) => {
			child.once("exit", (status, signal) => {
				settle(`exit ${status ?? signal}`);
			});
		});
		expect(ended).toMatch(/^exit (130|SIGINT)$/);
		expect(probes(repo)).toEqual([]);
		expect(worktrees(repo)).toBe(1);
	}, 60_000);
});
