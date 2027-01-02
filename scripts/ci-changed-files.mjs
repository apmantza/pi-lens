#!/usr/bin/env node
/**
 * scripts/ci-changed-files.mjs (#3801)
 *
 *   node scripts/ci-changed-files.mjs --event <github event name> \
 *     [--repo <owner/repo> --pr <number>] [--labels <csv>] \
 *     [--before <sha> --after <sha>]
 *
 * The `changes` job of ci.yml, the `scope` job of install-smoke.yml, and the
 * classify step of ci.yml's
 * `install-test` legs. Writes six step outputs:
 *
 *   code=true|false    false ONLY for a pull_request whose every changed path
 *                      is on the strict docs allowlist below. No workflow job
 *                      reads it since heavy-gate was retired (#3801); it still
 *                      feeds the install decision. Every test job, the Windows
 *                      unit leg included, still runs (#4518).
 *   formal=true|false  true when the diff touches the TLA+ models or what runs
 *                      them; `TLA+ models` model-checks only then.
 *   formal_dirs=all|a,b
 *                      the formal/ folders a pull_request moves, for
 *                      check-tla-models.mjs --dirs (#5182). `all` for any
 *                      other event, for any doubt, and for any model trigger
 *                      outside `formal/<folder>/<file>.{tla,cfg,md}`, except
 *                      the cost table, whose changed rows name their folders.
 *   smoke=true|false   true when the diff touches PR_SMOKE_PATHS (RPC, install,
 *                      LSP launch, trust; #4291). install-smoke.yml reads it:
 *                      true runs every pi-load cell on the pull request,
 *                      false keeps the one pnpm-global cell.
 *                      ci.yml ignores it.
 *   hotpath=true|false true when the diff touches HOT_PATH_PATHS (#4363).
 *                      ci.yml reports without timing on a proven cold diff.
 *   install=true|false true when the diff touches INSTALL_PATHS (#5112).
 *                      ci.yml's `Install test (<os>)` legs and install-smoke's
 *                      `smoke` job read it: false makes an Install test leg
 *                      pass in seconds with a stated line (the three required
 *                      contexts keep reporting) and leaves the `smoke` job
 *                      off the pull request. A non-PR event runs both in full.
 *   trust=true|false   true when the diff touches TRUST_BOUNDARY_PATHS, carries
 *                      the `area:security` label (via --labels), or cannot be
 *                      classified (unreadable, empty, API-capped, or a path
 *                      outside the known repo layout; #5855). A docs-only diff
 *                      without `area:security` is false.
 *
 * One exception to "every non-PR event runs everything" (#3878): a `push`
 * given `--before` and `--after` sets `formal` and `hotpath` from the range.
 * Every other output stays true.
 *
 * Direction of every doubt is FULL SUITE (AGENTS.md shape 48): a non-PR event
 * without a range, an unreadable file list,
 * an empty list, a list at GitHub's 3000-file cap, or any path this file does
 * not recognise as docs all give code=true, and the same doubts give
 * smoke=true, hotpath=true, install=true and trust=true. The script exits 0 in
 * each of those cases; only bad arguments exit 2.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";

/** GitHub's `pulls/{n}/files` returns at most this many files. */
export const PR_FILES_API_CAP = 3000;

/**
 * The docs allowlist. `*.md` is ROOT-level only: `.claude/agents/*.md` and
 * `skills/**\/*.md` are agent contracts and shipped skills, i.e. code.
 */
const DOCS_ALLOWLIST = [
	(path) => /^[^/]+\.md$/.test(path),
	(path) => path.startsWith("docs/"),
	(path) => path.startsWith(".changelog/"),
];

/**
 * The paths that decide the deep install smoke (#4291). One list drives the
 * all-cells pi-load matrix of install-smoke.yml, through `smoke` below. An
 * entry is a file or a `dir/**` prefix, nothing else; every entry must also sit
 * verbatim in install-smoke.yml's pull_request `paths:`, or a PR touching only
 * that path never starts the workflow (tests/config/pr-smoke-paths.test.ts
 * pins both).
 */
