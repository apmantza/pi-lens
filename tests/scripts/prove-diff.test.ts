import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
	caveatsOf,
	classifyChanges,
	decideExit,
	isTestFile,
	parseNameStatus,
	proofVerdict,
	survivorsOf,
	summarizeMutation,
	verdictOf,
} from "../../scripts/prove-diff.mjs";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { acquireTestLock } from "../../scripts/lib/suite-lock.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { gitExecFileSync, gitFixtureEnv } from "../support/git-fixture-env.js";
import { spawnResult } from "../support/spawn-result.js";
import { HANG_MS, HANG_SOURCE } from "../support/hang-child.mjs";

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

/**
 * Every fixture-suite case here cuts real Git trees and runs real builds and
 * vitest children in them; the revert half plus its HEAD control builds in two
 * trees. Measured on master at ambient load average 28-38: 1.7-4.7 s for a
 * one-tree case and 4.65 s for the #6062 dist case; under eight busy loops the
 * #6254 revert-half tool-failure case took 11.2 s against the 5 s default cap,
 * and the token-recording sibling timed out at 6.8 s. A 60 s file default
 * matches the sibling real-spawn suites (#6309) and stays below the harness's
 * 180 s spawnSync ceiling.
 */
const CLI_SUITE_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: CLI_SUITE_TIMEOUT_MS });

const cleanups: (() => void)[] = [];
afterAll(() => {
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
		"// The driver tree must carry the built dist/ (#6062).",
		"if (spec.needsDist && !fs.existsSync('dist/marker.mjs')) {",
		'\tconsole.error("dist is missing in the driver tree");',
		"\tprocess.exit(8);",
		"}",
		"if (process.env.PROVE_ARGV_OUT)",
		"\tfs.writeFileSync(process.env.PROVE_ARGV_OUT, JSON.stringify(argv));",
		"if (process.env.PROVE_ENV_OUT)",
		"\tfs.writeFileSync(process.env.PROVE_ENV_OUT, JSON.stringify([process.env.TMPDIR, process.env.HOME, process.env.PILENS_DATA_DIR]));",
		"if (spec.report) {",
		'\tfs.mkdirSync("reports/mutation", { recursive: true });',
		"\t// `rawMeta` writes the meta as given, so a test can hand the tool a non-object.",
		"\tconst meta = spec.rawMeta ? spec.report.piLensMutationDiff : { ...spec.report.piLensMutationDiff, base: arg('--base'), headSha: arg('--head-sha') };",
		'\tfs.writeFileSync("reports/mutation/mutation.json", JSON.stringify({ ...spec.report, piLensMutationDiff: meta }));',
		"\t// Outside the tree, so a test can see the report existed before a kill.",
		'\tif (spec.hangMs) fs.writeFileSync(process.env.PROVE_MARKER, "report written");',
		"}",
		"// A driver that outlives the backstop, after its results are on disk.",
		"if (spec.hangMs) await new Promise((r) => setTimeout(r, spec.hangMs));",
		"if (spec.say) console.error(spec.say);",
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
	// Red on the reverted tree only if the revert really restored the source the
	// PR deletes (#5870 R4: a `restored` row with no file behind it).
	gone: [
		"tests/gone.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit("sees the deleted source gone", () => { expect(existsSync("src/gone.mjs")).toBe(false); });\n',
	],
	// The skipped case of `skippedAtHead`, beside a case that passes everywhere:
	// HEAD passes a case, but never the one the reverted tree failed.
	skippedBesidePass: [
		"tests/skipped.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit.skipIf(existsSync("src/added.mjs"))("runs only without the added module", () => { expect(1).toBe(2); });\nit("passes everywhere", () => { expect(1).toBe(1); });\n',
	],
	// Records the data directory the proof child sees.
	dataDir: [
		"tests/data-dir.test.ts",
		'import { writeFileSync } from "node:fs";\nimport { it } from "vitest";\nit("records its data dir", () => { writeFileSync(process.env.PROVE_MARKER!, process.env.PILENS_DATA_DIR ?? ""); });\n',
	],
	// Opens every src/ file the tree's Git index lists, as tests that read
	// `git ls-files` and then each file do, and records the list (#5870 S1/S2,
	// CR SrkE). It reads the index file itself, so no Git runs in the child.
	lsFiles: [
		"tests/ls-files.test.ts",
		'import { readFileSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { it } from "vitest";\nit("reads every tracked source", () => { const index = readFileSync(join(readFileSync(".git", "utf8").replace("gitdir:", "").trim(), "index")); const listed = ["src/added.mjs", "src/gone.mjs", "src/stable.mjs", "src/value.mjs"].filter((file) => index.includes(file)); writeFileSync(process.env.PROVE_MARKER!, listed.join("\\n")); for (const file of listed) readFileSync(file); });\n',
	],
	// Records the env one run sees, and is red only where the PR's added module
	// is absent (#5870 S4, CR SrkN).
	envRecord: [
		"tests/env-record.test.ts",
		'import { appendFileSync, existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit("records its env", () => { appendFileSync(process.env.PROVE_MARKER!, `${JSON.stringify([process.env.TMPDIR, process.env.HOME, process.env.PILENS_DATA_DIR])}\\n`); expect(existsSync("src/added.mjs")).toBe(true); });\n',
	],
	// Records the token the proof child sees, red only where the PR's added
	// module is absent (#6254: the tool reads the PR with it, children must not).
	tokenRecord: [
		"tests/token-record.test.ts",
		'import { appendFileSync, existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit("records its token", () => { appendFileSync(process.env.PROVE_MARKER!, `token=${process.env.GITHUB_TOKEN ?? ""}\\n`); expect(existsSync("src/added.mjs")).toBe(true); });\n',
	],
	// A case titled "x" the reverted tree fails, beside a passing case of the
	// same title (#5870 S6, CR SrkA). `twin`: both cases exist in both runs,
	// the failing one skipped at HEAD. `twinAtHead`: the passing one exists only
	// at HEAD. `twinReverted`: the failing one exists only on the reverted tree.
	twin: [
		"tests/twin.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nit.skipIf(existsSync("src/added.mjs"))("x", () => { expect(1).toBe(2); });\nit("x", () => { expect(1).toBe(1); });\n',
	],
	twinAtHead: [
		"tests/twin-head.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nif (existsSync("src/added.mjs")) it("x", () => { expect(1).toBe(1); });\nit.skipIf(existsSync("src/added.mjs"))("x", () => { expect(1).toBe(2); });\n',
	],
	twinReverted: [
		"tests/twin-reverted.test.ts",
		'import { existsSync } from "node:fs";\nimport { expect, it } from "vitest";\nif (!existsSync("src/added.mjs")) it("x", () => { expect(1).toBe(2); });\nit("x", () => { expect(1).toBe(1); });\n',
	],
	// Writes its pid (and its vitest's pid beside it), optionally signals the
	// tool under test (PROVE_DIFF_PID is its pid: see `run`), then waits
	// PROVE_HANG_MS. The tool's own kill is what ends it, so no harness timer or
	// poll is needed.
	hang: [
		"tests/hang.test.ts",
		'import { writeFileSync } from "node:fs";\nimport { it } from "vitest";\nit("hangs", async () => { writeFileSync(process.env.PROVE_MARKER!, String(process.pid)); writeFileSync(`${process.env.PROVE_MARKER}.vitest`, String(process.ppid)); if (process.env.PROVE_SIGNAL) process.kill(Number(process.env.PROVE_DIFF_PID), process.env.PROVE_SIGNAL as NodeJS.Signals); await new Promise((resolve) => setTimeout(resolve, Number(process.env.PROVE_HANG_MS ?? 60000))); }, 130000);\n',
	],
} as const;

// A package that declares `build:dist` (#6062): each build step appends its name
// to the run's marker file, so the order and the count are readable, and the
// dist step leaves the module a test imports. Gitignored, as in the real tree.
const BUILD_MARK =
	'import { appendFileSync, existsSync } from "node:fs";\nappendFileSync(process.env.PROVE_MARKER, "build\\n");\n';
const DIST_MARK =
	'import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";\nappendFileSync(process.env.PROVE_MARKER, "dist\\n");\n';
const DIST_WRITE =
	'mkdirSync("dist", { recursive: true });\nwriteFileSync("dist/marker.mjs", \'export const marker = "built";\\n\');\n';
const withDist = (distTail: string, buildTail = "") => ({
	"package.json": JSON.stringify({
		scripts: { build: "node build.mjs", "build:dist": "node build-dist.mjs" },
	}),
	".gitignore": "node_modules\nreports\ndist\n",
	"build.mjs": BUILD_MARK + buildTail,
	"build-dist.mjs": DIST_MARK + distTail,
});
// Imports a module only `build:dist` leaves, and fails on the reverted source.
const DIST_TEST = [
	"tests/dist.test.ts",
	'import { expect, it } from "vitest";\nimport { marker } from "../dist/marker.mjs";\nimport { value } from "../src/value.mjs";\nit("reads dist and the new value", () => { expect(marker).toBe("built"); expect(value()).toBe("new"); });\n',
] as const;

// Red unless an earlier run left its marker in `dir` (an expression in the test
// file), and leaves one: a state-persisting test (#5870 S3, CR SrkN).
const stateTest = (name: string, dir: string) =>
	[
		`tests/state-${name}.test.ts`,
		`import { existsSync, mkdirSync, writeFileSync } from "node:fs";\nimport { homedir, tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { expect, it } from "vitest";\nit("finds what an earlier run left", () => { const dir = ${dir}; const marker = join(dir, "prove-state"); const seen = existsSync(marker); mkdirSync(dir, { recursive: true }); writeFileSync(marker, "left"); expect(seen).toBe(true); });\n`,
	] as const;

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
		realGit,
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
	// Recurrence (#6254): CI runs this suite inside a pull_request job, whose
	// event payload the tool now reads. A fixture run that inherited it would be
	// judged as the real PR and no case here would mean what it says; each case
	// that wants a PR writes its own (`prEvent`).
	for (const name of PR_ENV) if (!(name in extra)) delete env[name];
	return env;
}

const PR_ENV = [
	"GITHUB_EVENT_PATH",
	"GITHUB_TOKEN",
	"GITHUB_API_URL",
	"GITHUB_REPOSITORY",
] as const;

