/**
 * #2691 ratchet (AGENTS.md defect shape 40): a linter/formatter runner that
 * computes `ctx.cwd` for its availability probe and its config-detection
 * helper, then spawns the ACTUAL lint/analysis process without passing that
 * same `cwd`, so the child resolves project config (or, for psscriptanalyzer,
 * a settings file) against the extension host's `process.cwd()` instead of the
 * project being linted — while the runner's own `hasXConfig(ctx.cwd)` gate
 * says the project config was found.
 *
 * #1731 fixed this shape for sqlfluff BY SYMBOL and missed five more instances
 * that a shape-based sweep found while fixing #2691's reported yamllint case:
 * ruff, spellcheck/typos, psscriptanalyzer, oxlint and shellcheck. A
 * symbol-grep for the next tool name will miss the next instance the same way,
 * so this sweeps the SHAPE across every runner at once.
 *
 * ## What this file is, and what it is not
 *
 * The detection itself lives in `tests/support/spawn-cwd-scan.ts` and is
 * specified cell by cell in `tests/support/spawn-cwd-scan.test.ts` — one named
 * fixture per cell of PR #2693's "Detector state space (round 3)" table (call-
 * site kind × where a `cwd` token can sit), plus one per node type the
 * TypeScript grammar lets own a declaration. THIS file is the integration
 * assertion: it runs that scan over the live tree.
 *
 * The split is the round-3 lesson. Rounds 1 and 2 had only the live-tree run,
 * which can assert nothing about the cells today's tree does not occupy — so
 * round 1 shipped a detector that read argument one as the options object
 * (missing one of the six defects its own red block claimed to prove), and
 * round 2 shipped one that read a comment or a string value inside the braces
 * as a passed cwd, and whose wrapper rule never followed `helm-lint.ts`'s
 * `lintChart` or `helm-render.ts`'s `renderAndValidate`. Both went green here
 * the whole time.
 *
 * ## The three rules, in one line each
 *
 * 1. PRESENCE — a site's options literal names `cwd` and the value is usable
 *    (not `undefined`/`null`/`""`/`process.cwd()`).
 * 2. ORIGIN (#2777) — that value traces back to `resolveToolCwd` (or the
 *    `resolveRunnerCwd`/`resolveFormatterCwd` wrappers), imported from the
 *    shared seam rather than named like it.
 * 3. WRAPPERS — a same-file function is a spawn-routing wrapper when a spawn's
 *    `cwd` resolves to one of its OWN parameters, and then its CALLERS are the
 *    sites the first two rules are applied to.
 *
 * All three are answered off the real AST (`@ast-grep/napi`, the same
 * dependency `tests/support/availability-gate.ts` uses), never off text.
 *
 * ## Scope
 *
 * The population is every spawn-bearing `.ts` file under `clients/`, `tools/`,
 * `mcp/` and `index.ts` — not just `clients/dispatch/runners/`. Both rules are
 * enforced over all of it.
 *
 * ## What the scan cannot see, and what closes it here
 *
 * The scan recognises a spawn by the callee's simple name — `safeSpawnAsync(`
 * and `o.safeSpawnAsync(`. Three spellings therefore occupy NO site at all,
 * and because a site that is never counted also never moves the pinned
 * population, none of them would red anything on its own (round-4 R3-F2):
 *
 *   1. an ALIASED import — `import { safeSpawnAsync as spawn } from …`,
 *   2. `safeSpawnAsync.call(...)` / `.apply(...)`,
 *   3. `Reflect.apply(safeSpawnAsync, …)`.
 *
 * All three have zero occurrences today, and the last test in this file
 * ASSERTS that, so the bound is fail-safe rather than merely documented: the
 * first one written reds here, naming the file, instead of quietly becoming
 * an uncounted spawn. (A namespace import is already covered — `calleeName`
 * reads `ns.safeSpawnAsync(...)` through the member expression.)
 *
 * ## Adding a spawn
 *
 * A tool PRESENCE/VERSION probe is not one of these: call `probeToolAsync`
 * (#2894) and it is neither a site nor a row, because that seam owns the
 * no-cwd contract for the whole class. Everything else follows the rule below.
 *
 * A new child spawn that passes a seam-resolved `cwd` costs one number:
 * `EXPECTED_DIRECT_SITES` (or `EXPECTED_WRAPPER_SITES`) moves by one, which is
 * where a reviewer sees the spawn was added. A new child spawn that does NOT
 * — no cwd, or a cwd from somewhere other than the seam — costs a ROW in one
 * of the three tables below, with a reason true of THAT site. Bumping a
 * number is never the way to admit a non-conforming spawn: the audits below
 * key every flagged site by its enclosing symbol, its call text and its cwd
 * expression, so an unadmitted one is reported by name (round-4 v3-F3, where
 * a new cwd-less spawn rode in on a colliding key and only the count moved).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { lineContentHash } from "../../../../clients/read-guard.js";
import {
	holdsAScannableSpawn,
	NODE_SPAWN_NAMES,
	type SpawnCwdSite,
	scanSpawnCwd,
} from "../../../support/spawn-cwd-scan.js";
import {
	assertNonEmptyScan,
	auditRegistry,
	listSourceFiles,
} from "../../../support/sweep-kit.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../..",
);
const SOURCE_ROOTS = [
	path.join(REPO_ROOT, "clients"),
	path.join(REPO_ROOT, "tools"),
	path.join(REPO_ROOT, "mcp"),
	REPO_ROOT,
] as const;
const POPULATION_FILES = [
	...SOURCE_ROOTS.flatMap((root) =>
		root === REPO_ROOT
			? [path.join(REPO_ROOT, "index.ts")]
			: listSourceFiles(root, { skipTests: true }),
	),
].filter((file, index, all) => all.indexOf(file) === index);

/**
 * The exact population, measured 2026-09-10. These are pinned, not floored:
 * round 2 declared an emptiness floor of 25 against 58 live sites, and a floor
 * that loose is one-sided — it catches a sweep that goes dead but not one that
 * quietly stops SEEING sites. Reverting `spawnPs` to positional arguments, or
 * reintroducing round 1's wrapper blindness, each drops three or more sites
 * with every remaining site still conforming, so a floor stays green while the
 * ratchet's reach shrinks (round-2 review F3).
 *
 * They pin REACH, never conformance: see "Adding a spawn" in the header for
 * what a non-conforming new site costs instead.
 *
 * #2894 moved 20 direct sites (136 -> 117) and 3 wrapper sites off this scan
 * by folding every `--version`/presence probe onto `safe-spawn.ts`'s
 * `probeToolAsync`, which is not a spawn NAME the scan recognises, so a file
 * whose only child was a probe leaves the population entirely (76 -> 73 before `tool-probe.ts` itself joins it:
 * `dispatch/dispatcher.ts`, `dispatch/runners/utils/candidate-probe.ts`,
 * `security-scan-client.ts`). That is reach TRADED, not lost: the population
 * filter reads each file's CONTENT, so the moment any of those three writes a
 * `safeSpawnAsync(` again the file re-enters and its site is checked — and the
 * one cwd decision they used to make 23 times over is now made once, inside
 * `probeToolAsync`, where this file admits it by name.
 *
 * #4493: 133 -> 135, the `git rev-parse HEAD` in readGitHead (its fallback
 * when the files git keeps cannot answer) and the `git diff` in
 * listGitHeadDelta (opaque-mutation-scan.ts, already counted).
 */