export const PR_SMOKE_PATHS = [
	// RPC driver and its fake host.
	"scripts/rpc-load-check.mjs",
	"scripts/lib/latency-log-phases.mjs",
	"tests/fixtures/rpc-load-check/**",
	// The standalone pi check and its judge (refs #6475).
	"scripts/standalone-pi-smoke.mjs",
	"scripts/lib/standalone-pi-rows.mjs",
	// Host-crash seams the RPC smoke exists to catch (#4401).
	"scripts/bundle-dist.mjs",
	"clients/project-snapshot.ts",
	"clients/project-snapshot-persist-worker.ts",
	"clients/gzip-stage-write.ts",
	"clients/review-graph/builder.ts",
	"clients/review-graph/persist-worker.ts",
	// Install: manifests, selftest, installer registry, bootstrap.
	"package.json",
	"package-lock.json",
	"scripts/install-selftest.mjs",
	"scripts/download-grammars.js",
	"clients/installer/**",
	"clients/bootstrap.ts",
	// LSP launch, and the handshake harness itself (#4291 asks for it).
	"scripts/smoke-tools.mjs",
	"scripts/lib/git-fixture-env.mjs",
	"scripts/lib/lsp-fixture-session-guard.mjs",
	"scripts/lib/lsp-fixture-workspace.mjs",
	"scripts/lib/safe-rm.mjs",
	"scripts/lib/scratch-dir.mjs",
	"scripts/lib/touch-result.mjs",
	"clients/lsp-lazy.ts",
	// The only `.spawn(` call site and the trust backstop (#4374), and the JVM
	// launch runtime.
	"clients/lsp/client-registry.ts",
	"clients/lsp/jvm-runtime.ts",
	"clients/lsp/launch.ts",
	// #277: the registry, its launch and root resolution, and its definitions.
	"clients/lsp/server.ts",
	"clients/lsp/server-launch.ts",
	"clients/lsp/server-roots.ts",
	"clients/lsp/servers/**",
	"clients/lsp/config.ts",
	"clients/lsp/resolved-config.ts",
	"clients/safe-spawn.ts",
	// Trust.
	"clients/project-trust.ts",
	// #6579: the pi host's path and version rules, and the contract test
	// host-range-smoke runs against the newest pi in range.
	"clients/host-tool-path.ts",
	"clients/host-version.ts",
	"tests/clients/pi-host-contract.test.ts",
	// The workflow itself: its edited lines must run all of the above.
	".github/workflows/install-smoke.yml",
];

/** The test files of the macOS leg's POSIX `ps` proof (ci.yml). */
const MACOS_POSIX_TESTS = [
	"tests/scripts/process-scan.test.ts",
	"tests/clients/instance-reaper-posix-ps.test.ts",
	"tests/clients/process-snapshot-owner-tags.test.ts",
];
/** The test files of the macOS leg's APFS anchors (ci.yml). */
const MACOS_ANCHOR_TESTS = [
	"tests/clients/path-utils.test.ts",
	"tests/clients/diagnostic-dispositions.test.ts",
	"tests/mcp/lsp-host-exit-5699.test.ts",
	"tests/real-harness/lsp-host-exit-5699.test.ts",
	"tests/clients/safe-spawn-group-ledger-5985.test.ts",
	"tests/real-harness/runner-host-exit-5703.test.ts",
];

/**
 * The paths ci.yml times (#4363): what session_start, dispatch
 * and the diagnostics-cache replay read, the sampler and gate script, and the
 * workflow itself. An entry is a file, a `dir/**` prefix, or a file name with
 * `*` standing for any run of characters inside one path segment
 * (`tsconfig*.json`). Pushes and pull requests use this same list.
 *
 * #6413 F2: the same verdict also selects the macOS APFS anchors pair in
 * `Install test`, so the list carries the acquisition-timing owners beside
 * the hot paths: `scripts/lib/process-scan.mjs` is the POSIX `ps` listing
 * seam that session_start reads through `clients/process-snapshot.ts` (its
 * `.d.mts` is its type twin), and `scripts/ci-changed-files.mjs` is the
 * classifier that answers `hotpath` at all — an edit that narrows either
 * must still run the lanes it selects.
 */
export const HOT_PATH_PATHS = [
	// #3801: the leg installs and runs its anchors only for a hot-path diff.
	...MACOS_POSIX_TESTS,
	...MACOS_ANCHOR_TESTS,
	"clients/**",
	"tools/**",
	"rules/**",
	"index.ts",
	"vendor/**",
	"tsconfig*.json",
	"scripts/hot-path-sample.mjs",
	"scripts/check-hot-path-latency.mjs",
	"scripts/lib/latency-stats.mjs",
	"scripts/lib/drive-edit.mjs",
	"scripts/lib/process-scan.mjs",
	"scripts/lib/process-scan.d.mts",
	"scripts/ci-changed-files.mjs",
	".github/workflows/ci.yml",
];

