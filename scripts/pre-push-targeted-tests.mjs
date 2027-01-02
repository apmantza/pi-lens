#!/usr/bin/env node
// scripts/pre-push-targeted-tests.mjs (#1804)
//
// Runs a targeted vitest selection before a push: a build, then the test
// files that plausibly cover the changed .ts files. Never the full suite —
// the suite is machine-wide-locked (#1101) and CI is authoritative.
//
// Selection is two passes over `tests/**/*.test.ts`, per changed file:
//   1. Path mirror: a changed `clients/foo/bar.ts` selects
//      `tests/clients/foo/bar.test.ts` if it exists — an exact mirrored
//      path, not a basename-only guess.
//   2. Import resolution: every test file's own relative import specifiers
//      are resolved to absolute, extension-stripped paths (exactly the way
//      Node/vitest would resolve them) and compared against the changed
//      file's own absolute, extension-stripped path. This is what catches
//      shared-seam siblings the path mirror misses (tests/index-*-wiring
//      test files import shared modules by name, not by mirrored path; see
//      AGENTS.md's "sibling test files encode the same behavior" note) —
//      WITHOUT the false-positive blow-up a substring/basename match causes
//      (multiple `index.ts` files across the tree all share one basename;
//      a prior basename-suffix version of this script selected 282 test
//      files for a 43-file commit, ~10 minutes, because of exactly that).
// A changed test file is always included directly, and so is the mirrored test
// of each changed source file: both survive the cap below and never count
// against it (#4489).
//
// `--include-worktree` (#4047) also counts the working tree against HEAD
// (uncommitted tracked edits plus untracked files) as changed: the pre-handback
// gate `npm run lane:check` needs it, since a lane without Git authority leaves
// its whole change uncommitted.
//
// A third pass adds history (#3215 lane 3, scripts/lib/test-history-selection.mjs):
// the tests that failed on past heads which touched the changed files'
// directories, from the nightly `data/test-history` summary. It only adds, is
// bounded by its own cap, survives the cap below, and says when the history is
// stale or unavailable and the selection is import-only.
//
// Import matches are capped at MAX_SELECTED_TESTS: past that, "targeted" has
// stopped meaning anything cheaper than the full suite, so only the best
// MAX_SELECTED_TESTS import matches stay, ranked by how specific the changed
// file they import is: a test that imports a changed file few tests import
// outranks one that imports a hub (fewest importers first), ties broken by
// path. A test importing several changed files ranks by the most specific of
// them. The change's own tests, the armed governance registries and the history
// picks stay on top of the cap (the own tests grow only with the diff), and the hook says
// when it capped — the "never the full suite" claim holds by construction, not
// by hoping the heuristic stays narrow (#4489; before it, a capped selection
// kept the registries alone and dropped the change's own tests).
//
// A follow-up push diffs `<remote tip>..<sha>` instead of the whole branch
// when the remote tip already passed here (#5182, `resolveFollowUpRanges`).
//
// If nothing matches (docs-only / non-.ts changes, or a changed file with no
// covering test), this builds only and skips the test run — never silently
// skips the build too.
import { execFileSync, spawn } from "node:child_process";
import {
	claimScratchDir,
	ownerAlive,
	SCRATCH_OWNER_FILE,
} from "./lib/scratch-dir.mjs";
import { nestedDestinationError } from "./lib/pr-worktree.mjs";
import { windowsExe } from "./lib/process-scan.mjs";
import {
	appendFileSync,
	lstatSync,
	existsSync,
	mkdirSync,
	rmSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseVitestSummary } from "./lib/vitest-summary.mjs";
import { getLockPath, getSlotPath } from "./lib/suite-lock.mjs";
import { loadHistorySelection } from "./lib/test-history-selection.mjs";
import { isEntryPoint, quoteForWindowsCmd } from "./with-test-lock.mjs";

export const MAX_SELECTED_TESTS = 25;
// A change to any code file, or to what knip reads, can strand an export
// (`npm run knip`, 3.8 s on 2026-12-30; #6736 reached CI with one).
const KNIP_INPUT = /(?:\.[cm]?[jt]s|^package\.json|^knip\.jsonc)$/;
// The only scripts/ import of dist/ used by governance currently resolves to
// this bundled client module (clean-signal and idle-eviction probe).
export const DIST_IMPORTS = [
	{
		source: "clients/lsp/server-traits.ts",
		output: "dist/clients/lsp/server-traits.js",
	},
];

/** Return bundled files that are missing or older than their source. */
export function findStaleDistFiles(root) {
	return DIST_IMPORTS.flatMap(({ source, output }) => {
		const sourcePath = path.join(root, source);
		const outputPath = path.join(root, output);
		// Minimal selector fixtures do not carry this production source.
		if (!existsSync(sourcePath)) return [];
		if (!existsSync(outputPath)) return [{ source, output, reason: "missing" }];
		try {
			return statSync(sourcePath).mtimeMs > statSync(outputPath).mtimeMs
				? [{ source, output, reason: "stale" }]
				: [];
		} catch {
			return [{ source, output, reason: "unreadable" }];
		}
	});
}
const PREPUSH_RECORD_DIR = "pi-lens-prepush";
const PREPUSH_RECORD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
let recordWriteWarningEmitted = false;

// Pre-push budget: 120s. Measured on the built tree on 2026-09-25, the ten
// registry suites took 32.68s (vi-domock-undo, added after, runs in ~3.5s), so
// a production-file push stays a bounded local convenience; CI is still
// authoritative. With the flake-shape ratchet, all twelve registry suites ran
// in 64.91s through this hook on 2026-09-26 (#3492's range, capped selection).
// After #3472 widened the census, all 24 registry suites across both lists ran
// in 23.65s as one `vitest run` at 6 workers (2026-10-03).
// #4557's master merge, replayed after #4724: 11 changed files, 68 test files,
// 54s end to end with build and self-scan (497s and 366 files before).
// Suites over the budget on their own, or together in a serialized lane, move
// to CI_ONLY_PRE_PUSH_TESTS below.

// Suites measured to exceed the documented pre-push budget on their own, or
// armed together in a `maxWorkers: 1` lane whose phase does (#4724), so they
// are excluded from the local pre-push selection and run in CI instead
// (#3426 H3432-1). Never a blanket skip: each entry carries a reason and a CI
// row (the gating Unit tests shards: every entry is in the default vitest
// collection, #3215), and `--include-ci-only` admits them in a local run. The
// governance suite pins this table, the exclusion, and the CI row.
const REAL_HARNESS_CI_ONLY =
	"real pi sessions in the real-harness lane (its own phase), and any tests/ change arms all 14 registered suites: 134 s of CI time together (the 14 rows of scripts/test-shard-weights.json), and 117 s locally with the route matrix on 2026-10-21, the whole 120s pre-push budget (#4724). Runs in the gating Unit tests job (the default vitest collection; the advisory CI job that also admitted it via --include-ci-only was removed in #3215) and, with --include-ci-only, in a local run.";
const ROUTE_MATRIX_COLUMNS_CI_ONLY =
	"real LSP handshakes in the lsp-spawn-heavy lane (its own phase): the split columns of the diagnostics route matrix, split out of tests/tools/diagnostics-route-switch-matrix.test.ts (#3801), 20 to 29 s each locally on 2026-10-31, and any production change arms them through their imports. Runs in the gating Unit tests job (the default vitest collection) and, with --include-ci-only, in a local run.";
export const CI_ONLY_PRE_PUSH_TESTS = {
	"tests/scripts/guard-bash-hook.test.ts":
		"spawns ~1,270 real hook child processes: the transcript corpus alone measured 169s and the file measured 211s end to end, over the 120s pre-push budget. Runs in the gating Unit tests job (the default vitest collection; the advisory CI job that also admitted it via --include-ci-only was removed in #3215) and, with --include-ci-only, in a local run.",
	"tests/tools/diagnostics-route-switch-matrix.test.ts":
		"real LSP handshakes in the lsp-spawn-heavy lane (its own phase), and any production change arms it: 12.4 s of CI time (scripts/test-shard-weights.json) and 50 s locally alone on 2026-10-21 (#4724). Runs in the gating Unit tests job (the default vitest collection; the advisory CI job that also admitted it via --include-ci-only was removed in #3215) and, with --include-ci-only, in a local run.",
	"tests/tools/diagnostics-route-switch-matrix-cols-1.test.ts":
		ROUTE_MATRIX_COLUMNS_CI_ONLY,
	"tests/tools/diagnostics-route-switch-matrix-cols-2.test.ts":
		ROUTE_MATRIX_COLUMNS_CI_ONLY,
	"tests/tools/diagnostics-route-switch-matrix-cols-3.test.ts":
		ROUTE_MATRIX_COLUMNS_CI_ONLY,
	"tests/tools/diagnostics-route-switch-matrix-cols-4.test.ts":
		ROUTE_MATRIX_COLUMNS_CI_ONLY,
	"tests/tools/diagnostics-route-switch-matrix-cols-5.test.ts":
		ROUTE_MATRIX_COLUMNS_CI_ONLY,
	"tests/real-harness/bridge-reload-ts.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/bridge-reload.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/child-exit.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/clean-verdict.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/codemode-data.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/unchecked-report.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/bus-listener-6884.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/diagnostic-provenance.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/lifecycle.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/lsp-host-exit-5699.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/negative.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/npm-commands-6480.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/npm-layout-6473.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/one-core-6905.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/provider-compatibility.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/read-guard-moves.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/runner-host-exit-5703.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/scenario-1.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/scenario-2.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/scenario-3.test.ts": REAL_HARNESS_CI_ONLY,
	"tests/real-harness/startup-idle-manager-probes-6358.test.ts":
		"holds real pi children idle for 11.5 s each in the real-harness lane (its own phase), and a change to a module it imports, such as clients/bash-file-access.ts, arms it: about 12 s of CI time on 2026-12-28 (the 64.4 s row in scripts/test-shard-weights.json predates 83da65bd3). Runs in the gating Unit tests job (the default vitest collection) and, with --include-ci-only, in a local run.",
	"tests/real-harness/tools-enabled.test.ts": REAL_HARNESS_CI_ONLY,
};

