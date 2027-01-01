/**
 * Cross-file dead-code detection for non-JS/TS ecosystems (#127).
 *
 * Knip (clients/knip-client.ts) gives JS/TS projects project-wide unused
 * exports/files/deps at session_start. Per-file dispatch linters can't do that
 * for other languages — "this exported function is unused anywhere" needs a
 * whole-project scan. This module is the per-language harness that closes the
 * gap, paralleling KnipClient's lifecycle (detect → ensureAvailable → analyze,
 * cached at session_start, surfaced as a turn_end advisory).
 *
 * Phase 1 ships Python via `vulture`. Future phases add Go/Rust/etc. by
 * implementing DeadCodeClient and adding to getDeadCodeClients().
 */

import type { AnalysedRootSignal } from "./analysed-root.js";
import { nonNegativeIntEnv } from "./env-utils.js";
import { createSubsystemLogger } from "./extension-log.js";
import { hasKindExtension } from "./file-kinds.js";
import { incrementDegradationCount } from "./degradation-ledger.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedLruCache } from "./bounded-cache.js";
import { normalizeMapKey } from "./path-utils.js";
import {
	extractTomlTableSection,
	parseTomlStringArray,
} from "./cargo-manifest.js";
import { HardFailureStamps } from "./hard-failure-summary.js";
import { findLocalBinsAt, VENV_BIN_DIRS } from "./package-manager.js";
import { listNestedLinkedWorktreeRoots } from "./review-graph/git-identity.js";
import { resolveProjectRoot } from "./tool-cwd.js";
import {
	escapeFnmatchLiteral,
	getScratchTreeFnmatchPatterns,
} from "./scratch-tree-policy.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { createSingleFlight, unlessReleased } from "./single-flight.js";
import { probeToolAsync } from "./tool-probe.js";
import {
	type ProbeEvidence,
	classifyProbeFailure,
	createAvailabilityLatch,
	logAvailabilityDecision,
	startHostStallSampler,
} from "./dispatch/runners/utils/availability-policy.js";
import {
	firstOutputLine,
	spawnFailedWithNoOutput,
} from "./dispatch/runners/utils/spawn-outcome.js";
import { formatToolFailure } from "./dispatch/runners/utils/tool-failure.js";

// --- Types ---

/** A single dead-code finding, normalized across languages/tools. */
export interface DeadCodeIssue {
	/** Uniform bucket so the advisory reads the same regardless of tool. */
	category: "export" | "file" | "dependency" | "unlisted";
	/** Tool-specific kind, e.g. "function" | "class" | "import" (for display). */
	kind: string;
	name: string;
	file?: string;
	line?: number;
	/** 0–100 where the tool reports it (vulture); omitted otherwise. */
	confidence?: number;
}

/** Uniform result shape (mirrors KnipResult's buckets). */
export interface DeadCodeResult extends AnalysedRootSignal {
	/**
	 * The folder the tool ran in: what a relative `issue.file` starts from.
	 * Absent on a result cached before #6772 and on a run that spawned nothing.
	 */
	scanRoot?: string;
	success: boolean;
	language: string;
	unusedExports: DeadCodeIssue[];
	unusedFiles: DeadCodeIssue[];
	unusedDeps: DeadCodeIssue[];
	unlistedDeps: DeadCodeIssue[];
	summary: string;
	/** Total wall-clock of the scan; populated by analyze() for telemetry. */
	durationMs?: number;
	/**
	 * #3600: the wall-clock time this run READ the bytes its issues were
	 * computed from, stamped at the top of `runAnalyze` before the spawn. A
	 * caller that JOINS the in-flight promise reads the initiator's stamp, so a
	 * row folded into the widget is judged against the real read rather than
	 * the joiner's later lane start. Absent on an early skip or an error result;
	 * neither shape produces a widget row.
	 */
	scannedAt?: string;
	/**
	 * #4117: how many linked worktrees under the root the scan was told to
	 * leave out. Absent on a result that never reached the spawn.
	 */
	excludedWorktrees?: number;
}