/**
 * What `Install test (<os>)` (ci.yml) and install-smoke's `smoke` job exercise
 * (#5112): the manifests, the lifecycle scripts `npm install` runs (`prepare`,
 * `prepack`/`postpack`) with the build and the helpers they import, the scripts
 * package.json ships, the scripts the job's own steps run against the packed
 * tarball, the installer, and the two workflows that hold the jobs.
 * tests/scripts/ci-changed-files.test.ts derives the expected set from
 * package.json, so a lifecycle helper that falls off this list reds there, with
 * four blind spots: a bare side-effect `import "..."`, `createRequire` or
 * `require`, a `.cjs` lifecycle script, and data read through `fs` or
 * `new URL` (so `scripts/grammars.lock.json` is listed by hand). A new helper
 * reached only that way must be added here and to that test. Same entry
 * grammar as HOT_PATH_PATHS. `bin/**` is the issue's name for the launcher
 * directory; pi-lens ships its `bin` entries from dist/ today, so the entry
 * matches nothing yet.
 */
export const INSTALL_PATHS = [
	"package.json",
	"package-lock.json",
	// pnpm's approved build scripts for a git install (#6189).
	"pnpm-workspace.yaml",
	"bin/**",
	"clients/installer/**",
	"clients/bootstrap.ts",
	// `prepare`: build:dist, grammar download, hooks, lock stamp.
	"tsconfig.build.json",
	"tsconfig.dist.json",
	"scripts/build-dist-tsc.mjs",
	"scripts/bundle-dist.mjs",
	"scripts/dist-entry/**",
	"scripts/lib/exec-isolation.mjs",
	"scripts/lib/process-scan.mjs",
	// Shared bounded-cache implementation compiled into dist by tsconfig.dist.json
	// and imported by the bare-Node PR-body check (#5076).
	"scripts/lib/bounded-cache.mjs",
	// Shared display-path helper compiled into dist by tsconfig.dist.json and
	// imported by clients/path-utils.ts and scripts/pr-worktree.mjs.
	"scripts/lib/display-path.mjs",
	"scripts/download-grammars.js",
	"scripts/grammars.lock.json",
	"scripts/setup-git-hooks.mjs",
	"scripts/stamp-package-lock.mjs",
	// The install log `prepare` and the guard both write (#6210).
	"scripts/lib/install-log.mjs",
	// The always-present second `pi.extensions` entry: it decides what an
	// unbuilt install says, so an edit to it alone must run the cells (#6210).
	"extension-build-guard.mjs",
	// `prepack` / `postpack`.
	"scripts/strip-dev-deps-for-pack.mjs",
	// Shipped in the tarball (package.json `files`) with their imports, and
	// compiled into dist by tsconfig.dist.json.
	"scripts/analyze-pi-lens-logs.mjs",
	"scripts/rpc-load-check.mjs",
	"scripts/lib/is-main-module.mjs",
	"scripts/lib/latency-log-phases.mjs",
	"scripts/lib/scratch-home-env.mjs",
	"scripts/lib/skills-predicate.mjs",
	"scripts/lib/web-tree-sitter-dir.mjs",
	// Run by the job's own steps against the packed tarball.
	"scripts/install-selftest.mjs",
	"scripts/git-install-smoke.mjs",
	"scripts/check-extensions.mjs",
	"scripts/check-prod-install-shape.mjs",
	"scripts/supply-host-provided-deps.mjs",
	"scripts/lib/host-provided-deps.mjs",
	"scripts/assert-evaluated.mjs",
	// The workflows that hold the two jobs, and the strict cells install-smoke
	// and release.yml call (#6193).
	".github/workflows/ci.yml",
	".github/workflows/install-smoke.yml",
	".github/workflows/install-cells.yml",
	// The install matrix and the scripts its cells run (#6481).
	".github/workflows/install-matrix.yml",
	"scripts/install-cell.mjs",
	"scripts/installed-commands.mjs",
	"scripts/install-matrix-cells.mjs",
	"scripts/lib/peak-rss.cjs",
];

/**
 * Paths that run the macOS POSIX process-snapshot proof (#6358 slice 5):
 * every owner of the production macOS query -> spawn/collect -> parse ->
 * teardown path, the usage consumer, and the workflow that runs the proof.
 * `posix=true` makes ci.yml's `Install test (macos-latest)` leg upload one
 * real `ps` output corpus and run the POSIX parser, owner-tag tests and a
 * native probe.
 *
 * Derived from the production call chain the proof exercises:
 *   buildProcessQuery / parseProcessTableWithCompleteness -> process-scan.mjs
 *   queryProcessTable / queryProcessIdentities -> process-snapshot.ts
 *   spawnCollectStdoutResult / unrefChildAndPipes -> child-unref.ts
 *   createBoundedOutputSink (every stdout chunk) -> spawn-output-cap.ts
 *   terminateScannerChild / killPidTree (timeout teardown) -> instance-reaper.ts
 *   realIsPidAlive (teardown liveness verdict) -> pid-liveness.ts
 *   sampleProcesses -> resource-sampler.ts
 *   the proof step itself -> .github/workflows/ci.yml
 * Shared plumbing (degradation ledger, latency log, path/env utils, process
 * singletons, generation guard) is cross-cutting and stays off this list.
 */
