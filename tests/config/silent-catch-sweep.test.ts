/**
 * #4596 — every `catch` handler in the shipped trees either publishes a
 * record for the failure it swallows or states, in a comment, why it needs
 * none.
 *
 * ## The recurrence this guards
 *
 * AGENTS.md shape 31 ("pull-only observability"). The 2026-10-18 audit of 53
 * merged `fix` PRs found four live instances of the same shape shipped in one
 * week: `clients/out-of-band-changes.ts`'s `catch { continue; }` published
 * `deleted: 1` for a file that still existed, `clients/lsp/implicit-scope.ts`'s
 * `catch { return "unknown" }` graded an unreadable module with no row at all,
 * `index.ts`'s `.catch(() => {})` dropped a failed root deregistration, and
 * `clients/lsp/index.ts`'s `.catch(() => {})` left `lsp_touch_file` reporting
 * `failureKind: "success"` for a rejected `didSave`. Each PR's `Observability`
 * section was present and each said the arm was covered. Nothing could have
 * told a reviewer that adding the next silent `catch` was a defect, and no
 * detector saw the population: the tree has row-shaped sweeps for stream
 * handlers, socket listeners and worker messages, and none for `catch`.
 *
 * ## The rule (tests/support/silent-catch-scan.ts)
 *
 * A `catch` clause of a `try`, a `.catch(…)` handler in any spelling
 * (`.catch`, `["catch"]`, `` [`catch`] ``, and the second argument of `.then`),
 * is judged on EVERY path the failure can take: `recorded` only when a record
 * seam (`record…`, `log…`, `increment…` — the repo's logger convention) runs at
 * the handler's top level and before any exit, `rethrows` only when a
 * top-level `throw` runs with no `return`/`continue`/`break` anywhere in the
 * handler, `declared-none` when a `none: <reason>` comment sits inside the
 * handler actually judged (its body, never a sibling argument, the catch
 * parameter or a nested closure the failure cannot reach) or on the line just
 * above it when the handler starts its own line, `silent` otherwise, and `unclassified` (a hard failure, never a
 * skip) when a handler or a statically string-valued key is not a form the
 * scan can follow. An indirect reach of a rejection member
 * (`.catch.call`/`.apply`/`.bind`, a binding of `p.catch` that is then called)
 * is a site too, and `unclassified`: the scan cannot tell which argument is
 * the handler, and shape 69 forbids dropping it. A conditional record or a
 * conditional rethrow leaves the other path swallowing, so it is `silent`.
 * The detector's own state table, one named case per row, is
 * `tests/support/silent-catch-scan.test.ts`.
 *
 * ## Scope
 *
 * The sweep scans `clients/`, `mcp/`, `tools/` and `index.ts`: 529 files and
 * 1,334 `catch` handlers (including seven unresolved delegations), the shipped runtime. Two populations are outside it
 * by decision: `scripts/` (the repo's own gates, ~515 silent handlers in 184
 * files, its own baseline and its own round: #4607) and `tests/` (fixtures and
 * doubles, where a swallow is the fixture's job). A new scope is a new row in
 * this table, never a silent widening.
 *
 * ## The baseline
 *
 * The population this rule finds today predates it: 1,188 handlers across 247
 * files swallow by design or by history, and rewriting them is not this
 * change. Each file's silent count AND the set of its handlers' sites are
 * pinned together, so a NEW silent handler reds, a silent handler in a new
 * file reds as unlisted, and converting one to a record reds as stale until
 * the row is re-pinned.
 *
 * A site is `form@enclosing`: the handler's form and the named functions and
 * classes around it, outermost first (`Class.method`, `<module>`), and a row
 * pins the 16-hex
 * digest of the file's sorted keys. A count alone stays level when one silent
 * handler is added and another is removed or spent on a `none:` line (AGENTS.md
 * shape 36, #4603 F3), and the set reds that swap whenever the two sit in
 * different functions or forms. Until #6207 the row pinned a hash of the
 * handlers' text instead, which moved whenever any admitted handler was
 * edited, so a change that only touched a handler re-pinned it; the keys move
 * only when a handler changes function, form or number. Named residual: a swap
 * inside one function and one form (spend one catch there, add another there)
 * keeps the keys level. The classifier (below, and
 * `tests/support/silent-catch-scan.test.ts`) still judges every handler on
 * every path.
 *
 * `PRE_RULE` is the one honest admission for a file this change did not read
 * handler by handler: it says the set may not change and claims nothing about
 * each handler. The four rows with their own text are files where a reader
 * knows better than the class. The registry only shrinks — this change deleted
 * `clients/lsp/implicit-scope.ts`'s row entirely (five records added), took one
 * from `index.ts` and one from `clients/out-of-band-changes.ts` (which also
 * turned one into a `none:` line), retired `clients/atomic-write.ts`'s row
 * (four `none:` lines), and re-pinned the population the stricter path rule
 * found: a handler with a conditional record or a conditional `throw` is
 * `silent`, not `recorded`/`rethrows` (#4603 review F1).
 *
 * Re-pin from this file's own census: `PI_LENS_PRINT_PINS=1` on this suite
 * prints the rows to paste, with each file's silent line numbers as a comment.
 * Re-pin only downward; a row that must grow needs the reason stated here.
 */
import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
} from "../support/sweep-kit.js";
import {
	type CatchSite,
	scanSilentCatches,
} from "../support/silent-catch-scan.js";
import { currentPeakRssMb, reportPeakRss } from "../support/worker-peak-rss.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** The trees the shipped runtime lives in, as #4596 scopes it. */
const SHIPPED_TREES = ["clients", "mcp", "tools"];

interface Admission {
	/** How many silent handlers this file is admitted to hold. */
	silent: number;
	/**
	 * 16 hex of the sorted `form@enclosing` keys of the admitted set. A count
	 * alone stays level when one silent handler is added and another is removed
	 * or spent on a `none:` line, so the set is pinned too (AGENTS.md shape 36,
	 * #4603 F3). Unlike a hash of the handler text it ignores line moves and
	 * body edits, so only a handler's move between functions re-pins it.
	 */
	sites: string;
	/** Why those handlers need no record. */
	reason: string;
}

/**
 * The admission for a file this change did not read handler by handler: the
 * count is pinned and may not grow, and the row claims nothing more.
 */
const PRE_RULE =
	"pre-#4596 population admitted at its pinned count; it may not grow, a shrink re-pins it, and this row makes no claim that each handler is harmless";

const SHARP_INSTALL_STAMP =
	"the install-stamp reads: an unreadable lockfile or a root that cannot be listed answers `-`, which the stamp reader takes as no install change; the declaration walk's own unreadable subtree and unreadable file ARE recorded (`lsp-declaration-walk-unreadable`), and its absence races carry `none:` lines";

const SHARP_DID_SAVE =
	"the residual `didSave` gaps after #4575 (which made the rejected save record and retry once) belong to the open save-failure change (#4532); that round re-pins this row";

const SHARP_TOOL_RESULT =
	"this file's remaining silent handlers predate #4596; the prescan change (#4594, issue #4504) merged as `7b83505ad` and left the set unchanged, so it is admitted at its pinned count rather than owned by an open round";

const SHARP_HOST =
	"the host adapter's best-effort shutdown and teardown arms; the one this change fixed (`deregisterInstanceRoot`'s `.catch`) now records through `recordRootDeregistrationFailure`. Several others record through `surfaceHandlerCrash` or a stale-ctx rethrow plus `recordDegradationOnce`, which this scan cannot follow, so they are pinned here";

/**
 * The population on the merge of `origin/master` (`d7f85d909`) and this change,
 * one row per file: 1,188 silent handlers in 247 files, each row pinned by
 * count. Shrink only.
 */