export interface DeadCodeClient {
	/** Stable id used for cache keys + telemetry (e.g. "python"). */
	readonly id: string;
	/** Human-facing language label (e.g. "Python"). */
	readonly language: string;
	/** Cheap synchronous probe: does a project of this language live at cwd? */
	detect(cwd: string): boolean;
	/** Is this file one this client analyzes? Gates the per-turn delta re-scan. */
	owns(filePath: string): boolean;
	/** Resolve the binary (project venv first, then PATH; no auto-install). */
	ensureAvailable(root: string): Promise<boolean>;
	/** Project-wide scan. Never throws; failures come back as success:false. */
	analyze(cwd: string): Promise<DeadCodeResult>;
	/**
	 * The summary of this root's last timeout or kill while it is recent
	 * enough to keep turn_end from launching another heavyweight scan (#4117);
	 * `null` when there is none. Optional: test doubles omit it.
	 */
	recentHardFailure?(cwd: string): string | null;
}

function emptyResult(language: string): Omit<DeadCodeResult, "summary"> {
	return {
		success: false,
		language,
		unusedExports: [],
		unusedFiles: [],
		unusedDeps: [],
		unlistedDeps: [],
	};
}

const ANALYSIS_TIMEOUT_MS = 30_000;

// Directories never worth scanning for the user's own dead code.
//
// Single-sourced from `scratch-tree-policy.ts`'s `EXCLUDED_DIRS`-derived list
// (#1562 sweep finding: this array had hand-drifted from `EXCLUDED_DIRS` —
// missing `.pi`/`.claude`/`.next`/`.turbo`/etc, the same single-source-of-
// truth defect #883 named for per-language lists). `site-packages`/`.eggs`
// are Python-packaging-specific and have no `EXCLUDED_DIRS` counterpart (no
// other scanner needs them), so they stay as a small local addition rather
// than polluting the shared cross-tool list.
const VULTURE_PYTHON_ONLY_DIRS = ["site-packages", ".eggs"];

// Decorators whose target is called by a framework, never by name in the tree.
// vulture cannot see those call sites, so every such symbol is a permanent
// false positive that reappears in every scan — the fastest way to teach a
// reader to stop reading the advisory. Glob-matched by vulture itself.
const VULTURE_IGNORE_DECORATORS = [
	"@pytest.fixture",
	"@pytest.fixture(*",
	"@fixture",
	"@fixture(*",
	"@app.*",
	"@router.*",
	"@celery.task*",
	"@task",
	"@shared_task*",
];

// vulture line: `path/to/file.py:12: unused function 'foo' (60% confidence)`
const VULTURE_LINE =
	/^(.*?):(\d+): unused (\w[\w ]*?) '([^']+)' \((\d+)% confidence\)\s*$/;

/**
 * Parse vulture's text output into normalized issues. Pure (no spawn/fs) so the
 * parser is unit-testable against captured output. Unrecognized lines (banner,
 * `unreachable code` without a quoted name) are ignored. `root` makes file
 * paths project-relative when possible.
 */
export function parseVultureOutput(
	output: string,
	root: string,
): DeadCodeIssue[] {
	const issues: DeadCodeIssue[] = [];
	for (const raw of output.split(/\r?\n/)) {
		const m = raw.match(VULTURE_LINE);
		if (!m) continue;
		const [, file, line, kind, name, confidence] = m;
		// All map to the "export" bucket (a defined symbol used nowhere); the
		// `kind` preserves function/class/import/etc. for display.
		// vulture ran in `root`, so that is what its relative paths start from.
		const rel = path.relative(root, path.resolve(root, file)) || file;
		issues.push({
			category: "export",
			kind: kind.trim(),
			name,
			file: rel,
			line: Number.parseInt(line, 10),
			confidence: Number.parseInt(confidence, 10),
		});
	}
	return issues;
}

/** A project's own `[tool.vulture]` table, as far as the exclusion merge reads it. */
interface ProjectVultureConfig {
	/** Its `exclude` entries; `null` when the key is there but its value cannot be read. */
	exclude: string[] | null;
}

/** What the availability probe learned about one scanned root. */
interface VultureAtRoot {
	/**
	 * Transient-aware memo (#1467): only a durable "vulture is not installed"
	 * verdict is remembered for the session. A probe that timed out expires and
	 * is re-probed, so one stall cannot disable vulture for the root.
	 */
	latch: ReturnType<typeof createAvailabilityLatch>;
	resolved: { cmd: string; prefix: string[] } | null;
	flight: ReturnType<typeof createSingleFlight<boolean>>;
}