export const POSIX_PROCESS_PATHS = [
	...MACOS_POSIX_TESTS,
	"clients/process-snapshot.ts",
	"clients/resource-sampler.ts",
	"clients/child-unref.ts",
	"clients/spawn-output-cap.ts",
	"clients/instance-reaper.ts",
	"clients/pid-liveness.ts",
	"scripts/lib/process-scan.mjs",
	"scripts/lib/process-scan.d.mts",
	// The workflow that runs the proof: its edited lines must run all of the above.
	".github/workflows/ci.yml",
];

/**
 * Paths whose pull request runs ci.yml's `Install test (macos-latest)` leg
 * (#3801): install, process and startup code. A push to `master` runs no macOS
 * leg; the install-smoke nightly runs it. Every other change skips it, which
 * scripts/ci-verdict.mjs reports as not tested.
 */
export const MACOS_PATHS = [
	...INSTALL_PATHS,
	...POSIX_PROCESS_PATHS,
	...MACOS_ANCHOR_TESTS,
	// The classifier: an edit to it must still run what it selects.
	"scripts/ci-changed-files.mjs",
	// Startup.
	"index.ts",
	"clients/runtime-session.ts",
	// Spawning, teardown and path identity, where macOS differs.
	"clients/safe-spawn.ts",
	"clients/spawn-*.ts",
	"clients/process-*.ts",
	"clients/path-utils.ts",
	"clients/diagnostic-dispositions.ts",
	"clients/host-tool-path.ts",
	"clients/lsp/launch.ts",
	"clients/lsp/client.ts",
	// Rename path matching, split out of client.ts (#6758).
	"clients/lsp/capability-detection.ts",
];

/** Label that forces `trust=true` on a PR or its linked issue (#5855). */
export const TRUST_LABEL = "area:security";

/**
 * Trust-boundary paths that trigger the blind adversarial review pass (#5855):
 * project trust and adopted-root admission, process execution chokepoints and
 * installers, path confinement, approval/hook/git guards, secrets handling, and
 * cross-process IPC / non-pi trust adoption. Same entry grammar as
 * PR_SMOKE_PATHS (exact file or `dir/**` prefix).
 */
export const TRUST_BOUNDARY_PATHS = [
	// 1. Project trust & adopted-root admission.
	"clients/project-trust.ts",
	"clients/project-code-admission.ts",
	"clients/session-repository.ts",
	"clients/analysis-root.ts",
	"clients/lsp/config.ts",
	"clients/lsp/client-registry.ts",
	"clients/lsp/launch.ts",
	"clients/lsp/outside-roots.ts",
	"clients/lsp/server.ts",
	"clients/lsp/server-launch.ts",
	"clients/lsp/server-roots.ts",
	"clients/lsp/servers/**",
	// 2. Process execution chokepoint & installer/lookup trust.
	"clients/safe-spawn.ts",
	"clients/tool-probe.ts",
	"clients/mcp/analyze.ts",
	"clients/config-core/process-spec.ts",
	"clients/package-manager.ts",
	"clients/installer/**",
	"clients/command-path.ts",
	// 3. Path confinement helpers.
	"clients/path-utils.ts",
	"clients/ephemeral-root.ts",
	// 4. Approval, hook-bypass & guard-bypass seams.
	"scripts/hooks/guard-bash.mjs",
	"scripts/lib/allow-scripts-policy.mjs",
	"clients/git-guard.ts",
	"clients/config-core/deny.ts",
	// 5. Secrets handling & redaction.
	"clients/redact/**",
	"clients/secret-findings.ts",
	"clients/turn-end/lanes/secrets.ts",
	// 6. Cross-process IPC & non-pi trust adoption.
	"clients/mcp/ipc.ts",
	"mcp/server.ts",
	"mcp/worker.ts",
	"mcp/analyze-cli.ts",
	"mcp/cli.ts",
	// 7. Trust-state readers: files that import clients/project-trust (or the
	// session-repository trust judgment) and branch on it, found by the census
	// in tests/scripts/ci-changed-files.test.ts (#5855 F1). Dropping one of
	// these reads is a trust regression with no change to a file above.
	"index.ts",
	"clients/formatters.ts",
	"clients/govulncheck-client.ts",
	"clients/host-ports.ts",
	"clients/opaque-mutation-scan.ts",
	"clients/out-of-band-changes.ts",
	"clients/pipeline.ts",
	"clients/python-environment.ts",
	"clients/sg-runner.ts",
	"clients/tree-sitter-client.ts",
	"clients/dispatch/runners/helm-render.ts",
	"clients/dispatch/runners/utils/availability-policy.ts",
	"clients/dispatch/runners/utils/candidate-probe.ts",
	"clients/dispatch/runners/utils/runner-helpers.ts",
	"clients/lsp/jvm-runtime.ts",
	"clients/project-diagnostics/fresh-fetch.ts",
	// 8. The classifier itself: a PR that narrows this list or the label arm
	// must trigger the pass that would judge it (#5855 F2).
	"scripts/ci-changed-files.mjs",
	"scripts/ci-changed-files.d.mts",
];