const BASELINE: Readonly<Record<string, Admission>> = {
	"clients/actionable-warnings.ts": {
		silent: 3,
		sites: "09f2f38c8d623ac8",
		reason: PRE_RULE,
	}, // :1177, :1360, :2302 (#5983 removed the two catch-to-empty readers, #6382 the history append)
	"clients/advisory-provenance.ts": {
		silent: 3,
		sites: "9b103100799abbd8",
		reason: PRE_RULE,
	}, // :71, :92, :218 (#5932: `statFindingPath` moved to the kernel, with a `none:` line)
	"clients/agent-nudge.ts": {
		silent: 3,
		sites: "539b07ee3a06fd20",
		reason: PRE_RULE,
	}, // :579, :583, :636
	"clients/analysis-root.ts": {
		silent: 1,
		sites: "982e4bf7cbf8077f",
		reason: PRE_RULE,
	}, // :50 (2 -> 1, #4689: `realPathOrResolved` folded onto path-utils)
	"clients/ast-grep-client.ts": {
		silent: 5,
		sites: "ec522761bb6631ba",
		reason: PRE_RULE,
	}, // :486, :596, :632, :637, :684
	"clients/ast-grep-rule-manager.ts": {
		silent: 1,
		sites: "54a08f6d72aa7d4b",
		reason: PRE_RULE,
	}, // :32 (2 -> 1, #6385: loadRuleDescriptions logs once through logFailure)
	"clients/atomic-write-staging.ts": {
		silent: 4,
		sites: "bb106e5526ae98ce",
		reason: PRE_RULE,
	}, // :50, :74, :79, :82
	"clients/bash-file-access.ts": {
		silent: 3,
		sites: "4aa53419cd2e78be",
		reason: PRE_RULE,
	}, // :505, :707, :729
	"clients/biome-client.ts": {
		silent: 1,
		sites: "d90cdd04fabeed32",
		reason: PRE_RULE,
	}, // :429
	"clients/blocker-freshness.ts": {
		silent: 13,
		sites: "6432acf3c0a3df12",
		reason: PRE_RULE,
	}, // :347, :378, :510, :559, :571, :663, :683, :773, :782, :932, :1161, :1176, :1448
	"clients/blocker-past-eof.ts": {
		silent: 2,
		sites: "af86a288f036c330",
		reason: PRE_RULE,
	}, // :125, :186
	"clients/bootstrap.ts": {
		silent: 4,
		sites: "7cf51248a91303a4",
		reason: PRE_RULE,
	}, // :237, :263, :275, :654
	"clients/bounded-pid-file-lock.ts": {
		silent: 13,
		sites: "c256fc125f1d6a16",
		reason: PRE_RULE,
	}, // :74, :90, :106, :140, :149, :152, :186, :202, :205, :327, :338, :349, :425
	"clients/bounded-telemetry.ts": {
		silent: 2,
		sites: "b0e314fcadab6e95",
		reason: PRE_RULE,
	}, // :304, :337
	"clients/build-identity.ts": {
		silent: 2,
		sites: "35cf89532680ae6c",
		reason: PRE_RULE,
	}, // :73, :81
	"clients/bundled-resource-health.ts": {
		silent: 1,
		sites: "be5dd3360d91fd1f",
		reason: PRE_RULE,
	}, // :61
	"clients/cache-manager.ts": {
		silent: 4,
		sites: "b6c55271453bb7af",
		reason: PRE_RULE,
	}, // :334, :405, :472, :486
	"clients/cache-observability.ts": {
		silent: 10,
		sites: "3f46a1db05367c25",
		reason: PRE_RULE,
	}, // :589, :1118, :1143, :1163, :1648, :1658, :1711, :1736, :1949, :2246
	"clients/cache/rule-cache.ts": {
		silent: 5,
		sites: "bb9cb7182a148f24",
		reason: PRE_RULE,
	}, // :160, :176, :191, :198, :210
	"clients/call-graph.ts": {
		silent: 2,
		sites: "02050d1a4123b5fa",
		reason: PRE_RULE,
	}, // :728, :1122
	"clients/child-unref.ts": {
		silent: 4,
		sites: "5b3e0cc2b4626e61",
		reason: PRE_RULE,
	}, // :50, :185, :200, :207
	"clients/codebase-model.ts": {
		silent: 2,
		sites: "78e8593b696101c4",
		reason: PRE_RULE,
	}, // :214, :244
	"clients/collateral-test-role.ts": {
		silent: 1,
		sites: "ae0979ad42695e69",
		reason: PRE_RULE,
	}, // :37
	"clients/complexity-client.ts": {
		silent: 2,
		sites: "c1c06c7bab806166",
		reason: PRE_RULE,
	}, // :524, :537
	"clients/config-core/normalize.ts": {
		silent: 1,
		sites: "af7e32cde2c278de",
		reason: PRE_RULE,
	}, // :144
	"clients/config-core/resolve.ts": {
		silent: 2,
		sites: "708653aa38bfa88e",
		reason: PRE_RULE,
	}, // :82, :108
	"clients/config-core/schema.ts": {
		silent: 1,
		sites: "04cba1e20c9d8d0f",
		reason: PRE_RULE,
	}, // :211
	"clients/config-locations.ts": {
		silent: 2,
		sites: "a65a2fc73147ea76",
		reason: PRE_RULE,
	}, // :292, :379
	"clients/content-stamp.ts": {
		silent: 1,
		sites: "8104820465c2c437",
		reason:
			"the failure is the answer: the error code is the returned state (`unreadable:<code>`), which the caller compares",
	}, // :24, moved unchanged from runtime-tool-result.ts (#4483)
	"clients/dead-code-client.ts": {
		silent: 1,
		sites: "0e5c090f273cc987",
		reason: PRE_RULE,
	}, // :474
	"clients/deadline-utils.ts": {
		silent: 4,
		sites: "527a9da9efcb02ca",
		reason: PRE_RULE,
	}, // :95, :105, :106, :339
	"clients/debug-handles.ts": {
		silent: 1,
		sites: "60430f00006c6cc9",
		reason: PRE_RULE,
	}, // :184
	"clients/debug-heap.ts": {
		silent: 5,
		sites: "fad079c6b6d69e01",
		reason: PRE_RULE,
	}, // :119, :132, :144, :172, :183
	// The commit-gate absorb's probe catch records `late-primary-probe-failed`
	// (#6174 r14), so it is not a silent handler and the admission is master's.
	"clients/deferred-runner-blockers.ts": {
		silent: 1,
		sites: "a718091967b0e651",
		reason: PRE_RULE,
	}, // :716
	"clients/degradation-ledger.ts": {
		silent: 4,
		sites: "24acbff4c2fcea7d",
		reason: PRE_RULE,
	}, // :2018, :2037, :2088, :2389
	"clients/dependency-checker.ts": {
		silent: 3,
		sites: "3ec872891e380a88",
		reason: PRE_RULE,
	}, // :475, :822, :1161
	"clients/deps/ast-grep-napi.ts": {
		silent: 2,
		sites: "b09abe9d1108be20",
		reason: PRE_RULE,
	}, // :24, :38
	"clients/deps/web-tree-sitter.ts": {
		silent: 1,
		sites: "7c01d2a4bacf0a4c",
		reason: PRE_RULE,
	}, // :26
	"clients/diagnostic-dispositions.ts": {
		silent: 3,
		sites: "0056526d43cf3006",
		reason: PRE_RULE,
	}, // :449, :637, :1015
	"clients/diagnostic-line-freshness.ts": {
		silent: 5,
		sites: "fd4a4271e3b5081a",
		reason: PRE_RULE,
	}, // :239, :254, :343, :363, :400
	"clients/disk-change-subscribers.ts": {
		silent: 2,
		sites: "8087c3e254a7ac29",
		reason:
			"#4535 slice 2 moved both here verbatim from `clients/runtime-tool-result.ts`'s held-primary pass, and they are the same two best-effort reads they were there: a document whose disk bytes cannot be read is still a held document whose server view may be stale (the caller reports it as a target), and a primary send that throws is reported to the detector as `failed: true`, which is the row that surfaces it (`bash_write_primary_resync`, `opaque_mutation_head_moved`). Neither is a dropped failure: the first arms the delivery, the second is a classification the caller reads.",
	}, // :193, :207
	"clients/dispatch/dispatcher.ts": {
		silent: 6,
		sites: "e88c067ba98d90a9",
		reason: PRE_RULE,
	}, // :229, :235, :1201, :1927, :1935, :2192 (#5410 removed the hasTool probe's catch)
	"clients/dispatch/facts/file-content.ts": {
		silent: 1,
		sites: "7ec58c31ffa69a8a",
		reason: PRE_RULE,
	}, // :15
	"clients/dispatch/integration.ts": {
		silent: 4,
		sites: "7af29895df1e9666",
		reason: PRE_RULE,
	}, // 7 -> 4, #4483: three moved to seed-lanes.ts
	"clients/dispatch/seed-lanes.ts": {
		silent: 3,
		sites: "02ad5729238ddef5",
		reason: PRE_RULE,
	}, // moved unchanged from integration.ts (#4483); the late answer's failure is the `result` of its log row
	"clients/dispatch/pending-runner-findings.ts": {
		silent: 2,
		sites: "c38dc4b18062851d",
		reason: PRE_RULE,
	}, // :93, :104
	"clients/dispatch/rule-id-normalize.ts": {
		silent: 1,
		sites: "d83692fc4f46f8f9",
		reason: PRE_RULE,
	}, // :20
	"clients/dispatch/runners/ast-grep-napi.ts": {
		silent: 8,
		sites: "8fd91cd049d57fdf",
		reason: PRE_RULE,
	}, // :730, :803, :1277, :1357, :1467, :1484, :1492, :1499
	"clients/dispatch/runners/biome-check.ts": {
		silent: 1,
		sites: "7ec58c31ffa69a8a",
		reason: PRE_RULE,
	}, // :361
	"clients/dispatch/runners/cpp-check.ts": {
		silent: 1,
		sites: "766eb517557cede4",
		reason: PRE_RULE,
	}, // :69
	"clients/dispatch/runners/cue-vet.ts": {
		silent: 1,
		sites: "7ec58c31ffa69a8a",
		reason: PRE_RULE,
	}, // :395
	"clients/dispatch/runners/helm-render.ts": {
		silent: 5,
		sites: "d59f6a1c0dd381d9",
		reason: PRE_RULE,
	}, // :176, :248, :262, :711, :767
	"clients/dispatch/runners/lsp.ts": {
		silent: 2,
		sites: "391f3eb189232b0e",
		reason: PRE_RULE,
	}, // :302, :486
	"clients/dispatch/runners/oxlint.ts": {
		silent: 1,
		sites: "1af742bf2f3dfef6",
		reason: PRE_RULE,
	}, // :393
	"clients/dispatch/runners/psscriptanalyzer.ts": {
		silent: 1,
		sites: "1d9a24ddc4b286ef",
		reason: PRE_RULE,
	}, // :625
	"clients/dispatch/runners/spotbugs.ts": {
		silent: 3,
		sites: "22720a8339a9d894",
		reason: PRE_RULE,
	}, // :65, :77, :275
	"clients/dispatch/runners/tree-sitter.ts": {
		silent: 3,
		sites: "99292046b77db9b0",
		reason: PRE_RULE,
	}, // :74, :627, :717
	"clients/dispatch/runners/trivy-config.ts": {
		silent: 1,
		sites: "7ec58c31ffa69a8a",
		reason: PRE_RULE,
	}, // :236
	"clients/dispatch/runners/utils.ts": {
		silent: 1,
		sites: "f4171a74b7f7d5f4",
		reason: PRE_RULE,
	}, // :20
	"clients/dispatch/runners/utils/candidate-probe.ts": {
		silent: 1,
		sites: "c9e34de023cec67d",
		reason: PRE_RULE,
	}, // :102
	"clients/dispatch/runners/utils/runner-helpers.ts": {
		silent: 7,
		sites: "b6b2d5e26c2dcaf0",
		reason: PRE_RULE,
	}, // :416, :464, :588, :627, :841, :1518, :1880
	"clients/dispatch/runners/yaml-rule-parser.ts": {
		silent: 5,
		sites: "e2430659b97fd8d8",
		reason: PRE_RULE,
	}, // :159, :183, :223, :261, :357
	"clients/durable-store.ts": {
		silent: 1,
		sites: "b7b688c3f31d0242",
		reason: PRE_RULE,
	}, // :232 (#5983 removed readLocked's read-error-to-undefined catch)
	"clients/event-loop-hold.ts": {
		silent: 2,
		sites: "a61bed0f6824b4e0",
		reason: PRE_RULE,
	}, // :214, :240
	"clients/extension-log.ts": {
		silent: 3,
		sites: "1879f8774a1001a4",
		reason: PRE_RULE,
	}, // :399, :409, :491
	"clients/file-mutation-queue.ts": {
		silent: 1,
		sites: "e565938cd754236c",
		reason: PRE_RULE,
	}, // :103
	"clients/file-time.ts": {
		silent: 1,
		sites: "1bc0b1feeed30c27",
		reason: PRE_RULE,
	}, // :168 (2 -> 1, #5120: the write lock's swallow went with withLock)
	"clients/file-utils.ts": {
		silent: 8,
		sites: "b805f463286e06e4",
		reason: PRE_RULE,
	}, // :341, :361, :379, :383, :386, :513, :1010, :1455, :1764 (#4689 batch 8: dataDirCanonicalRoot's realpath-probe catch is gone with the probe; the adoption's handlers declare their none; 10 -> 9 #5417: detectFileChangedAfterCommand's read-back declares its none)
	"clients/fix-run-restore.ts": {
		silent: 10,
		sites: "e9a93574fc30c17a",
		reason: PRE_RULE,
	}, // :286, :355, :628, :641, :707, :741, :752, :763, :813, :865
	"clients/fix-worklog.ts": {
		silent: 3,
		sites: "7c9af142d300ba9f",
		reason: PRE_RULE,
	}, // :94, :111, :115
	"clients/format-service.ts": {
		silent: 1,
		sites: "a6c50ca34f5e2711",
		reason: PRE_RULE,
	}, // :245
	"clients/formatters.ts": {
		silent: 6,
		sites: "219693ee5303d429",
		reason: PRE_RULE,
	}, // :241, :262, :399, :876, :1923, :2523
	"clients/generated-artifacts.ts": {
		silent: 3,
		sites: "42d3ea4082d2dc12",
		reason: PRE_RULE,
	}, // :312, :318, :345
	"clients/generation-lock.ts": {
		silent: 9,
		sites: "70a33eb0d59b735d",
		reason: PRE_RULE,
	}, // :48, :64, :108, :143, :183, :206, :234, :273, :301
	"clients/git-guard.ts": {
		silent: 3,
		sites: "277542537880aaf9",
		reason: PRE_RULE,
	}, // :69, :908, :1432
	"clients/git-tracked-ignore.ts": {
		silent: 2,
		sites: "0eea6cb75bc99690",
		reason: PRE_RULE,
	}, // :108, :205
	"clients/gitleaks-client.ts": {
		silent: 5,
		sites: "91e0a53278489b60",
		reason: PRE_RULE,
	}, // :164, :274, :303, :325, :506
	"clients/govulncheck-client.ts": {
		silent: 3,
		sites: "ab7446856da8d97c",
		// `readJsonValues`' catch returns null, which `runScan` records (#6772).
		reason: PRE_RULE,
	}, // :146, :546, :678
	"clients/grammar-source.ts": {
		silent: 5,
		sites: "e0661a6c65e4f11e",
		reason: PRE_RULE,
	}, // :312, :318, :407, :478, :605
	"clients/gzip-stage-write.ts": {
		silent: 4,
		sites: "2672a6ff1eaa2102",
		reason: PRE_RULE,
	}, // :186, :299, :367, :371
	"clients/hashline-anchor.ts": {
		silent: 2,
		sites: "f35708de5aacbfb7",
		reason: PRE_RULE,
	}, // :425, :443
	"clients/inline-blocker-dispositions.ts": {
		silent: 1,
		sites: "efb15118db1a2d40",
		reason: PRE_RULE,
	}, // :92
	"clients/install-diagnostics.ts": {
		silent: 2,
		sites: "0e5bdc0ac8a00dd4",
		reason: PRE_RULE,
	}, // :63, :176
	"clients/host-tool-path.ts": {
		silent: 1,
		sites: "df65e19fbd8c254f",
		reason:
			"#6579 pi's lstat probe: the failure code is the answer (ENOENT is absent, any other stops on this spelling)",
	}, // namesEntry
	"clients/installer/download.ts": {
		silent: 2,
		sites: "d4d39028d4446f87",
		reason:
			"Both rejection callbacks call the typed download failure path, which removes the partial file and rejects the caller; the lexical sweep cannot follow that shared propagation helper.",
	},
	"clients/installer/index.ts": {
		silent: 47,
		sites: "b8e2a84d522599a4",
		reason: PRE_RULE,
	}, // :205, :210, :220, :231, :244, :301, :2365, :2709, :2805, :2940, :2952, :2978, :3324, :3372, :3407, :3419, :3541, :3564, :3586, :3756, :3858, :3954, :4113, :4121, :4830, :4883, :5074, :5114, :5606, :5641, :5808, :5825, :5851, :5882, :5885, :5891, :5907, :5950, :5951, :5954, :6047, :6134, :6235, :6242, :6475, :6498, :6602, :6611, :6626, :6630, :6732, :6768, :6806, :6924, :7083, :7153
	"clients/installer/managed-tool-refresh.ts": {
		silent: 4,
		sites: "bc0f2ce88e1d2e9a",
		reason: PRE_RULE,
	}, // :226, :235, :261, :468
	"clients/installer/move-into-place.ts": {
		silent: 1,
		sites: "d9016fe642af25cd",
		reason:
			"moveIntoPlace's catch rethrows the rename's own error or waits and tries again; the give-up records a degradation, which the lexical sweep cannot follow across the loop.",
	},
	"clients/instance-reaper.ts": {
		silent: 17,
		sites: "de5322a3debe24e4",
		reason: PRE_RULE,
	}, // :635, :641, :644, :667, :1355, :1362, :1482, :1555, :1614, :1619, :1643, :1659, :1763, :1786, :1807, :1810, :1840
	"clients/instance-registry-lock.ts": {
		silent: 3,
		sites: "f29ddf143fba2561",
		reason: PRE_RULE,
	}, // :59, :70, :81
	"clients/instance-registry-tail.ts": {
		silent: 1,
		sites: "21dab964436209b0",
		reason: PRE_RULE,
	}, // :58
	"clients/instance-registry.ts": {
		silent: 4,
		sites: "1926fad89c32584f",
		reason: PRE_RULE,
	}, // :261, :385, :400, :420, :1844
	"clients/io-bridge.ts": {
		silent: 3,
		sites: "4a8e7e7b55930893",
		reason: PRE_RULE,
	}, // :359, :474, :596 (5 -> 3, #6541: the delete facet's two went with its hand-written notification)
	"clients/json-cache-read.ts": {
		silent: 4,
		sites: "d5778b4b63af3c2e",
		reason: PRE_RULE,
	}, // :41, :44, :64, :67
	"clients/knip-client.ts": {
		silent: 5,
		sites: "fe15fe36010f8969",
		reason: PRE_RULE,
	}, // :606, :689, :857, :867, :1047
	"clients/language-profile.ts": {
		silent: 2,
		sites: "0ab5556bb62dc323",
		reason: PRE_RULE,
	}, // :161, :219
	"clients/ledger-bounds.ts": {
		silent: 1,
		sites: "b61f01797acb236b",
		reason: PRE_RULE,
	}, // :42
	"clients/lens-config.ts": {
		silent: 1,
		sites: "2ba9da25ab2a7e2c",
		reason: PRE_RULE,
	}, // :500
	"clients/log-cleanup.ts": {
		silent: 4,
		sites: "430437bc6866f3d2",
		reason: PRE_RULE,
	}, // :93, :168, :177, :335 (6 -> 4, #5707 r2: the dead cleanupOldLogs left with its two handlers)
	"clients/lsp-budget.ts": {
		silent: 1,
		sites: "f416a67ed92f17d9",
		reason: PRE_RULE,
	}, // :264
	"clients/lsp-document-symbols.ts": {
		silent: 1,
		sites: "aa3cc937a67430f2",
		reason: PRE_RULE,
	}, // :62
	"clients/lsp-mutation.ts": {
		silent: 2,
		sites: "6b208df94260aef7",
		reason: PRE_RULE,
	}, // :546, :598
	"clients/lsp/aggregation.ts": {
		silent: 1,
		sites: "6ee390a8e1f70391",
		reason: PRE_RULE,
	}, // :225
	"clients/lsp/collect-file.ts": {
		silent: 1,
		sites: "4bcfbbaac834a9ef",
		reason: PRE_RULE,
	}, // #6758: moved unchanged from tools/lsp-diagnostics.ts
	"clients/lsp/path-scope.ts": {
		silent: 3,
		sites: "ecd8f48424b0befe",
		reason: PRE_RULE,
	}, // #6758: moved unchanged from tools/lsp-diagnostics.ts
	"clients/lsp/client-registry.ts": {
		silent: 7,
		sites: "87d3431cc7f32995",
		reason: PRE_RULE,
	}, // :513, :823, :813, :860, :1120, :1624, :1941
	// #6247 slice 3: the workspace/applyEdit handler's catch moved to
	// edits.ts's `answerWorkspaceEdit`; client.ts's row dropped it and
	// edits.ts's gained it, so the total is unchanged.
	// #6162: the document pull's late-rejection catch moved into
	// `recordLatePullRejection`, so the total is unchanged.
	"clients/lsp/capability-detection.ts": {
		silent: 2,
		sites: "0b7d162c3851e2fd",
		reason: PRE_RULE,
	},
	"clients/lsp/client.ts": {
		silent: 24,
		sites: "99634dc31aec7d02",
		reason: PRE_RULE,
	}, // 25 -> 24 (#6758): the pull-diagnostics handler moved to pull.ts.
	// 26 -> 25 (#6758): the notify queue's catch moved to
	// document-notify-queue.ts, so the total is unchanged.
	// 29 -> 28 (#6758): the workspace pull and its catch are deleted.
	// 28 -> 26 (#6758): the two rename-filter catches moved to
	// capability-detection.ts, so the total is unchanged.
	// 30 -> 29 (#6233 r3): toWirePosition converts from the sent-content binding and no longer catches a disk read; :1940, :2003, :2071, :2078, :2166, :4161, :4711, :4735, :4781, :6348, :6624, :6847, :7096, :7355, :7430, :7444, :7735, :7867, :7891, :7983, :8063, :8194, :9475, :9484, :9495, :9635, :9643, :9919, :9944
	"clients/lsp/config.ts": {
		silent: 1,
		sites: "051064a1fb42cbcc",
		reason: PRE_RULE,
	}, // :984
	"clients/lsp/created-import-targets.ts": {
		silent: 2,
		sites: "2b4944c850125814",
		reason: PRE_RULE,
	}, // :118, :174
	"clients/lsp/diagnostic-binding.ts": {
		silent: 2,
		sites: "9cdbac74ede06198",
		reason: PRE_RULE,
	}, // :620, :634
	// 7 (#6758): the two catches of `resyncHeldPrimaries`, moved from index.ts.
	"clients/lsp/document-notify-queue.ts": {
		silent: 1,
		sites: "90880f50dd5c506f",
		reason: PRE_RULE,
	},
	"clients/lsp/document-drift.ts": {
		silent: 7,
		sites: "3c4ec135bb3c79b1",
		reason: PRE_RULE,
	}, // :600, :686, :701, :751, :785, :1381, :1441
	"clients/lsp/edits.ts": {
		silent: 3,
		sites: "2d710c456b4f8b44",
		reason: PRE_RULE,
	}, // :1317, :1349, :1796
	// 42, re-pinned (#3734 r3, #5216): the willRenameFiles timeout result and
	// diagnostic timeout classification moved later handlers without changing
	// the admitted population.
	// (:7890) now returns its own failed flag; no handler added or removed.
	// 41, re-pinned (#5306 r4): the #832 warm-up's capability catch moved into
	// touchFile's `isSilentOnCleanServer` closure and now declares `none:`.
	// #5911 folds the probe's separate rejection arm into its existing catch.
	// R2 records rejected probe ends; its catch leaves the silent population.
	// 37 (#6015 r2): the #707 sync racer is gone, and with it its catch that
	// parked on a failure and the settle mark that took the phase's rejection.
	// The confirm awaits the sync, then on a failure the push wait, whose
	// rejection now reaches the touch as `await pushWait` did before #707.
	// 35 (#6055): the #799 and #814 clean-confirm gates' liveness `.catch(() =>
	// false)` handlers are gone; both now ping through `judgeSilence`, whose
	// probe records a throw as `lsp-liveness-probe-failed`.
	// 30 (#6235): the pacer's four handlers and touchFile's write-rejection
	// catch moved, unchanged, to clients/lsp/aux-notify-pacer.ts (its row
	// below).
	// 20 (#6236): the workspace sweep's ten pre-existing silent catches moved,
	// unchanged, to clients/lsp/workspace-sweep.ts (its row below).
	// 21 (#4535): `isGone` answers false for a path it cannot stat, so a file
	// this process cannot read is never sent to a server as deleted.
	// 19 (#6165): touchFile's clean-confirm gates share one catch, in
	// wait-policy/silence-gate.ts, and it declares `none:`.
	// 11 (#6758): the two catches of `resyncHeldPrimaries` moved to
	// clients/lsp/document-drift.ts.
	// 13 (#6758): the three rename catches moved to clients/lsp/rename-file.ts.
	// 16 (#6758): the catches of `documentIsOpenOn`, `announceCreatedFiles` and
	// `syncClosedFiles` moved, unchanged, to clients/lsp/file-changes.ts (its row below).
	// 11 (#6758): same handlers; touchFile's steps now loop over one record per
	// server, so two of them have new site names.
	// 5 (#6758): the six handlers of the wait moved, unchanged, to
	// clients/lsp/touch-wait.ts (its row below).
	"clients/lsp/touch-wait.ts": {
		silent: 6,
		sites: "dc11ca9d20d2f39a",
		reason: SHARP_DID_SAVE,
	},
	"clients/lsp/index.ts": {
		silent: 5,
		sites: "430abfe7d39857cb",
		reason: SHARP_DID_SAVE,
	},
	// #6235: moved from clients/lsp/index.ts with the pacer: the drain
	// barrier's floating-rejection guard and its ping catch, the wedge
	// timer's failed-decision fallback, the demoted client's shutdown, and
	// the write-rejection catch `write` took over from touchFile.
	"clients/lsp/aux-notify-pacer.ts": {
		silent: 5,
		sites: "51ff351dcb42372f",
		reason: PRE_RULE,
	},
	"clients/lsp/file-changes.ts": {
		silent: 3,
		sites: "1785bd11044ec410",
		reason: PRE_RULE,
	},
	// #6758: the catches of `renameFile`, `runRenameNotify` and
	// `destinationUriPreservingSpelling`, moved unchanged from index.ts.
	// #6758: client.ts's pull handler and diagnostic-evidence.ts's
	// abandoned-pull release, moved with the pull owner; both rows dropped one.
	"clients/lsp/pull.ts": {
		silent: 2,
		sites: "ba489a7120222ba9",
		reason: PRE_RULE,
	},
	"clients/lsp/rename-file.ts": {
		silent: 3,
		sites: "661dd8ea5e10d6c7",
		reason: PRE_RULE,
	},
	"clients/lsp/jvm-runtime.ts": {
		silent: 1,
		sites: "e067396429f5e46f",
		reason: PRE_RULE,
	}, // :65
	"clients/lsp/launch.ts": {
		silent: 5,
		sites: "5325a99718f29f5e",
		reason: PRE_RULE,
	}, // #5699 removes stopLSP and its three silent handlers.
	"clients/lsp/lombok.ts": {
		silent: 6,
		sites: "7595faa34a90381e",
		reason: PRE_RULE,
	}, // :18, :28, :81, :100, :124, :132
	"clients/lsp/missing-modules.ts": {
		silent: 1,
		sites: "4e3deff8c7f9f4e5",
		reason:
			"#6541: a Rust file that cannot be read may hold the `mod` line, so the module reads as declared and the answer as unconfirmed; the touch reports that with the module's path.",
	}, // :87
	"clients/lsp/ruby-drive-dirs.ts": {
		silent: 2,
		sites: "c6b6f7c48f5f1b86",
		reason: PRE_RULE,
	}, // :57, :79
	// #277: clients/lsp/server.ts's 22 rows moved, unchanged, into the four
	// modules split from it (7 + 4 + 1 + 10).
	"clients/lsp/server-launch.ts": {
		silent: 6,
		sites: "1ffe6088b171dc48",
		reason: PRE_RULE,
	}, // :194, :538, :727, :871, :1003, :1250
	"clients/lsp/server-roots.ts": {
		silent: 4,
		sites: "d78f45e527c157b9",
		reason: PRE_RULE,
	}, // :168, :359, :751, :773
	"clients/lsp/servers/typescript.ts": {
		silent: 10,
		sites: "20b23741bcaea555",
		// 27 -> 22 (#5980): the five package.json reads (`typescriptVersionForTsc`,
		// `findTsserverPath`, `findTypeScriptNativeAlias`, `findNativeTypeScriptLsp`,
		// `findEffectTsgoLsp`) answer through `readProjectJsonAsync`'s status.
		// 30 -> 27 (#5814): the three `stat` catches of the extension-bounded walk
		// and the agent-level marker read fold onto the shared marker probe.
		// 28 -> 30 (#4914): `findEffectTsgoLsp` answers `undefined` for an absent or
		// unreadable `@effect/tsgo` manifest and skips a missing bin candidate, the
		// same shape as `findNativeTypeScriptLsp`'s probe; either way the launch
		// falls back to the native `tsc`, whose own session-start line names it.
		// (Counts before #277 are of clients/lsp/server.ts.)
		reason: PRE_RULE,
	}, // :98, :205, :222, :240, :271, :298, :311, :466, :508, :648
	"clients/lsp/service-singleton.ts": {
		silent: 1,
		sites: "7d0bee10e7a00009",
		reason: PRE_RULE,
	}, // :50
	"clients/lsp/tsserver-sync.ts": {
		silent: 2,
		sites: "3fb2bc82a4c886c4",
		reason: PRE_RULE,
	}, // :308, :446
	"clients/lsp/wait-policy/strategies.ts": {
		silent: 1,
		sites: "8a4a7470f971258d",
		reason: PRE_RULE,
	}, // :73
	"clients/lsp/workspace-diagnostics-cache.ts": {
		silent: 5,
		sites: "3b4e106aa5bc25d1",
		reason: PRE_RULE,
	}, // :370, :531, :548, :565, :1119
	"clients/lsp/workspace-sweep-hold.ts": {
		silent: 1,
		sites: "d22f4547ada55858",
		reason: PRE_RULE,
	}, // :79
	// #6236: moved unchanged from clients/lsp/index.ts with WorkspaceSweep
	// (30 -> 20 in index.ts, 10 here; net total unchanged).
	// 10 -> 8 (#6758): the workspace pull's two catches are deleted.
	"clients/lsp/workspace-sweep.ts": {
		silent: 8,
		sites: "1fb5577e5f5e35ac",
		reason: PRE_RULE,
	},
	"clients/mcp/analyze.ts": {
		silent: 3,
		sites: "417a45323e5a82b8",
		reason: PRE_RULE,
	}, // :275, :293, :340 (4 -> 3, #6776: the word-index update's catch left with the block)
	"clients/mcp/ipc.ts": {
		silent: 6,
		sites: "b22e4a1cef948ecb",
		reason: PRE_RULE,
	}, // :207, :382, :630, :696, :743, :922
	"clients/mcp/review.ts": {
		silent: 1,
		sites: "028956a451eafa1d",
		reason: PRE_RULE,
	}, // :92
	"clients/mcp/session.ts": {
		silent: 1,
		sites: "fbcc7c4611c26cb0",
		reason: PRE_RULE,
	}, // :583 (#6776: the same catch, now in addWholeFilesToWorklist)
	"clients/memory-sampler.ts": {
		silent: 2,
		sites: "3c6855cadbc19a45",
		reason: PRE_RULE,
	}, // :77, :387
	"clients/metrics-history.ts": {
		silent: 1,
		sites: "48f492597f631e08",
		reason: PRE_RULE,
	}, // :112
	"clients/module-report-lsp.ts": {
		silent: 3,
		sites: "0698acb04ed0807e",
		reason: PRE_RULE,
	}, // :135, :184, :191
	"clients/module-report.ts": {
		silent: 5,
		sites: "34745bf8c88eed9f",
		reason: PRE_RULE,
	}, // :558, :1993, :2057, :2721, :3037
	"clients/mutation-attribution.ts": {
		silent: 2,
		sites: "62cf9d3e0f20de1d",
		reason: PRE_RULE,
	}, // :227, :442
	"clients/mutation-bridge.ts": {
		silent: 2,
		sites: "85526985cc761f4f",
		reason: PRE_RULE,
	}, // :594, :624
	"clients/ndjson-logger.ts": {
		silent: 12,
		sites: "f98839e8c29a9c5b",
		reason: PRE_RULE,
	}, // :64, :479, :486, :605, :632, :675, :694, :822, :829, :880, :888, :1001
	"clients/observed-mutation-sources.ts": {
		silent: 4,
		sites: "954b8b4ebaf80f49",
		reason: PRE_RULE,
	}, // :63, :68, :74, :99
	"clients/observed-mutation.ts": {
		silent: 8,
		sites: "63dc9ef8c2ee41e5",
		reason: PRE_RULE,
	}, // :459, :581, :633, :978, :1318, :1356, :1424, :1430
	"clients/opaque-mutation-scan.ts": {
		silent: 3,
		sites: "39a056258b4334cb",
		reason: PRE_RULE,
	}, // :224, :257, :843
	"clients/opengrep-client.ts": {
		// 3 -> 2 (#5411): its report-directory cleanup moved into the shared
		// lifecycle, which carries its own admitted row.
		silent: 2,
		sites: "37ebb9be79a07395",
		reason: PRE_RULE,
	}, // :352, :411
	"clients/out-of-band-changes.ts": {
		silent: 3,
		sites: "d6b7074c6b6f2835",
		reason: SHARP_INSTALL_STAMP,
	}, // :450, :489, :677 (#6637: walkScope unreadable dir still reports)
	"clients/own-rules-limit.ts": {
		silent: 1,
		sites: "d45a83f778becf50",
		reason:
			"#6911: a file that cannot be stat'd is not too large; the reader that opens it records what it is",
	}, // :37
	"clients/package-manager.ts": {
		silent: 1,
		sites: "916b28a100745a49",
		reason: PRE_RULE,
	}, // :658
	"clients/partial-edit-apply.ts": {
		silent: 1,
		sites: "d16f88615dab531f",
		reason: PRE_RULE,
	}, // :277 (3 -> 1, #5120: the partial-apply writer and its catches are gone)
	"clients/path-birth.ts": {
		silent: 1,
		sites: "b5b300a8c9e0a6ae",
		reason: PRE_RULE,
	}, // :97
	"clients/path-utils.ts": {
		silent: 6,
		sites: "09e623a0d74ca66c",
		reason: PRE_RULE,
	}, // :323, :334, :340, :1164, :1758, :2014 (9 -> 8, #4689: the identity walk's catch is a `none:` line; 8 -> 6, #5970: uriToPath and uriToDiskPath share decodeFileUri, whose catch is a `none:` line)
	"clients/performance-report.ts": {
		silent: 3,
		sites: "798497f0e7b748ec",
		reason: PRE_RULE,
	}, // :356, :372, :376
	"clients/persistent-reverify.ts": {
		silent: 3,
		sites: "d33c6f2be8942bfd",
		reason: PRE_RULE,
	}, // :130, :204, :233
	"clients/pipeline.ts": {
		silent: 10,
		sites: "40c29a49a6151cfa",
		reason: PRE_RULE,
	}, // :194, :216, :877, :1520, :1550, :1621, :1847, :2203, :2357, :2767
	"clients/pre-edit-capture.ts": {
		silent: 1,
		sites: "672408191bf20ce1",
		reason: PRE_RULE,
	}, // :131 (#5616: the capture's catch moved here from runtime-tool-call.ts with `captureWriterSeeds`)
	"clients/process-snapshot.ts": {
		silent: 1,
		sites: "768a7d96f8691229",
		reason: PRE_RULE,
	}, // :598, :636
	"clients/project-changes.ts": {
		silent: 3,
		sites: "817800a4896ceeb8",
		reason: PRE_RULE,
	}, // :101, :171, :492 (9 -> 3, #5984; one moved from readProjectChanges into readLogRows)
	"clients/project-conventions.ts": {
		silent: 3,
		sites: "ddaf5c83d4466f0a",
		reason: PRE_RULE,
	}, // :50, :60, :167, :178
	"clients/project-diagnostics/cache.ts": {
		silent: 2,
		sites: "9621362bbb338510",
		reason: PRE_RULE,
	}, // :118, :137
	"clients/project-diagnostics/fresh-fetch.ts": {
		silent: 1,
		sites: "6cf7b61c1b254a84",
		reason: PRE_RULE,
	}, // :967
	"clients/project-diagnostics/scanner.ts": {
		silent: 5,
		sites: "c65a4ae9f111cec2",
		reason: PRE_RULE,
	}, // :264, :289, :323, :376, :427 (#6911 removed the ast-grep size stat)
	"clients/project-lens-config.ts": {
		silent: 2,
		sites: "66b197093fa5ab77",
		reason: PRE_RULE,
	}, // :503, :511
	"clients/project-report.ts": {
		silent: 3,
		sites: "950224e7e0178858",
		reason: PRE_RULE,
	}, // :795, :828, :840
	"clients/project-snapshot-persist-worker.ts": {
		silent: 1,
		sites: "26999063327acd74",
		reason: PRE_RULE,
	}, // :67
	"clients/project-snapshot.ts": {
		silent: 15,
		sites: "5908d5a088b6ed01",
		reason: PRE_RULE,
	}, // :520, :532, :573, :701, :1085, :1430, :1460, :1907, :1970, :2007, :2043, :2049, :2083, :2551, :2588
	"clients/python-environment.ts": {
		silent: 1,
		sites: "1121db07e56e2852",
		reason: PRE_RULE,
	}, // :86, :338
	"clients/quiet-window.ts": {
		silent: 2,
		sites: "c8949618b4f5a027",
		reason: PRE_RULE,
	}, // :176, :305
	"clients/read-expansion.ts": {
		silent: 1,
		sites: "287cff3748834186",
		reason: PRE_RULE,
	}, // :345
	"clients/read-guard-branch.ts": {
		silent: 3,
		sites: "8d698d3afe188f66",
		reason: PRE_RULE,
	}, // :76, :101, :104
	"clients/read-guard-tool-lines.ts": {
		silent: 1,
		sites: "2aba641d92cde318",
		reason: PRE_RULE,
	}, // :1085
	"clients/read-guard.ts": {
		silent: 10,
		sites: "9f53bb32862de912",
		reason: PRE_RULE,
	}, // :296, :383, :395, :565, :582, :870, :1894, :2606, :2641, :2900 (#5920:
	// 11 -> 10, the snapshot compare's handler left with its function)
	"clients/recent-touches.ts": {
		silent: 5,
		sites: "a65426ec4ca7ffeb",
		reason: PRE_RULE,
	}, // :129, :234, :277, :330, :360 (#5377: 6 -> 5, the shared record parse
	// carries a `none:` line for the corrupt-body arm the fold moved into it)
	"clients/resource-sampler.ts": {
		silent: 4,
		sites: "5b4f89ca49479ce0",
		reason: PRE_RULE,
	}, // :466, :611, :776, :828 (#6358 slice 5: shared POSIX usage snapshot
	// moved the four silent handlers)
	"clients/reverse-deps.ts": {
		silent: 2,
		sites: "8eac48f0b9c61c8f",
		reason: PRE_RULE,
	}, // :306, :343
	"clients/review-graph/builder.ts": {
		silent: 18,
		sites: "6b1a428d06869970",
		reason: PRE_RULE,
	}, // :1282, :1329, :1346, :1438, :2028, :2058, :2064, :2079, :2085, :2177, :2542, :2640, :2766, :2808, :3241, :5586, :5666, :6412 (#6617 removed a fallback read's handler)
	"clients/review-graph/git-identity.ts": {
		silent: 9,
		sites: "aa9bd11c27a7a5d4",
		reason: PRE_RULE,
	}, // :68, :88, :117, :132, :216, :229, :259, :273, :304
	"clients/review-graph/import-resolvers.ts": {
		silent: 3,
		sites: "bb6f98ea8f08ba13",
		reason: PRE_RULE,
	}, // :50, :58, :80, :454
	"clients/review-graph/tsconfig-paths.ts": {
		silent: 2,
		sites: "54ac4bacef111640",
		reason: PRE_RULE,
	}, // :263, :302 (#6726 moved the config stat into resolver-project-files.ts)
	"clients/review-graph/workspace-modules.ts": {
		silent: 3,
		sites: "97c6111e485bdea8",
		reason: PRE_RULE,
	}, // :423, :458, :469 (#6726 moved the folder listing into resolver-project-files.ts)
	"clients/ruff-client.ts": {
		silent: 2,
		sites: "c6acae5db539ae38",
		reason: PRE_RULE,
	}, // :182, :247
	"clients/runtime-agent-end.ts": {
		silent: 3,
		sites: "c2d6a8a29885a403",
		reason: PRE_RULE,
	}, // :677, :965, :981
	"clients/runtime-coordinator.ts": {
		silent: 4,
		sites: "575a740325f3b4bb",
		reason: PRE_RULE,
	}, // :1027, :1085, :1531, :2909
	"clients/runtime-session.ts": {
		silent: 24,
		sites: "b90e530a1501ba3a",
		reason: PRE_RULE,
	}, // :500, :773, :1048, :1104, :1111, :1197, :1232, :1313, :1350, :1352, :1377, :1407, :1548, :1599, :1769, :2366, :2974, :3006, :3121, :3199, :3204, :3637, :3651, :3724 (#5984's meta persist catch records a degradation)
	"clients/runtime-tool-call.ts": {
		silent: 9,
		sites: "f82c140e7b68aebe",
		reason: PRE_RULE,
	}, // :282, :525, :549, :934, :1095, :1101, :1306, :1565, :1963 (11 -> 10, #5120: the partial-apply rejection catch went with the in-tool_call writer; 10 -> 9, #5616: the pre-edit capture's catch moved to clients/pre-edit-capture.ts)
	"clients/runtime-tool-result.ts": {
		silent: 4,
		sites: "4998d741a55e3d4b",
		reason: SHARP_TOOL_RESULT,
	}, // :602, :1232, :1327, :1522, :2342, :4334 (9 -> 8, #5551: the side-effect loop's catch went with its fold onto recordPiLensWrite; 8 -> 7, #6541: the bash delete's notify catch went with its fold onto publishAgentDeletes; 7 -> 6, #6758: the debounce flush's catch went with the debounce; 6 -> 5, #4483: `getFileStateHash` moved to content-stamp.ts; 5 -> 4, #6776: the range reading's catch went with its fold onto recordFileEdited)
	// 20 -> 13 (#6165): the test runs' seven moved to
	// `clients/turn-end/test-runs.ts`, three of them folded onto one there.
	// 13 -> 9 (#6165): the dead-code lane's four moved with it.
	"clients/runtime-turn.ts": {
		silent: 6,
		sites: "68886cfe76f61397",
		reason: PRE_RULE,
	}, // :288, :300, :373, :598, :3060, :3194
	// #5699: same 18 handlers; the `/proc` read's handler now reads the held
	// store through `heldChildren()` (it moved onto the process singleton).
	// 19 -> 18 (#5985 F9): runner teardown's own `kill(pgid, 0)` probe and its
	// handler went; it reads `realIsProcessGroupGone`.
	"clients/safe-spawn.ts": {
		silent: 18,
		sites: "6604dc5aef71e34d",
		reason: PRE_RULE,
	}, // :257, :266, :294, :553, :883, :951, :965, :968, :1462, :1951, :2452, :2522, :2555, :2567, :2610, :2656, :2838, :2895
	"clients/search-read-registration.ts": {
		silent: 1,
		sites: "8b712112a2228f69",
		reason: PRE_RULE,
	}, // :101
	"clients/session-event-guard.ts": {
		silent: 5,
		sites: "14ab0f397fb6854a",
		reason: PRE_RULE,
	}, // :201, :249, :271, :293, :313
	"clients/session-lifecycle.ts": {
		silent: 2,
		sites: "836738a9bebb6fb0",
		reason: PRE_RULE,
	}, // :344, :388
	"clients/session-state-store.ts": {
		silent: 2,
		sites: "e59b412d0783fe33",
		reason: PRE_RULE,
	}, // :104, :144
	"clients/sg-runner.ts": {
		silent: 5,
		sites: "f54eb0e36078c266",
		reason: PRE_RULE,
	}, // :171, :579, :608, :904, :1108
	"clients/sgconfig.ts": {
		silent: 7,
		sites: "d2af56a1780a0268",
		reason: PRE_RULE,
	}, // :183, :219, :416, :435, :458, :487, :491 (8 -> 7, #6385: owner walk reports or rethrows read errors)
	"clients/single-flight.ts": {
		silent: 2,
		sites: "cc4da8b761706d1e",
		reason:
			"the flight settlement handler, and unlessReleased (#5097), which rethrows all but the caller's own release",
	}, // :261, :294
	"clients/slow-fs.ts": {
		silent: 2,
		sites: "3fc6ed346e525631",
		reason: PRE_RULE,
	}, // :87, :105
	"clients/smells-rollup.ts": {
		silent: 4,
		sites: "3f50d6715c0934c2",
		reason: PRE_RULE,
	}, // :101, :115, :120, :137
	"clients/source-walker.ts": {
		silent: 2,
		sites: "c67960cae4e0f5c6",
		reason: PRE_RULE,
	}, // :48, :73
	"clients/test-runner-client.ts": {
		silent: 10,
		sites: "066df2aee4998038",
		reason: PRE_RULE,
	}, // :361, :1167, :1255, :1300, :1399, :1602, :2016, :2097, :2364, :3526, :3535
	"clients/test-runner-delivery.ts": {
		silent: 3,
		sites: "1a6186fad97a9076",
		reason:
			"Each handler records `delivery-failed` through this module's `record` helper (emitBounded `test_runner_delivery`, ledger kind test-runner-delivery), a callee the record-seam naming rule cannot see. 2 -> 3 (#5259): the stage-time idle read at a publish.",
	}, // :304, :364, :382
	"clients/todo-scanner.ts": {
		silent: 2,
		sites: "5be49590a965741a",
		reason: PRE_RULE,
	}, // :123, :130
	"clients/tool-agreement.ts": {
		silent: 2,
		sites: "d235136c03bcf314",
		reason: PRE_RULE,
	}, // :496, :502, :569, :694
	"clients/tool-cwd.ts": {
		silent: 1,
		sites: "2965925bd99d8fbe",
		reason: PRE_RULE,
	}, // :162
	"clients/tool-policy.ts": {
		silent: 7,
		sites: "47944f872639400b",
		reason: PRE_RULE,
	}, // :2409, :2774, :2830, :2856, :2876, :2919, :2959
	"clients/tool-render.ts": {
		silent: 2,
		sites: "61abc8993b893e7e",
		reason: PRE_RULE,
	}, // :103, :167
	"clients/tree-sitter-cache.ts": {
		silent: 2,
		sites: "0c6f88de3151fb67",
		reason: PRE_RULE,
	}, // :238, :406
	// #5260: the per-rule probe's handler moved from
	// `compileQueryBatchOnce.build` to `probeBatchRules`, unchanged.
	"clients/tree-sitter-client.ts": {
		silent: 19,
		sites: "b63077e54bd9af5d",
		reason: PRE_RULE,
	}, // :319, :336, :1028, :1084, :1112, :1128, :1376, :1503, :1939, :2194, :2218, :2346, :2528, :2687, :2727, :2934, :2984, :3210, :3255
	// #277: 10 of the client's 29 moved here with `evaluatePostFilter`. Nine keep
	// their handler identity; `has_react_context`'s changed with `this.reportWasmAbort`
	// -> `env.reportWasmAbort` (506c78bc -> 60a17f77). The ten handlers are
	// unchanged since; each now sits in the filter's own table entry.
	"clients/tree-sitter-post-filters.ts": {
		silent: 10,
		sites: "6a0846736540749f",
		reason: PRE_RULE,
	}, // :885, :902, :912, :983, :1006, :1027, :1071, :1111, :1123, :1182
	"clients/tree-sitter-query-loader.ts": {
		silent: 3,
		sites: "ead60e8ac71aaa10",
		reason: PRE_RULE,
	}, // :261, :269, :286
	"clients/tree-sitter-symbol-extractor.ts": {
		silent: 1,
		sites: "8a4e37b05e955873",
		reason: PRE_RULE,
	}, // :848
	"clients/trivy-client.ts": {
		silent: 3,
		sites: "6fefeeefa2b6117f",
		reason: PRE_RULE,
	}, // :182, :240, :274
	"clients/tui-fit.ts": {
		silent: 1,
		sites: "2e9b6e4b2cbd3379",
		reason: PRE_RULE,
	}, // :37
	// #6758: the late drain's three, moved from the composer.
	"clients/turn-end/late-answers.ts": {
		silent: 3,
		sites: "82f054c203a09fbd",
		reason: PRE_RULE,
	},
	"clients/turn-end/delivery-holds.ts": {
		silent: 1,
		sites: "85c2292adf3feb59",
		reason: PRE_RULE,
	}, // :141
	"clients/turn-end/lanes/dead-code.ts": {
		silent: 4,
		sites: "b8d2f7b229c24105",
		reason: PRE_RULE,
	}, // :152, :220, :277, :283
	"clients/turn-end/test-runs.ts": {
		silent: 5,
		sites: "def589b68b45f48d",
		reason: PRE_RULE,
	}, // :235, :255, :280, :895, :1205
	"clients/user-notify.ts": {
		silent: 1,
		sites: "9b6367dea1c9e96d",
		reason: PRE_RULE,
	}, // :79
	"clients/vanished-instance-marker.ts": {
		silent: 1,
		sites: "b116a11606d2a5d8",
		reason: PRE_RULE,
	}, // :74
	"clients/warm-attach.ts": {
		silent: 2,
		sites: "1ff39c4e499cdc3e",
		reason: PRE_RULE,
	}, // :115, :245
	"clients/widget-state.ts": {
		silent: 2,
		sites: "446ef397683c890c",
		reason: PRE_RULE,
	}, // #5999 S4: the stale-file reconcile's stat catch records or declares none.
	"clients/word-index.ts": {
		silent: 5,
		sites: "d6b6d7be3de28843",
		reason: PRE_RULE,
	}, // :846, :847, :1102, :1267, :1421
	"clients/workspace-topology.ts": {
		silent: 5,
		sites: "295d7c56dc59dbed",
		reason: PRE_RULE,
	}, // :196, :204, :228, :333, :572
	"index.ts": {
		silent: 47,
		sites: "907c895d5c9bd8c0",
		reason: SHARP_HOST,
	},
	"mcp/analyze-cli.ts": {
		silent: 1,
		sites: "62fcc3f36990af41",
		reason: PRE_RULE,
	}, // :122
	"mcp/build-staleness.ts": {
		silent: 1,
		sites: "845cbcb6c715343a",
		reason: PRE_RULE,
	}, // :44
	"mcp/cli.ts": {
		silent: 2,
		sites: "98f59605b89ed700",
		reason: PRE_RULE,
	}, // :59, :170
	"mcp/server.ts": {
		silent: 9,
		sites: "edf9aa55904b47fe",
		reason: PRE_RULE,
	}, // :210, :238, :293, :455, :490, :1629, :1632, :2057, :2100
	"mcp/worker.ts": {
		silent: 2,
		sites: "3bbf99c5707fb60c",
		reason: PRE_RULE,
	}, // :49, :62
	"tools/ast-grep-outline.ts": {
		silent: 1,
		sites: "684bafbc19cf983d",
		reason: PRE_RULE,
	}, // :158
	"tools/ast-grep-replace.ts": {
		silent: 1,
		sites: "6f4ae8ad78f418ec",
		reason: PRE_RULE,
	}, // :198
	"tools/ast-grep-search.ts": {
		silent: 2,
		sites: "5e9c6925a38278b5",
		reason: PRE_RULE,
	}, // :517, :524
	"tools/lens-diagnostic-mark.ts": {
		silent: 6,
		sites: "797d3eecf20839c9",
		reason: PRE_RULE,
	}, // :115, :193, :227, :377, :417, :439 (#5417: same six handlers, re-indented into the queued read-verify-write)
	"tools/lens-diagnostics.ts": {
		// 7 -> 6 (#5041): the `paths` cap guard's try/catch is gone, because the
		// shared reader refuses an over-cap list before the scope is built.
		// 5 -> 3 (#6776): two moved unchanged to lens-diagnostics-scope.ts.
		silent: 3,
		sites: "66dab3b196c9c981",
		reason: PRE_RULE,
	}, // :339, :1237, :2457
	"tools/lens-diagnostics-scope.ts": {
		silent: 2,
		sites: "c42ea5bdf87e2cdb",
		reason: PRE_RULE,
	}, // moved unchanged from lens-diagnostics.ts (#6776)
	"tools/lsp-diagnostics.ts": {
		silent: 4,
		sites: "993ca95c3c234f3b",
		reason: PRE_RULE,
	}, // 8 -> 4 (#6758): four moved unchanged to clients/lsp/collect-file.ts and path-scope.ts
	"tools/lsp-navigation.ts": {
		silent: 8,
		sites: "ccba81db9f8f5c71",
		reason:
			PRE_RULE +
			"; #5211 re-admits the same eight handlers after the terminal tool catch switches from instanceof to the cross-evaluation timeout brand; every arm of that catch still calls finalize, and the real service-route timeout witness plus ordinary-error cases prove delivery. The other seven inherited handlers retain the pre-rule admission. #5214 F4 admits one definition-timeout recovery catch: successful recovery is disclosed in the tool note, while misses and thrown fallbacks rethrow the original deadline to finalize; the real-child hit/miss/double-timeout witnesses prove both delivery outcomes.",
	}, // :814, :832, :1331, :1785, :1892, :1926, :2069, :2132 (9 -> 8, #5970: the search-read URI decode went to decodeFileUri)
	"tools/lsp-structured-output.ts": {
		silent: 2,
		sites: "33f0c7418b5fcddf",
		reason: PRE_RULE,
	}, // :306, :336 (3 -> 2, #5970: the location decode went to decodeFileUri)
	"tools/module-report.ts": {
		silent: 3,
		sites: "020dd78bc3d1866e",
		reason: PRE_RULE,
	}, // :146, :302, :462
	"tools/project-report.ts": {
		silent: 1,
		sites: "bedcf363aea095ae",
		reason: PRE_RULE,
	}, // :94
	"tools/render-compact.ts": {
		silent: 1,
		sites: "afd8b34f7920ceb1",
		reason: PRE_RULE,
	}, // :489
	"tools/symbol-search.ts": {
		silent: 1,
		sites: "dd4d5120e7ff22b2",
		reason: PRE_RULE,
	}, // :92
};

