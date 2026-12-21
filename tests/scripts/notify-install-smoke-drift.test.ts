// flake-shape: real-process-spawn — `--dry-run`'s env-reading/action-deciding
// wiring, and (round-2 review F1) the real `gh` subcommands this script
// actually invokes for each of the four decideAction outcomes, are the
// subject under test; an in-process stub of this CLI would just re-assert
// whatever the test author typed, not what the script actually does when
// wired to a real (stubbed) `gh` (#2613).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	GH_PATH_CANDIDATES,
	resolveGhPath,
} from "../../scripts/lib/install-smoke-drift.mjs";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const CLI = path.join(REPO_ROOT, "scripts/notify-install-smoke-drift.mjs");
const FIXED_GH_CANDIDATES = [
	"/usr/bin/gh",
	"/usr/local/bin/gh",
	"/opt/homebrew/bin/gh",
];
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function runDryRun(env: Record<string, string>) {
	return execFileSync(process.execPath, [CLI, "--dry-run"], {
		env: { ...process.env, ...env },
		encoding: "utf-8",
	});
}

describe("resolveGhPath (#6440: S4036 fixed absolute candidates)", () => {
	it("probes only the fixed absolute candidates, in order, and picks the first that exists", () => {
		const probed: string[] = [];
		const resolved = resolveGhPath((candidate) => {
			probed.push(candidate);
			return candidate === "/opt/homebrew/bin/gh";
		});
		expect(probed).toEqual(FIXED_GH_CANDIDATES);
		expect(resolved).toBe("/opt/homebrew/bin/gh");
		expect(resolveGhPath(() => true)).toBe("/usr/bin/gh");
		expect(
			resolveGhPath((candidate) => candidate === "/usr/local/bin/gh"),
		).toBe("/usr/local/bin/gh");
	});

	it("fails closed to an absolute candidate when none exists or the probe throws", () => {
		expect(resolveGhPath(() => false)).toBe("/usr/bin/gh");
		expect(
			resolveGhPath(() => {
				throw new Error("EACCES");
			}),
		).toBe("/usr/bin/gh");
		expect(GH_PATH_CANDIDATES).toEqual(FIXED_GH_CANDIDATES);
	});

	it("resolves this host's gh to one of the fixed absolute candidates", () => {
		const resolved = resolveGhPath();
		expect(resolved.startsWith("/")).toBe(true);
		expect(FIXED_GH_CANDIDATES).toContain(resolved);
	});
});