/**
 * Known top-level repo directories. A path whose first segment sits outside
 * this list is unclassified and fails closed to `trust=true` (#5855).
 */
const KNOWN_TOP_LEVEL_DIRS = [
	".changelog",
	".claude",
	".github",
	".husky",
	".vale",
	".vscode",
	"cases",
	"clients",
	"config",
	"docs",
	"formal",
	"mcp",
	"rules",
	"scripts",
	"skills",
	"tests",
	"tools",
	"vendor",
];

const KNOWN_TOP_LEVEL_DIR_SET = new Set(KNOWN_TOP_LEVEL_DIRS);

/** Known root-level files (same entry grammar as HOT_PATH_PATHS). */
const KNOWN_ROOT_FILES = [
	"*.md",
	".all-contributorsrc",
	".coderabbit.yaml",
	".dependency-cruiser.cjs",
	".dependency-cruiser-known-violations.json",
	".gitattributes",
	".gitignore",
	".jscpd.json",
	".markdownlint-cli2.jsonc",
	".oxfmtrc.json",
	".oxlintrc.json",
	".pi-lens.json",
	"sonar-project.properties",
	".vale.ini",
	".yamllint",
	"INLINE-CONTRACT.txt",
	"LICENSE",
	"banner.png",
	"banner.svg",
	"greptile.json",
	"i18n.ts",
	"index.ts",
	"knip.jsonc",
	"llms.txt",
	"package-lock.json",
	"package.json",
	"stryker.config.mjs",
	"taplo.toml",
	"tsconfig*.json",
	"typos.toml",
	"vitest*.ts",
];

/** Paths that run or define the TLA+ models. */
const FORMAL_TRIGGERS = [
	// Two files under formal/ are not models: the PR body check and the seam
	// tests read them, the checker does not (#5182; 5 of the 29 merges in 200
	// that ran the shards changed nothing else).
	(path) =>
		path.startsWith("formal/") &&
		path !== "formal/coverage-map.json" &&
		path !== "formal/switch-pins.json",
	(path) => path === "scripts/check-tla-models.mjs",
	// #4714: the recorded state counts decide the verdict, so a table-only
	// (regeneration) diff runs the model shards too.
	(path) => path === "scripts/tla-model-costs.json",
	(path) => path === ".github/workflows/ci.yml",
	// They pick which models a shard runs (#5182).
	(path) => path === "scripts/ci-changed-files.mjs",
	(path) => path === "scripts/lib/test-shard-assignment.mjs",
];

/** A file inside one model folder; the folder is the first group (#5182). */
const MODEL_FOLDER_FILE =
	/^formal\/([a-z0-9][a-z0-9-]*)\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:tla|cfg|md)$/;

const MODEL_COSTS_PATH = "scripts/tla-model-costs.json";
/** A row key of the cost table; the folder is the first group. */
const COST_ROW =
	/^formal\/([a-z0-9][a-z0-9-]*)\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.cfg$/;
/** The table's per-config maps. Every other key is outside the rows. */
const COST_ROW_MAPS = new Set(["files", "states"]);
/** Names the runs the timings came from; no model is picked by it. */
const COST_PROVENANCE_KEY = "sources";