/** Roots remembered at once; an evicted root is probed again. */
const MAX_PROBED_ROOTS = 32;

/**
 * Python dead-code via vulture (https://github.com/jendrikseipp/vulture).
 *
 * vulture finds unused functions, classes, methods, imports, variables and
 * attributes by static analysis of the whole tree. It has no JSON reporter, so
 * we parse its stable one-line-per-finding text output. A clean run exits 0;
 * found dead code exits 3 with findings on stdout. A non-zero exit with
 * parseable output is success, not failure (see runAnalyze for the table).
 */
export class PythonDeadCodeClient implements DeadCodeClient {
	readonly id = "python";
	readonly language = "Python";

	/** Per scanned root (#5410): a project venv answers for its own root only. */
	private readonly roots = new BoundedLruCache<string, VultureAtRoot>(
		MAX_PROBED_ROOTS,
	);
	private inFlight = new Map<string, Promise<DeadCodeResult>>();
	/**
	 * Per project root, the last run that died to a timeout or kill (#4117).
	 * Set where the scan SETTLES, so a scan turn_end abandoned at its budget and
	 * that later timed out still leaves the failure the next turn must see: the
	 * turn's own cache row only exists for a scan that settled inside it, and a
	 * failure never replaces a good baseline row.
	 */
	private readonly hardFailures = new HardFailureStamps();
	private log: (msg: string) => void;

	constructor(verbose = false) {
		this.log = verbose ? createSubsystemLogger("dead-code:python") : () => {};
	}

	recentHardFailure(cwd: string): string | null {
		const root = this.resolveProjectRoot(cwd || process.cwd());
		if (!root) return null;
		return this.hardFailures.recent(path.resolve(root));
	}

	private get minConfidence(): number {
		// `0` is a value (report every finding); a larger value clamps to 100.
		return nonNegativeIntEnv("PI_LENS_VULTURE_MIN_CONFIDENCE", 60, 100);
	}

	detect(cwd: string): boolean {
		return this.resolveProjectRoot(cwd) !== null;
	}

	owns(filePath: string): boolean {
		return hasKindExtension(filePath, "python");
	}

	/**
	 * Nearest dir with a Python project marker, never at/above $HOME and never
	 * escaping a VCS boundary — the `tool:vulture` root rule
	 * (clients/tool-cwd.ts, #6086), so a scan launched from a bare cwd can't
	 * recurse the whole home tree (#250/#296).
	 */
	private resolveProjectRoot(
		startDir: string,
		homeDirOverride?: string,
	): string | null {
		return (
			resolveProjectRoot(startDir, "tool:vulture", {
				fromDir: true,
				...(homeDirOverride !== undefined && { homeDir: homeDirOverride }),
			})?.root ?? null
		);
	}

	private atRoot(root: string): VultureAtRoot {
		const key = normalizeMapKey(root);
		let at = this.roots.get(key);
		if (!at) {
			const latch = createAvailabilityLatch();
			at = {
				latch,
				resolved: null,
				flight: createSingleFlight<boolean>({ releaseAbortedCallers: true }),
			};
			this.roots.set(key, at);
		}
		return at;
	}

	async ensureAvailable(root: string): Promise<boolean> {
		const at = this.atRoot(root);
		const memo = at.latch.read();
		if (memo !== null) return memo;
		return at.flight.run("vulture", () => this.doEnsureAvailable(root, at));
	}

	/**
	 * `<root>/.venv/bin/vulture` (and `venv`/Windows `Scripts` equivalents),
	 * checked by existence only — no spawn. A project's own venv is the vulture
	 * that project's own config and dependency set were written against; the
	 * bare `vulture`/`python -m vulture` PATH probes below only ever see
	 * whatever happens to be active in the CALLING shell, not the project's
	 * (#1731, discipline B — the same venv-first shape sqlfluff's binary
	 * resolution already uses, `runner-helpers.ts` `createVenvFinder`).
	 *
	 * The directory list is the shared `VENV_BIN_DIRS` — this was a third
	 * private spelling of the same four venv directories, with a
	 * `process.platform` branch that meant the ubuntu lane never saw the
	 * `Scripts` half at all (defect shape 30).
	 *
	 * The search is `findLocalBinsAt`: `root` up to the trusted project root,
	 * never past it (#5410 D10), so a package finds its hoisted repo-root venv
	 * and an unrelated sibling's `.venv` stays out (#2544 round 4 F2).
	 * `findLocalBinsAt` returns EVERY match in the nearest directory with one
	 * rather than the first, because
	 * `doEnsureAvailable` probes candidates in order and must keep the
	 * `venv/` fallback when a `.venv/` vulture exists but cannot run.
	 */
	private venvCandidates(
		root: string,
	): Array<{ cmd: string; prefix: string[] }> {
		return findLocalBinsAt(["vulture"], root, {
			windowsExt: ".exe",
			binDirs: VENV_BIN_DIRS,
		}).flatMap((full) =>
			typeof full === "string" ? [{ cmd: full, prefix: [] }] : [],
		);
	}