// #5087: 79 -> 80, clients/metrics/complexity-baseline.ts (two git reads).
// #5410: 80 -> 79, clients/lsp/jvm-runtime.ts stopped spawning `which java`:
// the registry's PATH-only checker probes it.
// #5553: 79 -> 80, clients/staged-delta.ts (the commit gate's git replay).
// #5621: 80 -> 81, clients/dispatch/integration.ts (the `git rev-parse` that
// finds the exclude file for a seed copy).
// #5410 D9: 81 -> 80, clients/dispatch/runners/utils/lazy-installer.ts deleted
// (its lazy-install spawns went with it; one direct site, see 127 -> 126 below).
const EXPECTED_FILES = 80;
// 135 -> 134 (#4532 round 3): `findBinaryOnPath` stopped spawning
// `which`/`where` — the bare-command probe resolved its own binary through the
// path and cwd it was asked to judge, so a project-supplied `which` ran. It is
// an in-process PATH scan now, and 134 was the direct-spawn population it left.
// 133 -> 134 (#4765): `validateOpengrepPack` runs the installed `opengrep`
// `scan --validate --config <candidate>` before the cached registry pack is
// swapped in, through this seam. (#4776 landed first and moved the base to 133.)
// 134 -> 131 (#5247): the four temp-scan spawn sites in `SgRunner`
// (`tempScanDetailedAsync` and the three passes of `tempScanWithFixAsync`) are
// one `spawnResolved`, the seam that takes a `ResolvedSgCommand`.
// 131 -> 129 (#5289): `safeSpawnBatch` and the sync `isCommandAvailable` had no
// caller; each held one direct spawn site, and both are deleted.
// 129 -> 128 (#5345): the unused module-level ast-grep sweep is deleted; its
// `probeAstGrepCommandAsync` direct `safeSpawnAsync` site goes with it.
// 128 -> 130 (#5087): the complexity baseline's `git for-each-ref` and
// `git show` reads of the default branch.
// 130 -> 127 (#5410): `runJavaProbe`, `verifyOrInstallCommand` and
// `resolveCommandArgsWithInstallFallback` each held a private spawn; the
// checker's one probe answers for all three now.
// 127 -> 128 (#5594): `phpstan dump-parameters --json`, the one spawn that reads
// the `excludePaths` phpstan resolved, so the runner can anchor them at the
// project root; its cwd is the runner's `resolveRunnerCwd` binding.
// 128 -> 129 (#5553): the commit gate's git replay (`runGit` in
// clients/staged-delta.ts), admitted by name in ORIGIN_ADMISSION_ROWS.
// 129 -> 130 (#5621): `git rev-parse --git-common-dir` in
// `ensureSeedCopyExcluded` (clients/dispatch/integration.ts), admitted by name
// in ORIGIN_ADMISSION_ROWS; its one caller is a NO_CWD_EXEMPTION_ROWS row.
// 130 -> 129 (#5410 D2): `detectRunner`'s `which pytest` spawn became a PATH
// walk (`findCommandOnPath`), so its NO_CWD_EXEMPTION_ROWS row went with it.
// 129 -> 128 (#5410 S5): the sync `findCommand` in `clients/safe-spawn.ts` had
// no production caller; its `which`/`where` spawn and its row are deleted.
// 128 -> 127 (#5410 F4): oxlint's `vp --version` probe moved onto the shared
// resolver, so its spawn site and its wrapper row go.
// 127 -> 126 (#5410 D9): the lazy installer's direct spawns went with the file.
// #5896: the integration-effect marker query adds one repository read (127 -> 128).
const EXPECTED_DIRECT_SITES = 128;
/**
 * Every same-file spawn-routing wrapper call site the scan discovers. Pinned
 * as a LIST, not a count, because the list is the part round 2 got wrong: it
 * claimed "spawnPs and runIacPass are the two existing local wrappers" while
 * `lintChart`, `renderAndValidate`, `resolveVitePlusCommand` and
 * `resolveBiomeFixKinds` all route a positional cwd into a spawn and had their
 * callers unchecked.
 *
 * `resolveVitePlusCommand` and `resolveBiomeFixKinds` were named in round 2's
 * own header as positional-cwd helpers that must NOT be followed; that
 * justification was wrong on its face — each puts its own `cwd` parameter into
 * a spawn's options literal, which is exactly what makes a wrapper — and both
 * are correctly followed now. The genuine non-wrappers are the probe closures
 * (`makeEslintProbe`, `probeCredo`, `makeClippyProbe`, `resolveCompiler`),
 * whose `cwd` is bound by an ANONYMOUS arrow that `createCwdCachedProbe`
 * invokes per call — no caller in the file supplies it, so there is no caller
 * to check.
 */
const EXPECTED_WRAPPER_SITES = [
	"clients/biome-client.ts:spawnBiomeAsync",
	"clients/dead-code-client.ts:runAnalyze",
	"clients/dependency-checker.ts:runCheckFile",
	"clients/dependency-checker.ts:runMadgeSpawn",
	"clients/dependency-checker.ts:runMadgeSpawn",
	"clients/dependency-checker.ts:runScanProject",
	"clients/dispatch/integration.ts:ensureSeedCopyExcluded",
	"clients/dispatch/runners/biome-check.ts:resolveBiomeFixKinds",
	"clients/dispatch/runners/helm-lint.ts:lintChart",
	"clients/dispatch/runners/helm-render.ts:runIacPass",
	"clients/dispatch/runners/helm-render.ts:renderAndValidate",
	"clients/dispatch/runners/psscriptanalyzer.ts:spawnPs",
	"clients/git-tracked-ignore.ts:fetchUntrackedIgnoredIds",
	"clients/git-tracked-ignore.ts:fetchTrackedFiles",
	"clients/gitleaks-client.ts:runScan",
	"clients/govulncheck-client.ts:runScan",
	"clients/installer/index.ts:runCommand",
	"clients/installer/index.ts:runCommand",
	"clients/installer/index.ts:runCommand",
	"clients/jscpd-client.ts:runScan",
	"clients/knip-client.ts:runAnalyze",
	"clients/lsp/launch.ts:trySpawn",
	"clients/lsp/launch.ts:trySpawn",
	"clients/metrics/complexity-baseline.ts:resolveDefaultBranch",
	"clients/opaque-mutation-scan.ts:readGitHead",
	"clients/opaque-mutation-scan.ts:readGitStatusEntries",
	"clients/opaque-mutation-scan.ts:readGitStatusEntries",
	"clients/opaque-mutation-scan.ts:readGitStatusEntries",
	"clients/opaque-mutation-scan.ts:readGitHead",
	"clients/opaque-mutation-scan.ts:readGitIntegrationMarkers",
	"clients/opaque-mutation-scan.ts:readIndexStageHashes",
	"clients/opaque-mutation-scan.ts:readWorktreeBlobHashes",
	"clients/opengrep-client.ts:runScan",
	"clients/pipeline.ts:tryEslintFix",
	"clients/pipeline.ts:analysePipeline",
	"clients/pipeline.ts:runAutofix",
	"clients/trivy-client.ts:runScan",
] as const;
const EXPECTED_WRAPPERS = [
	...new Set(
		EXPECTED_WRAPPER_SITES.map((site) => site.split(":").slice(0, 2).join(":")),
	),
];