// Tree scanners do not import the changed module, so path mirroring and
// import resolution cannot discover them. The governance suite pins this
// executable population against the scanner shape.
export const TREE_SCANNING_GOVERNANCE_TESTS = [
	// #4535: walks clients/tools/mcp/scripts + index.ts for every use of
	// `subscribeDiskChange`, so a subscriber added without a census row reds.
	"tests/clients/disk-change-census-4535.test.ts",
	// #5551: walks the production trees for every in-place writer, so a writer
	// added without a census row reds here and not first in CI (PR #6075).
	"tests/clients/writers-census-5551.test.ts",
	// #3937: walks clients/tools/mcp/scripts + index.ts for bridge-entry
	// construction sites (provenance fold over the source tree).
	"tests/clients/mutation-bridge-lineage-epoch-sweep.test.ts",
	// #6086: walks clients for every tool name handed the root seam, and the
	// production trees for every module that carries a marker list to it.
	"tests/clients/project-root-agreement-6086.test.ts",
	"tests/clients/session-state-conformance.test.ts",
	"tests/config/glossary-synonym-sweep.test.ts",
	// #5418: walks clients/dispatch/runners for every CLI a runner probes through
	// `createAvailabilityChecker`, so a probe with no installer entry and no
	// written reason reds (the same registry-parity guard also reads the docs).
	"tests/config/registry-parity.test.ts",
	// #5408: walks clients/dispatch/runners for modules that read the
	// filesystem or climb directories instead of asking the config-presence seam.
	"tests/config/runner-config-presence-census.test.ts",
	// #3968: walks the custom-server config fields and the LSP_SERVERS
	// projection for config claims gating runtime behavior without fail-closed
	// enum validation (the covers validation row is the pinned member).
	"tests/config/covers-config-claim-sweep.test.ts",
	// #3968: walks clients/ for BUILTIN_SERVER_RUNNER_COVERS consultation
	// sites (family C, F2 round) plus the runners' own self-skip/dialect
	// argv population — a production-population scanner since the F2 census.
	"tests/config/shell-dialect-ownership-sweep.test.ts",
	"tests/config/strictness-ratchet.test.ts",
	"tests/config/hook-await-bounds.test.ts",
	"tests/config/dmts-export-drift.test.ts",
	// #4907: walks clients/tools/mcp + index.ts for every spelling of `extname`,
	// so a raw extension lookup added without a fold or a reasoned row reds.
	"tests/config/extension-case-fold-sweep.test.ts",
	"tests/config/vi-mock-export-sweep.test.ts",
	"tests/config/vi-domock-undo.test.ts",
	"tests/config/degradation-kind-coverage.test.ts",
	"tests/config/degradation-kind-order.test.ts",
	"tests/config/sweep-floor-coverage.test.ts",
	"tests/config/tracked-control-bytes.test.ts",
	// #3612: walks clients/ for `defineSessionStore` call sites (§3.8 item 1).
	"tests/config/session-scope-sweep.test.ts",
	// Reads scripts/measure-lsp-idle-eviction.mjs as source (the script runs on
	// load and cannot be imported), so no import path selects this test (#3645).
	"tests/config/lsp-idle-eviction-measurement.test.ts",
	// #6247: walks clients/, tools/, mcp/ and index.ts for every LSP method the
	// client sends or handles, so any source edit can red it.
	"tests/config/lsp-method-census.test.ts",
	// #3472: these walk clients/ through a tests/support scanner module, so the
	// census only sees them once it resolves a delegated walk.
	"tests/clients/atomic-write-sweep.test.ts",
	"tests/clients/availability-classifiedby-ok-sweep.test.ts",
	"tests/clients/availability-policy-coverage.test.ts",
	"tests/clients/bounded-telemetry-sweep.test.ts",
	// Shape 4: walks clients/tools/mcp + index.ts for abort listeners, so an
	// unreleased race added outside the `untilAborted` seam reds.
	"tests/clients/abort-listener-release-sweep.test.ts",
	"tests/clients/single-flight-ratchet.test.ts",
	"tests/config/bounded-container-guard.test.ts",
	// #4239: walks scripts/lib for static dist/ imports and checks each is in
	// DIST_IMPORTS, so a new governance import of dist/ cannot dodge the rebuild.
	"tests/scripts/dist-freshness.test.ts",
	// #277: reads every definition module under clients/lsp/servers/ as the
	// nightly promotion's corpus, so a new or renamed module must arm it.
	"tests/scripts/lsp-idle-eviction-promote.test.ts",
	// #3613 R2: walks clients/ for direct turn-state `sessions[` access outside
	// CacheManager, so a production change must arm it.
	"tests/config/turn-state-partition-owner-sweep.test.ts",
	// #6208: walks clients/, tools/, mcp/ and index.ts for test-run record
	// writes outside clients/test-run-record.ts.
	"tests/config/test-run-record-census.test.ts",
	"tests/config/project-trust-seam-ratchet.test.ts",
	// #4291: walks clients/lsp for `.spawn(` call sites and requires each on
	// PR_SMOKE_PATHS, so a production change that moves the call site must arm it.
	"tests/config/pr-smoke-paths.test.ts",
	// #4403: walks clients/tools/mcp + index.ts for LSPService diagnostics
	// reads and maps each to a matrix route; a new route must arm it. The whole
	// file, matrix included, measured ~28 s alone (2026-10-14).
	"tests/tools/diagnostics-route-switch-matrix.test.ts",
	// #6001: walks clients/, tools/, mcp/ and index.ts for every kernel registry
	// primitive (path identity, project JSON reads) outside its owner.
	"tests/config/kernel-registry-sweep.test.ts",
	// #6167: walks clients/, tools/, mcp/ and index.ts for every CR literal
	// outside `normalizeToLF`, so a new copy of the line-ending fold must arm it.
	"tests/config/line-ending-owner-census.test.ts",
	// #6230 I4/#6234: walks the evidence owner for server-identity reads via
	// the TypeScript checker and refuses production imports of the test-only
	// evidence writer from clients/lsp/diagnostic-evidence.
	"tests/config/diagnostic-evidence-write-census.test.ts",
	// #6206: walks clients/, tools/, mcp/ and index.ts for every import of the
	// pending pair store, so a new direct write to it must arm the census.
	"tests/config/pending-pair-store-write-census.test.ts",
	// #6758: these list clients/turn-end from disk, so a new lane must arm them.
	"tests/clients/delivery-surface-ratchet.test.ts",
	"tests/clients/project-diagnostics/analyzer-coverage.test.ts",
	"tests/config/widget-freshness-owner.test.ts",
	// #2556: walks clients/, tools/, mcp/, index.ts AND tests/support/ for a
	// hand-rolled `..` containment test over a `path.relative` result, so it is
	// a both-tree scanner and is registered in TEST_TREE_GOVERNANCE_TESTS too.
	"tests/config/path-containment-sweep.test.ts",
	// #4590: the one scanner that walks BOTH trees (clients/, scripts/ AND
	// tests/), so it is registered in both lists: a production change arms it
	// here, a tests/ change through TEST_TREE_GOVERNANCE_TESTS below.
	"tests/config/env-path-key-composition-sweep.test.ts",
	// #4104 F4 fold: walks tests/ (.ts) AND scripts/ (.mjs) for Git fixture
	// identity writes (its own walkFiles helper), so it is registered in both
	// lists, as the #4590 rule requires for a both-tree scanner.
	"tests/config/git-fixture-governance.test.ts",
	// #5072: takes every tracked path (`git ls-files`) for baseline ledgers in
	// clients/, scripts/ AND tests/, and their owner tests and cells, so it is
	// a both-tree scanner registered in both lists.
	"tests/config/baseline-owner-governance.test.ts",
	// #5753 (review 5754 F3): takes every tracked path (`git ls-files`) to
	// validate each catalog trigger glob, so a production change and a tests/
	// change can both move it: a both-tree scanner registered in both lists.
	"tests/config/agents-governance.test.ts",
	// #4946: walks clients/, tools/, mcp/ and index.ts for flag names the code
	// reads, against the flag registry; a production change arms it.
	"tests/config/flag-read-registry-sweep.test.ts",
	// #5273 r1 F1: walks clients/, tools/ and mcp/ for `includeNamedFiles`
	// callers, so a production change that passes the option to another walk
	// consumer arms it.
	"tests/clients/source-filter-named-files.test.ts",
	// #5308: walks scripts/ and clients/lsp/ for child-process spawn sites, so a
	// production change that adds or re-routes a spawn there arms it.
	"tests/clients/dispatch/runners/run-outcome-ratchet.test.ts",
	// #5928: a bulk admission exempted these broad production-population scanners
	// with a reason true only of import-selected module sweeps; a production
	// change can red any of them, so they belong in the registry.
	"tests/clients/analyzed-files-producer-coverage.test.ts",
	"tests/clients/cargo-manifest.test.ts",
	"tests/clients/data-dir-display-path-sweep.test.ts",
	"tests/clients/dispatch/runners/runner-spawn-cwd-sweep.test.ts",
	"tests/clients/mutating-tool-classification.test.ts",
	"tests/clients/ndjson-writer-conformance.test.ts",
	"tests/clients/workspace-topology-conformance.test.ts",
	"tests/config/bounded-eviction-idiom-sweep.test.ts",
	"tests/config/lsp-advertised-capability-senders.test.ts",
	"tests/config/path-key-fold-sweep.test.ts",
	"tests/config/process-table-seam.test.ts",
	"tests/config/sync-child-process-timeout.test.ts",
	"tests/host-sdk-type-only.test.ts",
	// #6385: walks clients/, tools/ and scripts/lib/astgrep-self-scan.mjs for
	// private ast-grep rule-directory layouts; a production change can red it.
	"tests/clients/ast-grep-rule-sources.test.ts",
	// #6370 r2 (F1): the remaining broad production-root scanners previously
	// exempted on the same false "not a production population scan" reason.
	// Six walk production trees only; the four both-tree scanners are also in
	// TEST_TREE_GOVERNANCE_TESTS below.
	"tests/clients/bus-producer-coverage.test.ts",
	"tests/clients/config-diagnostic-codes.test.ts",
	"tests/clients/config-notice-bounds.test.ts",
	"tests/clients/deps-centralization.test.ts",
	"tests/clients/dispatch/runners/exit-table-governance.test.ts",
	"tests/clients/safe-spawn-default-output-cap.test.ts",
	"tests/clients/pi-lens-home-hermeticity.test.ts",
	"tests/clients/socket-error-listener-sweep.test.ts",
	"tests/config/gitignore-tracked-shadow.test.ts",
	"tests/config/script-entry-portability.test.ts",
];