	private async doEnsureAvailable(
		root: string,
		at: VultureAtRoot,
	): Promise<boolean> {
		// Presence-gated, NOT auto-installed. vulture is a pure-Python package
		// with no standalone binary, so "auto-install" would mean `pip install`
		// into whatever Python environment happens to be active — wrong and
		// intrusive for uv / poetry / conda / pipx users. So we only use vulture
		// when the user already has it, probing the project's own venv first
		// (#1731), then the `vulture` console script and `python -m vulture` on
		// PATH (the script dir is frequently not on PATH even when the package
		// is installed). Mirrors govulncheck's no-install gating.
		const candidates: Array<{ cmd: string; prefix: string[] }> = [
			...this.venvCandidates(root),
			{ cmd: "vulture", prefix: [] },
			{ cmd: "python", prefix: ["-m", "vulture"] },
			{ cmd: "python3", prefix: ["-m", "vulture"] },
		];
		// A timeout on ANY candidate means the machine, not the tool, answered —
		// the run gets a bounded retry instead of a permanent skip (#1467).
		let sawTransient = false;
		let transientCause: ReturnType<typeof classifyProbeFailure>["cause"] =
			"probe-timeout";
		// Accumulated across ALL candidates, because the failure verdicts below
		// are about the whole sweep rather than any one probe. Reporting zero
		// here would erase the evidence that cracked #1467: four 5s probes and
		// a stalled host look identical to an absent tool without these two
		// numbers.
		const sweepStartedAt = Date.now();
		let sweepHostStallMs = 0;
		/** What the last classified candidate returned (#1500 review): this was
		 * computed and thrown away, so every vulture row said "missing" with no
		 * trace of which candidate reported what. */
		let sweepEvidence: ProbeEvidence | undefined;
		for (const c of candidates) {
			const sampler = startHostStallSampler();
			const startedAt = Date.now();
			let probe: Awaited<ReturnType<typeof safeSpawnAsync>>;
			let hostStallMs: number;
			try {
				probe = await probeToolAsync(c.cmd, [...c.prefix, "--version"], {
					timeout: 5000,
				});
			} finally {
				hostStallMs = sampler.stop();
				sweepHostStallMs += hostStallMs;
			}
			if (!probe.error && probe.status === 0) {
				at.resolved = c;
				at.latch.noteAvailable();
				this.log(`vulture found: ${[c.cmd, ...c.prefix].join(" ")}`);
				logAvailabilityDecision({
					tool: "vulture",
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: Date.now() - startedAt,
					latched: true,
					hostStallMs,
					budgetMs: 5000,
					classifiedBy: "probe",
				});
				return true;
			}
			const classified = classifyProbeFailure(probe, {
				hostStallMs,
				command: c.cmd,
			});
			sweepEvidence = classified.evidence;
			if (classified.outcome === "transient") {
				sawTransient = true;
				transientCause = classified.cause;
			}
		}
		if (sawTransient) {
			const retryAfterMs = at.latch.noteUnavailable(
				"transient",
				transientCause,
			);
			this.log("vulture probe timed out; will retry (not treated as missing)");
			logAvailabilityDecision({
				tool: "vulture",
				verdict: "unavailable",
				outcome: "transient",
				cause: transientCause,
				elapsedMs: Date.now() - sweepStartedAt,
				hostStallMs: sweepHostStallMs,
				latched: false,
				retryAfterMs,
				budgetMs: 5000,
				classifiedBy: "probe",
				...(sweepEvidence !== undefined && { evidence: sweepEvidence }),
			});
			return false;
		}
		at.latch.noteUnavailable("missing", "not-found");
		this.log("vulture not installed; skipping (no auto-install)");
		logAvailabilityDecision({
			tool: "vulture",
			verdict: "unavailable",
			outcome: "missing",
			cause: "not-found",
			elapsedMs: Date.now() - sweepStartedAt,
			hostStallMs: sweepHostStallMs,
			latched: true,
			budgetMs: 5000,
			// Every candidate probe was classified, and none was transient (#1500).
			classifiedBy: "probe",
			...(sweepEvidence !== undefined && { evidence: sweepEvidence }),
		});
		return false;
	}