const isPlainObject = (value) =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The model folders of the cost-table rows that were added, removed or changed
 * between the two sides, or null when anything else differs or either side
 * cannot be read as a table (#5182).
 *
 * @param {{ base: string, head: string } | undefined} tables
 * @returns {string[] | null}
 */
function costRowDirs(tables) {
	let base;
	let head;
	try {
		base = JSON.parse(tables.base);
		head = JSON.parse(tables.head);
	} catch {
		return null;
	}
	if (!isPlainObject(base) || !isPlainObject(head)) return null;
	const dirs = new Set();
	for (const key of new Set([...Object.keys(base), ...Object.keys(head)])) {
		if (key === COST_PROVENANCE_KEY) continue;
		if (!COST_ROW_MAPS.has(key)) {
			if (JSON.stringify(base[key]) !== JSON.stringify(head[key])) return null;
			continue;
		}
		const before = base[key] ?? {};
		const after = head[key] ?? {};
		if (!isPlainObject(before) || !isPlainObject(after)) return null;
		for (const row of new Set([
			...Object.keys(before),
			...Object.keys(after),
		])) {
			if (before[row] === after[row]) continue;
			const folder = COST_ROW.exec(row)?.[1];
			if (folder === undefined) return null;
			dirs.add(folder);
		}
	}
	return [...dirs];
}

/**
 * Both sides of the cost table on a pull_request run, whose checkout is the
 * merge commit: HEAD^1 is the base branch. Throws on any other checkout, since
 * HEAD^1 would then be only the previous commit.
 *
 * @param {(file: string, args: string[], options: { encoding: string; timeout: number; maxBuffer: number }) => string} [exec]
 * @returns {{ base: string, head: string }}
 */
export function gitCostTables(exec = execFileSync) {
	const git = (...args) =>
		exec("git", args, {
			encoding: "utf8",
			timeout: 60_000,
			maxBuffer: 64 * 1024 * 1024,
		});
	git("rev-parse", "--verify", "--quiet", "HEAD^2");
	return {
		base: git("show", `HEAD^1:${MODEL_COSTS_PATH}`),
		head: git("show", `HEAD:${MODEL_COSTS_PATH}`),
	};
}

/**
 * The model folders the triggers in `paths` sit in, comma-joined. Every
 * trigger must be a model folder's own file or the cost table with only rows
 * changed; anything else (the checker, ci.yml, a new file kind) is `all`.
 * A table with no changed row (only `sources`, or formatting) adds no folder:
 * the other triggers decide, and with none the answer is `all`.
 *
 * @param {readonly string[]} paths
 * @param {{ base: string, head: string } | undefined} costTables
 */
function formalDirsOf(paths, costTables) {
	const dirs = new Set();
	for (const path of paths) {
		if (!FORMAL_TRIGGERS.some((matches) => matches(path))) continue;
		if (path === MODEL_COSTS_PATH) {
			const rows = costRowDirs(costTables);
			if (rows === null) return "all";
			for (const row of rows) dirs.add(row);
			continue;
		}
		const folder = MODEL_FOLDER_FILE.exec(path)?.[1];
		if (folder === undefined) return "all";
		dirs.add(folder);
	}
	return dirs.size === 0 ? "all" : [...dirs].sort().join(",");
}

/**
 * A path is docs only if it is on the allowlist and does not walk back out of
 * its prefix (`docs/../clients/x.ts` starts with `docs/` and is code).
 */
function isDocsPath(path) {
	if (path.split("/").includes("..")) return false;
	return DOCS_ALLOWLIST.some((matches) => matches(path));
}

/**
 * A `dir/**` entry matches by prefix, a name with `*` by one path segment
 * (`*` never crosses a `/`), any other entry exactly.
 *
 * @param {string} path
 * @param {readonly string[]} list
 */
function matchesPathList(path, list) {
	if (path.split("/").includes("..")) return false;
	return list.some((entry) => {
		if (entry.endsWith("/**")) return path.startsWith(entry.slice(0, -2));
		if (!entry.includes("*")) return path === entry;
		const pattern = entry
			.split("*")
			.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
			.join("[^/]*");
		return new RegExp(`^${pattern}$`).test(path);
	});
}

/**
 * True only when `path` is a clean repo-relative POSIX path under a known
 * top-level directory or matching a known root-level file. Unrecognized,
 * empty, absolute, backslash-bearing, or dot-segment paths return false so
 * `trust` fails closed (#5855).
 *
 * @param {string} path
 */
function isKnownRepoPath(path) {
	if (typeof path !== "string" || path.length === 0) return false;
	if (path.startsWith("/") || path.includes("\\")) return false;
	const segments = path.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === ".."))
		return false;
	if (segments.length === 1) return matchesPathList(path, KNOWN_ROOT_FILES);
	return KNOWN_TOP_LEVEL_DIR_SET.has(segments[0]);
}

/**
 * @param {string[]} paths every path the diff touches (a rename contributes
 *   both its old and new path)
 * @param {{ labels?: readonly string[] }} [options]
 * @returns {{ code: boolean, formal: boolean, formalDirs: string, smoke: boolean, hotpath: boolean, install: boolean, trust: boolean, macos: boolean, reason: string }}
 */