// Suites that scan the TESTS tree for a test shape (a real spawn, a raw timer
// wait, a never-settling promise) instead of importing the changed module, so
// neither pass above selects them. Armed whenever a pushed change touches the
// tests tree. #3472's recurrence (#3492, 2026-09-26): a new test's real 60 s
// setTimeout pushed with the flake-shape ratchet red and failed CI's Unit
// tests. Measured locally at ~17-23 s alone, inside the 120 s budget.
export const TEST_TREE_GOVERNANCE_TESTS = [
	"tests/clients/flake-shape-ratchet.test.ts",
	// #4591: reads tests/support/vitest-setup.ts to pin the harness's
	// fixture-home drain and teardown wiring.
	"tests/clients/fixture-home-teardown.test.ts",
	// #2891: real-pi harness suites own their child-process and timeout census;
	// keep every admitted real-harness file armed when the tests tree changes.
	"tests/real-harness/bridge-reload-ts.test.ts",
	"tests/real-harness/bridge-reload.test.ts",
	"tests/real-harness/child-exit.test.ts",
	"tests/real-harness/clean-verdict.test.ts",
	"tests/real-harness/codemode-data.test.ts",
	"tests/real-harness/unchecked-report.test.ts",
	"tests/real-harness/bus-listener-6884.test.ts",
	"tests/real-harness/diagnostic-provenance.test.ts",
	"tests/real-harness/lifecycle.test.ts",
	"tests/real-harness/lsp-host-exit-5699.test.ts",
	"tests/real-harness/negative.test.ts",
	"tests/real-harness/npm-commands-6480.test.ts",
	"tests/real-harness/npm-layout-6473.test.ts",
	"tests/real-harness/one-core-6905.test.ts",
	"tests/real-harness/provider-compatibility.test.ts",
	"tests/real-harness/read-guard-moves.test.ts",
	"tests/real-harness/runner-host-exit-5703.test.ts",
	"tests/real-harness/scenario-1.test.ts",
	"tests/real-harness/scenario-2.test.ts",
	"tests/real-harness/scenario-3.test.ts",
	"tests/real-harness/tools-enabled.test.ts",
	// #3518: walks tests/ for unchecked `handleToolCall` calls (recurrence #4182).
	"tests/config/handler-verdict-sweep.test.ts",
	// #4632: walks tests/ for files that use the hand-built pi double (recurrence
	// #4631: host semantics passed CI on the double).
	"tests/config/pi-mock-importer-sweep.test.ts",
	// #4381: walks tests/ for log-sink reads with no drain of that sink first.
	"tests/config/sink-read-drain-sweep.test.ts",
	// #2556: the tests/support half of the containment ratchet; its production
	// half is the same file, registered in TREE_SCANNING_GOVERNANCE_TESTS above
	// (a both-tree scanner, #4590).
	"tests/config/path-containment-sweep.test.ts",
	// #4590: the tests/ half of the env PATH-key composition sweep; its
	// production half is the same file, registered in
	// TREE_SCANNING_GOVERNANCE_TESTS above (a both-tree scanner).
	"tests/config/env-path-key-composition-sweep.test.ts",
	// #4104 F4 fold: the both-tree scanner (tests/ and scripts/), armed by a
	// tests/ change here as well as by a production change above.
	"tests/config/git-fixture-governance.test.ts",
	// #5072: the tests/ half of the baseline census; its production half is the
	// same file, registered in TREE_SCANNING_GOVERNANCE_TESTS above.
	"tests/config/baseline-owner-governance.test.ts",
	// #5753: the tests/ half of the trigger-glob gate; its production half is
	// the same file, registered in TREE_SCANNING_GOVERNANCE_TESTS above.
	"tests/config/agents-governance.test.ts",
	// #4789: walks tests/ for files that read the real home outside the named
	// opt-out registry.
	"tests/config/real-home-reader-registry.test.ts",
	// #4589: walks tests/ for env writes with no restore in the same file.
	"tests/config/test-env-restore-sweep.test.ts",
	// #3472: the tests-tree scanners the census finds through tests/support.
	"tests/config/module-instance-coverage.test.ts",
	// #4518: walks .github/ producer files through
	// tests/support/continue-on-error-census.ts.
	"tests/config/nightly-evaluated-floors.test.ts",
	"tests/config/tmp-fixture-hygiene.test.ts",
	// #4591: reads tests/support/vitest-setup.ts to pin the leak-origin
	// record's write-before-remove wiring.
	"tests/config/tmp-hygiene-leak-origin.test.ts",
	"tests/config/vacuous-skip-coverage.test.ts",
	// #5182: compare the PR linter's titles against declarations in collected tests.
	"tests/scripts/check-pr-body-title-census.test.ts",
	// #4561 D1: walks tests/ for `describe` shuffle opt-outs and checks the
	// by-design registry in both directions.
	"tests/scripts/ci-shuffle-census.test.ts",
	// #4606: reads both AST sweeps' sources and censuses the tests/support
	// tree, so a tests-tree change must arm it.
	"tests/support/ast-census.test.ts",
	"tests/support/host-event-shape-scan.test.ts",
	// #4104: the tests-tree and win32 walkers' vanished-directory tolerance.
	"tests/support/source-walkers-vanished-dir.test.ts",
	// #4522: walks both captured-fixture trees (and asks git which inputs are
	// ignored), so a fixture change must arm it; neither pass above selects it
	// because it imports no changed module.
	"tests/clients/dispatch/smoke-fixture-coverage.test.ts",
	// #6370 r2 (F1): the tests-tree halves of the four both-tree scanners
	// registered in TREE_SCANNING_GOVERNANCE_TESTS above.
	"tests/clients/pi-lens-home-hermeticity.test.ts",
	"tests/clients/socket-error-listener-sweep.test.ts",
	"tests/config/gitignore-tracked-shadow.test.ts",
	"tests/config/script-entry-portability.test.ts",
];