	async analyze(cwd: string): Promise<DeadCodeResult> {
		const root = this.resolveProjectRoot(cwd || process.cwd());
		if (!root) {
			return {
				...emptyResult(this.language),
				success: true,
				summary: "No Python project root found; vulture skipped",
			};
		}
		const available = await unlessReleased(this.ensureAvailable(root));
		if (available === undefined) {
			return {
				...emptyResult(this.language),
				summary: "vulture scan cancelled",
			};
		}
		if (!available) {
			return {
				...emptyResult(this.language),
				success: true,
				summary:
					"vulture not installed; skipped. Install vulture (pip/uv/pipx) to enable Python dead-code detection.",
			};
		}
		const key = path.resolve(root);
		const existing = this.inFlight.get(key);
		if (existing) return existing;
		const promise = this.runAnalyze(key).then((result) => {
			this.hardFailures.settle(key, result);
			return { ...result, scanRoot: key };
		});
		const wrapped = promise.finally(() => {
			// Identity-guarded release (#1968, #1967's pattern): delete only if
			// THIS build is still the registered one. A bare delete-by-key lets
			// a late-settling build A evict a live build B that replaced the
			// entry mid-flight, and the next caller starts a duplicate.
			if (this.inFlight.get(key) === wrapped) this.inFlight.delete(key);
		});
		this.inFlight.set(key, wrapped);
		return wrapped;
	}

	/**
	 * The project's own `[tool.vulture]` table, or `null` when
	 * `<root>/pyproject.toml` carries none. vulture's own config discovery reads
	 * that table, but CLI flags override it -- passing `--min-confidence` or
	 * `--exclude` unconditionally silently overrode a project's own thresholds
	 * and ignore list (#1731, discipline A). The table is read with the shared
	 * TOML table/array readers (`cargo-manifest.ts`) so the one list vulture's
	 * `--exclude` would replace can be merged instead (#4117).
	 */
	private readProjectVultureConfig(root: string): ProjectVultureConfig | null {
		let content: string;
		try {
			content = fs.readFileSync(path.join(root, "pyproject.toml"), "utf-8");
		} catch {
			return null;
		}
		if (!content.includes("[tool.vulture]")) return null;
		const table = extractTomlTableSection(content, "tool.vulture") ?? "";
		const exclude = parseTomlStringArray(table, "exclude");
		const keyed = /^[ \t]*exclude[ \t]*=/m.test(table);
		const emptyList = /^[ \t]*exclude[ \t]*=[ \t]*\[\s*\]/m.test(table);
		// vulture's `--exclude` is a comma list: an entry holding a comma would be
		// split into two patterns and widen the user's exclusion, so such a list
		// is left to vulture's own config reader like an unreadable one.
		const unreadable =
			(keyed && exclude.length === 0 && !emptyList) ||
			exclude.some((entry) => entry.includes(","));
		return { exclude: unreadable ? null : exclude };
	}

	/**
	 * `--exclude` patterns for the linked worktrees under `root` (#4117), and how
	 * many of them could not be spelled. vulture matches each pattern against the
	 * module's RESOLVED path (`Path.resolve()` in `get_modules`), and a pattern
	 * without a glob character is wrapped as `*pattern*`, so a bare name would
	 * also drop `pkg/<name>-utils/`: the pattern is the absolute real path plus
	 * `/*`, with glob characters in the path made literal. A comma cannot be
	 * escaped (the list is comma-split), so that worktree is counted, not passed.
	 */
	private worktreeExcludes(root: string): { patterns: string[] } {
		const nested = listNestedLinkedWorktreeRoots(root);
		const patterns: string[] = [];
		for (const worktree of nested) {
			if (worktree.includes(",")) {
				incrementDegradationCount({
					kind: "scan-worktree-exclusion-skipped",
					subject: "vulture",
					reason: `comma-in-path: ${worktree} not excluded under ${root}`,
				});
				continue;
			}
			patterns.push(`${escapeFnmatchLiteral(worktree)}/*`);
		}
		return { patterns };
	}