export function classifyChangedFiles(paths, options = {}) {
	if (!Array.isArray(paths) || paths.length === 0)
		return {
			code: true,
			formal: true,
			formalDirs: "all",
			smoke: true,
			hotpath: true,
			install: true,
			posix: true,
			trust: true,
			macos: true,
			reason: "no changed files listed",
		};
	if (paths.length >= PR_FILES_API_CAP)
		return {
			code: true,
			formal: true,
			formalDirs: "all",
			smoke: true,
			hotpath: true,
			install: true,
			posix: true,
			trust: true,
			macos: true,
			reason: `${paths.length} files reaches the API listing cap`,
		};
	const smoke = paths.some((path) => matchesPathList(path, PR_SMOKE_PATHS));
	const hotpath = paths.some((path) => matchesPathList(path, HOT_PATH_PATHS));
	const install = paths.some((path) => matchesPathList(path, INSTALL_PATHS));
	const posix = paths.some((path) =>
		matchesPathList(path, POSIX_PROCESS_PATHS),
	);
	const macos = paths.some((path) => matchesPathList(path, MACOS_PATHS));
	const labels = Array.isArray(options.labels) ? options.labels : [];
	const hasSecurityLabel = labels.some(
		(label) =>
			typeof label === "string" && label.trim().toLowerCase() === TRUST_LABEL,
	);
	const hasUnclassifiedPath = paths.some((path) => !isKnownRepoPath(path));
	const trust =
		hasSecurityLabel ||
		hasUnclassifiedPath ||
		paths.some((path) => matchesPathList(path, TRUST_BOUNDARY_PATHS));
	const nonDocs = paths.filter((path) => !isDocsPath(path));
	const formal = paths.some((path) =>
		FORMAL_TRIGGERS.some((matches) => matches(path)),
	);
	const formalDirs = formalDirsOf(paths, options.costTables);
	if (nonDocs.length > 0)
		return {
			code: true,
			formal,
			formalDirs,
			smoke,
			hotpath,
			install,
			posix,
			trust,
			macos,
			reason: `code paths in the diff: ${nonDocs.slice(0, 3).join(", ")}${nonDocs.length > 3 ? `, +${nonDocs.length - 3} more` : ""}`,
		};
	return {
		code: false,
		formal,
		formalDirs,
		smoke,
		hotpath,
		install,
		posix,
		trust,
		macos,
		reason: `docs-only diff (${paths.length} files)`,
	};
}

/** @param {string[]} argv */
export function parseArgs(argv) {
	const options = {
		event: null,
		repo: null,
		pr: null,
		labels: [],
		before: null,
		after: null,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index];
		const value = argv[++index];
		if (value === undefined) throw new Error(`${flag} needs a value`);
		if (flag === "--event") options.event = value;
		else if (flag === "--repo") options.repo = value;
		else if (flag === "--pr") options.pr = value;
		else if (flag === "--before") options.before = value;
		else if (flag === "--after") options.after = value;
		else if (flag === "--labels")
			options.labels.push(
				...value
					.split(",")
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0),
			);
		else throw new Error(`unknown argument ${flag}`);
	}
	if (!options.event) throw new Error("--event is required");
	if (options.event === "pull_request") {
		if (!options.repo || !/^[\w.-]+\/[\w.-]+$/.test(options.repo))
			throw new Error("--repo owner/repo is required for a pull_request");
		if (!options.pr || !/^\d+$/.test(options.pr))
			throw new Error("--pr <number> is required for a pull_request");
	}
	return options;
}

/**
 * Every path a `pulls/{n}/files` payload touches. A rename carries its OLD
 * path in `previous_filename`; a code file renamed into docs/ deletes code, so
 * that old path is a changed path too.
 *
 * @param {Array<{ filename: string, previous_filename?: string }>} files
 * @returns {string[]}
 */
export function pathsFromPrFiles(files) {
	const paths = [];
	for (const file of files) {
		paths.push(file.filename);
		if (file.previous_filename) paths.push(file.previous_filename);
	}
	return paths;
}

/**
 * One `pulls/{n}/files` read: `gh api --jq '.[]'` prints one JSON object per
 * line. A malformed line is an unreadable file list, not an empty one, so it
 * throws and `run()` falls back to the full suite (AGENTS.md shape 48). `exec`
 * is injectable so a test can prove the malformed-line direction without a
 * real `gh`.
 *
 * @param {string} repo
 * @param {string} pr
 * @param {(file: string, args: string[], options: { encoding: string; timeout: number; maxBuffer: number }) => string} [exec]
 * @returns {string[]}
 */