// #4104 (Greptile P2 on PR #4557): the shared repo walker has no direct
// importer, so the import index selects none of the tests that pin it. A change
// to a listed source selects its tests as the change's own.
const SOURCE_OWN_TESTS = {
	"scripts/lib/walk-files.mjs": [
		"tests/support/source-walkers-vanished-dir.test.ts",
		"tests/support/sweep-kit.test.ts",
	],
	// #6019 (Greptile P2): the kernel registry imports both matchers and the
	// sweep imports only the registry, so the import index selects no sweep
	// for a matcher-only edit.
	"tests/support/path-identity-scan.ts": [
		"tests/config/kernel-registry-sweep.test.ts",
	],
	"tests/support/project-json-read-scan.ts": [
		"tests/config/kernel-registry-sweep.test.ts",
	],
};

export function changesTestTreeFile(file) {
	return toPosix(file).startsWith("tests/");
}

const PRODUCTION_ROOTS = [
	"clients/",
	"tools/",
	"mcp/",
	"scripts/",
	"commands/",
];

const PRODUCTION_ROOT_FILES = [
	"index.ts",
	"i18n.ts",
	"extension-build-guard.mjs",
];

export function changesProductionFile(file) {
	const normalized = toPosix(file);
	return (
		PRODUCTION_ROOT_FILES.includes(normalized) ||
		PRODUCTION_ROOTS.some((root) => normalized.startsWith(root))
	);
}

function writeStepSummary(summary) {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (!file) return;
	appendFileSync(file, `${summary}\n`, "utf8");
}

function writeSelectionSummary({
	changedCount,
	selectedCount,
	totalBeforeCap,
	status,
	excludedCiOnly = [],
	history = null,
}) {
	const lines = [
		"### Targeted test selection",
		"",
		`- Changed source files: ${changedCount}`,
		`- Selected test files: ${selectedCount}`,
		`- Matches before cap: ${totalBeforeCap}`,
		`- CI-only suites deferred: ${excludedCiOnly.length}`,
		`- Result: ${status}`,
	];
	if (history) lines.push(`- History: ${history.status} (${history.detail})`);
	for (const test of excludedCiOnly)
		lines.push(`- CI-only: ${test} (runs in CI)`);
	writeStepSummary(lines.join("\n"));
}

// Matches `from "…"`, `import("…")`, and `require("…")` — the three ways a
// vitest file (or a module it imports) pulls in another module.
const IMPORT_SPECIFIER_RE =
	/(?:from\s+|import\(|require\()\s*["']([^"']+)["']/g;

function toPosix(file) {
	return file.split(path.sep).join("/");
}

function readStdin() {
	try {
		return readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

// A fork's origin/master can lag the upstream/master a branch merged (#4724),
// so the base is upstream/master when it has commits origin/master lacks.
// Exit 128 (no upstream remote, as in CI) keeps origin/master.
export function resolveBaseRef() {
	try {
		execFileSync(
			"git",
			["merge-base", "--is-ancestor", "upstream/master", "origin/master"],
			{ stdio: "ignore" },
		);
		return "origin/master";
	} catch (error) {
		return error?.status === 1 ? "upstream/master" : "origin/master";
	}
}

// Every pushed ref diffs against the base branch, the PR diff CI's targeted
// job selects. The remote tip would count a merged-in master's files as the
// branch's own: #4557's master merge selected 366 test files for 11 (#4724).
// `remoteTip` is the range set before that change, kept as the fallback for a
// base that cannot be resolved: an update diffs `<remote tip>...<sha>`, a new
// branch `origin/master...HEAD`.
export function resolveDiffRange(
	input = readStdin(),
	base = "origin/master",
	{ remoteTip = false } = {},
) {
	const lines = input
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length > 0) {
		const ranges = [];
		for (const line of lines) {
			const parts = line.split(/\s+/);
			const [, localSha, , remoteSha] = parts;
			if (!localSha || !remoteSha) {
				return [`${base}...HEAD`];
			}
			// A zero local sha is a branch deletion. It has no changed files and
			// must not trigger a build or a failed `git diff` (#3661).
			if (/^0+$/.test(localSha)) continue;
			const range = remoteTip
				? /^0+$/.test(remoteSha)
					? "origin/master...HEAD"
					: `${remoteSha}...${localSha}`
				: `${base}...${localSha}`;
			if (!ranges.includes(range)) ranges.push(range);
		}
		return ranges.length > 0 ? ranges : null;
	}
	// Unreadable stdin: diff HEAD against the base, as CI does.
	return [`${base}...HEAD`];
}

// #5182: a follow-up push tests only what is new since the remote tip, when
// that tip passed here as a clean checkout, the pushed sha builds on it, and
// neither a master merge nor a rebase moved the merge base. Every ref must
// qualify, else the whole push diffs the branch. A tip that was itself a
// follow-up stands on the run at its `fullHead`: each link ran the selection
// of its own delta on an unmoved merge base. Accepted: a test that only an
// earlier link's files select does not run again, so a follow-up can miss a
// red that the whole branch would find; CI runs every test.
export function resolveFollowUpRanges(input, base, commonDir) {
	const git = (args) =>
		execFileSync("git", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	const mergeBases = (sha) =>
		git(["merge-base", "--all", base, sha]).split("\n").sort().join();
	const links = new Map();
	for (const line of input.split("\n").filter((row) => row.trim())) {
		const [, head, , remote] = line.trim().split(/\s+/);
		if (!head || !remote) return { reason: "unreadable ref line" };
		if (/^0+$/.test(head)) continue;
		if (/^0+$/.test(remote)) return { reason: "new branch" };
		const short = remote.slice(0, 9);
		const record = readPrePushRecord(commonDir, remote);
		if (
			record?.outcome !== "tests-complete" ||
			record.treeBound !== true ||
			record.vitestExitCode !== 0
		)
			return { reason: `no passing tree-bound record for ${short}` };
		// A run against another base (the remote-tip fallback) proves only its
		// own range.
		if (record.base !== base)
			return { reason: `the record for ${short} diffed another base` };
		try {
			git(["merge-base", "--is-ancestor", remote, head]);
		} catch {
			return { reason: `${short} is not an ancestor of the pushed sha` };
		}
		try {
			if (mergeBases(remote) !== mergeBases(head))
				return { reason: `the merge base moved since ${short}` };
		} catch {
			return { reason: `no merge base with ${base}` };
		}
		links.set(head, {
			range: `${remote}..${head}`,
			fullHead: record.fullHead ?? remote,
		});
	}
	if (links.size === 0) return { reason: "no pushed ref lines" };
	return { links };
}

// The gate's own temp root (#5439). Inheriting the caller's TMPDIR is what reds
// path-sensitive tests on a macOS default root, whose `/private/var/folders/...`
// spelling is long and reaches fixtures through a `/var` symlink. Each run
// creates its own disposable directory beneath this base, resolved so the
// symlinked spelling cannot recur. The default sits under the XDG data
// convention (`~/.local/share/pi-lens-prepush`), NOT under `~/.pi-lens`: the
// tests build fixtures under `os.tmpdir()`, which is this root, and
// `isPiLensInternalPath` drops every file under `~/.pi-lens` and `~/.pi`, so
// the turn-scenarios gitleaks cell read no finding on every push (#5536).
// `PI_LENS_HOME` stays the machine-state parent for a probe that pins it.
// `PI_LENS_PREPUSH_TMPDIR` is the operator escape hatch, and the lever a probe
// uses to reproduce the unpinned behaviour.
export function resolvePrePushTmpRoot(env = process.env, pathImpl = path) {
	const explicit = env.PI_LENS_PREPUSH_TMPDIR?.trim();
	if (explicit) return pathImpl.resolve(explicit);
	const override = env.PI_LENS_HOME?.trim();
	return override
		? pathImpl.join(pathImpl.resolve(override), "prepush-tmp")
		: pathImpl.join(os.homedir(), ".local", "share", "pi-lens-prepush");
}

/** Create the temp root and answer its kernel-real path. */
export function ensurePrePushTmpRoot(root) {
	mkdirSync(root, { recursive: true });
	return realpathSync(root);
}

/**
 * @param {string} range
 * @param {{ diffFilter?: string, noRenames?: boolean, cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 *   `diffFilter: "A"` lists only the files the range adds (the changed-test
 *   shuffle step runs them first, #4456)
 *   `noRenames: true` turns rename detection off, so a rename lists its old
 *   path as well as its new one (the prose selector's config check, #5249 r2)
 */
export function changedFiles(range, { diffFilter, noRenames, cwd, env } = {}) {
	try {
		const out = execFileSync(
			"git",
			[
				"diff",
				"--name-only",
				...(noRenames ? ["--no-renames"] : []),
				...(diffFilter ? [`--diff-filter=${diffFilter}`] : []),
				range,
			],
			{ encoding: "utf8", cwd, env },
		);
		return out
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !line.startsWith("dist/"));
	} catch (error) {
		console.warn(
			`[pre-push] could not compute diff range "${range}": ${error instanceof Error ? error.message : error}`,
		);
		return null;
	}
}

// The working tree against HEAD: uncommitted tracked edits (staged or not) plus
// untracked files that are not ignored. A lane that holds no Git authority
// leaves its whole deliverable here, and the committed ranges above never see
// it (`--include-worktree`, #4047).
export function worktreeChangedFiles() {
	try {
		const run = (args) =>
			execFileSync("git", args, { encoding: "utf8" })
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && !line.startsWith("dist/"));
		return [
			...run(["diff", "--name-only", "HEAD"]),
			...run(["ls-files", "--others", "--exclude-standard"]),
		];
	} catch (error) {
		console.warn(
			`[pre-push] could not read the working-tree changes, falling back to a build-only pass: ${error instanceof Error ? error.message : error}`,
		);
		return null;
	}
}

export function collectTestFiles(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) collectTestFiles(full, out);
		else if (entry.name.endsWith(".test.ts")) out.push(toPosix(full));
	}
	return out;
}