describe("notify-install-smoke-drift.mjs --dry-run (#2613)", () => {
	it("plans a filing when a step failed", () => {
		const out = runDryRun({
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "failure",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing step: **build:dist**");
	});

	it("plans a close when every step succeeded", () => {
		const out = runDryRun({
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "success",
			PACK_OUTCOME: "success",
			INSTALL_TARBALL_OUTCOME: "success",
			SELFTEST_OUTCOME: "success",
		});
		expect(out).toContain("action=close-if-open");
	});

	// Review S2 correctness follow-through: a registry failure resolving
	// @latest itself (every later step consequently "skipped", never
	// "failure") must still read as drift -- see
	// tests/scripts/install-smoke-drift.test.ts for the pure-function proof;
	// this proves the CLI's env wiring actually reaches RESOLVE_OUTCOME.
	it("plans a filing when ONLY the resolve step failed (everything after it skipped)", () => {
		const out = runDryRun({
			RESOLVED_VERSION: "",
			RESOLVE_OUTCOME: "failure",
			INSTALL_CI_OUTCOME: "skipped",
			INSTALL_DEPS_OUTCOME: "skipped",
			GRAMMARS_OUTCOME: "skipped",
			BUILD_DIST_OUTCOME: "skipped",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing step: **resolve @latest**");
	});

	// Round-2 review F1, attack A: cancel-in-progress interrupts a nightly
	// mid-run. Must plan NEITHER a filing NOR a close.
	it("plans NO action for a cancelled-mid-run report (attack A)", () => {
		const out = runDryRun({
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "cancelled",
			INSTALL_DEPS_OUTCOME: "skipped",
			GRAMMARS_OUTCOME: "skipped",
			BUILD_DIST_OUTCOME: "skipped",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("action=no-action");
	});

	// Attack B: cancelled before any step ran.
	it("plans NO action for a cancelled-before-any-step report (attack B)", () => {
		const out = runDryRun({
			RESOLVED_VERSION: "",
			RESOLVE_OUTCOME: "cancelled",
			INSTALL_CI_OUTCOME: "skipped",
			INSTALL_DEPS_OUTCOME: "skipped",
			GRAMMARS_OUTCOME: "skipped",
			BUILD_DIST_OUTCOME: "skipped",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("action=no-action");
	});

	// Attack C: the invoking workflow step never set any outcome env var at
	// all (a caller wiring bug) -- must plan "unknown" and warn (on stderr,
	// via console.error), not guess.
	it("plans 'unknown' and warns when every outcome env var is absent (attack C)", () => {
		const result = spawnSync(process.execPath, [CLI, "--dry-run"], {
			env: {
				...process.env,
				RESOLVE_OUTCOME: undefined as unknown as string,
				INSTALL_CI_OUTCOME: undefined as unknown as string,
				INSTALL_DEPS_OUTCOME: undefined as unknown as string,
				GRAMMARS_OUTCOME: undefined as unknown as string,
				BUILD_DIST_OUTCOME: undefined as unknown as string,
				PACK_OUTCOME: undefined as unknown as string,
				INSTALL_TARBALL_OUTCOME: undefined as unknown as string,
				SELFTEST_OUTCOME: undefined as unknown as string,
			},
			encoding: "utf-8",
		});
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("missing or not a real");
		expect(result.stderr).toContain("taking NO action");
		expect(result.stdout).toBe("");
	});
});

// ── Real (stubbed) `gh` wiring — round-2 review F1's own probe shape ───────
//
// The reviewer's probe ran this CLI for real (not --dry-run) against a stub
// `gh` that reports an existing open tracker (#4242) and observed
// "closed tracking issue #4242" printed for all three attacks. These tests
// reproduce that exact probe: a JSONL log of every `gh` invocation proves
// which subcommand (if any) actually ran.

// Recurrence: the stub `gh` is an extensionless node script that calls
// `require`. Node reads it as ESM when the nearest package.json says
// "type": "module", and a TMPDIR inside the repo tree finds the repo's one: 22
// tests failed with `require is not defined` there and passed under CI's /tmp.
// A commonjs package.json beside the stub fixes the module type wherever the
// temp root sits.
function makeStubBinDir(root: string) {
	const binDir = path.join(root, "bin");
	fs.mkdirSync(binDir);
	fs.writeFileSync(
		path.join(binDir, "package.json"),
		JSON.stringify({ type: "commonjs" }),
	);
	// The CLI resolves gh from fixed absolute candidates, never PATH. Map those
	// candidates to the stub through a preload, and put a poison gh first on
	// PATH so a regression to a bare lookup fails loudly instead of reaching a
	// host binary.
	const poisonDir = path.join(root, "poison-bin");
	fs.mkdirSync(poisonDir);
	fs.writeFileSync(
		path.join(poisonDir, "gh"),
		["#!/usr/bin/env node", "process.exit(1)", ""].join("\n"),
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(root, "gh-redirect-preload.mjs"),
		[
			`import { syncBuiltinESMExports } from "node:module";`,
			`import childProcess from "node:child_process";`,
			`const candidates = new Set(${JSON.stringify(FIXED_GH_CANDIDATES)});`,
			`const stub = process.env.NOTIFY_GH_STUB;`,
			`const original = childProcess.execFileSync;`,
			`if (stub) {`,
			`  childProcess.execFileSync = function (file, args, options) {`,
			`    if (candidates.has(file)) file = stub;`,
			`    return original.call(this, file, args, options);`,
			`  };`,
			`  syncBuiltinESMExports();`,
			`}`,
			"",
		].join("\n"),
	);
	return binDir;
}

function stubGh(
	root: string,
	existingIssue: { number: number; title: string } | null,
) {
	const binDir = makeStubBinDir(root);
	const logFile = path.join(root, "gh-calls.jsonl");
	fs.writeFileSync(logFile, "");
	const ghStub = path.join(binDir, "gh");
	fs.writeFileSync(
		ghStub,
		[
			"#!/usr/bin/env node",
			`const fs = require("fs");`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
			`const args = process.argv.slice(2);`,
			`if (args[0] === "issue" && args[1] === "list") {`,
			`  console.log(JSON.stringify(${existingIssue ? `[${JSON.stringify(existingIssue)}]` : "[]"}));`,
			`} else {`,
			`  console.log("ok");`,
			`}`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { binDir, logFile };
}

function runReal(
	binDir: string,
	env: Record<string, string>,
	args: string[] = [],
) {
	const root = path.dirname(binDir);
	const preload = path.join(root, "gh-redirect-preload.mjs");
	const poisonDir = path.join(root, "poison-bin");
	const existingOptions = [process.env.NODE_OPTIONS, env.NODE_OPTIONS]
		.filter(Boolean)
		.join(" ");
	const nodeOptions = [
		`--import ${pathToFileURL(preload).href}`,
		existingOptions,
	]
		.filter(Boolean)
		.join(" ");
	return execFileSync(process.execPath, [CLI, ...args], {
		env: {
			...process.env,
			...env,
			PATH: `${poisonDir}${path.delimiter}${path.dirname(process.execPath)}`,
			NOTIFY_GH_STUB: path.join(binDir, "gh"),
			NODE_OPTIONS: nodeOptions,
		},
		encoding: "utf-8",
	});
}

function readGhCalls(logFile: string): string[][] {
	return fs
		.readFileSync(logFile, "utf-8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

const EXISTING_TRACKER = {
	number: 4242,
	title: "install-smoke: pi-coding-agent@latest install drift detected",
};

describe("notify-install-smoke-drift.mjs against a real (stubbed) gh — round-2 review F1", () => {
	it("attack A (cancelled mid-run): never calls gh issue close", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, EXISTING_TRACKER);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "cancelled",
			INSTALL_DEPS_OUTCOME: "skipped",
			GRAMMARS_OUTCOME: "skipped",
			BUILD_DIST_OUTCOME: "skipped",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).not.toContain("closed tracking issue");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "close")).toBe(false);
	});

	it("attack B (cancelled before any step): never calls gh issue close", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, EXISTING_TRACKER);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "",
			RESOLVE_OUTCOME: "cancelled",
			INSTALL_CI_OUTCOME: "skipped",
			INSTALL_DEPS_OUTCOME: "skipped",
			GRAMMARS_OUTCOME: "skipped",
			BUILD_DIST_OUTCOME: "skipped",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).not.toContain("closed tracking issue");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "close")).toBe(false);
		// Attack A/B take no action at all -- gh is never even queried.
		expect(calls.length).toBe(0);
	});

	it("attack C (env vars absent): never calls gh at all, warns instead", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, EXISTING_TRACKER);
		const result = spawnSync(process.execPath, [CLI], {
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH}`,
				RESOLVE_OUTCOME: undefined as unknown as string,
				INSTALL_CI_OUTCOME: undefined as unknown as string,
				INSTALL_DEPS_OUTCOME: undefined as unknown as string,
				GRAMMARS_OUTCOME: undefined as unknown as string,
				BUILD_DIST_OUTCOME: undefined as unknown as string,
				PACK_OUTCOME: undefined as unknown as string,
				INSTALL_TARBALL_OUTCOME: undefined as unknown as string,
				SELFTEST_OUTCOME: undefined as unknown as string,
			},
			encoding: "utf-8",
		});
		expect(result.stdout).not.toContain("closed tracking issue");
		expect(result.stderr).toContain("::warning::");
		const calls = readGhCalls(logFile);
		expect(calls.length).toBe(0);
	});

	// The POSITIVE case: a genuinely clean run (every step "success") with an
	// existing tracker DOES close it -- proves the fix didn't just make
	// close() unreachable altogether.
	it("a genuinely clean run (every step success) DOES close an existing tracker", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, EXISTING_TRACKER);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "success",
			PACK_OUTCOME: "success",
			INSTALL_TARBALL_OUTCOME: "success",
			SELFTEST_OUTCOME: "success",
		});
		expect(out).toContain("closed tracking issue #4242");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "close")).toBe(true);
	});

	// A real failure DOES file/refresh -- proves the fix didn't make the
	// original, working filing path unreachable either.
	it("a real failure DOES file/refresh the tracker", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, null);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "failure",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("filed a new tracking issue");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "create")).toBe(true);
	});

	// Outcome-table completeness (round-2 rail): (failure, tracker: open) —
	// refreshes the EXISTING tracker rather than filing a second one.
	it("a real failure with an EXISTING tracker refreshes it (edit + comment), never creates a second", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, EXISTING_TRACKER);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "failure",
			PACK_OUTCOME: "skipped",
			INSTALL_TARBALL_OUTCOME: "skipped",
			SELFTEST_OUTCOME: "skipped",
		});
		expect(out).toContain("updated tracking issue #4242");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "edit")).toBe(true);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "comment")).toBe(
			true,
		);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "create")).toBe(
			false,
		);
	});

	// Outcome-table completeness (round-2 rail): (success, tracker: none) —
	// nothing to close, no-op, and (crucially) never files anything either.
	it("a genuinely clean run with NO existing tracker does nothing at all", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-gh-"));
		tempDirs.push(root);
		const { binDir, logFile } = stubGh(root, null);
		const out = runReal(binDir, {
			RESOLVED_VERSION: "0.86.0",
			RESOLVE_OUTCOME: "success",
			INSTALL_CI_OUTCOME: "success",
			INSTALL_DEPS_OUTCOME: "success",
			GRAMMARS_OUTCOME: "success",
			BUILD_DIST_OUTCOME: "success",
			PACK_OUTCOME: "success",
			INSTALL_TARBALL_OUTCOME: "success",
			SELFTEST_OUTCOME: "success",
		});
		expect(out).toContain("no drift, no open tracking issue — nothing to do");
		const calls = readGhCalls(logFile);
		expect(
			calls.some(
				(c) => c[0] === "issue" && (c[1] === "close" || c[1] === "create"),
			),
		).toBe(false);
	});
});

// ── Scheduled-run mode (#6238) ──────────────────────────────────────────────
//
// Recurrence: install-smoke.yml's scheduled run went red 7 times in 14 nights
// (2026-11-30 to 2026-12-15) because macOS legs were `cancelled` with no step
// run, and nothing reported it: the notifier read a cancelled mix as "no
// action". `--run` judges the run's JOB table instead. Every case runs the real
// CLI against a stub `gh` and reads back which `gh` calls it made.

type StubJob = {
	id: number;
	name: string;
	conclusion: string | null;
	steps: number;
	labels: string[];
	runnerName?: string;
	status?: string;
	raw?: Record<string, unknown>;
};

let nextJobId = 900000;
const job = (
	name: string,
	conclusion: string | null,
	steps = 5,
	labels = ["ubuntu-latest"],
	runnerName?: string,
): StubJob => ({
	id: nextJobId++,
	name,
	conclusion,
	steps,
	labels,
	...(runnerName !== undefined ? { runnerName } : {}),
});
const ok = (name: string) => job(name, "success");
// What GitHub reports for a macOS leg that never got a runner (runs
// 48655387993, 49426636794): cancelled, zero steps.
const unacquired = (name: string) =>
	job(name, "cancelled", 0, ["macos-latest"]);

const RED_TRACKER_TITLE =
	"install-smoke: a scheduled job failed or was cancelled";

type StubHistoryRun = {
	databaseId: number;
	createdAt: string;
	attempt?: number;
	conclusion?: string;
	jobs: StubJob[];
};

type RunStub = {
	jobs?: StubJob[];
	issues?: Array<{ number: number; title: string; body: string }>;
	history?: StubHistoryRun[];
	annotations?: Record<string, unknown[]>;
	failApi?: boolean;
	failAnnotations?: boolean;
	failAnnotationsFor?: Array<number | string>;
	failRerun?: boolean;
	failIssueCreate?: boolean;
	slowAnnotationsMs?: number;
};

function stubRunGh(root: string, cfg: RunStub) {
	const binDir = makeStubBinDir(root);
	const logFile = path.join(root, "gh-calls.jsonl");
	fs.writeFileSync(logFile, "");
	const cfgFile = path.join(root, "gh-config.json");
	fs.writeFileSync(cfgFile, JSON.stringify(cfg));
	fs.writeFileSync(
		path.join(binDir, "gh"),
		[
			"#!/usr/bin/env node",
			`const fs = require("fs");`,
			`const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, "utf8"));`,
			`const args = process.argv.slice(2);`,
			`const at = args.indexOf("--body-file");`,
			`const body = at >= 0 ? fs.readFileSync(args[at + 1], "utf8") : undefined;`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, body }) + "\\n");`,
			`const allJobs = [...(cfg.jobs ?? []), ...((cfg.history ?? []).flatMap((r) => r.jobs ?? []))];`,
			`const findJob = (id) => allJobs.find((j) => String(j.id) === String(id));`,
			`const jobDetail = (j) => j.raw ?? ({ id: j.id, name: j.name, status: j.status ?? "completed", conclusion: j.conclusion, runner_name: j.runnerName ?? (j.steps > 0 ? "GitHub Actions 1" : ""), steps: Array(j.steps).fill({ name: "step" }), labels: j.labels });`,
			`const annotations = (j) => cfg.annotations?.[String(j.id)] ?? (j.conclusion === "cancelled" && j.steps === 0 && (j.labels ?? []).some((l) => String(l).startsWith("macos")) ? [{ annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" }] : []);`,
			`if (args[0] === "api") {`,
			`  if (cfg.failApi) { console.error("HTTP 502"); process.exit(1); }`,
			`  const path = args.find((a) => a.startsWith("repos/")) ?? "";`,
			`  if (path.includes("/annotations")) {`,
			`    const id = path.match(/check-runs\\/(\\d+)\\/annotations/)?.[1];`,
			`    if (cfg.failAnnotations || (cfg.failAnnotationsFor ?? []).some((bad) => String(bad) === id)) { console.error("HTTP 502"); process.exit(1); }`,
			`    if (cfg.slowAnnotationsMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, cfg.slowAnnotationsMs);`,
			`    console.log(JSON.stringify(annotations(findJob(id))));`,
			`  } else if (path.includes("/actions/jobs/")) {`,
			`    const id = path.match(/actions\\/jobs\\/(\\d+)/)?.[1];`,
			`    const found = findJob(id);`,
			`    if (!found) { console.error("HTTP 404"); process.exit(1); }`,
			`    console.log(JSON.stringify(jobDetail(found)));`,
			`  } else {`,
			`    const runId = path.match(/actions\\/runs\\/(\\d+)\\/attempts/)?.[1];`,
			`    const historyRun = (cfg.history ?? []).find((r) => String(r.databaseId) === runId);`,
			`    const jobs = historyRun ? historyRun.jobs : (cfg.jobs ?? []);`,
			`    console.log(jobs.map((j) => JSON.stringify({ id: j.id, name: j.name, conclusion: j.conclusion, labels: j.labels, steps: j.steps })).join("\\n"));`,
			`  }`,
			`} else if (args[0] === "run" && args[1] === "list") {`,
			`  console.log(JSON.stringify((cfg.history ?? []).map((r) => ({ databaseId: r.databaseId, createdAt: r.createdAt, attempt: r.attempt ?? 1, conclusion: r.conclusion ?? "failure" }))));`,
			`} else if (args[0] === "run") {`,
			`  if (cfg.failRerun) { console.error("HTTP 403"); process.exit(1); }`,
			`  console.log("ok");`,
			`} else if (args[0] === "issue" && args[1] === "list") {`,
			`  const search = args[args.indexOf("--search") + 1] ?? "";`,
			`  const blind = !search.startsWith('"') && /\\(\\w+\\): /.test(search);`,
			`  console.log(JSON.stringify(blind ? [] : (cfg.issues ?? [])));`,
			`} else if (args[0] === "issue" && args[1] === "create") {`,
			`  if (cfg.failIssueCreate) { console.error("HTTP 500"); process.exit(1); }`,
			`  console.log("ok");`,
			`} else console.log("ok");`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { binDir, logFile };
}

type RunOutcome = {
	status: number;
	stdout: string;
	stderr: string;
	summary: string;
	calls: Array<{ args: string[]; body?: string }>;
};

/** Runs `--run` through the one real-CLI helper above and reads the gh log. */
function runScheduled(
	cfg: RunStub,
	opts: {
		attempt?: number;
		conclusion?: string;
		started?: string;
		run?: string;
		workflow?: string | null;
		extra?: string[];
		summary?: boolean;
		summaryAsDirectory?: boolean;
		env?: Record<string, string>;
	} = {},
): RunOutcome {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-run-gh-"));
	tempDirs.push(root);
	const { binDir, logFile } = stubRunGh(root, cfg);
	const argv = [
		"--run",
		opts.run ?? "49426636794",
		"--attempt",
		String(opts.attempt ?? 1),
		...(opts.workflow === null
			? []
			: ["--workflow", opts.workflow ?? "install-smoke"]),
		"--conclusion",
		opts.conclusion ?? "failure",
		"--started",
		opts.started ?? "2026-12-15T00:11:00Z",
		...(opts.extra ?? []),
	];
	let status = 0;
	let stdout = "";
	let stderr = "";
	const summaryPath = opts.summaryAsDirectory
		? root
		: path.join(root, "summary.md");
	if (opts.summary) fs.writeFileSync(summaryPath, "");
	try {
		stdout = runReal(
			binDir,
			{
				GITHUB_REPOSITORY: "apmantza/pi-lens",
				TMPDIR: root,
				...(opts.summary || opts.summaryAsDirectory
					? { GITHUB_STEP_SUMMARY: summaryPath }
					: {}),
				...opts.env,
			},
			argv,
		);
	} catch (e) {
		const err = e as { status: number; stdout: string; stderr: string };
		status = err.status;
		stdout = String(err.stdout);
		stderr = String(err.stderr);
	}
	const calls = readGhCalls(logFile) as unknown as RunOutcome["calls"];
	const summary = opts.summary ? fs.readFileSync(summaryPath, "utf8") : "";
	return { status, stdout, stderr, summary, calls };
}

function verbs(calls: RunOutcome["calls"]): string[] {
	return calls
		.filter(
			(c) =>
				!String(c.args[1] ?? "").includes("/annotations") &&
				!String(c.args[1] ?? "").includes("/actions/jobs/"),
		)
		.map((c) => c.args.slice(0, 2).join(" "))
		.filter(
			(v) => v !== "api --paginate" && v !== "issue list" && v !== "run list",
		);
}

const NONE: string[] = [];

describe("notify-install-smoke-drift.mjs --run (#6238)", () => {
	// The full job-conclusion table is pinned over decideRunAction in
	// tests/scripts/install-smoke-drift.test.ts; these rows prove the CLI wires
	// each action to the right gh writes. (jobs, attempt, run conclusion) -> the
	// gh WRITES the run must make.
	it.each([
		["every job success, no tracker", [ok("a"), ok("b")], 1, "success", NONE],
		[
			"a cancelled-only mix, a macOS leg that never got a runner, attempt 1 -> one rerun, no notice",
			[ok("a"), unacquired("macos-latest · npm")],
			1,
			"failure",
			["run rerun"],
		],
		[
			"the same cancelled-only mix on attempt 2 is below 3 consecutive days: no notice",
			[ok("a"), unacquired("macos-latest · npm")],
			2,
			"failure",
			NONE,
		],
		[
			"a real failure next to an unacquired macOS leg: no rerun, one notice",
			[job("b", "failure"), unacquired("macos-latest · npm")],
			1,
			"failure",
			["issue create"],
		],
	] as const)("%s", (_label, jobs, attempt, conclusion, writes) => {
		const out = runScheduled({ jobs: [...jobs] }, { attempt, conclusion });
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(writes);
	});

	// Gate fails closed: a conclusion the notifier does not recognise is red,
	// never success. Recurrence: an enumerated-bad gate (principles 1, gates).
	it("every unrecognised job conclusion is a red row in the filed body", () => {
		const odd = [
			"timed_out",
			"startup_failure",
			"action_required",
			"stale",
			"",
		];
		const out = runScheduled({
			jobs: [
				ok("a"),
				...odd.map((c) => job("odd-" + (c || "empty"), c)),
				job("odd-null", null),
			],
		});
		expect(verbs(out.calls)).toEqual(["issue create"]);
		const body = out.calls.find((c) => c.args[1] === "create")?.body;
		for (const c of odd)
			expect(body).toContain("| odd-" + (c || "empty") + " |");
		expect(body).toContain("| odd-null | null |");
	});

	it("names the failing job SET in the filed body, not only one job", () => {
		const out = runScheduled(
			{
				jobs: [
					ok("a"),
					unacquired("macos-latest · npm"),
					unacquired("macos-latest · yarn"),
					job("pi-load · ubuntu-latest · curl", "failure"),
				],
			},
			{ attempt: 2 },
		);
		const create = out.calls.find((c) => c.args[1] === "create");
		expect(create?.args).toContain(RED_TRACKER_TITLE);
		expect(create?.body).toContain(
			"| macos-latest · npm | cancelled, no runner",
		);
		expect(create?.body).toContain(
			"| macos-latest · yarn | cancelled, no runner",
		);
		expect(create?.body).toContain(
			"| pi-load · ubuntu-latest · curl | failure |",
		);
		expect(create?.body).toContain("/actions/runs/49426636794");
		expect(create?.body).toContain("day=2026-12-15");
	});

	it("a clean run closes an open tracker", () => {
		const out = runScheduled(
			{
				jobs: [ok("a"), job("lsp", "skipped")],
				issues: [{ number: 77, title: RED_TRACKER_TITLE, body: "old" }],
			},
			{ conclusion: "success" },
		);
		expect(verbs(out.calls)).toEqual(["issue close"]);
		expect(out.stdout).toContain("closed tracking issue #77");
	});

	// Recurrence: a clean run that closed a tracker a cancelled run had opened
	// (round-2 review F1 on the step table); the job table must not close on a
	// cancelled leg either.
	it("a run with a cancelled leg that had a runner never closes an open tracker", () => {
		const out = runScheduled(
			{
				jobs: [
					ok("a"),
					job("macos-latest · npm", "cancelled", 3, ["macos-latest"]),
				],
				issues: [{ number: 77, title: RED_TRACKER_TITLE, body: "old" }],
			},
			{ attempt: 2 },
		);
		expect(verbs(out.calls)).not.toContain("issue close");
		expect(verbs(out.calls)).toEqual(["issue edit", "issue comment"]);
	});

	// One notice per distinct red set per day.
	describe("one notice per distinct red set per day", () => {
		const red = [
			ok("a"),
			unacquired("macos-latest · npm"),
			job("b", "failure"),
		];
		const filed = (jobs: StubJob[], started: string) => {
			const out = runScheduled({ jobs }, { attempt: 2, started });
			return out.calls.find((c) => c.args[1] === "create")?.body as string;
		};

		it("the same set on the same day writes nothing", () => {
			const body = filed(red, "2026-12-15T00:11:00Z");
			const out = runScheduled(
				{ jobs: red, issues: [{ number: 9, title: RED_TRACKER_TITLE, body }] },
				{ attempt: 2, started: "2026-12-15T09:00:00Z" },
			);
			expect(verbs(out.calls)).toEqual(NONE);
			expect(out.stdout).toContain("tracking issue unchanged #9");
		});

		it("the same set listed in another order is the same set", () => {
			const body = filed(red, "2026-12-15T00:11:00Z");
			const out = runScheduled(
				{
					jobs: [...red].reverse(),
					issues: [{ number: 9, title: RED_TRACKER_TITLE, body }],
				},
				{ attempt: 2, started: "2026-12-15T09:00:00Z" },
			);
			expect(verbs(out.calls)).toEqual(NONE);
		});

		it("the same set on the next day refreshes it (edit + comment, no second issue)", () => {
			const body = filed(red, "2026-12-15T00:11:00Z");
			const out = runScheduled(
				{ jobs: red, issues: [{ number: 9, title: RED_TRACKER_TITLE, body }] },
				{ attempt: 2, started: "2026-12-16T00:11:00Z" },
			);
			expect(verbs(out.calls)).toEqual(["issue edit", "issue comment"]);
		});

		it("a different set on the same day refreshes it", () => {
			const body = filed(red, "2026-12-15T00:11:00Z");
			const out = runScheduled(
				{
					jobs: [...red, job("c", "failure")],
					issues: [{ number: 9, title: RED_TRACKER_TITLE, body }],
				},
				{ attempt: 2, started: "2026-12-15T09:00:00Z" },
			);
			expect(verbs(out.calls)).toEqual(["issue edit", "issue comment"]);
		});
	});

	// A timeout, abort or error is a transition: a rerun that never started
	// must not swallow the notice, because no attempt 2 will exist to report.
	it("a failed rerun files the notice instead of swallowing it", () => {
		const out = runScheduled({
			jobs: [ok("a"), unacquired("macos-latest · npm")],
			failRerun: true,
		});
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(["run rerun", "issue create"]);
		expect(out.stdout).toContain("filing the notice instead");
	});

	it("an unreadable run is an error exit with no issue write", () => {
		const out = runScheduled({ failApi: true });
		expect(out.status).toBe(1);
		expect(out.stderr).toContain("::error::");
		expect(out.stderr).toContain("could not judge the run");
		expect(verbs(out.calls)).toEqual(NONE);
	});

	it("refuses a non-numeric run id before any gh call", () => {
		const out = runScheduled({ jobs: [ok("a")] }, { run: "abc" });
		expect(out.status).toBe(1);
		expect(out.stderr).toContain("--run needs a numeric run id");
		expect(out.calls).toEqual([]);
	});

	it("--dry-run reports the action and writes nothing", () => {
		const out = runScheduled(
			{ jobs: [ok("a"), unacquired("macos-latest · npm")] },
			{ extra: ["--dry-run"] },
		);
		expect(out.status).toBe(0);
		expect(out.stdout).toContain("action=retry");
		expect(verbs(out.calls)).toEqual(NONE);
	});
});

// ── One tracker per scheduled workflow (#6238, review F1/C2 on #6260) ────────

const GRAMMAR = "Grammar health (nightly)";
const GRAMMAR_TITLE =
	"Grammar health (nightly): a scheduled job failed or was cancelled";

describe("notify-install-smoke-drift.mjs --run, per workflow (#6238)", () => {
	// Recurrence: grammar-health.yml (3 of 30 scheduled runs red, each only a
	// cancelled macos-latest leg: runs 48395116404, 47354545283, 45860106174)
	// had the same unnotified shape as install-smoke.yml.
	it("grammar-health: an unacquired macOS leg on attempt 1 is rerun once, no notice", () => {
		const out = runScheduled(
			{
				jobs: [
					job("Grammar-load guard (ubuntu-latest)", "success"),
					unacquired("Grammar-load guard (macos-latest)"),
				],
			},
			{ workflow: GRAMMAR },
		);
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(["run rerun"]);
	});

	it("grammar-health: a 3-day no-runner set files its OWN tracker, naming the leg and the days", () => {
		const leg = "Grammar-load guard (macos-latest)";
		const dayJobs = () => [
			job("Grammar-load guard (ubuntu-latest)", "success"),
			unacquired(leg),
		];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 7101,
						createdAt: "2026-12-14T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7102,
						createdAt: "2026-12-13T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
				],
			},
			{ workflow: GRAMMAR, attempt: 2, summary: true },
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		const create = out.calls.find((c) => c.args[1] === "create");
		expect(create?.args).toContain(GRAMMAR_TITLE);
		expect(create?.body).toContain(
			"The scheduled `Grammar health (nightly)` run",
		);
		expect(create?.body).toContain(
			"| Grammar-load guard (macos-latest) | cancelled, no runner",
		);
		expect(create?.body).toContain(
			`${leg}: 2026-12-13, 2026-12-14, 2026-12-15`,
		);
		expect(out.summary).toContain("notice filed");
	});

	// Recurrence: a shared title would let install-smoke's tracker absorb a
	// grammar-health notice, or grammar-health's clean run close install-smoke's.
	it("an open install-smoke tracker is neither refreshed by a grammar-health red run nor closed by its clean run", () => {
		const issues = [
			{ number: 77, title: RED_TRACKER_TITLE, body: "install-smoke is red" },
		];
		const red = runScheduled(
			{ jobs: [ok("a"), job("b", "failure")], issues },
			{ workflow: GRAMMAR, attempt: 2 },
		);
		expect(verbs(red.calls)).toEqual(["issue create"]);
		const clean = runScheduled(
			{ jobs: [ok("a")], issues },
			{ workflow: GRAMMAR, conclusion: "success" },
		);
		expect(verbs(clean.calls)).toEqual(NONE);
	});

	it("a grammar-health clean run closes its own tracker", () => {
		const out = runScheduled(
			{
				jobs: [ok("a")],
				issues: [{ number: 78, title: GRAMMAR_TITLE, body: "red" }],
			},
			{ workflow: GRAMMAR, conclusion: "success" },
		);
		expect(verbs(out.calls)).toEqual(["issue close"]);
		expect(out.calls.find((c) => c.args[1] === "close")?.args).toContain("78");
	});

	// Recurrence (verify r2 N1 on #6260): the lookup searched the unquoted title,
	// GitHub returned nothing for `Name (word): rest`, and every red night filed
	// a new grammar-health issue while a green one closed none.
	it("grammar-health: a red run with an open tracker refreshes it, never files a second", () => {
		const out = runScheduled(
			{
				jobs: [ok("a"), job("b", "failure")],
				issues: [
					{ number: 78, title: GRAMMAR_TITLE, body: "an older red set" },
				],
			},
			{ workflow: GRAMMAR, attempt: 2 },
		);
		expect(verbs(out.calls)).toEqual(["issue edit", "issue comment"]);
		const list = out.calls.find((c) => c.args[1] === "list");
		expect(list?.args[list.args.indexOf("--search") + 1]).toBe(
			`"${GRAMMAR_TITLE}" in:title`,
		);
	});

	// Recurrence (#6293): tool-smoke and osv-scan went red for days with no
	// issue. Every workflow the notifier lists gets the same three writes
	// through the one seam: a first-attempt red that is not a macOS leg files at
	// once (no rerun), a later red refreshes the SAME issue, a green run closes
	// it, and a tracker is filed `area:tests,priority:p2` and found by
	// `area:tests` alone (triage moved #6275 and #6278 to p3, and a lookup that
	// needed p2 would have filed a second issue the next night).
	for (const workflow of [
		"OSV scan",
		"CodeQL",
		"Lifecycle smoke (nightly)",
		"Parser smoke (real binaries, tier 1)",
		"SonarCloud coverage scan (nightly, advisory)",
	]) {
		describe(workflow, () => {
			const title = workflow + ": a scheduled job failed or was cancelled";

			it("a red first attempt files one tracker named for the workflow, at p2", () => {
				const out = runScheduled(
					{ jobs: [ok("a"), job("scan", "failure")] },
					{ workflow },
				);
				expect(verbs(out.calls)).toEqual(["issue create"]);
				const create = out.calls.find((c) => c.args[1] === "create");
				expect(create?.args).toContain(title);
				expect(create?.args[create.args.indexOf("--label") + 1]).toBe(
					"area:tests,priority:p2",
				);
				const list = out.calls.find((c) => c.args[1] === "list");
				expect(list?.args[list.args.indexOf("--label") + 1]).toBe("area:tests");
			});

			it("a later red run refreshes the open tracker and comments, never files a second", () => {
				const out = runScheduled(
					{
						jobs: [ok("a"), job("scan", "failure")],
						issues: [{ number: 90, title, body: "an older red set" }],
					},
					{ workflow },
				);
				expect(verbs(out.calls)).toEqual(["issue edit", "issue comment"]);
			});

			it("the next green run closes it", () => {
				const out = runScheduled(
					{ jobs: [ok("a")], issues: [{ number: 90, title, body: "red" }] },
					{ workflow, conclusion: "success" },
				);
				expect(verbs(out.calls)).toEqual(["issue close"]);
				const list = out.calls.find((c) => c.args[1] === "list");
				expect(list?.args[list.args.indexOf("--label") + 1]).toBe("area:tests");
			});
		});
	}

	// Recurrence (CodeRabbit on #6260): `/jobs` answers for the LATEST attempt,
	// so a notice for attempt 1 processed after attempt 2 finished judged
	// attempt 2's jobs against attempt 1's conclusion.
	it("reads the jobs of the attempt the event names, not the latest", () => {
		const out = runScheduled({ jobs: [ok("a")] }, { attempt: 2 });
		const read = out.calls.find((c) => c.args[0] === "api");
		expect(read?.args).toContain(
			"repos/apmantza/pi-lens/actions/runs/49426636794/attempts/2/jobs?per_page=100",
		);
	});

	// A caller that forgot an argument must error out, never judge a run
	// against a guessed workflow or attempt.
	it.each([
		["no --workflow", { workflow: null }],
		["an empty --workflow", { workflow: "" }],
		["a multi-line --workflow", { workflow: "a\nb" }],
		["--attempt 0", { attempt: 0 }],
	])("refuses %s before any gh call", (_label, opts) => {
		const out = runScheduled({ jobs: [ok("a")] }, opts);
		expect(out.status).toBe(1);
		expect(out.stderr).toContain("--run needs a numeric run id");
		expect(out.calls).toEqual([]);
	});
});

