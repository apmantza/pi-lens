#!/usr/bin/env node
// Diff-scoped test-smell check (#5856). Advisory only: it reports the
// mechanical smells (T1 no assertion, T2 tautology on the test's own setup,
// T6 smoke-only assertions, see docs/pi-lens-reviewer.md "Test smells in
// added lines") on lines the diff ADDS against the merge base, and never
// gates. Findings exit 0 like a clean run; only usage errors exit 2.
//
// Usage:
//   node scripts/test-smells/check-test-smells.mjs [--base <ref>] [--audit-disabled]
//
// `<base>` defaults to `origin/master`. The check diffs
// `git merge-base <base> HEAD` against the worktree with `git diff -U0`
// over `tests/`, scans the changed test files with the ast-grep rules in
// this directory, and keeps hits whose test range overlaps an added
// line. T3 (mock-only assertions) and T5 (passes on base) stay out: the
// pi-mock removal program and the prove-diff `still_passes` verdict own
// them (#5854); T4 is a reviewer judgement row (no mechanical rule can
// see how an expected value was derived).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../lib/is-main-module.mjs";
import { gitExecFileSync } from "../lib/git-fixture-env.mjs";
import { safeSpawn } from "../../clients/safe-spawn.js";
import { setProjectTrustState } from "../../clients/project-trust.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SGCONFIG = path.join(SCRIPT_DIR, "sgconfig.yml");

// #4530, as in scripts/run-astgrep-pi-lens.mjs: this maintenance entry
// point declares the workspace trusted once so the spawn seam resolves the
// checkout's own ast-grep devDependency; pi is not consulted.
setProjectTrustState("trusted");