/**
 * ## The three tables, and what each one means
 *
 * A row is `[key, reason]`. The key is what {@link siteKey} derives for that
 * exact call; the reason must be true of THAT site and nothing else. Round 3
 * shipped 127 rows carrying two canned sentences, four of which were false
 * where I read them (`eslint.ts` "derives cwd from its file boundary" — it is
 * a closure parameter; `safe-spawn.ts` the same sentence on the seam's own
 * implementation), which is how a table stops being auditable (v3-F5).
 *
 * - {@link NO_CWD_EXEMPTION_ROWS} — the site passes no cwd, and the child has
 *   no project to resolve anything against: a `--version` probe, a
 *   `which`/`where` lookup, an install into a global tool directory.
 * - {@link ORIGIN_ADMISSION_ROWS} — the site passes a real cwd that the scan
 *   cannot trace to the seam: the wrapper's own parameter (its callers are the
 *   checked sites), a probe closure's parameter, or a directory deliberately
 *   derived from the file or project boundary.
 * - {@link MIGRATION_WORKLIST_ROWS} — the honest reason is "this should move
 *   onto `resolveToolCwd`". Not an exemption: a ratchet. Each row names its
 *   issue, and {@link WORKLIST_CEILING} can only ever be lowered.
 */
const NO_CWD_EXEMPTION_ROWS: ReadonlyArray<readonly [string, string]> = [
	[
		"clients/opaque-mutation-scan.ts#recoverOpaqueChangesViaGit:b6b6df13~b6b6df13",
		"readGitIntegrationMarkers receives the recovery root directly; it queries that checkout's marker paths, not a project tool configuration (#5918)",
	],
	[
		"clients/opaque-mutation-scan.ts#recoverOpaqueChangesViaGit:af630202~af630202",
		"readGitHead reads the recovery root's own HEAD to compare with this call's baseline; it resolves no project configuration (#5896)",
	],
	[
		"clients/child-unref.ts#spawnCollectStdoutResult:499d1fcc",
		"forwards a caller-supplied SpawnOptions object unchanged; its process-snapshot caller supplies no cwd and its argv does not resolve project configuration",
	],
	[
		"clients/lsp/launch.ts#runStderrGuardedProbe:efa508b2",
		"safeSpawn runs a stderr-guarded probe (the Windows registry PATH read) and does not resolve project configuration",
	],
	// #4532 removed `clients/lsp/launch.ts#findBinaryOnPath:90f3c9a8` ("runs a
	// PATH lookup and does not resolve project configuration"): round 2 passed
	// the spawn cwd, and round 3 removed the spawn entirely. The probe is an
	// in-process PATH scan now, so there is no child whose cwd could come from
	// anywhere but itself.
	[
		"clients/pipeline.ts#runPipeline:6e2471d5",
		"runPipeline hands its `ctx`, which carries `cwd`, to analysePipeline, its own body split off by #3506 so the queue hold's `finally` wraps it; the argument is named `ctx`, so the wrapper rule reads it as no cwd. The checked site is analysePipeline's runAutofix call",
	],
	[
		"clients/safe-spawn.ts#killPidTreeSync:7ca6002e",
		"spawnSync targets a process identifier for process-tree cleanup, not project configuration",
	],
	[
		"clients/safe-spawn.ts#ensureUtf8ConsoleCodePageOnce:97609a28",
		"spawnSync runs a Windows console-code-page probe and does not resolve project configuration",
	],
	[
		"clients/safe-spawn.ts#safeSpawn:b6046d06",
		"forwards the caller's SafeSpawnOptions object unchanged before adding safe-spawn defaults; the sole test-runner caller supplies no cwd",
	],
	[
		"clients/metrics/complexity-baseline.ts#readAtDefaultBranch:166fb4b8~7330fe93",
		"resolveDefaultBranch runs `git for-each-ref` with cwd = existingDir(path.dirname(realpathOrResolve(filePath))), the nearest existing directory of the file's own identity, so a file link answers its target's repository (#4966); it reads ref names only and resolves no project configuration from the dispatch cwd (#5087)",
	],
	[
		"clients/opaque-mutation-scan.ts#recoverOpaqueChangesViaGit:ab43863c~ab43863c",
		"readIndexStageHashes runs `git ls-files --stage` with cwd = recoverOpaqueChangesViaGit's own `root`, the worktree whose index holds the conflict-side stages it compares; it reads object ids and resolves no project configuration from the dispatch cwd (#5896)",
	],
	[
		"clients/opaque-mutation-scan.ts#recoverOpaqueChangesViaGit:5a514e27~5a514e27",
		"readWorktreeBlobHashes runs `git hash-object` with cwd = recoverOpaqueChangesViaGit's own `root`, so the object ids use that repository's own hash format; it reads file bytes and resolves no project configuration from the dispatch cwd (#5896)",
	],
	[
		"clients/opaque-mutation-scan.ts#seedGitHeadAt:5ae73b47~5ae73b47",
		"readGitHead runs `git rev-parse --verify HEAD` (only when the HEAD files cannot answer) with cwd = seedGitHeadAt's own `root`, the sibling worktree a bash command named, whose HEAD tool_call records before the command runs; it reads a commit id and resolves no project configuration from the dispatch cwd (#5718)",
	],
	[
		"clients/metrics-history.ts#getCurrentCommit:b46d4221~df24802d",
		"safeSpawn runs Git with cwd = spawnDir, an existence walk from path.resolve(startDir) (startDir = path.dirname(filePath)) up to the first directory that exists, not a walk to the repository root; the site passes that cwd, and hasCwd=false here is resolveLocalInitializer failing closed on the reassigned let; this metrics probe does not resolve project configuration from the dispatch cwd",
	],
	[
		"clients/instance-reaper.ts#killPidTree:18e7d7ac",
		"process-tree cleanup spawn targets a pid and does not resolve project configuration",
	],
	[
		"clients/lsp/client.ts#killProcessTree:5e14087c",
		"LSP process-tree cleanup targets a pid and does not resolve project configuration",
	],
	[
		"clients/dead-code-client.ts#PythonDeadCodeClient.analyze:a1223aae~edc51d69",
		"the analysis root reaches runAnalyze as `key` (path.resolve(root)); the name carries no `cwd`, so the wrapper rule cannot see it — the spawn it reaches passes it as cwd. #2894 left it: `analyze(root)`'s input is already a DIRECTORY, and `resolveToolCwd` takes a FILE and starts from `path.dirname` of it, so handing it a root would walk from that root's PARENT",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.runCheckFile:fbbf6499~dcd12892",
		"forwards runCheckFile's own `projectRoot` parameter into runMadgeSpawn; the parameter name carries no `cwd`, so the wrapper rule reads it as unsupplied. #2894 left the whole file: `checkFile`, `checkFilesBatch` and `scanProject` share ONE `projectRoot` per operation (one madge resolution, one import cache, one published state — the contract on `checkFilesBatch`), `scanProject` has no file at all, and `checkFile` has no production caller — `runtime-turn.ts` calls the batch. Per-file roots there is mechanism, and #2905 tracks it",
	],
	[
		"clients/formatters.ts#which:040c257b",
		"`which`/`where <command>` PATH lookup: the answer is the same from any directory",
	],
	[
		"clients/govulncheck-client.ts#GovulncheckClient.doEnsureAvailable:eff0855a",
		"`go install golang.org/x/vuln/cmd/govulncheck@latest` — installs into the Go tool directory, not into the project",
	],
	[
		"clients/installer/index.ts#verifyToolBinary:96ec5ee1",
		"`<execPath> <verificationArgs>` verification that an installed managed binary runs at all",
	],
	[
		"clients/installer/index.ts#installGitHubTool:13e31114~e4877154",
		"`tar xf <archive> -C <tmpDir>` extraction inside the global pi-lens bin directory (GITHUB_BIN_DIR): the name carries no `cwd`, and the target is not a project",
	],
	[
		"clients/installer/index.ts#installGitHubTool:34276407~e4877154",
		"Windows `Expand-Archive` extraction inside the global pi-lens bin directory",
	],
	[
		"clients/installer/index.ts#installGitHubTool:bd7b7ee6~e4877154",
		"`unzip -q -o <archive> -d <tmpDir>` extraction inside the global pi-lens bin directory",
	],
	[
		"clients/installer/index.ts#installGemTool:94a5faab",
		"`gem install <package> --no-document` into the global gem path",
	],
	[
		"clients/knip-client.ts#KnipClient.analyze:a1223aae~98d0e4c5",
		"the analysis root reaches runAnalyze as `key` (path.resolve(targetDir)); the name carries no `cwd`, so the wrapper rule reads it as unsupplied. Same #2894 verdict as dead-code-client: the input is a directory, and `resolveToolCwd` dirnames its `file` argument",
	],
	[
		"clients/lsp/server.ts#tryGoInstallGopls:a28791c7",
		"`go install golang.org/x/tools/gopls@latest` — installs into the Go tool directory",
	],
	[
		"clients/lsp/server.ts#tryDotnetToolInstall:408e7057",
		"`dotnet tool install --tool-path <pi-lens bin>` — installs into pi-lens's own bin directory",
	],
	[
		"clients/lsp/server.ts#tryDotnetToolInstall:f9b474e8",
		"`dotnet tool update --tool-path <pi-lens bin>` — the update half of the same install",
	],
	[
		"clients/lsp/server.ts#tryGemInstall:b2e61c88",
		"`gem install <gem> --bindir <pi-lens bin>` — installs into pi-lens's own bin directory",
	],
	[
		"clients/mcp/review.ts#analyzeFileFresh:12cbe8fa",
		"forks the review worker with `process.execPath`; the project it must analyse is passed explicitly as the `--cwd=<dir>` argv flag, so the child's own directory is not the channel",
	],
	[
		"clients/dispatch/integration.ts#prepareSeedLaneRun:ce8d9e31~ce8d9e31",
		"#5621: the call to ensureSeedCopyExcluded passes the directory the seed copy is about to be written in (the given file's own directory); the `git rev-parse --git-common-dir` behind it asks which repository holds that directory, the query's subject, and resolves no project configuration",
	],
	[
		"clients/safe-spawn.ts#safeSpawnAsync.killTree:77f62fd4",
		"`taskkill /F /T /PID <pid>` — kills a process tree by pid on Windows; it touches no file",
	],
	[
		"clients/safe-spawn.ts#isCommandAvailableAsync:45a177c3",
		"`which`/`where <command>` PATH lookup (async form)",
	],
	[
		"clients/safe-spawn.ts#findCommandAsync:45a177c3",
		"`which`/`where <command>` PATH lookup that returns the resolved path",
	],
	[
		"clients/sg-runner.ts#SgRunner.probeHomebrew:4df45ecb",
		"`brew --prefix ast-grep` — asks Homebrew where it installed the binary",
	],
	[
		"clients/sg-runner.ts#SgRunner.execRaw:bf0b9885",
		"execRaw is the shared raw ast-grep invocation: the rule comes from the caller's `-p`/`--config` argument and every target is an explicit path in `args`, so nothing is discovered from the child's directory. When the npx fallback won, `...this.sgSpawnOptions` adds the pi-lens-owned neutral cwd (#4193) the scan cannot follow through a class-field spread; without it the spread is empty and the child inherits the host cwd",
	],
	[
		"clients/sg-runner.ts#SgRunner.exec:e37d4c7a",
		"exec is the shared ast-grep invocation (optionally through bash on Windows): same explicit-argument contract as execRaw, and the same conditional pi-lens-owned neutral cwd when the npx fallback won",
	],
	[
		"clients/sg-runner.ts#SgRunner.probeCommand:4b5ea917",
		"the scoped cache-only `npx --package @ast-grep/cli -- ast-grep --version` candidate probe: same pi-lens-owned neutral cwd supplied by `...getIsolatedNpxSpawnOptions()`, which the scan cannot follow through a call spread",
	],
	[
		"clients/sg-runner.ts#SgRunner.spawnResolved:82ea3b08",
		"the one spawn for `ast-grep scan --config <temp rule file> …` (#5247): `--config` and the scan target are absolute arguments the caller built (#4233 V3-HIGH-01), and when the resolved command is the scoped npx fallback `...this.sgSpawnOptions` supplies the pi-lens-owned neutral cwd (#4233 V3-HIGH-02) the scan cannot follow through a class-field spread",
	],
	[
		"clients/tool-probe.ts#probeToolAsync:4fc4430b",
		'THE probe seam (#2894): `probeToolAsync` spawns a tool\'s own presence/version invocation and STRIPS whatever `cwd` reached it, because "does this binary exist, and what does it call itself" has the same answer from every directory. The 23 sites that each decided that for themselves now call it, so this is the one row a reviewer re-reads for the whole class',
	],
	[
		"clients/zizmor-config.ts#deriveGhCliToken:6acc7c4b",
		"`gh auth token` — reads the GitHub CLI's own credential store, which is per-user rather than per-project",
	],
];
const ORIGIN_ADMISSION_ROWS: ReadonlyArray<readonly [string, string]> = [
	[
		"clients/opaque-mutation-scan.ts#readGitIntegrationMarkers:5feab072~edb3d44f",
		"cwd is the recovery root whose private MERGE_HEAD and SQUASH_MSG paths git rev-parse locates; the query reads integration evidence and resolves no tool configuration (#5896)",
	],
	[
		"clients/staged-delta.ts#runGit:67db8378~b01c76f2",
		"#5553: cwd is the directory the agent's own git command runs in (the session cwd after any literal `cd` the planner followed), so the replayed `git commit --dry-run` resolves the repository and the pathspecs exactly as the real command will; a tool-cwd root would change both",
	],
	[
		"clients/dispatch/integration.ts#ensureSeedCopyExcluded:1404b4b3~7e9cb37a",
		"#5621: cwd is ensureSeedCopyExcluded's own `dir` parameter, the directory the seed copy goes in; `git rev-parse --git-common-dir` reports on the repository that holds it, so a marker root would answer about a different repository. Its one caller is the checked site (the no-cwd row for prepareSeedLaneRun)",
	],
	[
		"clients/safe-spawn.ts#safeSpawn:ad6fe3ed~be4673bc",
		"the synchronous safe-spawn path derives its cwd from its own compatibility options, not the dispatch resolveToolCwd seam",
	],
	[
		"clients/lsp/launch.ts#trySpawn:e7bf6cb1~dbf27697",
		"LSP launch helper receives its own cwd parameter from the server launch boundary",
	],
	[
		"clients/lsp/launch.ts#trySpawn:86ab761d~dbf27697",
		"LSP launch helper receives its own cwd parameter from the server launch boundary",
	],
	[
		"clients/lsp/launch.ts#launchLSP:372ff96e~b7f9fcd3",
		"launchLSP forwards its caller-provided cwd through trySpawn",
	],
	[
		"clients/lsp/launch.ts#launchLSP:b49474df~7dbc7b20",
		"launchLSP forwards its caller-provided cwd through trySpawn",
	],
	[
		"clients/biome-client.ts#BiomeClient.spawnBiomeAsync:710974ec~dbf27697",
		"cwd is spawnBiomeAsync's own `cwd` parameter; the checked sites are its two call sites in this file",
	],
	[
		"clients/dead-code-client.ts#PythonDeadCodeClient.runAnalyze:b54a18c7~1167a91f",
		"cwd is runAnalyze's own `root` parameter, the resolved project directory the client was asked to analyse — a directory the caller names, not a file the seam can resolve a root from (#2894)",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.checkFile:1935bb9d~bed57757",
		"passes `projectRoot` = path.resolve(cwd || process.cwd()) from checkFile's own API argument; DependencyChecker is called from the pipeline, not from dispatch",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.runMadgeSpawn:a505f960~218c0256",
		"cwd is runMadgeSpawn's own `projectRoot` parameter — madge resolves tsconfig/webpack config from the project root, not from the edited file",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.checkFilesBatch:6e4567d4~57c925ee",
		"batch path: same `projectRoot` local as checkFile, passed into runMadgeSpawn per entry",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.scanProject:50922783~1c4b5679",
		"whole-project scan: passes the same `projectRoot` local into runScanProject",
	],
	[
		"clients/dependency-checker.ts#DependencyChecker.runScanProject:0fe846f1~218c0256",
		"cwd is runScanProject's own `projectRoot` parameter",
	],
	[
		"clients/dispatch/runners/biome-check.ts#resolveBiomeFixKinds:b80b220b~dbf27697",
		"cwd is resolveBiomeFixKinds' own `cwd` parameter; the checked site is its caller in this file",
	],
	[
		"clients/dispatch/runners/credo.ts#top:5c9246b1~dbf27697",
		"`mix credo --version` inside a createCwdCachedProbe closure: the `cwd` is the closure parameter that shared probe machinery supplies per call, so no call site in this file can be checked",
	],
	[
		"clients/dispatch/runners/cue-vet.ts#run:f61eafcc~3e35e485@1",
		"cwd is `fileDir` = dirname(path.resolve(<resolveRunnerCwd result>, ctx.filePath)) — cue vets the file's own package directory; the scan does not follow a path computation, so the derivation is registered here. #2894 left it: a CUE package IS one directory, and `resolveToolCwd` walks UP to a marker or git root, so it cannot return a plain file directory in any repo (this runner already takes its availability cwd from the seam)",
	],
	[
		"clients/dispatch/runners/cue-vet.ts#run:1803a70e~3e35e485",
		"same `fileDir` derivation, the package-wide `cue vet` pass",
	],
	[
		"clients/dispatch/runners/cue-vet.ts#run:f61eafcc~3e35e485@2",
		"same `fileDir` derivation, the single-file fallback pass",
	],
	[
		"clients/dispatch/runners/eslint.ts#makeEslintProbe:748a199e~dbf27697",
		"`<eslint> --version` inside a createCwdCachedProbe closure: the `cwd` is the closure parameter the probe machinery supplies per call, not a value any caller in this file passes",
	],
	[
		"clients/dispatch/runners/helm-lint.ts#lintChart:dd42fa80~dbf27697",
		"cwd is lintChart's own `cwd` parameter; the checked site is its caller in this file",
	],
	[
		"clients/dispatch/runners/helm-render.ts#runIacPass:b8e36465~dbf27697",
		"cwd is runIacPass's own destructured `cwd` parameter; the checked site is its caller in this file",
	],
	[
		"clients/dispatch/runners/helm-render.ts#renderAndValidate:06daa837~dbf27697",
		"cwd is renderAndValidate's own `cwd` parameter; `helm template` renders into an explicit --output-dir",
	],
	[
		"clients/dispatch/runners/helm-render.ts#renderAndValidate:db985ac0~dbf27697",
		"renderAndValidate forwards its own `cwd` parameter into runIacPass",
	],
	[
		"clients/dispatch/runners/psscriptanalyzer.ts#spawnPs:35a0658a~dbf27697",
		"spawnPs is the file's parameter-routed wrapper: the cwd is its `options.cwd`, and its three call sites are the checked ones",
	],
	[
		"clients/dispatch/runners/rust-clippy.ts#makeClippyProbe:1dfbec79~dbf27697",
		"`cargo clippy --version` inside a createCwdCachedProbe closure: the `cwd` is the closure parameter the probe machinery supplies per call",
	],
	[
		"clients/dispatch/runners/terragrunt.ts#run:d106f5a8~2a7d9054",
		"cwd is `fileDir` = dirname(path.resolve(<resolveRunnerCwd result>, ctx.filePath)): `terragrunt hcl validate` validates the unit directory the file sits in — a directory, not a marker root, so the #2894 fold does not reach it (the runner already resolves its availability cwd through the seam)",
	],
	[
		"clients/dispatch/runners/tflint.ts#run:338013e8~a6e3b67b",
		"cwd is `fileDir` = dirname(path.resolve(<resolveRunnerCwd result>, ctx.filePath)): tflint scans one module directory and its --config is passed absolute — a Terraform module IS a directory, which is why #2894 left it where cue-vet and terragrunt stay",
	],
	[
		"clients/dispatch/runners/utils/runner-helpers.ts#createAvailabilityChecker.isAvailableAsync:1fe0ada7~d99d2124",
		"cwd is `resolvedCwd`, the availability checker's own cwd argument; the checker is the seam every runner probes through",
	],
	[
		"clients/file-utils.ts#detectFileChangedAfterCommand:04d17168~dbf27697",
		"cwd is detectFileChangedAfterCommand's own `cwd` parameter; its callers live in other files, which a per-file scan cannot follow",
	],
	[
		"clients/git-tracked-ignore.ts#fetchUntrackedIgnoredIds:3b26d235~dbf27697",
		"cwd is fetchUntrackedIgnoredIds' own `cwd` parameter; the checked site is collectUntrackedIgnoredIds in this file",
	],
	[
		"clients/git-tracked-ignore.ts#collectUntrackedIgnoredIds:538456dd~538456dd",
		"collectUntrackedIgnoredIds forwards its own `cwd` parameter, the repository root its callers pass — same #2894 verdict as collectTrackedFiles: the cwd is the git query's SUBJECT",
	],
	[
		"clients/git-tracked-ignore.ts#fetchTrackedFiles:5fc25306~dbf27697",
		"cwd is fetchTrackedFiles' own `cwd` parameter; the checked site is collectTrackedFiles in this file",
	],
	[
		"clients/git-tracked-ignore.ts#collectTrackedFiles:0f864633~0f864633",
		"collectTrackedFiles forwards its own `cwd` parameter, the repository root its callers pass — `git ls-files` REPORTS ON that directory rather than resolving config from it, so moving it to a marker root would answer about a different repository (#2894)",
	],
	[
		"clients/gitleaks-client.ts#GitleaksClient.scan:c23b1b18~74b63300",
		"passes `targetDir` = realpathOrResolve(cwd) from the scan API's own argument; the security clients are driven by the MCP surface, not by dispatch",
	],
	[
		"clients/gitleaks-client.ts#GitleaksClient.runScan.spawn:937d6f21~353ea442",
		"cwd is runScan's own `cwd` parameter, captured by the spawn callback it hands the report-scan seam, and the scoped gitleaks config is written against it",
	],
	[
		"clients/govulncheck-client.ts#GovulncheckClient.analyze:c23b1b18~4bd5cc03",
		"passes `targetDir` = path.resolve(cwd) from the analyze API's own argument",
	],
	[
		"clients/govulncheck-client.ts#GovulncheckClient.runScan:aa1bfd70~353ea442",
		"cwd is runScan's own `cwd` parameter; `govulncheck -mode=source ./...` is relative to it by design",
	],
	[
		"clients/installer/index.ts#runCommand:bb1c961f~dbf27697",
		"cwd is runCommand's own `cwd` parameter; its three call sites in this file are the checked ones",
	],
	[
		"clients/package-manager.ts#probeGlobalBinDirs:40511879~eef5e504",
		"`npm config get prefix` / `pnpm bin -g` / `yarn global bin`, global install-location queries, run from HOME under every trust (#4530, #5632): the managers read project configuration and create their bin dir from their cwd, so a project `.npmrc` cannot redirect them and a relative PNPM_HOME cannot write into the repository (the same rule as probeUserBase)",
	],
	[
		"clients/installer/index.ts#probeUserBase:46b6fb79~eef5e504",
		"`python -m site --user-base`, a Python installation query unrelated to any project, runs from HOME on purpose (#4530): `-m` puts the cwd on sys.path, so a session cwd would let a project's own `site.py` answer",
	],
	[
		"clients/installer/index.ts#installArchiveTool:fb1fa312~a938e107",
		"cwd is TOOLS_DIR, the managed-tool install directory this archive is being extracted into",
	],
	[
		"clients/installer/index.ts#installNpmTool.runInstallAttempt:166c7cea~a938e107",
		"cwd is TOOLS_DIR: the npm install runs in the managed-tool directory, never in the user's project",
	],
	[
		"clients/installer/managed-tool-refresh.ts#performNpmRefresh:0b3e9872~abe0cd3c",
		"cwd is `toolsDir`, the managed-tool install directory being refreshed",
	],
	[
		"clients/jscpd-client.ts#JscpdClient.scan:d8e5a0b6~86b35ae4",
		"passes `targetDir` = path.resolve(cwd) from the scan API's own argument",
	],
	[
		"clients/jscpd-client.ts#JscpdClient.runScan.spawn:fb78f8be~dbf27697",
		"cwd is runScan's own `cwd` parameter, captured by the spec's `spawn` callback (#5411 moved the call into it), and `readProjectJscpdConfig(cwd)` decides the flags from the same directory",
	],
	[
		"clients/knip-client.ts#KnipClient.runAnalyze:b959739e~f5c0e305",
		"cwd is `targetDir`, runAnalyze's own project-root parameter; knip resolves its config from there — a whole-project scan with no edited file for the seam to walk up from (#2894)",
	],
	[
		"clients/mcp/review.ts#runRebuild:f93df254~9f5ecf07",
		"cwd is `repoRoot`, the repository the rebuild script belongs to",
	],
	[
		"clients/metrics/complexity-baseline.ts#readFileAtRef:96a14d2d~d9394988",
		"cwd is the nearest existing directory of the file's own identity, and `git show <ref>:./<path>` names the path relative to it, so the blob resolves in the repository that holds the file (#4966); a dispatch tool-cwd would answer for another checkout (#5087). Moved out of readAtDefaultBranch (#5616), which reads the default branch through it",
	],
	[
		"clients/metrics/complexity-baseline.ts#resolveDefaultBranch:e0d96155~dbf27697",
		"cwd is resolveDefaultBranch's own `cwd` parameter, the file's own directory: `git for-each-ref` lists the default branch of the repository that directory is in (#5087)",
	],
	[
		"clients/opaque-mutation-scan.ts#isGitWorktree:7e6a8cd3~edb3d44f",
		"cwd is isGitWorktree's own `root` parameter — `git rev-parse --is-inside-work-tree` asks about exactly that directory, so a seam that moved it to a marker root would answer a different question (#2894)",
	],
	[
		"clients/opaque-mutation-scan.ts#resolveGitToplevel:49511e7e~1167a91f",
		"cwd is resolveGitToplevel's own `root` parameter — `git rev-parse --show-toplevel` asks about exactly that directory; the answer IS the root, so resolving one first would be circular (#2894)",
	],
	[
		"clients/opaque-mutation-scan.ts#listGitHeadDelta:50e01c44~c87eec21",
		"cwd is listGitHeadDelta's own `root` parameter — `git diff --name-only` lists the delta of the checkout that directory is in, relative to its top, so the paths resolve against that checkout's top in the root's own spelling (#4493)",
	],
	[
		"clients/opaque-mutation-scan.ts#readGitHead:bc5a0a36~edb3d44f",
		"cwd is readGitHead's own `root` parameter — `git rev-parse HEAD` names the commit of the worktree at that directory, which is the query's subject (#4493)",
	],
	[
		"clients/opaque-mutation-scan.ts#readIndexStageHashes:cd844e0f~edb3d44f",
		"cwd is readIndexStageHashes's own `root` parameter — `git ls-files --stage` lists the index of the worktree at that directory, which is the query's subject (#5896)",
	],
	[
		"clients/opaque-mutation-scan.ts#readWorktreeBlobHashes:d1731118~edb3d44f",
		"cwd is readWorktreeBlobHashes's own `root` parameter — `git hash-object` hashes the given files in the format of the repository at that directory, which is the query's subject (#5896)",
	],
	[
		"clients/opaque-mutation-scan.ts#readGitStatusEntries:35a903e1~dbf27697",
		"cwd is readGitStatusEntries's own `cwd` option — `git status --porcelain` reports the worktree at that directory, which is the query's subject, not a config-resolution start; its three callers below are the checked sites (#2894, #4612)",
	],
	[
		"clients/opaque-mutation-scan.ts#captureGitDirtyPaths:ec85036b~ec85036b",
		"cwd is captureGitDirtyPaths's own `root` parameter, the opaque prescan root whose pre-command dirty set it records (#4502)",
	],
	[
		"clients/opaque-mutation-scan.ts#readSameHeadDiscards:ec85036b~ec85036b",
		"cwd is readSameHeadDiscards's own `root` parameter, the same prescan root its baseline's dirty set was read in (#4502)",
	],
	[
		"clients/opaque-mutation-scan.ts#recoverOpaqueChangesViaGit:ec85036b~ec85036b",
		"cwd is recoverOpaqueChangesViaGit's own `root` parameter — `git status --porcelain` reports the worktree at that root, which is the query's subject, not a config-resolution start (#2894)",
	],
	[
		"clients/opengrep-client.ts#OpengrepClient.scan:c23b1b18~74b63300",
		"passes the realpath-canonicalized `targetDir` from the scan API's own argument",
	],
	[
		"clients/opengrep-client.ts#OpengrepClient.runScan.spawn:0a57c5d6~353ea442",
		"cwd is runScan's own `cwd` parameter, captured by the spec's `spawn` callback (#5411 moved the call into it), from which OpengrepClient.resolveConfig(cwd) already chose the rule config",
	],
	[
		"clients/installer/managed-tool-refresh.ts#validateOpengrepPack:c4cbdb3a~1f7c40b0",
		"not a project scan: `scan --validate --config <candidate>` only parses a downloaded rule file that lives in the pi-lens cache, so the cwd is that file's own directory (`path.dirname(candidate)`) and no project root exists in the weekly refresh (#4765)",
	],
	[
		"clients/pipeline.ts#tryEslintFix:a8585677~dbf27697",
		"cwd is tryEslintFix's own `cwd` parameter, used for the eslint `--version` probe; the checked site is runAutofix in this file",
	],
	[
		"clients/pipeline.ts#tryRustClippyFix:3944a385~7820af64",
		'cwd is `cargoDir` = findNearestContaining(dirname(realpathOrResolve(filePath)), ["Cargo.toml"]): `cargo clippy --fix` must run at the root of the package the file lives in (#4689 item 6)',
	],
	[
		"clients/pipeline.ts#tryDartFix:d1ac8a0b~84f33121",
		'cwd is `pubspecDir` = findNearestContaining(dirname(realpathOrResolve(filePath)), ["pubspec.yaml"]): `dart fix --apply` must run at the root of the package the file lives in (#4689 item 6)',
	],
	[
		// #5851 r2: the takeover's autofix-loop try/catch reindented the
		// tryEslintFix call site, so the site id moved from f63ee33e. Same site,
		// same reason.
		"clients/pipeline.ts#runAutofix:a0876b51~a0876b51",
		"runAutofix forwards its own `cwd` parameter into tryEslintFix",
	],
	[
		"clients/pipeline.ts#analysePipeline:128f8f18~dbf27697",
		"analysePipeline forwards its language `cwd` into runAutofix and separately passes the authoritative session root for adopted-writer admission (#4309)",
	],
	[
		"clients/safe-spawn.ts#safeSpawnAsync:f7eca8ca~f21f810b",
		"this IS the spawn seam: `spawnCwd` is the cwd its own caller passed in options, so the origin rule applies to the callers, not here",
	],
	[
		"clients/shared-checkout-guard.ts#probeWorkingTreeState:67edebd4~c87eec21",
		"cwd is probeWorkingTreeState's own `root` parameter — `git status` reports the worktree at that root. Not a tool probe in #2894's sense: it asks about a directory, so it cannot use the cwd-less probe seam",
	],
	[
		"clients/trivy-client.ts#TrivyClient.scan:c23b1b18~74b63300",
		"passes `targetDir` = realpathOrResolve(cwd) from the scan API's own argument",
	],
	[
		"clients/trivy-client.ts#TrivyClient.runScan.spawn:89fa15ad~353ea442",
		"cwd is runScan's own `cwd` parameter, the directory `trivy fs` is pointed at",
	],
];
const MIGRATION_WORKLIST_ROWS: ReadonlyArray<readonly [string, string]> = [];
/**
 * The worklist can only shrink. Lower this when a row lands; never raise it —
 * a new non-conforming site belongs in one of the two reasoned tables above,
 * or gets fixed.
 */