// ── #6238 remainder: capacity cancels are counted, not noticed ──────────────
const NOTIFY_FIXTURES = path.join(
	REPO_ROOT,
	"tests/fixtures/install-smoke-notify",
);

function recordedRun(name: string) {
	const f = JSON.parse(
		fs.readFileSync(path.join(NOTIFY_FIXTURES, name), "utf8"),
	) as {
		jobs: Array<{
			id: number;
			name: string;
			conclusion: string | null;
			steps: unknown[];
			labels: string[];
			runner_name?: string;
			status?: string;
		}>;
		annotations?: Record<string, unknown[]>;
	};
	const jobs: StubJob[] = f.jobs.map((j) => ({
		id: j.id,
		name: j.name,
		conclusion: j.conclusion,
		steps: j.steps.length,
		labels: j.labels,
		runnerName: j.runner_name,
		status: j.status,
		raw: j as unknown as Record<string, unknown>,
	}));
	return { jobs, annotations: f.annotations ?? {} };
}

describe("notify-install-smoke-drift.mjs capacity cancels (#6238 remainder)", () => {
	it("a recorded #6275 capacity-cancel set on attempt 2 opens no notice and counts in the summary", () => {
		const recorded = recordedRun(
			"grammar-health-run-49851375893-attempt-2.json",
		);
		const out = runScheduled(
			{ jobs: recorded.jobs, annotations: recorded.annotations },
			{
				workflow: GRAMMAR,
				attempt: 2,
				started: "2026-12-16T16:51:00Z",
				summary: true,
			},
		);
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(out.summary).toContain("1 macOS capacity cancel");
		expect(out.summary).toContain("no notice");
	});

	it("a recorded #6278 capacity-cancel set on attempt 3 opens no notice and counts in the summary", () => {
		const recorded = recordedRun(
			"install-smoke-run-49848116217-attempt-3.json",
		);
		const out = runScheduled(
			{ jobs: recorded.jobs, annotations: recorded.annotations },
			{
				attempt: 3,
				started: "2026-12-16T16:36:03Z",
				summary: true,
			},
		);
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(out.summary).toContain("1 macOS capacity cancel");
	});

	it("a 3-day no-runner leg notifies once, naming the leg and all three days", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 7201,
						createdAt: "2026-12-15T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7202,
						createdAt: "2026-12-14T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
				],
			},
			{
				attempt: 2,
				started: "2026-12-16T00:11:00Z",
				summary: true,
			},
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		const create = out.calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain(
			`${leg}: 2026-12-14, 2026-12-15, 2026-12-16`,
		);
		expect(out.summary).toContain("notice filed");
	});

	it("a fourth consecutive no-runner day does not notify again and states the streak day", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const history = [16, 15, 14].map((day, index) => ({
			databaseId: 7300 + index,
			createdAt: `2026-12-${day}T00:11:00Z`,
			attempt: 1,
			conclusion: "failure",
			jobs: dayJobs(),
		}));
		const out = runScheduled(
			{ jobs: dayJobs(), history },
			{
				attempt: 2,
				started: "2026-12-17T00:11:00Z",
				summary: true,
			},
		);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(out.summary).toContain("streak day 4");
		expect(out.summary).not.toContain("below 3");
	});

	it("a fifth consecutive no-runner day does not notify again and states the streak day", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const history = [17, 16, 15, 14].map((day, index) => ({
			databaseId: 7350 + index,
			createdAt: `2026-12-${day}T00:11:00Z`,
			attempt: 1,
			conclusion: "failure",
			jobs: dayJobs(),
		}));
		const out = runScheduled(
			{ jobs: dayJobs(), history },
			{
				attempt: 2,
				started: "2026-12-18T00:11:00Z",
				summary: true,
			},
		);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(out.summary).toContain("streak day 5");
		expect(out.summary).not.toContain("below 3");
	});

	it("a mixed set (one real failure beside capacity cancels) notifies as before", () => {
		const out = runScheduled(
			{
				jobs: [
					job("real failure", "failure"),
					unacquired("macos-latest · yarn"),
				],
			},
			{ attempt: 2, summary: true },
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.summary).toBe("");
	});

	it("a macOS cancel with no no-runner annotation still notifies", () => {
		const cancelled = unacquired("macos-latest · yarn");
		const out = runScheduled(
			{
				jobs: [ok("a"), cancelled],
				annotations: { [String(cancelled.id)]: [] },
			},
			{ attempt: 2 },
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
	});

	it("unreadable no-runner evidence treats the set as an ordinary red", () => {
		const out = runScheduled(
			{
				jobs: [ok("a"), unacquired("macos-latest · yarn")],
				failAnnotations: true,
			},
			{ attempt: 2 },
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.stdout).toContain("treating the set as an ordinary red notice");
	});

	it("unreadable no-runner evidence on a historical day files the notice instead of breaking the streak", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const badDayJobs = dayJobs();
		const badLeg = badDayJobs[1];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 7701,
						createdAt: "2026-12-15T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7702,
						createdAt: "2026-12-14T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: badDayJobs,
					},
				],
				failAnnotationsFor: [badLeg.id],
			},
			{ attempt: 2, started: "2026-12-16T00:11:00Z", summary: true },
		);
		expect(out.status).toBe(0);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.stdout).toContain("treating the set as an ordinary red notice");
	});

	it("an attempt-1 capacity-cancel retry counts the cancel in the summary", () => {
		const out = runScheduled(
			{ jobs: [ok("a"), unacquired("macos-latest · npm")] },
			{ attempt: 1, summary: true },
		);
		expect(verbs(out.calls)).toEqual(["run rerun"]);
		expect(out.summary).toContain("1 macOS capacity cancel");
		expect(out.summary).toContain("reran the failed jobs once");
	});

	it("a set with one unacquired leg lacking no-runner evidence notifies instead of counting as capacity-only", () => {
		const proven = unacquired("macos-latest · npm");
		const unproven = unacquired("macos-latest · yarn");
		const out = runScheduled(
			{
				jobs: [ok("a"), proven, unproven],
				annotations: { [String(unproven.id)]: [] },
			},
			{ attempt: 2, summary: true },
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.summary).toBe("");
	});

	it("reads only the 14 most recent scheduled master runs", () => {
		const out = runScheduled(
			{ jobs: [ok("a"), unacquired("macos-latest · npm")] },
			{ attempt: 2 },
		);
		const list = out.calls.find(
			(c) => c.args[0] === "run" && c.args[1] === "list",
		);
		expect(list?.args).toEqual(
			expect.arrayContaining([
				"--event",
				"schedule",
				"--branch",
				"master",
				"--limit",
				"14",
			]),
		);
	});

	it("excludes the current run id even when a history row dates it on a previous UTC day", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 49426636794,
						createdAt: "2026-12-14T23:50:00Z",
						attempt: 2,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7401,
						createdAt: "2026-12-13T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
				],
			},
			{
				attempt: 2,
				started: "2026-12-15T00:11:00Z",
				summary: true,
			},
		);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(out.summary).toContain("below 3 consecutive days");
	});

	it("aborts a stalled no-runner annotation read at the shared 60s timeout and files the ordinary notice", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-timeout-"));
		tempDirs.push(root);
		const preload = path.join(root, "gh-timeout-probe.mjs");
		const optionsLog = path.join(root, "gh-options.jsonl");
		fs.writeFileSync(
			preload,
			[
				`import { appendFileSync } from "node:fs";`,
				`import { syncBuiltinESMExports } from "node:module";`,
				`import childProcess from "node:child_process";`,
				`const original = childProcess.execFileSync;`,
				`const ghCandidates = new Set(${JSON.stringify(FIXED_GH_CANDIDATES)});`,
				`childProcess.execFileSync = function (file, args, options) {`,
				`  const annotations = Array.isArray(args) && args.some((a) => String(a).includes("/annotations"));`,
				`  if (ghCandidates.has(file) && annotations && options && typeof options.timeout === "number") {`,
				`    appendFileSync(process.env.NOTIFY_GH_OPTIONS_LOG, JSON.stringify({ timeout: options.timeout, killSignal: options.killSignal }) + "\\n");`,
				`    options = { ...options, timeout: 250 };`,
				`  }`,
				`  return original.call(this, file, args, options);`,
				`};`,
				`syncBuiltinESMExports();`,
				"",
			].join("\n"),
		);
		const out = runScheduled(
			{
				jobs: [ok("a"), unacquired("macos-latest · yarn")],
				slowAnnotationsMs: 1500,
			},
			{
				attempt: 2,
				env: {
					NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
					NOTIFY_GH_OPTIONS_LOG: optionsLog,
				},
			},
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.stdout).toContain("treating the set as an ordinary red notice");
		expect(fs.existsSync(optionsLog)).toBe(true);
		const seen = fs
			.readFileSync(optionsLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(seen[0]).toEqual({ timeout: 60_000, killSignal: "SIGTERM" });
	});

	it("a cross-midnight rerun uses the run creation day, not the rerun start day", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 7501,
						createdAt: "2026-12-14T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7502,
						createdAt: "2026-12-13T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
				],
			},
			{
				attempt: 2,
				started: "2026-12-15T23:50:00Z",
				summary: true,
			},
		);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		const create = out.calls.find((c) => c.args[1] === "create");
		expect(create?.body).toContain(
			`${leg}: 2026-12-13, 2026-12-14, 2026-12-15`,
		);
		expect(out.summary).toContain("notice filed");
	});

	it("a summary write failure after an accepted rerun does not file a notice", () => {
		const out = runScheduled(
			{ jobs: [ok("a"), unacquired("macos-latest · npm")] },
			{ attempt: 1, summaryAsDirectory: true },
		);
		expect(verbs(out.calls)).toEqual(["run rerun"]);
		expect(out.stdout).not.toContain("filing the notice instead");
		expect(out.status).toBe(1);
		expect(out.stderr).toContain("EISDIR");
	});

	it("a failed notice delivery does not record notice filed in the summary", () => {
		const leg = "macos-latest · yarn";
		const dayJobs = () => [ok("ubuntu-latest · npm"), unacquired(leg)];
		const out = runScheduled(
			{
				jobs: dayJobs(),
				history: [
					{
						databaseId: 7601,
						createdAt: "2026-12-15T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
					{
						databaseId: 7602,
						createdAt: "2026-12-14T00:11:00Z",
						attempt: 1,
						conclusion: "failure",
						jobs: dayJobs(),
					},
				],
				failIssueCreate: true,
			},
			{
				attempt: 2,
				started: "2026-12-16T00:11:00Z",
				summary: true,
			},
		);
		expect(out.status).toBe(1);
		expect(verbs(out.calls)).toEqual(["issue create"]);
		expect(out.stderr).toContain("could not judge the run");
		expect(out.summary).not.toContain("notice filed");
	});

	it("a below-threshold capacity-cancel set leaves an open tracker untouched", () => {
		const out = runScheduled(
			{
				jobs: [ok("a"), unacquired("macos-latest · npm")],
				issues: [{ number: 77, title: RED_TRACKER_TITLE, body: "open" }],
			},
			{ attempt: 2, summary: true },
		);
		expect(verbs(out.calls)).toEqual(NONE);
		expect(
			out.calls.some(
				(c) =>
					c.args[0] === "issue" &&
					(c.args[1] === "close" || c.args[1] === "edit"),
			),
		).toBe(false);
		expect(out.summary).toContain("no notice");
	});
});