	private async runAnalyze(root: string): Promise<DeadCodeResult> {
		// #3600: stamp the read time at the top of the run body, before vulture
		// reads any file a widget row's freshness is judged against.
		const scannedAt = new Date().toISOString();
		const startMs = Date.now();
		const invocation = this.atRoot(root).resolved ?? {
			cmd: "vulture",
			prefix: [],
		};
		// Let the project's own [tool.vulture] config win (#1731, discipline A):
		// vulture discovers it unaided, but these two flags override it when
		// passed, so `--min-confidence` is omitted whenever the project ships that
		// table. `--exclude` REPLACES the table's `exclude`, so under a config it is
		// passed only to leave out linked worktrees (#4117), and then carries the
		// config's own entries too; a list that cannot be read is left alone.
		const config = this.readProjectVultureConfig(root);
		const worktrees = this.worktreeExcludes(root);
		let exclude: string[] | undefined;
		if (config === null) {
			exclude = [
				...getScratchTreeFnmatchPatterns(root, VULTURE_PYTHON_ONLY_DIRS),
				...worktrees.patterns,
			];
		} else if (worktrees.patterns.length > 0) {
			if (config.exclude === null) {
				incrementDegradationCount({
					kind: "scan-worktree-exclusion-skipped",
					subject: "vulture",
					reason: `config-exclude-unreadable: ${worktrees.patterns.length} linked worktree(s) under ${root} not excluded`,
				});
			} else {
				exclude = [...config.exclude, ...worktrees.patterns];
			}
		}
		const excludedWorktrees =
			exclude === undefined ? 0 : worktrees.patterns.length;
		const args = [
			...invocation.prefix,
			".",
			...(config === null ? [`--min-confidence=${this.minConfidence}`] : []),
			...(exclude === undefined ? [] : [`--exclude=${exclude.join(",")}`]),
			`--ignore-decorators=${VULTURE_IGNORE_DECORATORS.join(",")}`,
		];
		const result = await safeSpawnAsync(invocation.cmd, args, {
			timeout: ANALYSIS_TIMEOUT_MS,
			cwd: root,
		});
		const durationMs = Date.now() - startMs;

		// Spawn-level failure (ENOENT, timeout) — not a "found issues" exit.
		if (result.error) {
			this.log(`scan error: ${result.error.message}`);
			return {
				...emptyResult(this.language),
				summary: `Error: ${result.error.message}`,
				durationMs,
			};
		}
		// Verified exit-code table (vulture 2.16, probed live during the #1758
		// review): a clean run exits 0 with empty stdout; dead code found exits
		// 3 with findings on stdout; invalid input or a parse error exits 1
		// with empty stdout and the error on stderr. #1736 sweep: the ORIGINAL
		// guard here required non-empty stderr to call it an error, so a
		// nonzero exit with BOTH empty stdout and empty stderr (a silent crash)
		// still fell through to "No dead code found" -- the same
		// empty-distinguishes-clean-from-errored gap the knip fix closes. A
		// nonzero exit with no findings on stdout is never clean now,
		// regardless of whether stderr said anything.
		const output = result.stdout || "";
		if (!output.trim()) {
			// Python tracebacks end with the exception; keep that line in both reports.
			const stderr = firstOutputLine(
				(result.stderr || "").trim().split("\n").at(-1),
			);
			// Same discriminator every dispatch/runners linter uses
			// (`spawnFailedWithNoOutput`) rather than a parallel hand-rolled
			// check (result.error is already handled above, so this reduces to
			// the `status !== 0` half).
			if (spawnFailedWithNoOutput(result, output)) {
				// #1816: one shared wording, one truncation, signal named.
				const reason = formatToolFailure({
					tool: "vulture",
					status: result.status,
					signal: result.signal,
					stderr,
				});
				this.log(reason);
				incrementDegradationCount({
					kind: "runner-empty-result",
					subject: "vulture",
					reason,
				});
				return {
					...emptyResult(this.language),
					summary: stderr ? `vulture error: ${stderr}` : reason,
					durationMs,
				};
			}
			// vulture's verified exit-code table (above): exit 0 with empty
			// stdout IS the clean-run signal, so this ran over the root
			// (#2154) — unlike knip, whose clean run always prints JSON.
			return {
				...emptyResult(this.language),
				success: true,
				analyzed: true,
				summary: "No dead code found",
				durationMs,
				scannedAt,
				excludedWorktrees,
			};
		}
		return {
			...this.parseOutput(output, root),
			durationMs,
			scannedAt,
			excludedWorktrees,
		};
	}