/**
 * The total, pinned separately from the rows so a row cannot be swapped for
 * another row's growth. 1,155 at the base commit; this change's records and
 * `none:` lines took it to 1,146. On the merge of `origin/master` (`d7f85d909`)
 * the every-path rule (#4603 review F1) reclassified 20 conditional records and
 * 7 conditional rethrows as `silent`, and reading `.then(ok, onRejected)` made
 * 25 more silent sites visible, so the merged population is 1,188 (1,143 under
 * the old rule on the same tree). #4530 routed the installer's raw starts,
 * the launcher's PATH walk and metrics-history's git probe through the spawn
 * seam, and the merged tree's population is 1,175. Folding gitleaks's and trivy's
 * report-scan bodies onto `SecurityScanClient.runReportScan` removed four
 * silent handlers and spent one `none:` line in the one copy, so it is 1,171.
 * The PATH walk moved out of the installer into `clients/command-path.ts` with
 * its one handler spent on a `none:` line (#5119), so it is 1,170. Folding the
 * installer's npm-global and pip user-base candidate loops onto
 * `firstVerifiedBinary` removed one of two identical silent handlers, so it is
 * 1,169.
 * It moves only downward from here.
 */
// 1169 -> 1166 (#5411): jscpd gave up three silent handlers and opengrep one
// when their report lifecycles moved into `clients/report-scan.ts`, which
// admits one of its own.
// 1166 -> 1165 (#5440 r2): that crash guard records at its own top level now,
// so the sweep reads it as recorded and `report-scan.ts` admits no row.
// 1165 -> 1163 (refs #4907): the raw-realpath fold deleted `toRealPath`'s handler
// in `probe-home-state.ts` and `canonicalDirectory`'s in `git-identity.ts`.
// 1163 -> 1162 (#5410 D2): `detectRunner`'s `which pytest` spawn and its
// handler became a PATH walk that does not throw.
// 1138 -> 1112 (#6216): the report owner reads each report, so 21 handlers
// that guarded a bare `JSON.parse` are gone and 5 more rows shrank by one.
// 1111 -> 1109 (#6425): direct message_end/agent_settled registration removed
// two silent handlers.
// 1105 -> 1103 (#6165): the test runs' three copies of the delivery callback's
// handler are one, in `clients/turn-end/test-runs.ts`.
const PINNED_TOTAL = 1094;