function resolveAstGrep() {
	const binDir = path.resolve(SCRIPT_DIR, "..", "..", "node_modules", ".bin");
	for (const name of ["ast-grep.cmd", "ast-grep.exe", path.join("ast-grep")]) {
		const candidate = path.join(binDir, name);
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(
		`ast-grep binary not found under ${binDir}; run the check from the pi-lens checkout`,
	);
}

/**
 * Added line numbers (1-based) per file from a `git diff -U0` body. The
 * running new-file position restarts at each hunk header, so deleted and
 * context lines do not shift the count; files without added lines still
 * appear with an empty set when the diff touches them.
 */
export function parseAddedLines(diffText) {
	const added = new Map();
	let current = null;
	let position = 0;
	let inHunk = false;
	for (const line of diffText.split("\n")) {
		if (line.startsWith("diff --git ")) {
			inHunk = false;
			current = null;
		} else if (line.startsWith("@@")) {
			inHunk = true;
			const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (match) position = Number(match[1]) - 1;
		} else if (inHunk) {
			// Inside a hunk every `+` line is content, `++ counter;` included.
			if (line.startsWith("+")) {
				position += 1;
				if (current !== null) added.get(current).add(position);
			} else if (line.startsWith(" ")) {
				position += 1;
			}
		} else if (line.startsWith("+++ ")) {
			let target = line.slice(4).trim();
			// Git spells the new side `b/<path>`; the scan and the added-line
			// filter must both use the repo-relative spelling.
			if (target.startsWith("b/")) target = target.slice(2);
			if (target === "/dev/null") {
				current = null;
				continue;
			}
			current = target;
			if (!added.has(target)) added.set(target, new Set());
		}
	}
	return added;
}

const TEST_FILE_EXTENSIONS = new Set([
	".ts",
	".mts",
	".cts",
	".js",
	".mjs",
	".cjs",
]);

/**
 * Run the advisory smell check in the git worktree at `cwd`.
 *
 * Returns `{ base, findings }` where each finding carries `file`, `line`
 * (1-based, on an added line), `ruleId`, and `message`. `base` is the
 * merge-base ref the diff ran against. Throws on usage errors (not a git
 * repo, missing base ref); a failed ast-grep scan returns
 * `{ base, findings: null, error }` so an unavailable scan is reported as
 * such, never as clean (AGENTS shape 10).
 */
export function runSmellCheck({ cwd, base, auditDisabled = false }) {
	if (!existsSync(path.join(cwd, "tests")))
		throw new Error(
			`no tests/ directory at ${cwd}; run the check from the pi-lens checkout`,
		);
	let mergeBase;
	try {
		mergeBase = gitExecFileSync(["merge-base", base, "HEAD"], {
			cwd,
			encoding: "utf8",
		}).trim();
	} catch {
		mergeBase = base;
	}
	const diff = gitExecFileSync(
		["-c", "core.quotePath=false", "diff", "-U0", mergeBase, "--", "tests/"],
		{
			cwd,
			encoding: "utf8",
		},
	);
	const addedByFile = parseAddedLines(diff);
	const testFiles = [...addedByFile.keys()].filter((file) => {
		const dot = file.lastIndexOf(".");
		return dot >= 0 && TEST_FILE_EXTENSIONS.has(file.slice(dot));
	});
	if (testFiles.length === 0) {
		return { base: mergeBase, findings: [], diffFiles: 0 };
	}
	let bin;
	try {
		// ast-grep silently omits unreadable inputs (CR3); disclose them before
		// trusting its empty array. No persistent scan-coverage state is needed.
		for (const file of testFiles) readFileSync(path.join(cwd, file));
		bin = resolveAstGrep();
	} catch (error) {
		return {
			base: mergeBase,
			findings: null,
			error: String(error).slice(0, 500),
		};
	}
	const result = safeSpawn(
		bin,
		[
			"scan",
			"-c",
			SGCONFIG,
			"--json=compact",
			...(auditDisabled ? ["--warning"] : []),
			...testFiles,
		],
		{ cwd, timeout: 120_000 },
	);
	if (result.error)
		return {
			base: mergeBase,
			findings: null,
			error: String(result.error).slice(0, 500),
		};
	const stdout = (result.stdout ?? "").trim();
	if (!stdout) {
		// A clean scan prints a literal `[]` (same guard as
		// scripts/lib/astgrep-self-scan.mjs): zero bytes means ast-grep
		// failed before emitting JSON. Unavailable is not clean.
		return {
			base: mergeBase,
			findings: null,
			error: `ast-grep produced no output (exit ${result.status ?? "unknown"}): ${(result.stderr ?? "").slice(0, 500)}`,
		};
	}
	let raw;
	try {
		raw = JSON.parse(stdout);
	} catch (error) {
		return {
			base: mergeBase,
			findings: null,
			error: `failed to parse ast-grep JSON output: ${error?.message ?? error}`,
		};
	}
	const findings = [];
	for (const hit of raw) {
		const added = addedByFile.get(hit.file);
		const start = (hit.range?.start?.line ?? -1) + 1;
		const end = (hit.range?.end?.line ?? -1) + 1;
		// CR4: a new assertion can sit under an unchanged test header. Any
		// overlapping addition admits the test; unrelated edits within an old
		// smelly test may therefore re-report it (advisory trade-off).
		const line = [...(added ?? [])].find(
			(line) => line >= start && line <= end,
		);
		if (line === undefined) continue;
		findings.push({
			file: hit.file,
			line,
			ruleId: hit.ruleId,
			message: hit.message?.replace(/\s+/g, " ").trim() ?? "",
		});
	}
	findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	return { base: mergeBase, findings, diffFiles: testFiles.length };
}

function main() {
	const args = process.argv.slice(2);
	let base = "origin/master";
	let auditDisabled = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--audit-disabled") auditDisabled = true;
		else if (args[i] === "--base") base = args[++i];
		else if (args[i].startsWith("--base="))
			base = args[i].slice("--base=".length);
		else {
			process.stderr.write(`[test-smells] unknown argument: ${args[i]}\n`);
			process.exit(2);
		}
	}
	let outcome;
	try {
		outcome = runSmellCheck({ cwd: process.cwd(), base, auditDisabled });
	} catch (error) {
		process.stderr.write(
			`[test-smells] ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exit(2);
	}
	if (!auditDisabled)
		process.stdout.write(
			"[test-smells] T1/T6 disabled: sample precision below 80%; --audit-disabled includes them for evaluation.\n",
		);
	if (outcome.findings === null) {
		// Advisory: a scan that could not run is reported as unavailable,
		// never as clean, but it still does not gate.
		process.stdout.write(
			`[test-smells] scan failed (no result; not gating): ${outcome.error}\n`,
		);
		process.exit(0);
	}
	if (outcome.findings.length === 0) {
		process.stdout.write(
			`[test-smells] no smell hits on added test lines (base ${outcome.base}); advisory only, never gates.\n`,
		);
	} else {
		for (const finding of outcome.findings) {
			process.stdout.write(
				`[test-smells] (advisory) ${finding.file}:${finding.line} ${finding.ruleId}: ${finding.message}\n`,
			);
		}
		process.stdout.write(
			`[test-smells] ${outcome.findings.length} advisory smell hit(s) on added test lines (base ${outcome.base}); advisory only, never gates.\n`,
		);
	}
	process.exit(0);
}

if (isMainModule(import.meta.url)) main();