export function ghPrFiles(repo, pr, exec = execFileSync) {
	const raw = exec(
		"gh",
		[
			"api",
			"--paginate",
			`repos/${repo}/pulls/${pr}/files?per_page=100`,
			"--jq",
			".[]",
		],
		{ encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
	);
	const files = [];
	for (const line of raw.split("\n")) {
		if (line.trim() === "") continue;
		try {
			files.push(JSON.parse(line));
		} catch (error) {
			// `gh api --jq '.[]'` prints one JSON object per line; malformed
			// output is an unreadable file list, and `run()` falls back to the
			// full suite rather than guessing (AGENTS.md shape 48).
			throw new Error(
				`malformed gh api --jq line (${error instanceof Error ? error.message : String(error)}): ${line.slice(0, 200)}`,
			);
		}
	}
	return pathsFromPrFiles(files);
}

/**
 * Every path a push touches, from `git diff -z`: NUL-separated output keeps a
 * non-ASCII name unquoted, where the newline form prints it as an escaped
 * string no classifier rule matches (#3878). A rename contributes both paths.
 * A ref that is not a full object id throws, so an option-shaped value never
 * reaches git and `run()` falls back to the full suite.
 *
 * @param {string} before
 * @param {string} after
 * @param {(file: string, args: string[], options: { encoding: string; timeout: number; maxBuffer: number }) => string} [exec]
 * @returns {string[]}
 */
export function gitPushFiles(before, after, exec = execFileSync) {
	for (const ref of [before, after])
		if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref ?? ""))
			throw new Error(`not a full commit id: ${String(ref).slice(0, 80)}`);
	const raw = exec(
		"git",
		["diff", "-z", "--no-renames", "--name-only", before, after],
		{ encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
	);
	return raw.split("\0").filter((path) => path !== "");
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, fetchFiles?: (repo: string, pr: string) => string[], fetchPushFiles?: (before: string, after: string) => string[], fetchCostTables?: () => { base: string, head: string }, log?: (line: string) => void }} [io]
 * @returns {number} exit code
 */
export function run(argv, io = {}) {
	const {
		env = process.env,
		fetchFiles = ghPrFiles,
		fetchPushFiles = gitPushFiles,
		fetchCostTables = gitCostTables,
		log = console.log,
	} = io;
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
	let result;
	if (options.event !== "pull_request") {
		result = {
			code: true,
			formal: true,
			formalDirs: "all",
			smoke: true,
			hotpath: true,
			install: true,
			posix: true,
			trust: true,
			macos: true,
			reason: `${options.event} runs the full suite`,
		};
		// An unreadable, empty, or capped range runs both checks.
		if (options.event === "push" && options.before && options.after) {
			try {
				const { formal, hotpath, reason } = classifyChangedFiles(
					fetchPushFiles(options.before, options.after),
				);
				result = {
					...result,
					formal,
					hotpath,
					reason: `push: TLA+ ${formal ? "runs" : "waits for the nightly"} (${reason})`,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				result.reason = `push runs the full suite (push range unreadable: ${message.split("\n")[0]})`;
			}
		}
	} else {
		try {
			const paths = fetchFiles(options.repo, options.pr);
			let costTables;
			if (paths.includes(MODEL_COSTS_PATH)) {
				try {
					costTables = fetchCostTables();
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					log(`changes: cost table unread: ${message.split("\n")[0]}`);
				}
			}
			result = classifyChangedFiles(paths, {
				labels: options.labels,
				costTables,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result = {
				code: true,
				formal: true,
				formalDirs: "all",
				smoke: true,
				hotpath: true,
				install: true,
				posix: true,
				trust: true,
				macos: true,
				reason: `changed files unreadable (${message.split("\n")[0]})`,
			};
		}
	}
	const line = `changes: code=${result.code} formal=${result.formal} smoke=${result.smoke} hotpath=${result.hotpath} install=${result.install} posix=${result.posix} trust=${result.trust} macos=${result.macos} -- ${result.reason}; formal_dirs=${result.formalDirs}`;
	log(line);
	if (env.GITHUB_OUTPUT)
		fs.appendFileSync(
			env.GITHUB_OUTPUT,
			`code=${result.code}\nformal=${result.formal}\nformal_dirs=${result.formalDirs}\nsmoke=${result.smoke}\nhotpath=${result.hotpath}\ninstall=${result.install}\nposix=${result.posix}\ntrust=${result.trust}\nmacos=${result.macos}\n`,
		);
	if (env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
	return 0;
}

if (isMainModule(import.meta.url))
	process.exitCode = run(process.argv.slice(2));