// `clients/foo/bar.ts` -> absolute path to `clients/foo/bar`, extension
// stripped, so a .ts source and the .js/.mjs it compiles to (or a test's
// import of either spelling) compare equal.
function toAbsNoExt(file) {
	return path.resolve(file).replace(/\.(ts|tsx|js|mjs|cjs)$/i, "");
}

function extractRelativeSpecifiers(content) {
	const specifiers = [];
	IMPORT_SPECIFIER_RE.lastIndex = 0;
	let match = IMPORT_SPECIFIER_RE.exec(content);
	while (match) {
		const specifier = match[1];
		if (specifier.startsWith(".")) specifiers.push(specifier);
		match = IMPORT_SPECIFIER_RE.exec(content);
	}
	return specifiers;
}

function readFileSafe(file) {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

// One pass over every test file: read it once, resolve every relative
// import specifier it contains to an absolute extension-stripped path (the
// same resolution Node's own module loader would do), and index the result.
// Built once and reused across every changed file, instead of re-reading
// every test file per changed file.
function buildTestImportIndex(allTests) {
	const index = new Map();
	for (const test of allTests) {
		const content = readFileSafe(test);
		if (content === null) continue;
		const abs = new Set();
		for (const specifier of extractRelativeSpecifiers(content)) {
			abs.add(toAbsNoExt(path.resolve(path.dirname(test), specifier)));
		}
		index.set(test, abs);
	}
	return index;
}

/**
 * @param {string[]} changed
 * @param {string[]} allTests
 * @param {{ includeCiOnly?: boolean, historyPicks?: string[] }} [options]
 *   `includeCiOnly` admits the `CI_ONLY_PRE_PUSH_TESTS` tier (a local run
 *   passes it; no CI job does since #3215); the pre-push hook leaves it false
 *   so a budget-busting suite never runs there. `historyPicks` are the history pass's additions
 *   (`loadHistorySelection`): bounded by their own cap, so they join the
 *   registries and the change's own tests in surviving the import cap, and
 *   they are never counted toward it.
 * @returns {{ selected: string[], unmatched: string[], capped: boolean, totalBeforeCap: number, excludedCiOnly: string[], fromHistory: string[] }}
 */
export function selectTargetedTests(changed, allTests, options = {}) {
	const testImportIndex = buildTestImportIndex(allTests);
	const perFile = new Map();
	// The change's own tests: a changed test file, or the mirrored test of a
	// changed source file. They survive the cap and never count against it.
	const own = new Map();
	// How specific each import match is: the fewest importers among the changed
	// files it imports (lower is more specific).
	const importerCount = new Map();

	for (const file of changed) {
		const matches = new Set();
		if (file.endsWith(".test.ts")) {
			if (existsSync(file)) {
				matches.add(toPosix(file));
				own.set(toPosix(file), "changed");
			}
		} else {
			const mirror = `tests/${toPosix(file).replace(/\.ts$/, "")}.test.ts`;
			if (existsSync(mirror)) {
				matches.add(toPosix(mirror));
				if (!own.has(toPosix(mirror))) own.set(toPosix(mirror), "mirror");
			}
			const sourceOwn = Object.hasOwn(SOURCE_OWN_TESTS, toPosix(file))
				? SOURCE_OWN_TESTS[toPosix(file)]
				: [];
			for (const test of sourceOwn) {
				if (!existsSync(test)) continue;
				matches.add(test);
				if (!own.has(test)) own.set(test, "mirror");
			}

			const changedAbsNoExt = toAbsNoExt(file);
			const importers = [];
			for (const [test, importedAbs] of testImportIndex) {
				if (importedAbs.has(changedAbsNoExt)) importers.push(test);
			}
			for (const test of importers) {
				matches.add(test);
				importerCount.set(
					test,
					Math.min(importerCount.get(test) ?? Infinity, importers.length),
				);
			}
		}
		perFile.set(file, matches);
	}

	// The heuristic passes above are what the cap bounds. The registries are
	// a fixed set (their measured cost is in the budget note); the own tests
	// grow only with the diff (p99 20 changed test files over 300 merges), so
	// they are kept apart and survive a capped selection: a change to a hub
	// module (clients/lsp/client.ts alone matches 71 test files) otherwise
	// caps and runs nothing at all (#3492, 2026-09-26).
	const heuristic = new Set();
	for (const matches of perFile.values()) {
		for (const test of matches) heuristic.add(test);
	}
	const available = new Set(allTests);
	const armed = new Set();
	const arm = (registry) => {
		for (const test of registry) if (available.has(test)) armed.add(test);
	};
	if (changed.some(changesProductionFile)) arm(TREE_SCANNING_GOVERNANCE_TESTS);
	if (changed.some(changesTestTreeFile)) arm(TEST_TREE_GOVERNANCE_TESTS);

	// The picks arrive already filtered to `allTests` by `selectFromHistory`.
	const history = new Set(options.historyPicks ?? []);
	const selected = new Set([...heuristic, ...armed, ...history]);
	const selectionReasons = new Map();
	for (const test of selected) {
		// The change's own tests, governance and history are deliberate additions
		// to the import heuristic. Prefer the most specific reason when a test
		// belongs to more than one set.
		selectionReasons.set(
			test,
			own.get(test) ??
				(armed.has(test)
					? "governance"
					: history.has(test)
						? "history"
						: "import"),
		);
	}

	// CI-only tier (#3426 H3432-1): remove the suites measured to exceed the
	// pre-push budget unless the caller asked for them (`--include-ci-only`). The
	// count is disclosed on the summary surface, never silently dropped.
	const excludedCiOnly = [];
	if (options.includeCiOnly !== true) {
		for (const test of selected) {
			if (Object.hasOwn(CI_ONLY_PRE_PUSH_TESTS, test))
				excludedCiOnly.push(test);
		}
		for (const test of excludedCiOnly) selected.delete(test);
	}
	excludedCiOnly.sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);

	const unmatched = changed.filter(
		(file) => !file.endsWith(".test.ts") && perFile.get(file).size === 0,
	);
	const totalBeforeCap = selected.size;
	// Import matches only: the change's own tests are not counted against the
	// cap (#4489). Most specific first, ties by path.
	const importMatches = [...heuristic]
		.filter((test) => selected.has(test) && !own.has(test))
		.sort(
			(a, b) =>
				importerCount.get(a) - importerCount.get(b) ||
				(a < b ? -1 : a > b ? 1 : 0),
		);
	const capped = importMatches.length > MAX_SELECTED_TESTS;
	const keptImports = new Set(
		capped ? importMatches.slice(0, MAX_SELECTED_TESTS) : importMatches,
	);
	const kept = (test) => own.has(test) || keptImports.has(test);

	return {
		selected: [...selected].filter(
			(test) => !capped || kept(test) || armed.has(test) || history.has(test),
		),
		unmatched,
		capped,
		totalBeforeCap,
		excludedCiOnly,
		// What history alone put in the selection: not a registry suite, and not
		// an own test or an import match that survives (on a capped selection the
		// import matches past the cap are dropped, so a history pick among them is
		// there because of history).
		fromHistory: [...history].filter(
			(test) => selected.has(test) && !armed.has(test) && !kept(test),
		),
		selectionReasons,
	};
}

function recordDir(commonDir) {
	return path.join(path.resolve(commonDir), PREPUSH_RECORD_DIR);
}

export function readPrePushRecord(commonDir, head) {
	try {
		return JSON.parse(
			readFileSync(path.join(recordDir(commonDir), `${head}.json`), "utf8"),
		);
	} catch {
		return null;
	}
}