interface Census {
	byFile: Map<string, CatchSite[]>;
	recorded: number;
	rethrows: number;
	declaredNone: number;
	silent: number;
	unclassified: Array<{ file: string; site: CatchSite }>;
	scannedFiles: number;
}

async function scanShippedTrees(): Promise<Census> {
	const files = [
		...SHIPPED_TREES.flatMap((dir) =>
			listSourceFiles(path.join(REPO_ROOT, dir), { skipTests: true }),
		),
		path.join(REPO_ROOT, "index.ts"),
	];
	const census: Census = {
		byFile: new Map(),
		recorded: 0,
		rethrows: 0,
		declaredNone: 0,
		silent: 0,
		unclassified: [],
		scannedFiles: 0,
	};
	for (const file of files) {
		const source = readWalkedFile(file);
		if (source === undefined) continue;
		census.scannedFiles++;
		const rel = relativePosix(REPO_ROOT, file);
		for (const site of scanSilentCatches(source)) {
			if (site.verdict === "recorded") census.recorded++;
			else if (site.verdict === "rethrows") census.rethrows++;
			else if (site.verdict === "declared-none") census.declaredNone++;
			else if (site.verdict === "unclassified")
				census.unclassified.push({ file: rel, site });
			else {
				census.silent++;
				const sites = census.byFile.get(rel) ?? [];
				sites.push(site);
				census.byFile.set(rel, sites);
			}
		}
		// #4736: turn the event loop between files. `@ast-grep/napi` frees a
		// dropped tree's native arena from a finalizer that only runs once the
		// loop turns, so the synchronous walk held every one of the ~530 parsed
		// trees at once (1,902 MB peak RSS against 44 MB of V8 heap, 4% under
		// the #3058 budget). One turn per file brings the peak to ~340 MB with
		// the same finding list (the same fix `vi-mock-export-sweep.test.ts`
		// and `flake-shape-scan.ts` took, #3565).
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return census;
}

const census = await scanShippedTrees();
const printPins = process.env.PI_LENS_PRINT_PINS === "1";

function sortedByFile<T>(entries: Iterable<[string, T]>): Array<[string, T]> {
	return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The file's sorted `form@enclosing` keys, `#2`.. for a repeat. Where a site
 * sits, never how it reads or on which line: a line move or a handler body
 * edit leaves the list alone (#6207), a handler added in or spent from another
 * function changes it.
 */
function siteKeys(sites: ReadonlyArray<CatchSite>): string[] {
	const counts = new Map<string, number>();
	for (const site of sites) {
		const key = `${site.form}@${site.enclosing}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const listed: string[] = [];
	for (const [key, count] of counts) {
		listed.push(key);
		for (let repeat = 2; repeat <= count; repeat += 1)
			listed.push(`${key}#${repeat}`);
	}
	return listed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The admitted set's identity: 16 hex over the sorted site keys. */
function sitesDigest(sites: ReadonlyArray<CatchSite>): string {
	return createHash("sha256")
		.update(siteKeys(sites).join("\n"))
		.digest("hex")
		.slice(0, 16);
}

/** One pasteable `"file": { silent: n, sites: …, reason: … },` line. */
function pins(c: Census): string[] {
	return sortedByFile(c.byFile).map(([file, sites]) => {
		const lines = sites.map((site) => `:${site.line}`).join(", ");
		return `\t"${file}": { silent: ${sites.length}, sites: "${sitesDigest(sites)}", reason: PRE_RULE }, // ${lines}`;
	});
}

interface Audit {
	unlisted: string[];
	mismatched: string[];
	dead: string[];
	unreasoned: string[];
	overTotal: boolean;
}

/**
 * The census against the pins, as one pure verdict so each branch has its own
 * case below. `baseline` and `total` are arguments, not the constants, so a
 * fixture can plant the exact violation a branch exists to catch.
 */
function auditSilentCatches(
	c: Census,
	baseline: Readonly<Record<string, Admission>> = BASELINE,
	total = PINNED_TOTAL,
): Audit {
	const unlisted: string[] = [];
	const mismatched: string[] = [];
	for (const [file, sites] of sortedByFile(c.byFile)) {
		const allowed = baseline[file];
		const detail = sites
			.map((site) => `:${site.line} ${site.snippet}`)
			.join(" | ");
		if (!allowed) {
			unlisted.push(`${file}: ${sites.length} silent (${detail})`);
			continue;
		}
		const digest = sitesDigest(sites);
		if (allowed.silent !== sites.length || allowed.sites !== digest)
			mismatched.push(
				`${file}: pinned ${allowed.silent} [${allowed.sites}], found ${sites.length} [${digest}: ${siteKeys(sites).join(", ")}] (${detail})`,
			);
	}
	return {
		unlisted,
		mismatched,
		dead: Object.keys(baseline)
			.filter((file) => !c.byFile.has(file))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
		unreasoned: Object.entries(baseline)
			.filter(([, admission]) => admission.reason.trim().length < 40)
			.map(([file]) => file)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
		overTotal: c.silent > total,
	};
}

/** A census holding one silent handler per named file, for the branch cases. */
function censusOf(
	files: Record<string, number | string[]>,
	/* the audit reads only `byFile` and the silent total; a name list plants
	   each site's enclosing function, a number plants `f1`, `f2`, ... */
): Census {
	const byFile = new Map<string, CatchSite[]>();
	let silent = 0;
	for (const [file, planted] of Object.entries(files)) {
		const enclosing =
			typeof planted === "number"
				? Array.from({ length: planted }, (_, index) => `f${index + 1}`)
				: planted;
		byFile.set(
			file,
			enclosing.map((name, index) => ({
				line: index + 1,
				form: "catch-clause" as const,
				verdict: "silent" as const,
				records: [],
				snippet: "{}",
				identity: `site${index + 1}`,
				enclosing: name,
			})),
		);
		silent += enclosing.length;
	}
	return {
		byFile,
		recorded: 0,
		rethrows: 0,
		declaredNone: 0,
		silent,
		unclassified: [],
		scannedFiles: 1,
	};
}

/** The admission a fixture file whose handlers sit in `enclosing` gets. */
function admitted(enclosing: string[] | number = 1): Admission {
	const planted = censusOf({ "clients/old.ts": enclosing }).byFile.get(
		"clients/old.ts",
	)!;
	return {
		silent: planted.length,
		sites: sitesDigest(planted),
		reason: PRE_RULE,
	};
}

const ADMITTED: Admission = admitted();

describe("silent-catch sweep", () => {
	it(
		"scans the shipped trees",
		() => {
			assertNonEmptyScan("silent-catch sweep", census.scannedFiles, 300);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence (#4736): the walk parsed ~530 files in one synchronous loop, so
	// `@ast-grep/napi` kept every native tree until the file ended and the
	// worker peaked at 1,902 MB, 4% under the 2,048 MB budget (#3058); +0.34% of
	// source (#4713) crossed it and redded Unit shard 2/5. With the loop turned
	// per file the peak is ~340 MB. This ceiling is the issue's acceptance bar
	// and sits 1,000 MB above the fixed peak, below the first red, so growth
	// of the source cannot walk the sweep back to the budget unseen.
	// The ceiling check belongs to the peak-RSS seam, which enforces on linux
	// only (darwin's `ru_maxrss` is bytes): this case asks it instead of
	// dividing `maxRSS` itself.
	it("holds the walk's peak RSS under 1,600 MB (#4736)", () => {
		expect(() =>
			reportPeakRss({
				file: "tests/config/silent-catch-sweep.test.ts",
				peakRssMb: currentPeakRssMb(),
				heapUsedMb: 0,
				externalMb: 0,
				write: () => {},
				ceilingMb: 1600,
			}),
		).not.toThrow();
	});

	it(
		"pins existing unresolved delegations and refuses every new one",
		() => {
			expect(
				census.unclassified.map(({ file, site }) => `${file}:${site.identity}`),
			).toEqual([
				// Pre-#4596 delegation sites, formerly silent: reject/release is
				// supplied by another owner. Exact identities admit no new site.
				"clients/file-mutation-queue.ts:02b17661",
				"clients/file-mutation-queue.ts:1e574bad",
				"clients/lsp/aux-notify-pacer.ts:5c031860",
				"clients/mcp/session.ts:b686230d",
			]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"derives the verdicts this sweep claims to distinguish",
		() => {
			// Floors, not constants: the point is that every detector still finds a
			// population, so a broken seam regex, rethrow reader or `none:` reader
			// reds here instead of quietly reclassifying the tree.
			assertNonEmptyScan("recorded handlers", census.recorded, 100);
			assertNonEmptyScan("rethrow-only handlers", census.rethrows, 1);
			assertNonEmptyScan("declared-none handlers", census.declaredNone, 1);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits no silent handler outside the pinned population",
		() => {
			const audit = auditSilentCatches(census);
			expect({
				unlisted: audit.unlisted,
				mismatched: audit.mismatched,
			}).toEqual({
				unlisted: [],
				mismatched: [],
			});
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps every pinned row alive and every admission reasoned",
		() => {
			const audit = auditSilentCatches(census);
			expect({ dead: audit.dead, unreasoned: audit.unreasoned }).toEqual({
				dead: [],
				unreasoned: [],
			});
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"holds the pinned total, which only shrinks",
		() => {
			// A row deleted while another grew keeps the per-file check honest only if
			// the total is also pinned: this is the one number a reviewer reads.
			expect(auditSilentCatches(census).overTotal).toBe(false);
			expect(census.byFile.size).toBe(Object.keys(BASELINE).length);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"prints the census a future round re-derives",
		() => {
			const report = {
				scannedFiles: census.scannedFiles,
				recorded: census.recorded,
				rethrows: census.rethrows,
				declaredNone: census.declaredNone,
				silent: census.silent,
				files: census.byFile.size,
				unclassified: census.unclassified.length,
			};
			if (printPins)
				console.log(`${JSON.stringify(report)}\n${pins(census).join("\n")}`);
			expect(report.silent).toBeLessThanOrEqual(PINNED_TOTAL);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

/** One case per branch of {@link auditSilentCatches}, each planting its own
 *  violation: a branch nothing can red is a branch that does not guard. */
describe("the audit's own branches", () => {
	it("names a silent handler in a file no row admits", () => {
		const audit = auditSilentCatches(
			censusOf({ "clients/new.ts": 2 }),
			{},
			100,
		);
		expect(audit.unlisted).toEqual([
			"clients/new.ts: 2 silent (:1 {} | :2 {})",
		]);
	});

	it("names a file whose silent count grew above its pin", () => {
		const audit = auditSilentCatches(
			censusOf({ "clients/old.ts": 3 }),
			{ "clients/old.ts": ADMITTED },
			100,
		);
		expect(audit.mismatched).toHaveLength(1);
		expect(audit.mismatched[0]).toContain("pinned 1 [");
		expect(audit.mismatched[0]).toContain("found 3 [");
	});

	it("names a file whose silent count fell below its pin", () => {
		const audit = auditSilentCatches(
			censusOf({ "clients/old.ts": 1 }),
			{ "clients/old.ts": admitted(2) },
			100,
		);
		expect(audit.mismatched).toHaveLength(1);
		expect(audit.mismatched[0]).toContain("pinned 2 [");
		expect(audit.mismatched[0]).toContain("found 1 [");
	});

	it("names a file whose handlers were swapped under a level count", () => {
		// #4603 F3, AGENTS.md shape 36: one new silent handler plus one removal
		// (or a `none:` line spent on it) keeps the count level, so the set of
		// `form@enclosing` keys is the pin that reds.
		const pinned = { "clients/old.ts": admitted(["hasMarker", "readStat"]) };
		expect(
			auditSilentCatches(
				censusOf({ "clients/old.ts": ["hasMarker", "readStat"] }),
				pinned,
				100,
			).mismatched,
		).toEqual([]);

		const swapped = auditSilentCatches(
			censusOf({ "clients/old.ts": ["hasMarker", "zzNewSilent"] }),
			pinned,
			100,
		);
		expect(swapped.mismatched).toHaveLength(1);
		expect(swapped.mismatched[0]).toContain("pinned 2 [");
		expect(swapped.mismatched[0]).toContain("found 2 [");
		expect(swapped.mismatched[0]).toContain("catch-clause@zzNewSilent");
	});

	it("takes a line move or a handler body edit, which keeps its keys (#6207)", () => {
		// Recurrence: the content hash re-pinned a row whenever any admitted
		// handler's text moved (14 `re-pins the identity` comments); the keys
		// are where a handler sits, so the same sites on other lines stay green.
		const moved = censusOf({ "clients/old.ts": ["hasMarker", "readStat"] });
		moved.byFile.get("clients/old.ts")!.forEach((site, index) => {
			site.line += 40;
			site.snippet = `{ return ${index}; }`;
			site.identity = `edited${index}`;
		});
		expect(
			auditSilentCatches(
				moved,
				{ "clients/old.ts": admitted(["hasMarker", "readStat"]) },
				100,
			).mismatched,
		).toEqual([]);
	});

	it("names a second handler added in the same function, as a count", () => {
		// The same-function swap is the one named residual; a plain add in that
		// function still reds.
		const audit = auditSilentCatches(
			censusOf({ "clients/old.ts": ["hasMarker", "hasMarker"] }),
			{ "clients/old.ts": admitted(["hasMarker"]) },
			100,
		);
		expect(audit.mismatched).toHaveLength(1);
		expect(audit.mismatched[0]).toContain("pinned 1 [");
	});

	it("names a pinned row with no silent handler left", () => {
		const audit = auditSilentCatches(
			censusOf({}),
			{ "clients/gone.ts": ADMITTED },
			100,
		);
		expect(audit.dead).toEqual(["clients/gone.ts"]);
	});

	it("names an admission with no stated reason", () => {
		const audit = auditSilentCatches(censusOf({ "clients/x.ts": 1 }), {
			"clients/x.ts": { ...admitted(), reason: "because" },
		});
		expect(audit.unreasoned).toEqual(["clients/x.ts"]);
	});

	it("flags a total above the pinned one", () => {
		expect(
			auditSilentCatches(
				censusOf({ "clients/x.ts": 2 }),
				{
					"clients/x.ts": admitted(2),
				},
				1,
			).overTotal,
		).toBe(true);
	});
});