	private parseOutput(output: string, root: string): DeadCodeResult {
		const unusedExports = parseVultureOutput(output, root);
		const total = unusedExports.length;
		return {
			...emptyResult(this.language),
			success: true,
			// #2154: parsed vulture output for this root.
			analyzed: true,
			unusedExports,
			summary:
				total === 0
					? "No dead code found"
					: `Found ${total} unused Python symbol(s)`,
		};
	}
}

/**
 * The dead-code clients to run at session_start. Each is offered every project;
 * the orchestrator calls detect() to decide which actually apply (polyglot
 * repos may run several). Phase 1: Python only.
 */
export function getDeadCodeClients(verbose = false): DeadCodeClient[] {
	return [new PythonDeadCodeClient(verbose)];
}

/** Total issue count across all buckets — convenience for advisories/telemetry. */
export function deadCodeIssueCount(result: DeadCodeResult): number {
	return (
		result.unusedExports.length +
		result.unusedFiles.length +
		result.unusedDeps.length +
		result.unlistedDeps.length
	);
}

/** Every bucket flattened — delta diffing and diagnostic mapping want one list. */
export function deadCodeIssues(result: DeadCodeResult): DeadCodeIssue[] {
	return [
		...result.unusedExports,
		...result.unusedFiles,
		...result.unusedDeps,
		...result.unlistedDeps,
	];
}

/**
 * Joins finding-identity parts into a stable key for diffing one scan
 * against the previous one. The string-only signature is load-bearing: a
 * line/column number cannot be passed without a compile error. An edit
 * shifts every line below it, and a scan delta is then filtered to exactly
 * the files the edit touched — so a line in the key turns each shifted
 * pre-existing finding into a "newly unused" report under a heading that
 * blames the agent's own edit for orphaning it. Inserting four lines above
 * one real finding produced four false ones (#1477, #1483). Shared by
 * knip's per-turn delta (`turn-end/lanes/knip.ts`) so the rule lives in one place.
 */
export function stableFindingKey(...parts: Array<string | undefined>): string {
	return parts.map((part) => part ?? "").join(":");
}

/** Stable identity for diffing one scan against the previous one. */
export function deadCodeIssueKey(issue: DeadCodeIssue): string {
	return stableFindingKey(issue.category, issue.file, issue.name);
}

/**
 * Format this turn's ATTRIBUTABLE delta — symbols that became unused in files
 * the agent just edited — or "" when there is nothing to report. Mirrors the
 * Knip advisory's contract deliberately: the project-wide list is not injected
 * per turn (hundreds of pre-existing findings would drown the blockers and burn
 * context every turn), it stays available on demand via lens_diagnostics.
 */
/** Issues `formatDeadCodeDelta` names; the turn-end cap hold parks exactly these. */
export const DEAD_CODE_DELTA_MAX_SHOWN = 5;

export function formatDeadCodeDelta(
	issues: DeadCodeIssue[],
	language: string,
	max = DEAD_CODE_DELTA_MAX_SHOWN,
): string {
	if (issues.length === 0) return "";
	let report = `💀 Newly unused ${language} symbols in files you edited — check if callers need updating (dead-code):\n`;
	for (const issue of issues.slice(0, max)) {
		const loc = issue.file
			? `${issue.file}${issue.line ? `:${issue.line}` : ""}`
			: "(unknown)";
		report += `  ${loc} — unused ${issue.kind} ${issue.name}\n`;
	}
	if (issues.length > max) {
		report += `  … and ${issues.length - max} more\n`;
	}
	return report;
}