export function writePrePushRecord({
	commonDir,
	head,
	base,
	at = new Date(),
	selected,
	passed,
	failed,
	skipped,
	vitestExitCode,
	wallTimeMs,
	outcome = "tests-not-started",
	treeBound = false,
	range,
	fullHead,
}) {
	const dir = recordDir(commonDir);
	mkdirSync(dir, { recursive: true });
	const cutoff = at.getTime() - PREPUSH_RECORD_MAX_AGE_MS;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const file = path.join(dir, entry.name);
		try {
			if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
		} catch {
			// A concurrent prune or filesystem race must not lose the current record.
		}
	}
	const record = {
		head,
		base,
		timestamp: at.toISOString(),
		selected,
		passed,
		failed,
		skipped,
		vitestExitCode,
		wallTimeMs,
		outcome,
		// Present only when the tests ran in a clean tree at exactly this head:
		// the one mark `alreadyPassed` trusts (#4726 F1).
		...(treeBound ? { treeBound: true } : {}),
		// The diff this head's selection came from, and, on a follow-up only,
		// the fully tested ancestor it stands on (#5182).
		...(range ? { range } : {}),
		...(fullHead ? { fullHead } : {}),
	};
	const target = path.join(dir, `${head}.json`);
	const temporary = path.join(dir, `.${head}.${process.pid}.${Date.now()}.tmp`);
	try {
		writeFileSync(temporary, `${JSON.stringify(record)}\n`, "utf8");
		renameSync(temporary, target);
	} finally {
		try {
			unlinkSync(temporary);
		} catch {
			// The rename succeeded, or the temporary file was never created.
		}
	}
	return record;
}

// What a capped selection kept, from the reasons the selector recorded: the
// change's own tests and the registries/history stay on top of the cap, and
// the import matches are the best MAX_SELECTED_TESTS by fewest importers first.
function describeCappedKeep(selectionReasons, selected) {
	const count = (...reasons) =>
		selected.filter((file) => reasons.includes(selectionReasons.get(file)))
			.length;
	return `running the change's ${count("changed", "mirror")} own test file(s), the ${count("import")} import match(es) with the fewest importers first (ties by path), ${count("governance")} governance registry suite(s) and ${count("history")} history pick(s)`;
}

function pushHeads(input) {
	return input
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim().split(/\s+/))
		.filter((parts) => parts.length >= 4 && !/^0+$/.test(parts[1]))
		.map(([localRef, head, , base]) => ({ localRef, head, base }));
}

function gitCommonDir() {
	return execFileSync("git", ["rev-parse", "--git-common-dir"], {
		encoding: "utf8",
	}).trim();
}

export function parseVitestCounts(output) {
	const { testsPassed, testsFailed, testsSkipped } = parseVitestSummary(output);
	return {
		passed: testsPassed ?? 0,
		failed: testsFailed ?? 0,
		skipped: testsSkipped ?? 0,
	};
}

// Every pushed head already passed this exact selection, so the run would
// repeat it (#4724: an SSH drop after a green hook re-ran it on one head). Only
// a record the hook marked `treeBound` counts: the tests run in the working
// tree, so a pass says nothing about a sha that was not that clean tree
// (#4726 F1).
// A follow-up record (`fullHead`) proves only its own range (#5182).
// Returns each head's record timestamp, or null when any head lacks one.
function alreadyPassed(heads, selected) {
	if (heads.length === 0) return null;
	let commonDir;
	try {
		commonDir = gitCommonDir();
	} catch {
		return null;
	}
	const want = [...selected]
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		)
		.join("\n");
	const timestamps = [];
	for (const { head, range } of heads) {
		const record = readPrePushRecord(commonDir, head);
		if (
			record?.outcome !== "tests-complete" ||
			record.treeBound !== true ||
			(record.fullHead !== undefined && record.range !== range) ||
			record.selected
				.map(({ file }) => file)
				.sort((a, b) =>
					String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
				)
				.join("\n") !== want
		)
			return null;
		timestamps.push(record.timestamp);
	}
	return timestamps;
}

// One NDJSON row per decision that removes or relaxes the gate for a push, beside
// the shared test lock (#3717).
function appendPrePushLog(logPath, row) {
	mkdirSync(path.dirname(logPath), { recursive: true });
	appendFileSync(
		logPath,
		`${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`,
	);
}

// The checked-out HEAD and the tracked edits on top of it, or null when git
// cannot say.
function treeSnapshot() {
	try {
		const git = (args) =>
			execFileSync("git", args, { encoding: "utf8" }).trim();
		return {
			head: git(["rev-parse", "HEAD"]),
			dirty: git(["status", "--porcelain", "--untracked-files=no"]),
		};
	} catch {
		return null;
	}
}

// The heads whose bytes the tests ran against: the checked-out HEAD, with no
// tracked edits both before the run (`before`) and after it, and the same HEAD
// both times. A tree cleaned mid-run was not the tree the run read (#4726 F6).
// Anything else fails closed to none.
function testedHeads(heads, before) {
	const after = treeSnapshot();
	if (
		!before ||
		!after ||
		before.dirty !== "" ||
		after.dirty !== "" ||
		before.head !== after.head
	)
		return [];
	return heads.filter(({ head }) => head === after.head);
}

function writeHeadRecords(heads, values, before = null) {
	if (heads.length === 0) return;
	try {
		const commonDir = gitCommonDir();
		// A `tests-complete` outcome is written only for a head the tests ran
		// against; the others keep their provisional `tests-not-started` record.
		const passed = values.outcome === "tests-complete";
		const bound = passed ? testedHeads(heads, before) : [];
		if (passed && bound.length < heads.length)
			console.log(
				"[pre-push] tests passed, but not as a clean checkout of every pushed head; those heads are not recorded as passed.",
			);
		for (const entry of passed ? bound : heads)
			writePrePushRecord({
				commonDir,
				head: entry.head,
				base: entry.base,
				range: entry.range,
				fullHead: entry.fullHead,
				...values,
				treeBound: passed,
			});
	} catch (error) {
		if (!recordWriteWarningEmitted) {
			recordWriteWarningEmitted = true;
			console.warn(
				`[pre-push] could not persist targeted-test record; continuing with hook result: ${error instanceof Error ? error.message : error}`,
			);
		}
	}
}

// Windows CreateProcess can't exec .cmd shims (npm) directly, so those need
// `shell: true`; a real executable (node.exe) never does. Passing a separate
// `args` array alongside `shell: true` is deprecated (DEP0190) because Node
// just space-joins argv without quoting, so a shimmed command gets one
// CRT-quoted string instead — mirrors scripts/with-test-lock.mjs's own
// runCommand fallback.
function runInherit(command, args, { needsShimShell = false } = {}) {
	if (needsShimShell && process.platform === "win32") {
		execFileSync([command, ...args].map(quoteForWindowsCmd).join(" "), {
			stdio: "inherit",
			shell: true,
		});
	} else {
		execFileSync(command, args, { stdio: "inherit", shell: false });
	}
}

// Anchored to the wrapper's own line (`console.error("[with-test-lock] ...")`)
// so a failing test whose output merely quotes the timeout text is a test
// failure, not contention (#3717 F5). Groups: waited ms, holder/slot detail.
const LOCK_TIMEOUT_RE =
	/^\[with-test-lock\] timed out after (\d+)ms waiting for test-suite lock:? ?(.*)$/m;
const WRAPPER_LINE_PREFIX = "[with-test-lock] ";

// A lock timeout throws before the wrapped command runs, so its stderr is
// wrapper lines only. Any other non-empty line means a test ran and printed
// (even the exact prefix at a line start, #3738), so it is not contention.
function matchLockTimeout(stderr) {
	const lines = stderr.split(/\r?\n/).filter((line) => line !== "");
	if (!lines.every((line) => line.startsWith(WRAPPER_LINE_PREFIX))) return null;
	return stderr.match(LOCK_TIMEOUT_RE);
}