const WORKLIST_CEILING = 0;
/** See the comment on the `beforeAll` below for where this number comes from. */
const SCAN_HOOK_TIMEOUT_MS = 30_000;

/**
 * The population predicate lives in `tests/support/spawn-cwd-scan.ts` beside
 * the two name tuples it derives from (one vocabulary, #2927): one of the
 * seam wrappers by name, or a binding of a `NODE_SPAWN_NAMES` name from
 * `child_process` or `node:child_process`. It mirrors the scan's own site
 * rule deliberately — round 4's population filter listed only the five seam
 * names while the scanner also counted child process calls, so a file whose
 * only child spawn was a bare `spawn(` could never move a pin (round-5
 * v4-N3). Unbound spellings (`promisify(exec)`, a re-exported wrapper) stay
 * outside both, tracked by #2888.
 */
const NO_CWD_EXEMPTIONS = Object.fromEntries(NO_CWD_EXEMPTION_ROWS);
const ORIGIN_ADMISSIONS = Object.fromEntries([
	...ORIGIN_ADMISSION_ROWS,
	...MIGRATION_WORKLIST_ROWS,
]);

/**
 * The identity of one flagged call site, immune to line churn and sensitive to
 * everything a reviewer would want re-examined:
 *
 *   `<file>#<enclosing symbols>:<hash of the call text>~<hash of the cwd expression>`
 *
 * - the SYMBOL comes from the AST (`SgRunner.probeVersion`), not from
 *   `findEnclosingSymbol`'s column-zero text match, which resolved every
 *   method of a class to the class name and let three `sg-runner.ts` spawns
 *   share one key (v3-F3);
 * - the CALL hash covers callee, argv and options, so two spawns in one method
 *   differ by what they run;
 * - the CWD hash covers the `cwd` property and the declaration of every local
 *   its value hops through, so editing `cwd: fileDir` to `cwd: ctx.cwd`
 *   retires the admission instead of inheriting it (v3-F2: the old key hashed
 *   the `safeSpawnAsync(` line, which no cwd edit touches);
 * - `@n` disambiguates the last case the content cannot: two byte-identical
 *   calls in one function (`cue-vet.ts` runs the same single-file `cue vet`
 *   twice). Adding a third one renumbers the rest, which is the right
 *   direction — each admission is re-read.
 *
 * `auditRegistry`'s `requireUniqueFlagged` (on by default) is the backstop: if
 * this ever hands two live sites one key, the sweep says so instead of letting
 * one row excuse both.
 */