/** A `pull_request` event payload for the fixture run, as the CI job carries it. */
function prEvent(repo: Repo, pr: { title: string; body?: string }) {
	const file = path.join(path.dirname(repo.out), "event.json");
	fs.writeFileSync(
		file,
		JSON.stringify({ pull_request: { number: 7, body: "", ...pr } }),
	);
	return { GITHUB_EVENT_PATH: file };
}

function run(
	repo: Repo | undefined,
	argv: string[],
	extra: Record<string, string> = {},
	direct = false,
) {
	// `exec` keeps the shell's pid, so PROVE_DIFF_PID names the tool itself: a
	// fixture test can signal it from inside the run, deterministically.
	const cliArgs = [CLI, ...argv, ...(repo ? ["--json", repo.out] : [])];
	const env = repo
		? childEnv(repo, extra)
		: mergeWindowsEnvironment(process.env, extra);
	return spawnResult(
		direct ? process.execPath : "sh",
		direct
			? cliArgs
			: [
					"-c",
					'PROVE_DIFF_PID=$$ exec "$0" "$@"',
					process.execPath,
					...cliArgs,
				],
		{
			...(repo ? { cwd: repo.root } : {}),
			timeout: 180_000,
			env,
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
	// Recurrence (#6254): a Stryker dry-run failure on files that pass outside
	// Stryker read exit 1 on #6148, #6157, #6200 and #6209, and on the last two
	// it outranked a real `still_passes` finding.
	it("a revert-half tool failure outranks a finding; a mutate-half one moves no exit; survivors never change it", () => {
		expect(
			decideExit({
				revert: { status: "tool_failure", tests: [test("still_passes")] },
				mutate: { status: "ok" },
			}),
		).toBe(1);
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("still_passes")] },
				mutate: { status: "tool_failure" },
			}),
		).toBe(2);
		expect(
			decideExit({
				revert: { status: "ok", tests: [test("failed")] },
				mutate: { status: "tool_failure" },
			}),
		).toBe(0);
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

	// Recurrence (#6254): `Prove diff` read red on test-only and governance PRs
	// (#6221: 11 `still_passes`, no source to revert). A PR known not to be a bug
	// fix has no red-first verdict to fail, whatever the revert half found; a
	// report that never said (no `pr`) is judged.
	it("a PR that is not judged exits 0 whatever the halves found; no `pr` is judged", () => {
		const findings = {
			revert: { status: "tool_failure", tests: [test("still_passes")] },
			mutate: { status: "tool_failure" },
		};
		expect(decideExit({ ...findings, pr: { judged: false } })).toBe(0);
		expect(decideExit({ ...findings, pr: { judged: true } })).toBe(1);
		expect(decideExit(findings)).toBe(1);
	});
});

describe("prove-diff verdict and cause (#6254)", () => {
	const test = (verdict: string, accepted?: string) => ({ verdict, accepted });
	const judged = { judged: true, via: "title", source: "live" };
	const verdictOfRun = (report: Record<string, unknown>) => {
		const withOutcome = { ...report, outcome: decideExit(report as never) };
		const { verdict, cause, counts } = proofVerdict(withOutcome as never);
		return { verdict, cause, counts };
	};

	it.each([
		[
			"red: the first finding kind names the cause, every kind is counted",
			{
				pr: judged,
				revert: {
					status: "ok",
					tests: [test("compile_only"), test("red_at_head"), test("failed")],
				},
				mutate: { status: "ok" },
			},
			"red",
			"red_at_head",
		],
		[
			"red: a mutate tool failure does not hide a finding",
			{
				pr: judged,
				revert: { status: "ok", tests: [test("still_passes")] },
				mutate: { status: "tool_failure" },
			},
			"red",
			"still_passes",
		],
		[
			"tool_failure: the revert half could not run",
			{
				pr: judged,
				revert: { status: "tool_failure", tests: [] },
				mutate: { status: "ok" },
			},
			"tool_failure",
			"revert_tool_failure",
		],
		[
			"inconclusive: only the mutate half failed",
			{
				pr: judged,
				revert: { status: "ok", tests: [test("failed")] },
				mutate: { status: "tool_failure" },
			},
			"inconclusive",
			"mutate_tool_failure",
		],
		[
			"not_judged: no verdict, whatever the halves hold",
			{
				pr: { judged: false, via: "not_a_fix", source: "live" },
				revert: { status: "ok", tests: [test("still_passes")] },
				mutate: { status: "tool_failure" },
			},
			"not_judged",
			"not_a_fix",
		],
		[
			"not_clean: a control is accepted, not proved",
			{
				pr: judged,
				revert: {
					status: "ok",
					tests: [test("still_passes", "pins the unchanged path")],
				},
				mutate: { status: "ok" },
			},
			"not_clean",
			"caveats",
		],
		[
			"clean: every half conclusive",
			{
				pr: judged,
				revert: { status: "ok", tests: [test("failed")] },
				mutate: { status: "ok" },
			},
			"clean",
			"proved",
		],
	])("%s", (_, report, verdict, cause) => {
		expect(verdictOfRun(report)).toMatchObject({ verdict, cause });
	});

	it("counts every finding kind and the accepted files", () => {
		expect(
			verdictOfRun({
				pr: judged,
				revert: {
					status: "ok",
					tests: [
						test("still_passes"),
						test("still_passes", "a reason for it"),
						test("compile_only"),
						test("failed"),
					],
				},
			}).counts,
		).toEqual({
			failed: 1,
			still_passes: 2,
			red_at_head: 0,
			compile_only: 1,
			accepted: 1,
		});
	});
});

describe("prove-diff closes `clean` only from conclusive states (#5870 r5)", () => {
	// Recurrence: three review rounds each found one more driver field (the range
	// sample, the file cap, the test cap) that a per-field caveat had not named,
	// so the closing line said `clean` over work the run skipped.
	const real = JSON.parse(fs.readFileSync(REAL_MUTATION_REPORT, "utf8"));
	const closing = (meta: Record<string, unknown>, status = 0) => {
		const report = structuredClone(real);
		Object.assign(report.piLensMutationDiff, meta);
		return caveatsOf({ mutate: summarizeMutation(status, report) });
	};
	const selection = real.piLensMutationDiff.testSelection;

	it("a real driver report names only fields it knows, all conclusive: `clean`", () => {
		expect(closing({})).toEqual([]);
		// The conclusive value of every extent field, spelled out.
		expect(
			closing({
				filesSkippedOverCap: [],
				filesUncovered: [],
				filesNoSourceMap: [],
				testsExcluded: [],
				testsDroppedAfterFailure: [],
				rangesSampled: false,
				shardCount: 1,
				dryRunTimeout: null,
				testSelection: { ...selection, dropped: 0, overBudget: 0 },
			}),
		).toEqual([]);
	});

	it.each([
		[
			{ filesSkippedOverCap: ["a.ts", "b.ts"] },
			"mutate 2 file(s) over the file cap",
		],
		[{ filesUncovered: ["a.ts"] }, "mutate 1 file(s) with no covering test"],
		[{ filesNoSourceMap: ["a.ts"] }, "mutate 1 file(s) with no source map"],
		[
			{ testsExcluded: [{ file: "tests/a.test.ts", reason: "spawns" }] },
			"mutate 1 test file(s) excluded",
		],
		// Recurrence (#6062 review F2): a failure drop printed under the registry's
		// label, and a reader of the job log could not tell a choice from a finding.
		[
			{
				testsDroppedAfterFailure: [
					{ file: "tests/a.test.ts", reason: "passes alone" },
				],
			},
			"mutate 1 test file(s) dropped after failing the dry run",
		],
		[
			{ testSelection: { ...selection, dropped: 2 } },
			"mutate 2 test(s) dropped by the test cap",
		],
		[
			{ testSelection: { ...selection, overBudget: 3 } },
			"mutate 3 test(s) dropped by the runtime cap",
		],
		[{ shardIndex: 1, shardCount: 2 }, "mutate shard 2 of 2"],
		[
			{ rangesSampled: true, rangesEvaluated: 1, rangesTotal: 22 },
			"mutate sampled 1 of 22 ranges",
		],
		[{ dryRunTimeout: { minutes: 5 } }, "mutate the dry run timed out"],
		// Fail closed: a field or a value this reader does not know is a limit.
		[{ futureCap: 3 }, "mutate unrecognized report field futureCap"],
		[{ constructor: 3 }, "mutate unrecognized report field constructor"],
		[{ rangesSampled: "yes" }, "mutate unrecognized rangesSampled value"],
		[
			{ filesSkippedOverCap: "a.ts" },
			"mutate unrecognized filesSkippedOverCap value",
		],
		[
			{ testSelection: { dropped: "2" } },
			"mutate unrecognized testSelection value",
		],
		// Positive proof on `ok` (#5870 F12): a null field records nothing either.
		[
			{ shardCount: null },
			"mutate 1 coverage field(s) missing from the report",
		],
		[{ rangesEvaluated: "1" }, "mutate evaluated 1 of 1 ranges, unsampled"],
		[{ testsRun: "tests/a.test.ts" }, "mutate unrecognized testsRun value"],
	])("%j closes `not clean: %s`", (meta, caveat) => {
		expect(closing(meta)).toEqual([caveat]);
	});

	// Recurrence (#6062): the driver now drops a failing test the diff does not
	// reach and records `{ file, reason }`; a reader of the limit line needs the
	// reason, which the file name alone does not give.
	it("names why a test file was excluded beside its name", () => {
		const report = structuredClone(real);
		report.piLensMutationDiff.testsExcluded = [
			{ file: "tests/a.test.ts", reason: "failed the initial run" },
			"tests/b.test.ts",
		];
		expect(summarizeMutation(0, report).limits).toContainEqual({
			label: "2 test file(s) excluded",
			items: ["tests/a.test.ts (failed the initial run)", "tests/b.test.ts"],
		});
	});

	it("a limit is named beside a non-ok status too", () => {
		expect(
			closing(
				{
					partial: { reason: "budget", evaluated: 1 },
					rangesSampled: true,
					rangesEvaluated: 1,
					rangesTotal: 22,
				},
				1,
			),
		).toEqual(["mutate partial", "mutate sampled 1 of 22 ranges"]);
	});

	it("a revert status other than `ok` is never `clean`, whatever its name", () => {
		expect(caveatsOf({ revert: { status: "ok", tests: [] } })).toEqual([]);
		expect(caveatsOf({ revert: { status: "no_tests", tests: [] } })).toEqual([
			"revert no_tests",
		]);
		expect(caveatsOf({ revert: { status: "skipped", tests: [] } })).toEqual([
			"revert skipped",
		]);
	});
});