// Runs the targeted vitest selection through with-test-lock.mjs in SHARED
// mode (#3839): it is always a batch of named files, which is what a shared
// slot is for, and the exclusive lock stays with full-suite runs. No slot
// count is passed, so the ceiling stays the one DEFAULT_SHARED_SLOTS
// (scripts/lib/suite-lock.mjs); the exclusive holder drains every possible
// slot, so a hook-side count could not hide a slot from a full suite either. Streaming
// stdout live and mirroring stderr live while also buffering it — the
// buffer is only needed to tell "the shared machine-wide lock timed out"
// (with-test-lock.mjs's own message, PI_LENS_TEST_LOCK_TIMEOUT_MS in
// .husky/pre-push) apart from "the tests actually failed". A lock timeout
// fails the push unless the named opt-out is explicit; a real test failure
// always blocks the push.
function runTargetedTests(selected, lifecycle) {
	return new Promise((resolve) => {
		const started = performance.now();
		const child = spawn(
			process.execPath,
			[
				"scripts/with-test-lock.mjs",
				"--shared",
				"--",
				"vitest",
				"run",
				...selected,
			],
			{
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			},
		);
		let drainTimer;
		const stop = () => {
			// The wrapper and Vitest share this owned process group. Killing only
			// the wrapper leaves a worker able to recreate the removed run root.
			try {
				if (process.platform === "win32") {
					execFileSync(
						windowsExe("taskkill.exe"),
						["/F", "/T", "/PID", String(child.pid)],
						{
							timeout: 3000,
							stdio: "ignore",
						},
					);
				} else {
					process.kill(-child.pid, "SIGKILL");
				}
			} catch (error) {
				if (error.code !== "ESRCH")
					console.warn(
						`[pre-push] child termination failed: ${String(error).replace(/[\r\n]+/g, " ")}`,
					);
			}
			drainTimer = setTimeout(() => {
				lifecycle.drained = false;
				console.warn(
					"[pre-push] child drain timed out; preserving temp directory",
				);
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				resolve({
					code: 1,
					lockTimeout: null,
					wallTimeMs: performance.now() - started,
				});
			}, 5000);
		};
		lifecycle.controller.signal.addEventListener("abort", stop, { once: true });
		const settled = () => {
			clearTimeout(drainTimer);
			lifecycle.controller.signal.removeEventListener("abort", stop);
		};
		let stdoutBuffer = "";
		let stderrBuffer = "";
		child.stdout.on("data", (chunk) => {
			process.stdout.write(chunk);
			stdoutBuffer += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			process.stderr.write(chunk);
			stderrBuffer += chunk.toString();
		});
		child.on("error", (error) => {
			settled();
			resolve({
				code: 1,
				lockTimeout: null,
				error,
				...parseVitestCounts(stdoutBuffer),
				wallTimeMs: performance.now() - started,
			});
		});
		child.on("close", (code) => {
			settled();
			const lockTimeout = code !== 0 ? matchLockTimeout(stderrBuffer) : null;
			resolve({
				code: code ?? 1,
				lockTimeout,
				...parseVitestCounts(stdoutBuffer),
				wallTimeMs: performance.now() - started,
			});
		});
	});
}

// The union of the files every range changes, or null when any range cannot
// be diffed.
function unionChanged(ranges) {
	const changed = [];
	for (const range of ranges) {
		const files = changedFiles(range);
		if (files === null) return null;
		for (const file of files) {
			if (!changed.includes(file)) changed.push(file);
		}
	}
	return changed;
}

export async function main() {
	let base = ensurePrePushTmpRoot(resolvePrePushTmpRoot(process.env));
	// The default base belongs exclusively to the gate: detached late writers
	// can recreate run-* without owner.pid after cleanup. Sweep before claiming
	// ours. A PI_LENS_PREPUSH_TMPDIR base is the operator's and may be shared
	// (e.g. /tmp), so there only a run-* carrying our dead owner.pid is ours.
	const exclusiveBase = !process.env.PI_LENS_PREPUSH_TMPDIR?.trim();
	// #5468 M1: Vitest claims each worker HOME under TMPDIR, and a HOME under
	// the checkout (every test's cwd) trips the home-ceiling guard. A
	// PI_LENS_HOME at or inside the checkout therefore falls back to the default
	// base. An explicit PI_LENS_PREPUSH_TMPDIR is the operator's and is honoured.
	const checkout = realpathSync.native(process.cwd());
	if (
		exclusiveBase &&
		nestedDestinationError({
			destination: realpathSync.native(base),
			checkouts: [checkout],
			mainCheckout: checkout,
		})
	) {
		const inside = base;
		base = ensurePrePushTmpRoot(resolvePrePushTmpRoot({}));
		console.warn(
			`[pre-push] temp root ${inside} is inside the checkout; using ${base}`,
		);
	}
	let unsafe = false;
	try {
		for (const entry of readdirSync(base, { withFileTypes: true })) {
			if (!entry.name.startsWith("run-")) continue;
			try {
				const dir = path.join(base, entry.name);
				if (!lstatSync(dir).isDirectory()) {
					unsafe = true;
					continue;
				}
				readdirSync(dir); // An unreadable entry cannot establish ownership.
				let markerless = false;
				try {
					const marker = path.join(dir, SCRATCH_OWNER_FILE);
					if (!lstatSync(marker).isFile())
						throw new Error("unsafe owner marker");
					readFileSync(marker, "utf8");
				} catch (error) {
					if (error?.code !== "ENOENT") throw error;
					markerless = true;
				}
				if (markerless && !exclusiveBase) continue;
				const alive = markerless ? false : ownerAlive(dir);
				if (alive === true) continue;
				if (alive === undefined) {
					unsafe = true;
					continue;
				}
				rmSync(dir, { recursive: true, force: true });
			} catch {
				unsafe = true;
			}
		}
	} catch {
		unsafe = true;
	}
	if (unsafe) console.warn("[pre-push] temp sweep skipped unsafe entries");
	const runDir = claimScratchDir(base, "run");
	const lifecycle = { controller: new AbortController(), drained: true };
	let interrupted;
	const cleanup = () => {
		if (!lifecycle.drained) return;
		try {
			rmSync(runDir, { recursive: true, force: true });
		} catch (error) {
			console.warn(
				`[pre-push] could not remove temp directory: ${String(error).replace(/[\r\n]+/g, " ")}`,
			);
		}
	};
	const interrupt = (signal) => {
		if (interrupted) return;
		interrupted = signal === "SIGINT" ? 130 : 143;
		lifecycle.controller.abort();
	};
	process.once("exit", cleanup);
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		const code = await runGate(realpathSync(runDir), lifecycle);
		return interrupted ?? code;
	} finally {
		process.removeListener("exit", cleanup);
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", interrupt);
		cleanup();
	}
}