function siteKeys(
	source: string,
	sites: readonly SpawnCwdSite[],
): Map<SpawnCwdSite, string> {
	const lines = source.split("\n");
	const textOf = (numbers: readonly number[]): string =>
		numbers.map((line) => lines[line - 1] ?? "").join("");
	const baseOf = (site: SpawnCwdSite): string =>
		`${site.file}#${site.symbol ?? "top"}:${lineContentHash(textOf(site.callLines))}` +
		(site.cwdLines.length > 0
			? `~${lineContentHash(textOf(site.cwdLines))}`
			: "");
	const totals = new Map<string, number>();
	for (const site of sites) {
		totals.set(baseOf(site), (totals.get(baseOf(site)) ?? 0) + 1);
	}
	const seen = new Map<string, number>();
	const keys = new Map<SpawnCwdSite, string>();
	for (const site of sites) {
		const base = baseOf(site);
		const ordinal = (seen.get(base) ?? 0) + 1;
		seen.set(base, ordinal);
		keys.set(site, (totals.get(base) ?? 0) > 1 ? `${base}@${ordinal}` : base);
	}
	return keys;
}

describe("dispatch runner spawns pass ctx.cwd (#2691 ratchet)", () => {
	// A file is in the population when it can hold a site the scan recognises:
	// one of the seam wrappers by name, or a named `spawn`/`execFile` import
	// from `child_process` or `node:child_process`
	// import (round-5 v4-N3 — the two lists used to disagree, so a file whose
	// only child spawn was a bare `spawn(` could never move a pin).
	const files = POPULATION_FILES.filter((file) =>
		holdsAScannableSpawn(fs.readFileSync(file, "utf8")),
	);
	const sites: SpawnCwdSite[] = [];
	const keyBySite = new Map<SpawnCwdSite, string>();

	// A local measurement on 2026-09-10 records 3.808 s idle and 3.932 s under
	// `--maxWorkers=1` beside `tests/config`, over the 81-file population.
	// CI observed ~7 s for this file,
	// so 30 s gives roughly 4x margin against the file wall and remains the
	// ceiling this repo treats as a hook budget — an
	// explicit admission for THIS hook, not a project-wide bump, and not a move
	// into `grammar-heavy` (that lane bounds concurrent tree-sitter WASM
	// compiles; this scan compiles none).
	beforeAll(async () => {
		for (const file of files) {
			const relFile = path.relative(REPO_ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			const scan = await scanSpawnCwd(relFile, source);
			for (const [site, key] of siteKeys(source, scan.sites)) {
				keyBySite.set(site, key);
			}
			sites.push(...scan.sites);
		}
	}, SCAN_HOOK_TIMEOUT_MS);

	const keyOf = (site: SpawnCwdSite): string => {
		const key = keyBySite.get(site);
		if (!key) throw new Error(`no key for ${site.file}:${site.line}`);
		return key;
	};
	const flag = (site: SpawnCwdSite): { key: string; detail: string } => ({
		key: keyOf(site),
		detail: `${site.file}:${site.line} (${site.callee})`,
	});

	it("scans the whole runner directory and finds the pinned population", () => {
		// The emptiness guard first (defect shape 10, #1718): a sweep that
		// matched nothing must fail, not read as clean.
		assertNonEmptyScan(
			"runner-spawn-cwd-sweep: spawn-bearing source files scanned",
			files.length,
		);
		assertNonEmptyScan(
			"runner-spawn-cwd-sweep: spawn and wrapper call sites found",
			sites.length,
		);
		expect(files.length, "spawn population files").toBe(EXPECTED_FILES);
		expect(sites.filter((site) => site.kind === "direct")).toHaveLength(
			EXPECTED_DIRECT_SITES,
		);
	});

	it("the population rule admits exactly what the scan can see", () => {
		// The population predicate must admit every child-process binding spelling
		// the AST scanner can resolve, or its reach pins cannot move with the code.
		const childProcess = JSON.stringify("node:child_process");
		expect(
			holdsAScannableSpawn('const r = await safeSpawnAsync("t", [], {});'),
			"a seam wrapper by name",
		).toBe(true);
		expect(
			holdsAScannableSpawn('import { spawn } from "child_process";'),
			"an unaliased child_process import",
		).toBe(true);
		expect(
			holdsAScannableSpawn('import cp, { spawn } from "node:child_process";'),
			"a default plus named child_process import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import { spawn } from "node:child_process";\nspawn("t", []);',
			),
			"an unaliased node:child_process import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import { type ChildProcess, execFile } from "node:child_process";',
			),
			"an unaliased import beside a type import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import { execFile, spawn as nodeSpawn } from "node:child_process";',
			),
			"an unaliased import before an aliased import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import { spawn as nodeSpawn } from "node:child_process";\nnodeSpawn("t", []);',
			),
			"an aliased named import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import * as cp from "node:child_process";\ncp.spawn("t", []);',
			),
			"a namespace import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'import cp from "node:child_process";\ncp.spawn("t", []);',
			),
			"a default import",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				'const { spawn } = await import("node:child_process");\nspawn("t", []);',
			),
			"a dynamic destructure",
		).toBe(true);
		expect(
			holdsAScannableSpawn(
				`const cp = require(${childProcess});\ncp.spawn("t", []);`,
			),
			"a require namespace",
		).toBe(true);
		expect(
			holdsAScannableSpawn("await server.spawn(root, { allowInstall });"),
			"a method named spawn on some object",
		).toBe(false);
		for (const name of NODE_SPAWN_NAMES) {
			expect(
				holdsAScannableSpawn(
					`import { ${name} } from "node:child_process";\n${name}("tool");`,
				),
				`scanner name ${name} is admitted by the population`,
			).toBe(true);
		}
		expect(
			holdsAScannableSpawn(
				'import { execFileAsync } from "node:child_process";\nexecFileAsync("tool");',
			),
			"an unrecognised child_process spelling remains outside the population",
		).toBe(false);
	});

	it("finds at least one spawn seam in every population file", () => {
		const seen = new Set(sites.map((site) => site.file));
		expect(
			files
				.map((file) => path.relative(REPO_ROOT, file))
				.filter((file) => !seen.has(file)),
		).toEqual([]);
	});

	it("discovers exactly the known spawn-routing wrappers", () => {
		const discovered = sites
			.filter((site) => site.kind === "wrapper")
			.map((site) => `${site.file}:${site.callee}`);
		expect(discovered).toEqual(EXPECTED_WRAPPER_SITES);
		expect([...new Set(discovered)]).toEqual(EXPECTED_WRAPPERS);
	});

	it("every non-exempt spawn's options object names a usable cwd", () => {
		const audit = auditRegistry({
			sweepName: "runner-spawn-cwd-sweep (presence)",
			flagged: sites.filter((site) => !site.hasCwd).map(flag),
			registered: [],
			exemptions: NO_CWD_EXEMPTIONS,
			// A tree where every spawn conforms must read as clean, not as a dead
			// sweep: the reach pins above are what catch a scan that stopped
			// seeing sites, and they do it without inverting.
			minFlagged: 0,
			remediation:
				"Pass the resolver result — directly, through a local, or through an " +
				"object spread. Admit a genuine non-project child only by adding a row " +
				"to NO_CWD_EXEMPTION_ROWS whose reason is true of THAT site.",
		});
		expect(audit.problems.join("\n\n"), "presence rule").toBe("");
	});

	it("every dispatch cwd binding comes from the shared tool-cwd seam (#2777)", () => {
		const audit = auditRegistry({
			sweepName: "runner-spawn-cwd-sweep (origin)",
			flagged: sites
				.filter((site) => site.hasCwd && !site.resolvedFromToolCwd)
				.map(flag),
			registered: [],
			exemptions: ORIGIN_ADMISSIONS,
			// A tree where every spawn conforms must read as clean, not as a dead
			// sweep: the reach pins above are what catch a scan that stopped
			// seeing sites, and they do it without inverting.
			minFlagged: 0,
			remediation:
				"Resolve the cwd through resolveToolCwd/resolveRunnerCwd/" +
				"resolveFormatterCwd imported from the shared seam, or add a row to " +
				"ORIGIN_ADMISSION_ROWS (a deliberate derivation) or " +
				"MIGRATION_WORKLIST_ROWS (a site that should move onto the seam) " +
				"whose reason is true of THAT site.",
		});
		expect(audit.problems.join("\n\n"), "origin rule").toBe("");
	});

	it("the migration worklist only shrinks, and every row names its issue", () => {
		// A worklist row is an admission with an expiry, so it must stay
		// countable and traceable. Liveness is already enforced: a row whose
		// site conforms (or disappears) shows up as a stale exemption in the
		// origin audit above.
		expect(
			MIGRATION_WORKLIST_ROWS.length,
			"the worklist grew; a new non-conforming site belongs in a reasoned " +
				"table or gets fixed",
		).toBeLessThanOrEqual(WORKLIST_CEILING);
		// The row's OWN retiring issue, at the front — not any issue the sentence
		// happens to mention. Round 4 accepted `/#\d+/` anywhere, so a row could
		// pass on an unrelated reference (round-5 v4-N2).
		expect(
			MIGRATION_WORKLIST_ROWS.filter(
				([, reason]) => !/^#\d+: /.test(reason),
			).map(([key]) => key),
			"a worklist row must OPEN with the issue that retires it (`#1234: …`)",
		).toEqual([]);
	});

	it("no runner reaches safeSpawn* under an alias or through call/apply", () => {
		// R3-F2. These spellings are not sites, so they cannot move the pinned
		// population and nothing else in this file would notice them. Zero
		// occupancy today; asserted so it stays that way.
		const patterns: ReadonlyArray<{ what: string; re: RegExp }> = [
			{
				what: "aliased import (`safeSpawnAsync as x`)",
				re: /\bsafeSpawn(?:Async|Sync)\s+as\s+\w+/,
			},
			{
				what: "indirect call (`safeSpawnAsync.call/.apply`)",
				re: /\bsafeSpawn(?:Async|Sync)\s*\.\s*(?:call|apply|bind)\b/,
			},
			{
				what: "Reflect.apply(safeSpawnAsync, …)",
				re: /\bReflect\s*\.\s*apply\s*\(\s*safeSpawn(?:Async|Sync)\b/,
			},
		];
		const offenders: string[] = [];
		for (const file of files) {
			const source = fs.readFileSync(file, "utf8");
			for (const { what, re } of patterns) {
				if (re.test(source)) {
					offenders.push(`  ${path.relative(REPO_ROOT, file)}: ${what}`);
				}
			}
		}
		expect(
			offenders,
			"a spawn reached this way is invisible to the scan -- it is not a " +
				"call site, so it cannot move the pinned population either, and " +
				"#2691's shape would ride in uncounted. Call safeSpawnAsync / " +
				"safeSpawnSync by name:\n" +
				offenders.join("\n"),
		).toEqual([]);
	});
});