// -- the CLI, on fixture repos -------------------------------------------------
// win32-skip: the fixture cuts a POSIX sh git shim and runs the CLI through sh;
// only the cases that failed in the Windows weekly run carry the per-test skip.

describe.concurrent("prove-diff revert half on a fixture repo", () => {
	it.skipIf(process.platform === "win32")(
		"`failed`: a new test red on the reverted source exits 0; sources are restored or removed, helpers stay",
		async () => {
			const repo = makeRepo({
				tests: [T.failed, T.gone],
				drop: ["src/gone.mjs"],
			});
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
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
				// The deleted source is back in the reverted tree, not only reported so.
				expect.objectContaining({
					file: "tests/gone.test.ts",
					verdict: "failed",
					failedNames: ["sees the deleted source gone"],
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
		},
	);

	it.skipIf(process.platform === "win32")(
		"`still_passes`: a test the reverted source still satisfies is a finding, exit 2; a helper reverted would turn the helper test `failed`",
		async () => {
			const repo = makeRepo({ tests: [T.still, T.helper] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(result.stdout).toContain("prove-diff: exit 2 (finding)");
			expect(verdicts(repo)).toEqual({
				"tests/still.test.ts": "still_passes",
				// tests/support/helper.mjs stays at HEAD ("head"); reverted to base
				// ("base") this test would fail and read `failed`.
				"tests/helper.test.ts": "still_passes",
			});
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"`compile_only`: a test that cannot load on the reverted tree proves nothing, exit 2",
		async () => {
			const repo = makeRepo({ tests: [T.load] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({ "tests/load.test.ts": "compile_only" });
			expect(readReport(repo).revert.tests[0].detail).toMatch(/added\.mjs/);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"`compile_only` for every file when the reverted tree does not build; no test runs",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed, T.still] },
				// HEAD builds (the PR adds src/added.mjs); the reverted tree has no such
				// file, so the base's build script fails there.
				{
					"build.mjs":
						'import { existsSync } from "node:fs";\nprocess.exit(existsSync("src/added.mjs") ? 0 : 3);\n',
				},
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({
				"tests/failed.test.ts": "compile_only",
				"tests/still.test.ts": "compile_only",
			});
			expect(readReport(repo).revert.tests[0].detail).toContain(
				"build exited 3",
			);
			expectCleanedUp(repo);
		},
	);

	// Recurrence (#6062, #6056's Prove diff job 149298800573): neither tree had a
	// dist/, so every test that reaches a scripts/lib module importing it read
	// `compile_only` (`Cannot find module '../../dist/...'`) and proved nothing.
	it.skipIf(process.platform === "win32")(
		"builds dist/ after the build in the reverted tree and the HEAD tree, so a test that imports it loads (#6062)",
		async () => {
			const repo = makeRepo({ tests: [DIST_TEST] }, withDist(DIST_WRITE));
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(0);
			expect(readReport(repo).revert.tests).toEqual([
				expect.objectContaining({
					file: "tests/dist.test.ts",
					verdict: "failed",
					failedNames: ["reads dist and the new value"],
				}),
			]);
			// The reverted tree, then the HEAD tree: the build, then the dist build.
			expect(fs.readFileSync(repo.marker, "utf8")).toBe(
				"build\ndist\nbuild\ndist\n",
			);
			expectCleanedUp(repo);
		},
	);

	// Recurrence (#6062): a base that predates `build:dist` has no such script,
	// and `npm run` of a missing script exits 1, which would read as a build
	// failure of the reverted tree.
	it.skipIf(process.platform === "win32")(
		"builds without a dist step when the tree's package.json declares none",
		async () => {
			const repo = makeRepo({ tests: [T.failed] }, { "build.mjs": BUILD_MARK });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(0);
			expect(fs.readFileSync(repo.marker, "utf8")).toBe("build\nbuild\n");
		},
	);

	it.skipIf(process.platform === "win32")(
		"a dist build that fails on the reverted tree leaves every file `compile_only`: no test runs",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed, T.still] },
				// The reverted tree has no src/added.mjs, so its dist build exits 5.
				withDist('process.exit(existsSync("src/added.mjs") ? 0 : 5);\n'),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({
				"tests/failed.test.ts": "compile_only",
				"tests/still.test.ts": "compile_only",
			});
			expect(readReport(repo).revert.tests[0].detail).toContain(
				"build exited 5",
			);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a build that fails never reaches the dist build",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed] },
				withDist(
					DIST_WRITE,
					'process.exit(existsSync("src/added.mjs") ? 0 : 3);\n',
				),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			// The reverted tree's build failed: no dist step ran there, and no file
			// reads `failed`, so no HEAD tree was cut.
			expect(fs.readFileSync(repo.marker, "utf8")).toBe("build\n");
			expect(verdicts(repo)).toEqual({
				"tests/failed.test.ts": "compile_only",
			});
		},
	);

	it.skipIf(process.platform === "win32")(
		"a dist build that fails on the HEAD tree leaves `failed` unproven: tool failure, exit 1",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed] },
				// The reverted tree builds dist; HEAD (it has src/added.mjs) does not.
				withDist('process.exit(existsSync("src/added.mjs") ? 6 : 0);\n'),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(1);
			expect(readReport(repo).revert).toMatchObject({
				status: "tool_failure",
				reason: expect.stringContaining("HEAD build exited 6"),
			});
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a mix is judged per file: one `failed`, one `still_passes`, exit 2",
		async () => {
			const repo = makeRepo({ tests: [T.failed, T.still] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({
				"tests/failed.test.ts": "failed",
				"tests/still.test.ts": "still_passes",
			});
		},
	);

	it.skipIf(process.platform === "win32")(
		"an accepted reason keeps the verdict and clears the exit; a stray or reasonless accept is a tool failure",
		async () => {
			const repo = makeRepo({ tests: [T.failed, T.still] });
			const accepted = await run(repo, [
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
			const stray = await run(repo, [
				"--base",
				"HEAD~1",
				"--revert-only",
				"--accept",
				"tests/nope.test.ts=not in the diff at all",
			]);
			expect(stray.status).toBe(1);
			expect(stray.stderr).toContain("not a changed test file");
			const reasonless = await run(repo, [
				"--base",
				"HEAD~1",
				"--accept",
				"tests/still.test.ts=ok",
			]);
			expect(reasonless.status).toBe(1);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a changed path is restored literally, never as a pathspec glob (#5870 R5)",
		async () => {
			// Recurrence: `[t]ests/support/helper.mjs` reached `git checkout` as a glob,
			// matched tests/support/helper.mjs too, and reverted a helper that stays
			// at HEAD, so a test the diff never proved read `failed`.
			const glob = "[t]ests/support/helper.mjs";
			const repo = makeRepo(
				{ tests: [T.helper], extra: { [glob]: "head\n" } },
				{ [glob]: "base\n" },
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(readReport(repo).revert.reverts).toContainEqual({
				path: glob,
				action: "restored",
			});
			expect(verdicts(repo)).toEqual({
				"tests/helper.test.ts": "still_passes",
			});
			expect(result.status).toBe(2);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"the reverted tree's index lists the base's sources, so a test reading `git ls-files` runs as on the base (#5870 S1, S2)",
		async () => {
			// Recurrence (CR SrkE): an added source left the disk but stayed in the
			// index, so this test read ENOENT on the reverted tree only, passed in the
			// HEAD control, and closed `exit 0 (clean)` on a red no source decided.
			const repo = makeRepo({ tests: [T.lsFiles] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			// It passes on a base checkout, so it proves nothing about the change.
			expect(verdicts(repo)).toEqual({
				"tests/ls-files.test.ts": "still_passes",
			});
			expect(result.status).toBe(2);
			// No HEAD control ran, so the list is the reverted run's: the base's.
			expect(fs.readFileSync(repo.marker, "utf8")).toBe(
				git(repo.root, "ls-tree", "-r", "--name-only", "HEAD~1", "--", "src"),
			);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a build that never ran to an exit is a tool failure, not `compile_only` (#5870 S5)",
		async () => {
			// Recurrence (CR SrkY): `spawn npm ENOENT` read as every file
			// `compile_only`, exit 2 (finding), and `--accept` turned it into exit 0.
			const repo = makeRepo({ tests: [T.failed] });
			// PATH holds the git shim and a shell, and no npm.
			const shell = path.join(path.dirname(repo.bin), "shell");
			fs.mkdirSync(shell);
			fs.symlinkSync("/bin/sh", path.join(shell, "sh"));
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PATH: `${repo.bin}${path.delimiter}${shell}`,
			});
			expect(readReport(repo).revert).toMatchObject({
				status: "tool_failure",
				reason: expect.stringContaining("ENOENT"),
			});
			expect(result.status).toBe(1);
			expectCleanedUp(repo);
		},
	);

	it("no changed test file is `no_tests`, exit 0, and no tree is cut", async () => {
		const repo = makeRepo({});
		const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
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

describe.concurrent("prove-diff HEAD control: `failed` needs the file green at HEAD (#5870 F2)", () => {
	// Recurrence: a test red for a scratch-tree reason (an ignored local file the
	// tree cut from HEAD lacks) read `failed` and exited 0 as proof.
	const ignoreLocal = { ".gitignore": "node_modules\nreports\n.localfile\n" };
	const withLocalFile = (repo: Repo) =>
		fs.writeFileSync(path.join(repo.root, ".localfile"), "present");

	it.skipIf(process.platform === "win32")(
		"a file that is red at HEAD too is `red_at_head`, with the failure it shows; exit 2",
		async () => {
			const repo = makeRepo({ tests: [T.failed, T.local] }, ignoreLocal);
			withLocalFile(repo);
			// The file is in the checkout and ignored by Git: only the scratch tree,
			// cut from HEAD, lacks it.
			expect(git(repo.root, "check-ignore", ".localfile")).toBe(".localfile");
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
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
		},
	);

	it.skipIf(process.platform === "win32")(
		"an accepted reason clears the exit and keeps the verdict",
		async () => {
			const repo = makeRepo({ tests: [T.local] }, ignoreLocal);
			withLocalFile(repo);
			const result = await run(repo, [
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
		},
	);

	it.skipIf(process.platform === "win32")(
		"a case that imports the added module is green at HEAD, so it stays `failed`, with its first failure shown",
		async () => {
			// An absent module is the same red-first absence as an absent export, which
			// the control must keep as proof; the first failure line lets a reader see it.
			const repo = makeRepo({ tests: [T.dynamic] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(0);
			expect(verdicts(repo)).toEqual({ "tests/dynamic.test.ts": "failed" });
			expect(readReport(repo).revert.tests[0].firstFailure).toMatch(
				/added\.mjs/,
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a HEAD tree that does not build leaves `failed` unproven: tool failure, exit 1",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed] },
				// The reverted tree builds (no added.mjs); HEAD does not.
				{
					"build.mjs":
						'import { existsSync } from "node:fs";\nprocess.exit(existsSync("src/added.mjs") ? 3 : 0);\n',
				},
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(1);
			expect(readReport(repo).revert).toMatchObject({
				status: "tool_failure",
				reason: expect.stringContaining("HEAD control"),
			});
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a file that ran no case at HEAD controls nothing: `red_at_head`",
		async () => {
			const repo = makeRepo({ tests: [T.skippedAtHead] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({
				"tests/skipped.test.ts": "red_at_head",
			});
			expect(readReport(repo).revert.tests[0].detail).toContain(
				"no case executed",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"HEAD confirms per case: an unrelated case passing at HEAD does not confirm a skipped one (#5870 R3)",
		async () => {
			const repo = makeRepo({ tests: [T.skippedBesidePass] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(verdicts(repo)).toEqual({
				"tests/skipped.test.ts": "red_at_head",
			});
			expect(readReport(repo).revert.tests[0].detail).toContain(
				"runs only without the added module",
			);
			expect(result.status).toBe(2);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a case title that is not unique in either run confirms nothing (#5870 S6)",
		async () => {
			// Recurrence (CR SrkA): the failing "x" was skipped at HEAD, a passing "x"
			// beside it matched by title, and the file closed `exit 0 (clean)`.
			const repo = makeRepo({
				tests: [T.twin, T.twinAtHead, T.twinReverted],
			});
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(verdicts(repo)).toEqual({
				"tests/twin.test.ts": "red_at_head",
				"tests/twin-head.test.ts": "red_at_head",
				"tests/twin-reverted.test.ts": "red_at_head",
			});
			for (const row of readReport(repo).revert.tests)
				expect(row.detail).toBe("did not pass at HEAD: x (title not unique)");
			expect(result.status).toBe(2);
			expectCleanedUp(repo);
		},
	);

	// A global teardown that misbehaves only at HEAD (the added module exists
	// there), after vitest wrote its JSON report.
	const teardownAtHead = {
		"vitest.config.mjs":
			'export default { test: { globalSetup: ["./teardown.mjs"] } };\n',
		"teardown.mjs":
			'import { existsSync } from "node:fs";\nexport default () => async () => {\n\tif (!existsSync("src/added.mjs")) return;\n\tif (process.env.PROVE_TEARDOWN === "throw") throw new Error("teardown threw at HEAD");\n\tif (process.env.PROVE_TEARDOWN === "hang") await new Promise(() => setTimeout(() => process.exit(0), ' +
			HANG_MS +
			"));\n};\n",
	};

	it.skipIf(process.platform === "win32")(
		"a HEAD control that wrote its report and then timed out is a tool failure, not a green control (#5870 R1)",
		async () => {
			const repo = makeRepo({ tests: [T.failed] }, teardownAtHead);
			// 15 s: the control must write its report first, beside sibling cases.
			const result = await run(
				repo,
				["--base", "HEAD~1", "--revert-only", "--test-timeout-minutes", "0.25"],
				{ PROVE_TEARDOWN: "hang" },
			);
			expect(readReport(repo).revert).toMatchObject({
				status: "tool_failure",
				reason: expect.stringContaining("HEAD control: vitest timed out"),
			});
			expect(result.status).toBe(1);
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"a HEAD control whose rows all passed but whose vitest exited 1 is a tool failure (#5870 R2)",
		async () => {
			const repo = makeRepo({ tests: [T.failed] }, teardownAtHead);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_TEARDOWN: "throw",
			});
			expect(readReport(repo).revert).toMatchObject({
				status: "tool_failure",
				reason: expect.stringContaining(
					"HEAD control: vitest exited 1 with no failing file",
				),
			});
			expect(result.status).toBe(1);
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"no `failed` file means no HEAD tree is cut",
		async () => {
			const repo = makeRepo({ tests: [T.still] });
			await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
		},
	);
});

describe.concurrent("prove-diff: the reverted run and the HEAD control share no state (#5870 S3, S4)", () => {
	it.skipIf(process.platform === "win32")(
		"each run starts with its own empty tmp, home and data dir",
		async () => {
			// Recurrence (CR SrkN): each test failed on the reverted tree, left its
			// marker in the one shared dir, passed in the HEAD control on that
			// marker, and closed `exit 0 (clean)`; no source difference decided it.
			const repo = makeRepo({
				tests: [
					stateTest("tmp", "tmpdir()"),
					stateTest("home", "homedir()"),
					stateTest("data", "process.env.PILENS_DATA_DIR!"),
				],
			});
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(verdicts(repo)).toEqual({
				"tests/state-tmp.test.ts": "red_at_head",
				"tests/state-home.test.ts": "red_at_head",
				"tests/state-data.test.ts": "red_at_head",
			});
			expect(result.status).toBe(2);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"the HEAD control and the driver share the HEAD tree's env, none of it the reverted run's",
		async () => {
			const repo = makeRepo({ tests: [T.envRecord] });
			const driverEnv = path.join(path.dirname(repo.marker), "driver-env.json");
			await run(repo, ["--base", "HEAD~1"], { PROVE_ENV_OUT: driverEnv });
			expect(verdicts(repo)).toEqual({ "tests/env-record.test.ts": "failed" });
			const [reverted, control] = fs
				.readFileSync(repo.marker, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as string[]);
			expect(JSON.parse(fs.readFileSync(driverEnv, "utf8"))).toEqual(control);
			for (const value of control)
				for (const dir of reverted) expect(value.startsWith(dir)).toBe(false);
			expectCleanedUp(repo);
		},
	);
});

describe.concurrent("prove-diff tool failures are exit 1, never a verdict", () => {
	it("an unknown base and a dirty tracked tree refuse before any tree is cut", async () => {
		const repo = makeRepo({ tests: [T.failed] });
		const unknown = await run(repo, ["--base", "no-such-ref", "--revert-only"]);
		expect(unknown.status).toBe(1);
		expect(unknown.stderr).toContain("--base no-such-ref is not a commit");
		fs.appendFileSync(path.join(repo.root, "src/value.mjs"), "// edit\n");
		const dirty = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
		expect(dirty.status).toBe(1);
		expect(dirty.stderr).toContain("commit them first");
		expect(fs.existsSync(repo.out)).toBe(false);
		expectCleanedUp(repo);
	});

	it.skipIf(process.platform === "win32")(
		"a refused `git worktree add` is a tool failure: the archive tree has no merge-base history (#5870 T1)",
		async () => {
			const repo = makeRepo({ tests: [T.failed] });
			// A file where Git keeps its linked worktrees: every `worktree add` fails.
			fs.writeFileSync(path.join(repo.root, ".git", "worktrees"), "");
			const result = await run(repo, ["--base", "HEAD~1"]);
			expect(result.stderr).toContain(
				"prove-diff: git worktree add was refused; the proof needs a linked worktree",
			);
			expect(result.status).toBe(1);
			expect(scratch(repo)).toEqual([]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"an ambient PILENS_DATA_DIR never reaches a proof child (#5870 T3)",
		async () => {
			const repo = makeRepo({ tests: [T.dataDir] });
			const ambient = path.join(path.dirname(repo.marker), "ambient-data");
			await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PILENS_DATA_DIR: ambient,
			});
			const seen = fs.readFileSync(repo.marker, "utf8");
			expect(seen).not.toBe(ambient);
			expect(seen).toContain("pi-lens-prove-diff-");
			expect(fs.existsSync(ambient)).toBe(false);
		},
	);

	it("a minute value past Node's longest timer is refused at parse (#5870 T8)", async () => {
		const repo = makeRepo({ tests: [T.failed] });
		const direct = async (argv: string[]) => await run(repo, argv, {}, true);
		const testTimeout = await direct(["--test-timeout-minutes", "36000"]);
		expect(testTimeout.stderr).toContain(
			"prove-diff: --test-timeout-minutes must be at most 35791 minutes",
		);
		expect(testTimeout.status).toBe(1);
		const mutate = await direct([
			"--budget-minutes",
			"35000",
			"--mutate-slack-minutes",
			"1000",
		]);
		expect(mutate.stderr).toContain(
			"prove-diff: --budget-minutes plus --mutate-slack-minutes must be at most 35791 minutes",
		);
		expect(mutate.status).toBe(1);
		expect(cleanupLines(repo)).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"a file vitest reports nothing for is exit 1, and the cut tree is still removed",
		async () => {
			const repo = makeRepo(
				{ tests: [T.failed, ["tests/hidden.test.ts", T.still[1]] as const] },
				// In the base, so the revert keeps it: vitest collects tests/failed only.
				{
					"vitest.config.mjs":
						'export default { test: { exclude: ["tests/hidden.test.ts", "node_modules/**"] } };\n',
				},
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(
				"vitest reported no result for tests/hidden.test.ts",
			);
			expect(result.stdout).toContain("exit 1 (tool failure)");
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
		},
	);
});

describe.concurrent("prove-diff interruption and timeout", () => {
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const hangPid = (repo: Repo) => Number(fs.readFileSync(repo.marker, "utf8"));

	it.skipIf(process.platform === "win32")(
		"a runner past --test-timeout-minutes is killed with its group: exit 1, cleaned up",
		async () => {
			const repo = makeRepo({ tests: [T.hang] });
			const result = await run(repo, [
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
		},
		60_000,
	);

	it.skipIf(process.platform === "win32").each([
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const)(
		"%s mid test run kills the runner, removes the tree, exits %i, writes no report",
		async (signal, code) => {
			const repo = makeRepo({ tests: [T.hang] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_SIGNAL: signal,
			});
			expect(result.signal).toBeNull();
			expect(result.status).toBe(code);
			expect(fs.existsSync(repo.out)).toBe(false);
			expect(result.stdout).not.toContain("prove-diff: exit");
			// The run still says what ended it, with the exit the shell sees (#6254).
			expect(result.stdout).toContain(
				`"verdict":"tool_failure","cause":"interrupted","exit":${code}`,
			);
			expectCleanedUp(repo);
			expect(cleanupLines(repo)).toEqual(["unlink-before-remove"]);
			expect(alive(hangPid(repo))).toBe(false);
		},
		60_000,
	);

	it("SIGINT while waiting for the shared slot ends the wait: no tree, no build (#5870 T4)", async () => {
		// Recurrence: the runner swallowed the signal while the slot was busy, so
		// the tool kept waiting and then built a tree nobody wanted.
		const repo = makeRepo({ tests: [T.failed] });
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
			[CLI, "--base", "HEAD~1", "--revert-only"],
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
		expect(cleanupLines(repo)).toEqual([]);
		expect(worktrees(repo)).toBe(1);
		expect(scratch(repo)).toEqual([]);
	}, 60_000);

	it.skipIf(process.platform === "win32")(
		"an interrupted build's SIGTERM-proof grandchild is killed before the tool exits (#5870 T6)",
		async () => {
			// The build forks a grandchild that ignores SIGTERM and holds no pipe of
			// the tool's, then interrupts the tool. The group leader dies on SIGTERM;
			// only the SIGKILL escalation ends the grandchild.
			const repo = makeRepo(
				{ tests: [T.failed] },
				{
					"build.mjs": [
						'import { spawn } from "node:child_process";',
						'import { existsSync, readFileSync } from "node:fs";',
						"if (process.env.PROVE_BUILD_ORPHAN) {",
						'\tspawn("sh", ["-c", \'trap "" TERM; echo $$ > "$PROVE_MARKER"; exec sleep 60\'], { stdio: "ignore" });',
						"\tconst wait = setInterval(() => {",
						'\t\tif (!existsSync(process.env.PROVE_MARKER) || !readFileSync(process.env.PROVE_MARKER, "utf8").trim()) return;',
						"\t\tclearInterval(wait);",
						'\t\tprocess.kill(Number(process.env.PROVE_DIFF_PID), "SIGINT");',
						"\t\t" + HANG_SOURCE,
						"\t}, 20);",
						"}",
					].join("\n"),
				},
			);
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_BUILD_ORPHAN: "1",
			});
			const orphan = hangPid(repo);
			cleanups.push(() => {
				if (alive(orphan)) process.kill(orphan, "SIGKILL");
			});
			expect(result.status).toBe(130);
			expect(alive(orphan)).toBe(false);
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"a SIGKILLed run leaves a tree the next run reaps, unlinking first",
		async () => {
			const repo = makeRepo({ tests: [T.hang] });
			const killed = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_SIGNAL: "SIGKILL",
				// The orphaned runner ends by itself, so nothing outlives the test.
				PROVE_HANG_MS: "1500",
			});
			expect(killed.signal).toBe("SIGKILL");
			// The leftover is real: a registered tree, still holding the link.
			expect(worktrees(repo)).toBe(2);
			expect(cleanupLines(repo)).toEqual([]);
			// The orphaned vitest writes its report into the killed run's directory
			// when it ends; a reap before that sees the directory come back. Wait for
			// it, so the reap below races nothing (6 of 16 runs left it, #5870 r5).
			const orphan = Number(fs.readFileSync(`${repo.marker}.vitest`, "utf8"));
			expect(orphan).not.toBe(killed.pid);
			const deadline = Date.now() + 30_000;
			while (alive(orphan) && Date.now() < deadline)
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
			expect(alive(orphan)).toBe(false);

			// The next run's fixture test returns at once: a finding, after the reap.
			const next = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PROVE_HANG_MS: "0",
			});
			expect(next.status).toBe(2);
			expectCleanedUp(repo);
			// One removal for the reaped leftover, one for the second run's own tree.
			expect(cleanupLines(repo)).toEqual([
				"unlink-before-remove",
				"unlink-before-remove",
			]);
		},
		120_000,
	);
});

describe.concurrent("prove-diff mutate half on a fixture repo", () => {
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
			// Every extent field the driver's ok path writes (stryker-diff.mjs).
			filesSkippedOverCap: [],
			filesUncovered: [],
			filesNoSourceMap: [],
			testsExcluded: [],
			testsDroppedAfterFailure: [],
			shardCount: 1,
			testSelection: { dropped: 0, overBudget: 0 },
			...meta,
		},
	});
	const driver = (spec: Record<string, unknown>) => ({
		tests: [T.failed] as const,
		extra: { "driver.json": JSON.stringify(spec) },
	});

	it.skipIf(process.platform === "win32")(
		"runs the HEAD tree's driver in a detached tree with the merge base, lists survivors, and exits 0 (advisory)",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([mutant("Survived", 572), mutant("Killed", 580)]),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1"]);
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
		},
	);

	// Recurrence (#6062, jobs 149298800573 and 149323914532): the driver's dry
	// run loaded tests through scripts/lib modules that import dist/, which the
	// HEAD tree never built, so it failed on tests the diff did not touch.
	it.skipIf(process.platform === "win32")(
		"hands the driver a HEAD tree with dist/ built (#6062)",
		async () => {
			const repo = makeRepo(
				driver({ needsDist: true, report: report([mutant("Killed", 580)]) }),
				withDist(DIST_WRITE),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.status).toBe(0);
			expect(readReport(repo).mutate.status).toBe("ok");
			expect(fs.readFileSync(repo.marker, "utf8")).toBe("build\ndist\n");
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"NoCoverage mutants are listed too, and only Killed ones are not",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([mutant("NoCoverage", 10), mutant("Killed", 11)]),
				}),
			);
			await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(
				readReport(repo).mutate.survivors.map(
					(s: { status: string }) => s.status,
				),
			).toEqual(["NoCoverage"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a zero-mutant report is `zero_mutants` with its reason, exit 0, not a clean `ok`",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([], { zeroMutants: { reason: "no covering test" } }),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.status).toBe(0);
			expect(readReport(repo).mutate).toMatchObject({
				status: "zero_mutants",
				reason: "no covering test",
				survivors: [],
			});
			// F5: no mutant was evaluated, so there is no clean verdict and no survivor
			// count to read as one.
			expect(result.stdout).toContain(
				"mutate: zero_mutants (no covering test)",
			);
			expect(result.stdout).not.toContain("survivor(s)");
			expect(result.stdout).toContain(
				"exit 0 (not clean: mutate zero_mutants)",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"F1: a driver report of 0 mutants with no `zeroMutants` flag is `zero_mutants`, not `ok`",
		async () => {
			const repo = makeRepo(driver({ report: report([]) }));
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(readReport(repo).mutate.status).toBe("zero_mutants");
			expect(result.stdout).not.toContain("mutate: ok");
			expect(result.stdout).toContain(
				"exit 0 (not clean: mutate zero_mutants)",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"F1: fewer mutants evaluated than measured, no `partial` flag, is `incomplete`, not `ok`",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([mutant("Killed", 3)], { measuredTotalMutants: 5 }),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(readReport(repo).mutate).toMatchObject({
				status: "incomplete",
				reason: expect.stringContaining("dry run measured 5"),
			});
			expect(result.stdout).not.toContain("mutate: ok");
			expect(result.stdout).toContain("exit 0 (not clean: mutate incomplete)");
		},
	);

	// Recurrence (#5870 verify r2, F10): a run that sampled 1 of 22 ranges
	// printed `mutate: ok` and `exit 0 (clean)` with no sample named, so a
	// reader took one range for the whole diff.
	it.skipIf(process.platform === "win32")(
		"F10: a sampled mutate run names its sample on the mutate line and the closing line, never a plain `clean`",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([mutant("Survived", 572), mutant("Killed", 580)], {
						rangesTotal: 22,
						rangesEvaluated: 1,
						rangesSampled: true,
					}),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.status).toBe(0);
			expect(readReport(repo).mutate.status).toBe("ok");
			expect(result.stdout).toContain(
				"mutate: ok, score 50.00, 1 survivor(s) (sampled 1 of 22 ranges)",
			);
			expect(result.stdout).not.toContain("(clean)");
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (not clean: mutate sampled 1 of 22 ranges)",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"M1: a changed file the file cap skipped is named, kept in the JSON, and never `clean` (#5870)",
		async () => {
			const repo = makeRepo(
				driver({
					report: report([mutant("Killed", 3)], {
						filesSkippedOverCap: ["src/big.ts"],
					}),
				}),
			);
			const result = await run(repo, [
				"--base",
				"HEAD~1",
				"--mutate-only",
				"--max-files",
				"1",
			]);
			expect(result.status).toBe(0);
			expect(readReport(repo).mutate).toMatchObject({
				status: "ok",
				limits: [
					{ label: "1 file(s) over the file cap", items: ["src/big.ts"] },
				],
			});
			expect(result.stdout).toContain(
				"  1 file(s) over the file cap: src/big.ts",
			);
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (not clean: mutate 1 file(s) over the file cap)",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"M3: a partial run that sampled names its sample on the mutate line too (#5870)",
		async () => {
			const repo = makeRepo(
				driver({
					exit: 1,
					report: report([mutant("Survived", 7)], {
						partial: { reason: "budget ran out", evaluated: 1, total: 9 },
						rangesTotal: 22,
						rangesEvaluated: 1,
						rangesSampled: true,
					}),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.stdout).toContain(
				"mutate: partial (budget ran out), score 50.00, 1 survivor(s) (sampled 1 of 22 ranges)",
			);
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (not clean: mutate partial, mutate sampled 1 of 22 ranges)",
			);
		},
	);

	// Recurrence (#5870 verify r4, F12): `clean` was the absence of a known gap,
	// so a report that said nothing about its coverage closed `clean`. It now
	// needs positive proof: an object meta, every judged extent field present,
	// every range evaluated unless sampled, and at least one test run.
	it.each([
		["{}", {}],
		["[]", []],
		// Non-empty, so only the array check refuses it, not the empty one.
		["[1]", [1]],
		// `Object.keys("ab")` is non-empty: only the type check refuses it.
		['"ab"', "ab"],
		["5", 5],
		["true", true],
	])(
		"P1: a %s report meta is a tool failure that reads inconclusive, never `clean`",
		async (_, meta) => {
			const repo = makeRepo(
				driver({
					rawMeta: true,
					report: {
						...report([mutant("Killed", 3)]),
						piLensMutationDiff: meta,
					},
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			// Not `clean`, and no longer red either: a report that describes no run
			// is no evidence about the diff (#6254).
			expect(result.status).toBe(0);
			expect(readReport(repo).mutate.status).toBe("tool_failure");
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (inconclusive: mutate tool_failure)",
			);
		},
	);

	it.skipIf(process.platform === "win32").each([
		[
			"P2: every extent field deleted",
			(meta: Record<string, unknown>) => {
				for (const field of [
					"filesSelected",
					"testsRun",
					"rangesTotal",
					"rangesEvaluated",
					"rangesSampled",
					"filesSkippedOverCap",
					"filesUncovered",
					"filesNoSourceMap",
					"filesNoMutableLines",
					"testsExcluded",
					"testsDroppedAfterFailure",
					"testSelection",
					"shardCount",
					"incremental",
				])
					delete meta[field];
			},
			"mutate 11 coverage field(s) missing from the report",
		],
		[
			"P3: 1 of 22 ranges evaluated, unsampled",
			(meta: Record<string, unknown>) => {
				meta.rangesEvaluated = 1;
				meta.rangesTotal = 22;
			},
			"mutate evaluated 1 of 22 ranges, unsampled",
		],
		[
			"P4: no test ran",
			(meta: Record<string, unknown>) => {
				meta.testsRun = [];
			},
			"mutate no test ran",
		],
	])("%s: an ok mutate closes `not clean`", async (_, edit, caveat) => {
		const canned = report([mutant("Killed", 3)]);
		edit(canned.piLensMutationDiff);
		const repo = makeRepo(driver({ report: canned }));
		const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
		expect(result.status).toBe(0);
		expect(readReport(repo).mutate.status).toBe("ok");
		expect(result.stdout).not.toContain("(clean)");
		expect(result.stdout).toContain(
			`prove-diff: exit 0 (not clean: ${caveat})`,
		);
	});

	it.skipIf(process.platform === "win32")(
		"P2: the missing fields are named, one by one",
		async () => {
			const canned = report([mutant("Killed", 3)]);
			delete (canned.piLensMutationDiff as Record<string, unknown>).shardCount;
			const repo = makeRepo(driver({ report: canned }));
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(readReport(repo).mutate.limits).toEqual([
				{
					label: "1 coverage field(s) missing from the report",
					items: ["shardCount"],
				},
			]);
			expect(result.stdout).toContain(
				"  1 coverage field(s) missing from the report: shardCount",
			);
		},
	);

	// Recurrence (#5870 verify r4, F13): one stale tree whose link could not be
	// unlinked threw out of the reap, so every later run ended as a tool failure.
	it.skipIf(process.platform === "win32")(
		"P5: a stale tree the reap cannot unlink is logged and skipped; the run proceeds",
		async () => {
			const repo = makeRepo(driver({ report: report([mutant("Killed", 3)]) }));
			const stale = path.join(
				repo.tmp,
				"pi-lens-scratch",
				"pi-lens-prove-diff-dead",
			);
			fs.mkdirSync(stale, { recursive: true });
			// A pid no live process holds: the owner is dead, so the reap takes it.
			fs.writeFileSync(path.join(stale, "owner.pid"), "2147483646");
			// `tree` as a file: reading `tree/node_modules` fails with ENOTDIR, the
			// same non-ENOENT refusal as an unwritable directory, under any uid.
			fs.writeFileSync(path.join(stale, "tree"), "");
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.stderr).toContain(
				`prove-diff: could not reap ${path.join(stale, "tree")}: ENOTDIR`,
			);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("prove-diff: exit 0 (clean)");
		},
	);

	it.skipIf(process.platform === "win32")(
		"F4: a driver killed at the backstop is a tool failure naming the cause, even with a partial report on disk",
		async () => {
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
			const result = await run(repo, [
				"--base",
				"HEAD~1",
				"--mutate-only",
				"--budget-minutes",
				"0.001",
				"--mutate-slack-minutes",
				"0.05",
			]);
			// Inconclusive, not `partial` and not red: the leftover report is no
			// verdict, and neither is a driver the backstop had to kill (#6254).
			expect(result.status).toBe(0);
			expect(result.stdout).toContain(
				"exit 0 (inconclusive: mutate tool_failure)",
			);
			// The partial report was on disk before the backstop fired (#5870 M4).
			expect(fs.readFileSync(repo.marker, "utf8")).toBe("report written");
			expect(readReport(repo).mutate).toMatchObject({
				status: "tool_failure",
				reason: "the mutation driver outlived its budget and was killed",
			});
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"F8: --budget-minutes and --max-files reach the driver, and only when given",
		async () => {
			const repo = makeRepo(driver({ report: report([mutant("Killed", 3)]) }));
			const argvOut = path.join(path.dirname(repo.marker), "driver-argv.json");
			const driverArgv = () => JSON.parse(fs.readFileSync(argvOut, "utf8"));
			const base = git(repo.root, "rev-parse", "HEAD~1");
			const head = git(repo.root, "rev-parse", "HEAD");
			await run(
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
			await run(repo, ["--base", "HEAD~1", "--mutate-only"], {
				PROVE_ARGV_OUT: argvOut,
			});
			expect(driverArgv()).toEqual(["--base", base, "--head-sha", head]);
		},
	);

	// Recurrence (#5182): the job's budget covered the mutation driver alone, so
	// 41 PR runs took 19 min at the median and 44 at the worst while the driver
	// checked 5% of the ranges. The deadline bounds the run, and what it cut is
	// named, never read as proved.
	it.skipIf(process.platform === "win32")(
		"D1: --deadline-minutes hands the driver what is left, less its slack, and never more than its own budget",
		async () => {
			const repo = makeRepo(driver({ report: report([mutant("Killed", 3)]) }));
			const argvOut = path.join(path.dirname(repo.marker), "driver-argv.json");
			const budgetWith = async (...extra: string[]) => {
				const result = await run(
					repo,
					["--base", "HEAD~1", "--mutate-only", ...extra],
					{ PROVE_ARGV_OUT: argvOut },
				);
				expect(result.status).toBe(0);
				const argv = JSON.parse(fs.readFileSync(argvOut, "utf8")) as string[];
				return Number(argv[argv.indexOf("--budget-minutes") + 1]);
			};
			const cut = await budgetWith(
				"--deadline-minutes",
				"12",
				"--mutate-slack-minutes",
				"2",
			);
			expect(cut).toBeLessThan(10);
			expect(cut).toBeGreaterThan(5);
			expect(
				await budgetWith("--deadline-minutes", "300", "--budget-minutes", "7"),
			).toBe(7);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"D2: a deadline with no room for the driver reports `not_run` and not clean, with the red-first half intact",
		async () => {
			const head = driver({ report: report([mutant("Killed", 3)]) });
			const repo = makeRepo({ ...head, tests: [T.failed] });
			const argvOut = path.join(path.dirname(repo.marker), "driver-argv.json");
			const result = await run(
				repo,
				[
					"--base",
					"HEAD~1",
					"--deadline-minutes",
					"3",
					"--mutate-slack-minutes",
					"3",
				],
				{ PROVE_ARGV_OUT: argvOut },
			);
			expect(result.status).toBe(0);
			expect(fs.existsSync(argvOut)).toBe(false);
			const written = readReport(repo);
			expect(written.revert.tests[0].verdict).toBe("failed");
			expect(written.mutate).toEqual({
				status: "not_run",
				reason:
					"the run's 3-minute deadline left no time for it; no mutant was evaluated",
				survivors: [],
			});
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (not clean: mutate not_run)",
			);
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"D3: a deadline that ends the red-first tests is a tool failure naming it, never a pass",
		async () => {
			const repo = makeRepo({ tests: [T.hang] });
			const result = await run(repo, [
				"--base",
				"HEAD~1",
				"--revert-only",
				"--deadline-minutes",
				"0.15",
			]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(
				"vitest was ended by the run's 0.15-minute deadline",
			);
			expectCleanedUp(repo);
		},
		60_000,
	);

	// Recurrence (#5182): the lock wait ran on its own clock, so a run with a
	// short deadline sat behind a busy slot long after it.
	it.skipIf(process.platform === "win32")(
		"D4: the suite-lock wait ends at the deadline",
		async () => {
			const repo = makeRepo({ tests: [T.failed] });
			const held = await acquireTestLock({
				lockPath: path.join(repo.ambientHome, "test-suite.lock"),
			});
			try {
				const result = await run(
					repo,
					["--base", "HEAD~1", "--revert-only", "--deadline-minutes", "0.05"],
					// Without the deadline the run would wait all of this.
					{ PI_LENS_TEST_LOCK_TIMEOUT_MS: "20000" },
				);
				expect(result.status).toBe(1);
				const waited = result.stderr.match(
					/timed out after ([\d.]+)ms waiting/,
				);
				expect(Number(waited?.[1])).toBeLessThanOrEqual(3000);
			} finally {
				await held.release();
			}
		},
		60_000,
	);

	// Recurrence (#5182): `build:dist` got the time that was left before `build`,
	// so it could outlive the deadline by all that `build` took.
	it.skipIf(process.platform === "win32")(
		"D5: build:dist gets only the time `build` left before the deadline",
		async () => {
			const sleep = (ms: number) =>
				`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});\n`;
			const repo = makeRepo(
				{ tests: [T.failed] },
				withDist(sleep(8_000) + DIST_WRITE, sleep(6_000)),
			);
			const result = await run(repo, [
				"--base",
				"HEAD~1",
				"--revert-only",
				"--deadline-minutes",
				"0.2",
			]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain(
				"the reverted build was ended by the run's 0.2-minute deadline",
			);
			expectCleanedUp(repo);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"a budget kill that left results is `partial`, keeping the survivors seen",
		async () => {
			const repo = makeRepo(
				driver({
					exit: 1,
					report: report([mutant("Survived", 7)], {
						partial: { reason: "budget ran out", evaluated: 1, total: 9 },
					}),
				}),
			);
			const result = await run(repo, ["--base", "HEAD~1", "--mutate-only"]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("exit 0 (not clean: mutate partial)");
			expect(readReport(repo).mutate).toMatchObject({
				status: "partial",
				reason: "budget ran out",
				survivors: [expect.objectContaining({ line: 7 })],
			});
		},
	);

	// Recurrence (#6254): Stryker's dry run failed on files that pass outside
	// Stryker (#6148, #6157, #6200, #6209) and the job read red: the exit said
	// nothing about the diff. It is `inconclusive`, with the reason on the line.
	it.skipIf(process.platform === "win32")(
		"a driver crash, and a driver that wrote no report, read inconclusive: exit 0 with the reason",
		async () => {
			const crash = makeRepo(
				driver({
					exit: 1,
					report: report([], { zeroMutants: { reason: "dry run failed" } }),
				}),
			);
			const crashed = await run(crash, ["--base", "HEAD~1", "--mutate-only"]);
			expect(crashed.status).toBe(0);
			expect(crashed.stdout).toContain("mutate: tool_failure (dry run failed)");
			expect(crashed.stdout).toContain(
				"prove-diff: exit 0 (inconclusive: mutate tool_failure)",
			);
			expect(readReport(crash).mutate).toMatchObject({
				status: "tool_failure",
				reason: "dry run failed",
			});
			expect(readReport(crash).verdict).toMatchObject({
				verdict: "inconclusive",
				cause: "mutate_tool_failure",
				exit: 0,
			});
			expectCleanedUp(crash);
			const silent = makeRepo(driver({}));
			const none = await run(silent, ["--base", "HEAD~1", "--mutate-only"]);
			expect(none.status).toBe(0);
			expect(readReport(silent).mutate.status).toBe("tool_failure");
			expect(none.stdout).toContain("(inconclusive: mutate tool_failure)");
			expectCleanedUp(silent);
		},
	);

	// Recurrence (#6254): on #6200 and #6209 the dry-run failure's exit 1 hid
	// four and two real `still_passes` findings behind "tool failure".
	it.skipIf(process.platform === "win32")(
		"a driver crash does not hide a finding of the revert half",
		async () => {
			const repo = makeRepo({
				tests: [T.still],
				extra: {
					"driver.json": JSON.stringify({
						exit: 1,
						report: report([], { zeroMutants: { reason: "dry run failed" } }),
					}),
				},
			});
			const result = await run(repo, ["--base", "HEAD~1"]);
			expect(result.status).toBe(2);
			expect(result.stdout).toContain("prove-diff: exit 2 (finding)");
			expect(readReport(repo).verdict).toMatchObject({
				verdict: "red",
				cause: "still_passes",
				mutate: "tool_failure",
			});
			expectCleanedUp(repo);
		},
	);

	// Recurrence: this PR's own Prove diff ended `tool failure` at the 60-minute
	// budget and the job log held the reason line alone; the dry run's failure was
	// on the driver's console and went nowhere.
	it.skipIf(process.platform === "win32")(
		"prints the driver's last output under a tool failure, and not under a clean run",
		async () => {
			const said =
				"FAIL  tests/scripts/x.test.ts > a case\nAssertionError: boom";
			const failed = makeRepo(
				driver({
					exit: 1,
					say: said,
					report: report([], { zeroMutants: { reason: "dry run failed" } }),
				}),
			);
			const out = (await run(failed, ["--base", "HEAD~1", "--mutate-only"]))
				.stdout;
			expect(out).toContain("driver output, last lines:");
			expect(out).toContain("    FAIL  tests/scripts/x.test.ts > a case");
			expect(out).toContain("    AssertionError: boom");
			expectCleanedUp(failed);
			// An `ok` report, not an empty one (`report([])` reads `zero_mutants`): the
			// output must stay out of a measured run, not only out of a zero-mutant one.
			const fine = makeRepo(
				driver({ say: said, report: report([mutant("Killed", 580)]) }),
			);
			expect(
				(await run(fine, ["--base", "HEAD~1", "--mutate-only"])).stdout,
			).not.toContain("driver output");
			expect(readReport(fine).mutate.status).toBe("ok");
			expect(readReport(fine).mutate.driverOutput).toBeUndefined();
			expectCleanedUp(fine);
		},
	);
});

// #6254: red-first proves a bug fix, so only a bug-fix PR is judged by it, and a
// still-passing file the PR body declares as `Control: <file>: <reason>` is not a
// finding. The pure parts (every title type, every control spelling, the API
// reads) are tests/scripts/prove-diff-pr.test.ts; these drive the CLI over a
// fixture repo with a real `pull_request` event file.
describe.concurrent("prove-diff judges a bug fix and honours the body's controls (#6254)", () => {
	const VERDICT = "prove-diff-verdict: ";
	const verdictLines = (stdout: string) =>
		stdout
			.split("\n")
			.filter((line) => line.startsWith(VERDICT))
			.map((line) => JSON.parse(line.slice(VERDICT.length)));
	const REASON = "guards the unchanged path against the refactor";
	// A PR over the `still` fixture: its file passes on the reverted source.
	const stillPr = async (
		title: string,
		body = "",
		tests: readonly (readonly [string, string])[] = [T.still],
	) => {
		const repo = makeRepo({ tests });
		const result = await run(
			repo,
			["--base", "HEAD~1", "--revert-only"],
			prEvent(repo, { title, body }),
		);
		return { repo, result };
	};

	// Recurrence (#6254): #6221 and #6215 read red on `test:` PRs whose changed
	// tests are meant to pass on both sides; there is no source to revert.
	it
		.skipIf(process.platform === "win32")
		.each([
			["test: stop pinning counts (refs #6207)"],
			["refactor(fixtures): fold the helpers (refs #6207)"],
		])(
		"%s: a PR that is not a bug fix is not judged: report printed, exit 0, one `not_judged` verdict",
		async (title) => {
			const { repo, result } = await stillPr(title);
			expect(result.status).toBe(0);
			// The finding is still in the report; only the judgement is withheld.
			expect(result.stdout).toContain("  still_passes tests/still.test.ts");
			expect(result.stdout).toContain(
				'pr: not judged: the title type is "' +
					title.split(/[:(]/)[0] +
					'" and the body closes no issue labelled bug',
			);
			expect(result.stdout).toMatch(
				/prove-diff: exit 0 \(not judged: the title/,
			);
			expect(verdictLines(result.stdout)).toEqual([
				expect.objectContaining({
					verdict: "not_judged",
					cause: "not_a_fix",
					exit: 0,
					judged: false,
					via: "not_a_fix",
				}),
			]);
			expect(readReport(repo).outcome).toBe(0);
			expectCleanedUp(repo);
		},
	);

	// The red fixture the issue's acceptance names: a bug-fix PR whose regression
	// test passes on the reverted source reds.
	it.skipIf(process.platform === "win32")(
		"a `fix:` PR whose changed test passes on the reverted source is red: exit 2, cause `still_passes`",
		async () => {
			const { repo, result } = await stillPr(
				"fix(roots): one rule per tool (refs #6086)",
			);
			expect(result.status).toBe(2);
			expect(result.stdout).toContain(
				'pr: judged: the title starts with "fix" (title, payload metadata)',
			);
			expect(result.stdout).toContain("prove-diff: exit 2 (finding)");
			expect(verdictLines(result.stdout)).toEqual([
				expect.objectContaining({
					verdict: "red",
					cause: "still_passes",
					exit: 2,
					judged: true,
					via: "title",
					counts: expect.objectContaining({ still_passes: 1, accepted: 0 }),
				}),
			]);
			expect(readReport(repo).verdict.verdict).toBe("red");
			expectCleanedUp(repo);
		},
	);

	// Gates fail closed: a PR whose kind cannot be read is judged as a bug fix.
	it.skipIf(process.platform === "win32").each([
		["no event payload at all (a local run)", undefined],
		["an event payload that is not JSON", "{ not json"],
		["an event payload with no pull_request", JSON.stringify({ push: {} })],
	])("%s is judged: exit 2, via `undetermined`", async (_, payload) => {
		const repo = makeRepo({ tests: [T.still] });
		const extra: Record<string, string> = {};
		if (payload !== undefined) {
			const file = path.join(path.dirname(repo.out), "event.json");
			fs.writeFileSync(file, payload);
			extra.GITHUB_EVENT_PATH = file;
		}
		const result = await run(
			repo,
			["--base", "HEAD~1", "--revert-only"],
			extra,
		);
		expect(result.status).toBe(2);
		expect(verdictLines(result.stdout)).toEqual([
			expect.objectContaining({
				verdict: "red",
				judged: true,
				via: "undetermined",
				source: "none",
			}),
		]);
		expectCleanedUp(repo);
	});

	it.skipIf(process.platform === "win32").each([
		["a title that is no conventional type", "Update the thing (refs #1)", ""],
		[
			"a non-fix title whose closed issue's label cannot be read",
			"refactor: fold the helpers (refs #1)",
			"Closes #9",
		],
	])("%s is judged: exit 2, via `undetermined`", async (_, title, body) => {
		const { repo, result } = await stillPr(title, body);
		expect(result.status).toBe(2);
		expect(verdictLines(result.stdout)).toEqual([
			expect.objectContaining({ verdict: "red", via: "undetermined" }),
		]);
		expectCleanedUp(repo);
	});

	it.skipIf(process.platform === "win32")(
		"a control with a reason clears its still-passing file; the closing line says `not clean: 1 accepted`",
		async () => {
			const { repo, result } = await stillPr(
				"fix(roots): one rule per tool (refs #6086)",
				`Fixes the roots.\n\nControl: tests/still.test.ts: ${REASON}\n`,
			);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain(
				"prove-diff: exit 0 (not clean: 1 accepted)",
			);
			expect(readReport(repo).revert.tests).toEqual([
				expect.objectContaining({
					file: "tests/still.test.ts",
					verdict: "still_passes",
					accepted: REASON,
					acceptedBy: "pr-body",
				}),
			]);
			expect(verdictLines(result.stdout)).toEqual([
				expect.objectContaining({
					verdict: "not_clean",
					counts: expect.objectContaining({ still_passes: 1, accepted: 1 }),
				}),
			]);
			expectCleanedUp(repo);
		},
	);

	// Recurrence: the template's own line is the only form; a control that gives
	// no reason, or names a file the PR did not change, excuses nothing.
	it.skipIf(process.platform === "win32").each([
		["no reason", "Control: tests/still.test.ts:\n"],
		["a reason of under 8 characters", "Control: tests/still.test.ts: n/a\n"],
		["another file", `Control: tests/other.test.ts: ${REASON}\n`],
		[
			"the parenthesised spelling",
			`Control: tests/still.test.ts (${REASON})\n`,
		],
		[
			"a fenced example",
			`\`\`\`\nControl: tests/still.test.ts: ${REASON}\n\`\`\`\n`,
		],
	])("a control with %s stays a finding: exit 2", async (_, body) => {
		const { repo, result } = await stillPr("fix(x): the fix (refs #1)", body);
		expect(result.status).toBe(2);
		expect(verdictLines(result.stdout)).toEqual([
			expect.objectContaining({ verdict: "red", cause: "still_passes" }),
		]);
		expectCleanedUp(repo);
	});

	it("names a `Control:` line it cannot read, with the syntax it accepts", async () => {
		const { result } = await stillPr(
			"fix(x): the fix (refs #1)",
			"Control: tests/still.test.ts:\n",
		);
		expect(result.stdout).toContain(
			"pr: 1 Control: line(s) are not `Control: <test file>: <reason of 8+ characters>` and count for nothing: Control: tests/still.test.ts:",
		);
	});

	// A control excuses a file that still passes, nothing else: a file that did
	// not load on the reverted tree proves nothing a reason can supply.
	it.skipIf(process.platform === "win32")(
		"a control does not clear a `compile_only` file",
		async () => {
			const { repo, result } = await stillPr(
				"fix(x): the fix (refs #1)",
				`Control: tests/load.test.ts: ${REASON}\n`,
				[T.load],
			);
			expect(result.status).toBe(2);
			expect(verdicts(repo)).toEqual({ "tests/load.test.ts": "compile_only" });
			expect(verdictLines(result.stdout)).toEqual([
				expect.objectContaining({ verdict: "red", cause: "compile_only" }),
			]);
			expectCleanedUp(repo);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a control beside a `failed` file leaves that file's proof alone",
		async () => {
			const { repo, result } = await stillPr(
				"fix(x): the fix (refs #1)",
				`Control: tests/still.test.ts: ${REASON}\n`,
				[T.failed, T.still],
			);
			expect(result.status).toBe(0);
			expect(verdicts(repo)).toEqual({
				"tests/failed.test.ts": "failed",
				"tests/still.test.ts": "still_passes",
			});
			expect(readReport(repo).verdict.counts).toMatchObject({
				failed: 1,
				accepted: 1,
			});
			expectCleanedUp(repo);
		},
	);

	// Recurrence: the tool reads the PR with the job's token, and then runs the
	// PR's own code (build, tests, the mutation driver) under its environment.
	it.skipIf(process.platform === "win32")(
		"reads the PR with the token and keeps it out of every proof child",
		async () => {
			const repo = makeRepo({ tests: [T.tokenRecord] });
			const result = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				...prEvent(repo, { title: "fix(x): the fix (refs #1)" }),
				GITHUB_TOKEN: "ghs_fixture",
			});
			// The token was there for the PR read: the read got past the token check to
			// the API address, which this fixture does not set, and used the payload.
			expect(result.stderr).toContain(
				"GITHUB_API_URL or GITHUB_REPOSITORY is missing",
			);
			// The reverted tree and the HEAD control each ran the recording test.
			expect(fs.readFileSync(repo.marker, "utf8").trim().split("\n")).toEqual([
				"token=",
				"token=",
			]);
			expect(readReport(repo).revert.tests[0].verdict).toBe("failed");
			expectCleanedUp(repo);
		},
	);

	// A revert-half tool failure is a red only where there is a verdict to fail.
	it("a revert-half tool failure is exit 1 for a bug fix and exit 0 for a PR that is not judged", async () => {
		const base = withDist(
			'process.exit(existsSync("src/added.mjs") ? 6 : 0);\n',
		);
		const fix = makeRepo({ tests: [T.failed] }, base);
		const judged = await run(
			fix,
			["--base", "HEAD~1", "--revert-only"],
			prEvent(fix, { title: "fix(x): the fix (refs #1)" }),
		);
		expect(judged.status).toBe(1);
		expect(verdictLines(judged.stdout)).toEqual([
			expect.objectContaining({
				verdict: "tool_failure",
				cause: "revert_tool_failure",
				exit: 1,
			}),
		]);
		const other = makeRepo({ tests: [T.failed] }, base);
		const skipped = await run(
			other,
			["--base", "HEAD~1", "--revert-only"],
			prEvent(other, { title: "chore: tidy the helpers (refs #1)" }),
		);
		expect(skipped.status).toBe(0);
		expect(readReport(other).revert.status).toBe("tool_failure");
		expect(verdictLines(skipped.stdout)).toEqual([
			expect.objectContaining({ verdict: "not_judged", exit: 0 }),
		]);
		expectCleanedUp(fix);
		expectCleanedUp(other);
	});

	// Recurrence: a verdict nobody can count is not a record. Every run says one,
	// the ones that end before a report exists too.
	it("a usage error prints one tool_failure verdict and names the unknown argument", async () => {
		const usage = await run(undefined, ["--bogus"], {}, true);
		expect(usage.status).toBe(1);
		expect(verdictLines(usage.stdout)).toEqual([
			expect.objectContaining({
				verdict: "tool_failure",
				cause: "usage",
				exit: 1,
				reason: "unknown argument --bogus",
			}),
		]);
	});

	it.skipIf(process.platform === "win32")(
		"every run prints exactly one verdict line, and names a setup failure's cause",
		async () => {
			const repo = makeRepo({ tests: [T.still] });
			const unknown = await run(repo, ["--base", "no-such-ref"]);
			expect(unknown.status).toBe(1);
			expect(verdictLines(unknown.stdout)).toEqual([
				expect.objectContaining({ verdict: "tool_failure", cause: "setup" }),
			]);
			const ran = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
			expect(verdictLines(ran.stdout)).toHaveLength(1);
			// The verdict precedes the closing line, which stays last.
			expect(ran.stdout.trim().split("\n").at(-1)).toBe(
				"prove-diff: exit 2 (finding)",
			);
			// An error the tool did not plan for: a Git that fails on the untracked
			// listing. Not a setup refusal, so its own cause.
			const shim = path.join(path.dirname(repo.out), "failing-git");
			fs.mkdirSync(shim);
			fs.writeFileSync(
				path.join(shim, "git"),
				[
					"#!/bin/sh",
					'if [ "$1" = ls-files ]; then echo "ls-files refused" >&2; exit 3; fi',
					`exec ${repo.realGit} "$@"`,
				].join("\n"),
				{ mode: 0o755 },
			);
			const broken = await run(repo, ["--base", "HEAD~1", "--revert-only"], {
				PATH: `${shim}${path.delimiter}${repo.bin}${path.delimiter}${process.env.PATH}`,
			});
			expect(broken.status).toBe(1);
			expect(verdictLines(broken.stdout)).toEqual([
				expect.objectContaining({
					verdict: "tool_failure",
					cause: "internal",
					exit: 1,
				}),
			]);
			expectCleanedUp(repo);
		},
	);
});

describe.skipIf(process.platform === "win32")(
	"prove-diff keeps its verdict when cleanup fails (#3801)",
	() => {
		// Recurrence (CI job 159821453329 on #6563): `rmSync(runRoot)` threw
		// ENOTEMPTY while a left-over child wrote there, and the finished verdict
		// was lost. The writer is a real detached process, so the failure is the
		// filesystem's own. The case stops it with a file, never a signal (#2042),
		// and it ends by itself after 30 s.
		const WRITER = [
			'const fs = require("node:fs");',
			"const [keep, stop] = process.argv.slice(1);",
			"const end = Date.now() + 30000;",
			"for (let n = 0; Date.now() < end && !fs.existsSync(stop); n++) {",
			"\ttry { fs.mkdirSync(keep); } catch {}",
			'\ttry { fs.writeFileSync(keep + "/f" + n, ""); } catch {}',
			"}",
		].join("\n");
		const leftover = [
			"tests/leftover.test.ts",
			`import { spawn } from "node:child_process";\nimport { existsSync } from "node:fs";\nimport { join } from "node:path";\nimport { expect, it } from "vitest";\nimport { value } from "../src/value.mjs";\nit("leaves a writer behind", async () => { const keep = join(process.env.TMPDIR!, "..", "..", "keep"); spawn(process.execPath, ["-e", ${JSON.stringify(WRITER)}, keep, process.env.PROVE_MARKER!], { detached: true, stdio: "ignore" }).unref(); while (!existsSync(keep)) await new Promise((r) => setTimeout(r, 10)); expect(value()).toBe("new"); });\n`,
		] as const;

		it("prints the verdict, keeps its exit code and frees the slot", async () => {
			const repo = makeRepo({ tests: [leftover] });
			try {
				const result = await run(repo, ["--base", "HEAD~1", "--revert-only"]);
				expect(result.stderr).toContain("prove-diff: could not remove ");
				expect(result.stderr).toContain("ENOTEMPTY");
				expect(result.stdout).toContain(
					'prove-diff-verdict: {"verdict":"clean"',
				);
				expect(result.status).toBe(0);
				expect(
					fs
						.readdirSync(repo.ambientHome)
						.filter((name) => name.endsWith(".lock")),
				).toEqual([]);
			} finally {
				fs.writeFileSync(repo.marker, "stop");
			}
		});
	},
);

describe.skipIf(process.platform === "win32")(
	"scratch-worktree removal never lets Git see the install link (#5870 T7)",
	{ concurrent: true },
	() => {
		// Recurrence (#3173): a forced remove over a still-present node_modules link
		// can follow it into the shared install. An unlink that fails for any reason
		// but a missing link must stop the removal before Git runs.
		it.skipIf(process.getuid?.() === 0)(
			"an unlink refused with EACCES is thrown, and Git never runs over the link",
			() => {
				const repo = makeRepo({});
				const tree = path.join(path.dirname(repo.marker), "tree");
				git(repo.root, "worktree", "add", "--detach", tree, "HEAD");
				fs.symlinkSync(
					path.resolve("node_modules"),
					path.join(tree, "node_modules"),
				);
				fs.chmodSync(tree, 0o555);
				// Before the fixture's own cleanup, which cannot delete a read-only tree.
				cleanups.unshift(() => {
					fs.chmodSync(tree, 0o755);
					fs.rmSync(path.join(tree, "node_modules"), { force: true });
					git(repo.root, "worktree", "remove", "--force", tree);
				});
				const lib = path.resolve("scripts/lib/scratch-worktree.mjs");
				const result = spawnSync(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`import { removeWorktree } from ${JSON.stringify(lib)};\ntry { removeWorktree(${JSON.stringify(repo.root)}, ${JSON.stringify(tree)}, "probe"); } catch (error) { console.error("threw " + error.code + " " + error.path); process.exit(3); }`,
					],
					{ cwd: repo.root, encoding: "utf8", env: childEnv(repo) },
				);
				expect(result.stderr).toContain(
					`threw EACCES ${path.join(tree, "node_modules")}`,
				);
				expect(result.stderr).not.toContain(
					"node_modules still present at remove",
				);
				expect(result.status).toBe(3);
				expect(fs.existsSync(path.resolve("node_modules/.bin/vitest"))).toBe(
					true,
				);
			},
		);
	},
);