async function runGate(prePushTmpRoot, lifecycle) {
	const callerTmp = process.env.TMPDIR ?? "(unset)";
	process.env.TMPDIR = prePushTmpRoot;
	process.env.TEMP = prePushTmpRoot;
	process.env.TMP = prePushTmpRoot;
	console.log(
		`[pre-push] tmp root: ${prePushTmpRoot} (caller TMPDIR was ${callerTmp})`,
	);

	const input = readStdin();
	const base = resolveBaseRef();
	let ranges = resolveDiffRange(input, base);
	if (ranges === null) {
		console.log("[pre-push] deletion-only push; skipping build and tests.");
		return 0;
	}
	let followUp = { reason: "no pushed ref lines" };
	try {
		followUp = resolveFollowUpRanges(input, base, gitCommonDir());
	} catch (error) {
		followUp = { reason: `records unavailable: ${error.message}` };
	}
	// Each record names the comparison base its selection diffed (#4726 F3).
	let heads = pushHeads(input).map((head) => ({
		...head,
		base,
		range: `${base}...${head.head}`,
		...followUp.links?.get(head.head),
	}));
	if (followUp.links) ranges = heads.map(({ range }) => range);
	let changed = unionChanged(ranges);
	if (changed === null) {
		// An unresolvable base range (no origin/master ref, an upstream with no
		// merge base) selected nothing and passed: fall back to the range set
		// before #4724, which resolves from the pushed shas (#4726 F2).
		console.log(
			`[pre-push] could not diff against ${base}; falling back to the remote-tip range.`,
		);
		ranges = resolveDiffRange(input, base, { remoteTip: true });
		heads = pushHeads(input).map((head) => {
			const isNew = /^0+$/.test(head.base);
			return {
				...head,
				base: isNew ? "origin/master" : head.base,
				range: isNew ? "origin/master...HEAD" : `${head.base}...${head.head}`,
			};
		});
		changed = unionChanged(ranges);
	}
	const fullHeads = heads.flatMap(({ fullHead }) =>
		fullHead ? [fullHead.slice(0, 9)] : [],
	);
	console.log(
		`[pre-push] range: ${ranges.join(" ")} (${fullHeads.length > 0 ? `follow-up: the remote tip passed here, on the full run at ${fullHeads.join(", ")}` : `full: ${followUp.reason ?? "the follow-up diff failed"}`})`,
	);
	if (changed !== null && process.argv.includes("--include-worktree")) {
		const uncommitted = worktreeChangedFiles();
		if (uncommitted === null) changed = null;
		else
			for (const file of uncommitted)
				if (!changed.includes(file)) changed.push(file);
	}
	const skipBuild = process.argv.includes("--skip-build");

	let selected = [];
	let selectedRecords = [];
	let unmatched = [];
	let capped = false;
	let totalBeforeCap = 0;
	let excludedCiOnly = [];
	let fromHistory = [];
	let selectionReasons = new Map();
	let history = null;
	const includeCiOnly = process.argv.includes("--include-ci-only");
	if (changed !== null && changed.length > 0) {
		const allTests = collectTestFiles("tests");
		const summaryArg = process.argv.indexOf("--history-summary");
		history = loadHistorySelection({
			changed,
			allTests,
			file: summaryArg === -1 ? undefined : process.argv[summaryArg + 1],
		});
		// One line per push, whatever the history said: a silent import-only
		// fallback would read as "history found nothing".
		console.log(
			`[pre-push] history selection ${history.status}: ${history.detail}`,
		);
		const selection = selectTargetedTests(changed, allTests, {
			includeCiOnly,
			historyPicks: history.picks,
		});
		({
			selected,
			unmatched,
			capped,
			totalBeforeCap,
			excludedCiOnly,
			fromHistory,
			selectionReasons,
		} = selection);
		selectedRecords = selected.map((file) => ({
			file,
			reason: selectionReasons.get(file),
		}));
		for (const test of fromHistory)
			console.log(`[pre-push] history added ${test}`);
		for (const file of unmatched)
			console.log(`[pre-push] no tests matched ${file}`);
		for (const file of excludedCiOnly)
			console.log(
				`[pre-push] CI-only suite deferred to CI (${CI_ONLY_PRE_PUSH_TESTS[file]}): ${file}`,
			);
		if (includeCiOnly)
			console.log("[pre-push] --include-ci-only: admitting the CI-only tier.");
		if (capped)
			console.warn(
				`[pre-push] selection too broad (${totalBeforeCap} test files matched ${changed.length} changed file(s), over the ${MAX_SELECTED_TESTS}-file cap); ${describeCappedKeep(selectionReasons, selected)}; rely on CI for the rest.`,
			);
	}

	const priorPass = alreadyPassed(heads, selected);
	if (priorPass) {
		// The skip removes the gate for this push, so it leaves a durable row
		// like the lock opt-out does; the record keeps its own timestamp.
		try {
			appendPrePushLog(path.join(path.dirname(getLockPath()), "pre-push.log"), {
				event: "pre-push-skip",
				heads: heads.map(({ head }) => head),
				selected: selected.length,
				recordTimestamps: priorPass,
			});
		} catch (error) {
			console.warn(
				`[pre-push] could not log the skip; continuing: ${error instanceof Error ? error.message : error}`,
			);
		}
		console.log(
			`[pre-push] ${heads.map(({ head }) => head.slice(0, 9)).join(", ")} already passed these ${selected.length} test file(s); skipping build and tests.`,
		);
		return 0;
	}

	// The record exists before any build/self-scan work can fail. A later write
	// replaces this provisional observation with the preparation or test result.
	writeHeadRecords(heads, {
		selected: selectedRecords,
		passed: 0,
		failed: 0,
		skipped: 0,
		vitestExitCode: null,
		wallTimeMs: 0,
		outcome: "tests-not-started",
	});

	let preparationFailure = null;
	// knip deletes the compiled twins it would otherwise read, so it runs before
	// the build that recreates them, and not on a tree nobody will rebuild.
	if (!skipBuild && changed?.some((file) => KNIP_INPUT.test(file))) {
		try {
			console.log("[pre-push] running knip...");
			runInherit("npm", ["run", "knip"], { needsShimShell: true });
		} catch (error) {
			preparationFailure = { outcome: "knip-failed", error };
		}
	}
	if (skipBuild) {
		console.log(
			"[pre-push] build already completed; skipping duplicate build.",
		);
	} else {
		try {
			console.log("[pre-push] building...");
			runInherit("npm", ["run", "build"], { needsShimShell: true });
		} catch (error) {
			preparationFailure = { outcome: "build-failed", error };
		}
		if (!preparationFailure) {
			const staleDist = findStaleDistFiles(process.cwd());
			if (staleDist.length > 0) {
				try {
					console.log(
						`[pre-push] dist/ missing or stale (${staleDist.map(({ output }) => output).join(", ")}); running npm run build:dist...`,
					);
					runInherit("npm", ["run", "build:dist"], {
						needsShimShell: true,
					});
				} catch (error) {
					console.error(
						"[pre-push] dist build failed; run `npm run build:dist` to rebuild dist/.",
					);
					preparationFailure = { outcome: "build-failed", error };
				}
			}
		}
		if (!preparationFailure) {
			try {
				// #3886: the self-scan imports compiled `clients/` modules, so it
				// must follow the build.
				console.log("[pre-push] running ast-grep self-scan...");
				runInherit("npm", ["run", "astgrep:self-scan"], {
					needsShimShell: true,
				});
			} catch (error) {
				preparationFailure = { outcome: "self-scan-failed", error };
			}
		}
	}
	if (preparationFailure) {
		writeHeadRecords(heads, {
			selected: selectedRecords,
			passed: 0,
			failed: 0,
			skipped: 0,
			vitestExitCode: null,
			wallTimeMs: 0,
			outcome: preparationFailure.outcome,
		});
		throw preparationFailure.error;
	}

	if (changed === null || changed.length === 0 || selected.length === 0) {
		const status =
			changed === null
				? "selection unavailable; build-only"
				: changed.length === 0
					? "no TypeScript changes; build-only"
					: "no matches; build-only";
		console.log(`[pre-push] ${status} pass complete.`);
		writeSelectionSummary({
			changedCount: changed?.length ?? 0,
			selectedCount: 0,
			totalBeforeCap,
			status,
			excludedCiOnly,
			history,
		});
		writeHeadRecords(heads, {
			selected: selectedRecords,
			passed: 0,
			failed: 0,
			skipped: 0,
			vitestExitCode: null,
			wallTimeMs: 0,
			outcome: "build-only",
		});
		return 0;
	}

	writeSelectionSummary({
		changedCount: changed.length,
		selectedCount: selected.length,
		totalBeforeCap,
		status: capped
			? `cap exceeded (${MAX_SELECTED_TESTS}); ${describeCappedKeep(selectionReasons, selected)}`
			: "selected",
		excludedCiOnly,
		history,
	});

	console.log(
		`[pre-push] running ${selected.length} targeted test file(s) for ${changed.length} changed source file(s):`,
	);
	for (const test of selected) console.log(`  - ${test}`);

	const before = treeSnapshot();
	if (lifecycle.controller.signal.aborted) return 1;
	const result = await runTargetedTests(selected, lifecycle);
	const { code, lockTimeout, error } = result;
	const outcome = error
		? "tests-runner-failed"
		: lockTimeout
			? "tests-lock-timeout"
			: code === 0
				? "tests-complete"
				: "tests-failed";
	writeHeadRecords(
		heads,
		{
			selected: selectedRecords,
			passed: result.passed,
			failed: result.failed,
			skipped: result.skipped,
			vitestExitCode: code,
			wallTimeMs: Math.round(result.wallTimeMs),
			outcome,
		},
		before,
	);
	if (lockTimeout) {
		const waitedMs = Number(lockTimeout[1]);
		const holder = lockTimeout[2];
		const lockPath = getLockPath();
		const logPath = path.join(path.dirname(lockPath), "pre-push.log");
		if (process.env.PI_LENS_PREPUSH_LOCK_SKIP === "1") {
			// The opt-out is a decision, so it leaves a durable trace beside the
			// lock (#3717): stderr scrolls away, the push does not. The lock
			// directory exists: the wrapper just waited on a file inside it.
			appendPrePushLog(logPath, {
				event: "lock-skip",
				waitedMs,
				holder,
				lockPath,
				selected: selected.length,
			});
			console.error(
				`[pre-push] WARNING: PI_LENS_PREPUSH_LOCK_SKIP=1 opted out of the targeted test run after ${waitedMs / 1000} s (${holder}); the push is ungated, recorded in ${logPath}, and CI remains the real gate.`,
			);
			return 0;
		}
		// A slot block names no PID and its stuck file is a slot file, not the
		// exclusive lock (#3839 review B).
		const blockedFile = /shared slot\(s\)/.test(holder)
			? getSlotPath(lockPath, "N")
			: lockPath;
		console.error(
			`[pre-push] test lock busy after ${waitedMs / 1000} s (${holder}); push blocked. Lock file: ${blockedFile}. Wait and push again (to wait longer: PI_LENS_TEST_LOCK_TIMEOUT_MS=600000 git push); if it names a PID that is not a test run, delete the lock file. To push without the targeted run: PI_LENS_PREPUSH_LOCK_SKIP=1 git push (recorded in ${logPath}; CI remains the gate).`,
		);
		return 1;
	}
	if (error) {
		console.warn(
			`[pre-push] could not run targeted tests (${error.message}); push blocked.`,
		);
		return 1;
	}
	return code;
}

// Only run the CLI when this file is the entry point — not when a test
// imports it to exercise selectTargetedTests/etc. directly. The symlink-safe,
// fail-closed check is with-test-lock.mjs's `isEntryPoint` (#4086).
if (isEntryPoint(import.meta.url)) {
	main()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error) => {
			console.error(
				`[pre-push] ${error instanceof Error ? error.stack || error.message : error}`,
			);
			process.exitCode = 1;
		});
}
