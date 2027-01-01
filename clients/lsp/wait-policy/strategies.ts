/**
 * Incumbent LSP wait policy for attached sessions (#822).
 *
 * The incumbent process applies this policy on behalf of every attached
 * session. Keep this module free of session-local state: it must not import
 * runtime-session, runtime-turn, or warm-attach.
 *
 * Per-Server Diagnostic Strategies for pi-lens LSP
 *
 * Codifies known server behavior so timing decisions (debounce, retry budget,
 * first-push seeding) are automatic rather than one-size-fits-all.
 *
 * Env var overrides (PI_LENS_LSP_*) always take precedence over strategy values.
 */

import { createRequire } from "node:module";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../../env-utils.js";
import {
	isTsgoLaunchVariant,
	type LspLaunchVariant,
} from "../server-traits.js";

const _require = createRequire(import.meta.url);

/** #6077: how long a client's FIRST empty pull answer is held, so a server
 *  that announces workspace loading through `$/progress` after that answer
 *  (csharp-ls 0.20/0.21 begin ≈ first answer + 250 ms) can raise loading
 *  inside the hold. Once per client; later empty answers keep the row budget. */
export const FIRST_EMPTY_ANSWER_HOLD_MS = positiveIntEnv(
	"PI_LENS_LSP_FIRST_ANSWER_HOLD_MS",
	400,
);

/**
 * Platform/arch → `@ast-grep/cli-<platform>-<arch>[-msvc|-gnu]` native
 * package name, mirroring @ast-grep/cli's own `optionalDependencies` matrix
 * (checked directly against node_modules/@ast-grep/cli/package.json). Each
 * package ships the native `ast-grep`/`ast-grep.exe` binary at its package
 * root (no `bin/` subdir) — see node_modules/@ast-grep/cli-win32-x64-msvc/.
 */
function astGrepNativePackageName(
	platform: NodeJS.Platform,
	arch: string,
): string | undefined {
	// oxlint-disable-next-line typescript/switch-exhaustiveness-check -- ast-grep ships native packages only for win32, darwin and linux (the @ast-grep/cli optionalDependencies); every other platform returns undefined by design, and a case for each of the eight others would add eight `return undefined` lines with no decision behind them.
	switch (platform) {
		case "win32":
			if (arch === "x64") return "@ast-grep/cli-win32-x64-msvc";
			if (arch === "arm64") return "@ast-grep/cli-win32-arm64-msvc";
			if (arch === "ia32") return "@ast-grep/cli-win32-ia32-msvc";
			return undefined;
		case "darwin":
			if (arch === "arm64") return "@ast-grep/cli-darwin-arm64";
			if (arch === "x64") return "@ast-grep/cli-darwin-x64";
			return undefined;
		case "linux":
			if (arch === "x64") return "@ast-grep/cli-linux-x64-gnu";
			if (arch === "arm64") return "@ast-grep/cli-linux-arm64-gnu";
			return undefined;
		default:
			return undefined;
	}
}

/**
 * Resolve ast-grep's platform-native exe DIRECTLY, skipping the node-bin
 * wrapper (`ast-grep.cmd`/shim → node → cli.js → spawn native exe). One less
 * orphanable process layer (#472): a wrapper's direct child is the node/cmd
 * process, so on abnormal exit the actual ast-grep binary is a grandchild the
 * #234 teardown path never reaches — resolving straight to the native exe
 * means the LSP's direct child IS the real server.
 *
 * `require.resolve` is wrapped in try/catch (ESM-safe via createRequire, same
 * pattern as clients/deps/ast-grep-napi.ts) — returns undefined so the caller
 * falls back to the existing wrapper-based resolution when the platform
 * package isn't installed (it's an optionalDependency; native builds can be
 * absent on unsupported platforms/arches or a partial install).
 */
export function resolveAstGrepNativeExe(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | undefined {
	const pkgName = astGrepNativePackageName(platform, arch);
	if (!pkgName) return undefined;
	const binaryName = platform === "win32" ? "ast-grep.exe" : "ast-grep";
	try {
		return _require.resolve(`${pkgName}/${binaryName}`);
	} catch {
		return undefined;
	}
}

export interface DiagnosticStrategy {
	/** Seed the push cache on the very first publishDiagnostics notification.
	 *  True for servers whose first push is known to be complete. */
	seedFirstPush: boolean;
	/** How long a wait holds a first pull that found nothing before it takes the
	 *  answer (ms), so a publish or a readiness notice can still follow. A hold
	 *  for a row with `expectSemanticSecondPush` sends a real retry pull inside
	 *  the budget, paced by PI_LENS_LSP_PULL_RETRY_INTERVAL_MS capped at half the
	 *  remaining budget. 0 = no hold. */
	pullRetryBudgetMs: number;
	/** Debounce window for push diagnostics (ms). Applied in both the notification
	 *  handler and the waitForDiagnostics listener. */
	debounceMs: number;
	/** The aggregate timeout for waitForDiagnostics per this server (ms).
	 *  Overrides the global DIAGNOSTICS_AGGREGATE_WAIT_MS in the service layer. */
	aggregateWaitMs: number;
	/** Whether this server benefits from a second pull after an empty fast first
	 *  pull. Gates the hold loop's retry pull (#6077): only csharp's row sets it
	 *  true; DEFAULT_STRATEGY stays false until the nightly measures others. */
	expectSemanticSecondPush: boolean;
	/** Re-sync a re-edited document with didClose+didOpen instead of didChange.
	 *  Default false (language servers re-analyze on didChange). True for scanners
	 *  that only re-scan on a fresh open — e.g. opengrep ignores didChange, so an
	 *  incremental sync silently yields zero findings on every edit-after-first. */
	reopenOnResync?: boolean;
	/** #3482: `textDocument/didSave` makes this server scan the document again
	 *  and publish once more, an answer to no send (opengrep@1a5fd9d
	 *  `Notification_handler.on_notification`: `DidSaveTextDocument` ->
	 *  `Scan_helpers.scan_file`). The client expects that publication.
	 *  Counting only: this trait never grants save negotiation, and a server
	 *  whose save publish answers its own change must NOT set it (#6173 r2). */
	rescansOnSave?: boolean;
	/** #6173 r2: this server's answer to a `didChange` arrives only via a
	 *  following `didSave`, as that send's OWN answer — not an additional
	 *  publication. Negotiation permission only: the bare-number
	 *  `textDocumentSync` shape cannot express save options, so this trait
	 *  grants them for that shape on the measured (catalog) launch
	 *  (sync-kind.ts); sending stays gated on the touch's `saved` purpose.
	 *  Fallow-lsp 3.37.0 measured: didChange silent 3 s, didSave publishes
	 *  at the current version in 577-600 ms. Disjoint from `rescansOnSave`:
	 *  that trait counts a save publish as one MORE than the send's own;
	 *  setting both (or the wrong one) makes a pending-aux mark expect two
	 *  publications a fallow save answers with one. */
	changeAnsweredOnSave?: boolean;
	/** #6218: a declared deviation from LSP 3.18. This server handles a
	 *  `textDocument/didSave` before the `didChange` sent ahead of it, so the
	 *  ranged change is applied to the saved text a second time. The spec
	 *  rules it breaks: "Request, Notification and Response Ordering" (a
	 *  parallel strategy only "as long as this reordering doesn't affect the
	 *  correctness of the responses") and `didChange`'s "c1 is computed on the
	 *  state S" / "apply the 'textDocument/didChange' notifications in the
	 *  order you receive them". The client holds each save until the server
	 *  publishes for the version it was sent with (`sendDidSave`,
	 *  `releaseHeldSave` in clients/lsp/client.ts), so the save follows the
	 *  change it saves. Only a server that stamps its publishes may declare it:
	 *  an unstamped publish releases nothing. Raw numbers:
	 *  tests/fixtures/lsp-wait-measurements/fsharp-save-order-6218.json. */
	didSaveOvertakesChange?: boolean;
	/** Until this server sends `notice`, an EMPTY answer is not an answer: it
	 *  is given before the server can see the problem. A finding always stands.
	 *
	 *  `semgrep/rulesRefreshed` (#4763): Opengrep with `--config auto` loads its
	 *  rules after `didOpen`; a scan before that logs "Rules not loaded yet, not
	 *  scanning anything" and publishes `[]` (opengrep@60ed3b3
	 *  `Scan_helpers.run_semgrep` `when not session.cached_session.initialized`),
	 *  then `Scan_helpers.refresh_rules` sends the notification and republishes
	 *  every open document. Measured 3/3 on 1.30.0 and 2/2 on 1.32.0
	 *  (docs/lsp-capability-matrix.md, opengrep): `[]` at +10..20 ms, the
	 *  notification at +0.7..1.0 s, the findings 0.25..0.5 s later. The client
	 *  holds that `[]` publish (not cached, no stamp, no emit). With a local
	 *  rule file the notification arrives first and nothing is held.
	 *
	 *  `workspace/diagnostic/refresh` (#6503): sourcekit-lsp (Swift 6.4.4)
	 *  answers a pull `[]` while it prepares the package, after its start (60 of
	 *  60 first calls) and after a new Swift file (4 of 10), then sends the
	 *  refresh (0.85..3.6 s after open). The client reads such a pull as
	 *  unanswered and asks again after the refresh.
	 *
	 *  `$/progress` (#6634): Expert only parses a file until its engine runs and
	 *  publishes `[]` for one that does not compile. `progressTitle` is the exact
	 *  title of a progress whose begin says the first project build has ended;
	 *  Expert starts it on `project_compiled` alone (0.2.6 and 0.2.7,
	 *  `Engine.ModuleStore`). Raw order:
	 *  tests/fixtures/lsp-wait-measurements/expert-engine-start-6634.json. */
	emptyUntilRefreshed?: {
		notice:
			| "semgrep/rulesRefreshed"
			| "workspace/diagnostic/refresh"
			| "$/progress";
		progressTitle?: string;
		/** Hold only for a server root holding this file. A lone `.swift` file
		 *  answered its error at once and sent no refresh in 26 s (measured). */
		rootFile?: string;
		/** A Created watched file with this suffix is held, that file alone,
		 *  until the next refresh: a file outside every target gets none. A new
		 *  README or JSON file drew no refresh (measured). */
		createdSuffix?: string;
	};
	/** #3548: `textDocument/didClose` makes this server publish once more, an
	 *  empty, version-less set that answers no send (tekumara/typos-lsp
	 *  `crates/typos-lsp/src/lsp.rs` `did_close`:
	 *  `self.client.publish_diagnostics(uri, Vec::new(), None).await` — sent
	 *  UNCONDITIONALLY on every close, to clear stale diagnostics on the
	 *  editor side, never as an answer to an outstanding scan). Without this
	 *  marker that publish is counted as a scan the closed lifetime was owed
	 *  (client.ts's `closedDocuments` branch), which can consume the slot a
	 *  REAL in-flight scan should consume: a rename that closes the path
	 *  while a scan is still running lets that close-publish satisfy the
	 *  backlog early, so the real (stale) scan lands later with nothing left
	 *  to distinguish it from a fresh answer to the reopened file's send
	 *  (#3548's failing sequence). Marked here, the client skips counting
	 *  exactly one publish per close for this server, leaving a genuine
	 *  backlog publish (from any server) to count as before. */
	publishesOnClose?: boolean;
	/**
	 * Tier-3 marker (#458): true only for a `mode: "push-only"` server that is
	 * known to publish NOTHING on a clean→clean transition (silent on clean —
	 * see docs/lsp-capability-matrix.md's `clean-behavior` column, measured by
	 * `scripts/probe-clean-signal.mjs`). Combined with the live capability
	 * snapshot's `mode === "push-only"`, this is what the cascade lane's tier
	 * gate (`clients/lsp/wait-policy/classification.ts`) uses to decide whether an in-lane
	 * diagnostic wait can be skipped and reconciled later at the quiet window
	 * instead. Undefined/false is the fail-safe default — a server not marked
	 * here always gets the full in-lane wait, same as before #458. Do NOT set
	 * this for `2*`/publishes-unversioned servers (opengrep, yaml, taplo, …):
	 * they DO resolve the wait early at runtime, just without a proven version,
	 * so shortening their in-lane wait would be a behavior change, not a no-op.
	 *
	 * #524/#529/#541/#558/#5348: this table is keyed by server ID, but
	 * "typescript" can launch as the classic typescript-language-server (what
	 * this flag was measured against), TS7's native `tsc --lsp --stdio`
	 * (PR #526) or `effect-tsgo` (#4914), which run the typescript-go server.
	 * The flag is CLASSIC-ONLY: `getStrategy` answers the typescript-go
	 * launches with `NATIVE_TS7_DIAGNOSTIC_STRATEGY` (`silentOnClean: false`)
	 * and `wait-policy/classification.ts` also refuses a native-ts7 snapshot.
	 * Native TS7 7.0.2 and `effect-tsgo` are PULL servers (`diagnosticProvider`
	 * advertised, `mode=pull`): `classifyServerWaitTier` returns before it reads
	 * this marker, so it does not apply to them whichever way it is set. The
	 * nightly `silent` readings for `typescript7` (2026-10-21 to 2026-11-06)
	 * were classic's data: the probe never ran the fixture's `setup`, so the
	 * registry launched the classic server (#5348). It stays unmarked for a
	 * push-only TS7 build, where silence on a clean file would not show that the
	 * server publishes a file's errors within the wait: the marker turns a
	 * lapsed wait into a confirmed clean.
	 */
	silentOnClean?: boolean;
	/**
	 * #6094: this server announces its checking work through `$/progress`
	 * when the client advertises `window.workDoneProgress` (measured:
	 * rust-analyzer sends `rust-analyzer/flycheck/0` begin ~0.3 s after a
	 * save and end ~150 ms after the publish, while its pull/native answer
	 * is already empty). Declaring it does two things and no more: the
	 * client advertises the capability for this server, and an empty
	 * answer given while a progress token is active does not stand as
	 * clean. The client tracks tokens generically; this row is the measured
	 * fact that the signal exists and brackets the server's real answer.
	 * Absent = the server's empty answer is its measured complete answer.
	 */
	workDoneProgress?: boolean;
	/**
	 * #6094 r3: with `workDoneProgress`, the measured delay after a save
	 * before the server's checking work even begins (warm rust-analyzer:
	 * `$/progress` begin ~0.3 s after the save, while its pull already
	 * answered empty). An empty answer inside this window since the
	 * document bytes last changed on the server is unsettled — the work
	 * may still begin — so the touch reads not-finished and marks its
	 * pair, with no inline wait. The window expires harmlessly: a clean
	 * file with no cycle settles clean once it passes. Absent = no such
	 * measured delay; the empty answer is settled at once.
	 */
	progressBeginGraceMs?: number;
	/**
	 * #6161: the MEASURED warm publish latency bound (ms) for a `silentOnClean`
	 * server whose client was running before the touch (or whose spawn a
	 * previous touch started and this touch joined). Bounded to the measured
	 * population (MEASUREMENT.md: warm dirty edits of 1 and ~200 findings on a
	 * 210-file project, through the production `touchFile` path, idle and
	 * under bounded CPU load): within that population a warm server that has
	 * not published within this window has published everything it will.
	 * `touchFile` caps that server's wait at this window and lets
	 * `judgeSilence` confirm the silence; a publish inside the window still
	 * answers inline. Absent is the fail-safe default: the full
	 * `aggregateWaitMs` runs, however the server is marked. Measured per
	 * server, never inferred from `silentOnClean` alone: lua is
	 * silent-on-clean with no measured warm latency and keeps its full wait.
	 * Residual (#6161 F2, the #5960 late-publish shape at this threshold): a
	 * very large finding set that publishes past the window reads clean until
	 * the next touch surfaces it; the findings are not lost.
	 */
	silentQuietWindowMs?: number;
	/**
	 * #6172: the MEASURED bound (ms) on the racing tsserver sync confirm when
	 * THIS touch spawned the `silentOnClean` primary itself (`cold-spawn`, not
	 * a joined or warm client). The sync's answer needs the project's program
	 * built, and a cold build does not fit the push budget (`aggregateWaitMs`),
	 * so `touchFile` lets the race run to this bound while the push wait still
	 * lapses at its own budget. Measured through the production `touchFile`
	 * path on the catalog classic server (tests/fixtures/lsp-wait-measurements/
	 * typescript-6172.json: cold-spawn sync answers over a copy of this
	 * repository's sources, idle and under bounded CPU load); the bound is the
	 * loaded p99 x 1.5, rounded up. Absent is the fail-safe default: the race
	 * keeps the push budget. Residual: a build slower than the bound times the
	 * race out and the end-of-wait retry confirms, as before #6172.
	 */
	coldSpawnSyncConfirmMs?: number | undefined;
	/**
	 * #3310 — the MEASURED first-publish class of a push server, the
	 * `first-publish` column of docs/lsp-capability-matrix.md.
	 *
	 * `"indexing"` means: this server answers `didOpen` with an EMPTY diagnostic
	 * set while its one-time whole-workspace index builds, and publishes again
	 * once indexing ends. Its first publish is therefore not an answer at all,
	 * and the publish handler holds it (see `setupIncomingHandlers` in
	 * clients/lsp/client.ts) instead of letting it resolve the push wait — the
	 * #3310 false clean, where `lsp_diagnostics` reported a php file with an
	 * undefined-variable error as "confirmed clean" because intelephense's
	 * empty pre-index publish ended the wait seconds before the real set
	 * arrived.
	 *
	 * Absent (the default, and every Tier 2/2\* server) means the first publish
	 * IS an answer: a server that publishes `[]` once for a genuinely clean file
	 * keeps resolving the wait on it with no added latency. That distinction is
	 * the whole difficulty of #3310's AC2, and it is why this is a measured
	 * class rather than a blanket "empty publishes are provisional" rule.
	 *
	 * Measured, never assumed: `scripts/probe-clean-signal.mjs` classifies the
	 * dirty-phase publish trace per server and writes the `first-publish`
	 * column; `tests/config/lsp-first-publish-census.test.ts` reds when that
	 * column and this marker disagree, which is the expiry check that keeps the
	 * class from going stale when a server's behavior changes.
	 *
	 * Mutually exclusive with `seedFirstPush` by construction — "the first push
	 * is complete" and "the first push is provisional" cannot both hold; the
	 * census pins that too.
	 */
	emptyFirstPublish?: "indexing";
	/**
	 * #6050: the notification by which this server says it has finished with one
	 * document version. Its params carry `textDocument: { uri, version }`. Until
	 * it arrives for the version an EMPTY publish was sent under, that publish is
	 * not an answer: the client stores it, and `readStoredAnswer` in
	 * clients/lsp/diagnostic-evidence.ts refuses it (DOCUMENT_ANALYZED), so it neither ends a wait nor reads as
	 * clean. A finding always stands.
	 *
	 * fsautocomplete 0.87.0 resolves a script's project options before it type
	 * checks the script, and publishes the set it already holds at that point,
	 * stamped with the NEW version: `[]` for a file it has not checked yet, the
	 * last answer after an edit (ionide/FsAutoComplete v0.87.0,
	 * AdaptiveServerState.fs, the "F# Script Project Options" `SetFor`). It sends
	 * the notification after the last publish of every check, findings or not
	 * (`NotifyDocumentAnalyzed`, after each awaited `SetForAndWait`). Measured
	 * over raw stdio, five runs a cell
	 * (tests/fixtures/lsp-wait-measurements/fsharp-script-6050.json): the early
	 * set comes on every open and every edit of an `.fsx`, never for an `.fs` in
	 * a project.
	 *
	 * `emptyFirstPublish` does not fit: it holds one publish per client, so the
	 * second script and every edit read the early set, and its release is the
	 * next publish, which says nothing about the check. A server that stops
	 * sending the notification reads `inconclusive` at its budget, never clean.
	 *
	 * A closed union, not `string`: the client registers a handler for this
	 * method, and the LSP method census (`tests/config/lsp-method-census.test.ts`,
	 * #6247) resolves that handler through this type. A new server's notice joins
	 * {@link AnalyzedNotice}, its {@link ANALYZED_NOTICES} row and its rule row in
	 * `clients/lsp/spec-contract.ts`.
	 */
	emptyUntilAnalyzed?: AnalyzedNotice;
	/**
	 * #3484 — the MEASURED order in which a push server that publishes WITHOUT
	 * a version answers a `textDocument/documentSymbol` request sent in the
	 * same tick as a content notification, relative to its publish for that new
	 * content.
	 *
	 * `"reply-first"` means the reply comes first, so the client may drop the
	 * path's version-less publishes until it (the diagnostics fence in
	 * clients/lsp/client.ts `armDiagnosticsFence`): anything published before
	 * the reply was computed before the server read the change.
	 *
	 * Absent (the default) means no fence. That is the only safe default: a
	 * server that publishes the new content BEFORE answering (docker-langserver,
	 * 2-3 ms after didChange, and it never republishes) would have its only
	 * fresh answer dropped. Versioned servers need no fence; their publishes are
	 * checked by version.
	 *
	 * Measured with a raw JSON-RPC session (didChange then documentSymbol in
	 * one write, then publish vs reply order), 2026-09-26, linux:
	 *   yaml-language-server  reply +3..6 ms, publish +207..242 ms  (3/3)
	 *   intelephense          reply +2..4 ms, publish +1005 ms      (3/3)
	 *   docker-langserver     publish +2..3 ms BEFORE reply +2..4 ms (3/3)
	 *   @prisma/language-server reply +5..7 ms, publish +6..10 ms  (23/23), a
	 *     1-4 ms margin, so it is NOT marked: an event-loop hiccup flips it.
	 * Not measured (no binary here): taplo, zls, dart, gleam, clojure-lsp.
	 */
	diagnosticsFence?: "reply-first";
	/**
	 * True for a push-only server whose value depends on a ONE-TIME whole-
	 * workspace index build rather than a per-file cost — e.g. marksman's
	 * cross-file link/anchor graph (#645). A full-tree sweep
	 * (`runWorkspaceDiagnostics`, the engine behind `lens_diagnostics
	 * mode=full`) fires a `didOpen` for every matching file in the project;
	 * without this flag every one of those touches independently pays the
	 * server's full `aggregateWaitMs` racing the SAME cold index build, so on
	 * a real project (34 markdown files in one dogfooded sweep) ALL of them
	 * time out — not because the server is slow per file, but because the
	 * one-time index cost gets charged once per file instead of once per
	 * sweep. When set, `runWorkspaceDiagnostics` pays the full
	 * `aggregateWaitMs` budget only for the FIRST file that touches this
	 * server in one sweep; every subsequent same-sweep touch to the same
	 * server uses `workspaceIndexingWarmWaitMs` instead (the index only needs
	 * to finish once). Undefined/false is the fail-safe default: every touch
	 * — sweep or not — keeps paying the full budget, identical to pre-#645
	 * behavior. Per-edit (non-sweep, `clientScope !== "all"`) touches are
	 * NEVER affected by this flag regardless of its value — the "first
	 * touch"/"warm touch" distinction only exists within one
	 * `runWorkspaceDiagnostics` call (see `createSweepIndexGate` in
	 * `clients/lsp/index.ts`), so a normal per-edit touch always resolves as
	 * a "first" touch and gets the full budget, matching this server's
	 * documented single-touch strategy exactly as before.
	 */
	workspaceIndexing?: boolean;
	/**
	 * Wait budget (ms) for a same-sweep touch to this server AFTER an earlier
	 * touch in the SAME `runWorkspaceDiagnostics` sweep already paid the full
	 * `aggregateWaitMs` cost. Only consulted when `workspaceIndexing` is
	 * true; ignored otherwise. Should be short — once the one-time workspace
	 * index has had a full `aggregateWaitMs` window to build, a per-file
	 * push-only server with a fast native parser (marksman) is expected to
	 * publish quickly, so this is a much smaller ceiling than
	 * `aggregateWaitMs`, not a second full wait. If a genuine timeout still
	 * occurs at this shorter budget the touch is still marked
	 * `diagnosticsTimedOut`/`inconclusive` exactly as before (#634's
	 * unconfirmed rendering is unaffected) — this only shrinks the wasted
	 * wait, it never changes the confirmed/unconfirmed contract.
	 */
	workspaceIndexingWarmWaitMs?: number;
	/**
	 * #6039: `workspace/didChangeWatchedFiles` with `FileChangeType.Created` (1)
	 * for an unopened post-start file causes kotlin-language-server 1.3.13 to
	 * add it as a temporary source file (`Adding temporary source file ... to
	 * source path`), after which `textDocument/didOpen` (and later `didChange`)
	 * never emits `textDocument/publishDiagnostics`. Omitting `FILE_CREATED` on
	 * the watch wire while the document is unopened lets `didOpen` publish
	 * normally (~15 ms for both clean and dirty files) and still index symbols
	 * for sibling files.
	 */
	skipUnopenedCreatedWatch?: boolean;
}

export type AnalyzedNotice = "fsharp/documentAnalyzed" | "$/lean/fileProgress";

interface AnalyzedNoticeRule {
	/** What one notice says about one document version. */
	read(params: unknown): {
		uri?: unknown;
		documentVersion?: unknown;
		/** False: the server is checking this version, or checking it again. */
		checked: boolean;
	};
	/** A publish after the notice starts a check the notice does not cover. A
	 *  server that reports the start of a check itself needs no such guess. */
	publishOutdatesNotice: boolean;
}

/** How each {@link AnalyzedNotice} is read. */
export const ANALYZED_NOTICES: Record<AnalyzedNotice, AnalyzedNoticeRule> = {
	// Sent once, after the last publish of every check (#6050).
	"fsharp/documentAnalyzed": {
		read: (params) => ({ ...noticeDocument(params), checked: true }),
		publishOutdatesNotice: true,
	},
	// #6722, measured (tests/fixtures/lsp-wait-measurements/lean-6722.json):
	// an open publishes `[]` while ranges are processing, and an empty
	// `processing` ends the check, after the publishes on an open and in the
	// same millisecond before them on an edit.
	"$/lean/fileProgress": {
		read: (params) => {
			const processing = (params as { processing?: unknown } | undefined)
				?.processing;
			return {
				...noticeDocument(params),
				checked: Array.isArray(processing) && processing.length === 0,
			};
		},
		publishOutdatesNotice: false,
	},
};

/** The wire's `textDocument`, the one place its version field is read. */
function noticeDocument(params: unknown): {
	uri?: unknown;
	documentVersion?: unknown;
} {
	const { uri, version: documentVersion } =
		(params as { textDocument?: { uri?: unknown; version?: unknown } })
			?.textDocument ?? {};
	return { uri, documentVersion };
}

/** @public — loaded by scripts/probe-clean-signal.mjs through a dynamic import wrapper knip cannot see. */
export const SERVER_DIAGNOSTIC_STRATEGIES: Record<string, DiagnosticStrategy> =
	{
		typescript: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 50,
			aggregateWaitMs: 1000,
			expectSemanticSecondPush: false,
			// #4615: NO `emptyFirstPublish` marker. Measured 2026-10-20 over a raw
			// JSON-RPC wire against typescript-language-server@5.3.0 with
			// typescript@5.9.3: the DIRTY fixture's first publish already carries
			// the finding (code 2322) — `direct`, so holding it can only delay the
			// answer — and a CLEAN file's only publish is an EMPTY settled answer
			// (one publish, nothing after it, nothing on the edit). The hold
			// swallows that answer, so a first clean touch stays unconfirmed and
			// spends the full `aggregateWaitMs` budget for a verdict the server had
			// already sent. The `empty-first` this row used to carry was measured on
			// the `typescript-clean` fixture, whose publish trace was scoped by
			// server id alone while five live fixtures share "typescript": a foreign
			// client's late publish decided the class (#4615). The axis is defined on
			// a DIRTY file and docs/lsp-capability-matrix.md now records this row's
			// measured `direct`; a `clean: true` fixture can never be its source.
			// Tier 3 (#458): typescript-language-server publishes nothing on a
			// clean→clean edit (docs/lsp-capability-matrix.md, re-confirmed
			// 2026-07-12). It's the lone core-set tier-3 server, which is exactly
			// why the cascade lane's in-lane wait is worth skipping for it
			// specifically. Applies to the CLASSIC server only (#524/#529/#558/#5348)
			// — TS7's native `tsc --lsp --stdio` variant shares this
			// "typescript" server id; `getStrategy` answers it with
			// NATIVE_TS7_DIAGNOSTIC_STRATEGY and wait-policy/classification.ts's
			// classifier checks the live snapshot's launchVariant, so neither
			// applies this flag to a native-ts7 instance.
			silentOnClean: true,
			// #6172: loaded p99 8,772 ms x 1.5, rounded up to 100 ms (60 cold
			// touches, idle host contention included); the 120-sample table is
			// tests/fixtures/lsp-wait-measurements/typescript-6172.json, pinned by
			// tests/clients/lsp/server-strategies.test.ts.
			coldSpawnSyncConfirmMs: 13_200,
		},
		// rust (rust-analyzer) has NO row on purpose (#5485). The row that stood
		// here was keyed `rust-analyzer`, the display name, not the registry id, so
		// it never applied and rust (a `mode=pull` server) waited on
		// DEFAULT_STRATEGY; its 3000 / 500 / second-push values were a design
		// guess (commit 3bf9ff93b), never measured. Re-keyed as they were, a cold
		// `lsp_touch_file` still reads clean: 0 of 5 cold touches returned the
		// fixture's type error at 3000 / 500 (and 0 of 5 on the default), because
		// rust-analyzer answers an EMPTY authoritative report for ~0.4 s and the
		// finding lands at 3.6-3.9 s. The `lsp_diagnostics` route differs only in
		// degree (review r1, default: 3 of 5 cold runs found it, 2 returned clean).
		// Only a pull-retry budget above that catches it (7000 / 6000: 3 of 3 on the
		// touch seam), and the retry loop cannot tell a clean file from a loading
		// one, so every clean touch then pays the whole budget (6.7-6.9 s vs 0.9 s
		// on the touch seam; 12.6-12.8 s vs 1.1-1.7 s on `lsp_diagnostics`). That
		// trade is a maintainer decision, not a key rename. #5487 closed the false
		// clean without it: the client asks rust-analyzer for
		// `experimental/serverStatus` and holds a pull to its `quiescent` flag, so
		// a cold touch is inconclusive (`server-loading`), never clean. Raw numbers:
		// tests/fixtures/lsp-wait-measurements/rust-5485.json.
		// #6094: the row below moves NO timing field — every value is
		// DEFAULT_STRATEGY's, the values #5485 measured. It exists only to
		// declare the progress trait: rust-analyzer's flycheck publishes the
		// cargo-check error 2.4-7.6 s after the pull already answered empty
		// (12/12 runs without clippy), bracketed by `$/progress`
		// `rust-analyzer/flycheck/0` begin/end. Declaring the trait makes an
		// empty answer under an active token read not-finished instead of
		// clean, and marks the pair for the one late-primary reader; it adds
		// no inline wait (the #5485 trade above stays refused).
		rust: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			workDoneProgress: true,
			progressBeginGraceMs: 1500,
		},
		// #6634: every timing field is DEFAULT_STRATEGY's; only the hold moves.
		expert: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			emptyUntilRefreshed: {
				notice: "$/progress",
				progressTitle: "Finding Completion Candidates",
			},
		},
		// PythonServer (pyright / basedpyright) — openFilesOnly mode: lazy per-file
		// analysis, startup similar to jedi. seedFirstPush: true because pyright's
		// first publishDiagnostics after didOpen is the complete result for that file.
		python: {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 100,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
		},
		// jedi-language-server is push-only (no pull diagnostics) and its FIRST
		// publishDiagnostics is the complete result (seedFirstPush). But that first
		// push lands just after didOpen+~1s on cold start (Python/parso import) —
		// measured ~1011ms — so a 1000ms aggregate budget misses it by a hair and
		// returns zero. 3000ms gives cold-start headroom without stalling the warm path.
		"python-jedi": {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 100,
			aggregateWaitMs: 3000,
			expectSemanticSecondPush: false,
		},
		// #6503: every timing field is DEFAULT_STRATEGY's; only the hold moves.
		swift: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			emptyUntilRefreshed: {
				notice: "workspace/diagnostic/refresh",
				rootFile: "Package.swift",
				createdSuffix: ".swift",
			},
		},
		// Opengrep security scanner (cross-language LSP). It pushes an EMPTY result
		// during the one-time rule-load window at startup, then the real scan after
		// `semgrep/rulesRefreshed` — so never seed the first push, and hold that
		// empty publish (`emptyUntilRefreshed`, #4763): without the hold it
		// ended the touch as "answered" and the findings arrived after the wait.
		// Push-only (no pull
		// diagnostics). Warm per-file scan ~1.3s; the first touch in a session may
		// also pay rule-load (~3.5s cold). aggregateWaitMs is 3500: it's this
		// server's OWN deadline, bounded by the per-edit caller cap as a ceiling
		// (#242), so on a 2500ms-capped edit opengrep waits min(2500, 3500)=2500
		// and on uncapped paths it gets its full 3500. 3500 covers warm and most
		// cold; a cold scan that overruns isn't lost — late diagnostics are cached
		// and surface on the next unchanged-content read through the content-bound
		// auxiliary carry-over path.
		opengrep: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 250,
			aggregateWaitMs: 3500,
			expectSemanticSecondPush: false,
			// Opengrep re-scans only on a fresh didOpen — didChange is a no-op for it.
			reopenOnResync: true,
			rescansOnSave: true,
			emptyUntilRefreshed: { notice: "semgrep/rulesRefreshed" },
		},
		// ast-grep structural linter (sgconfig-gated auxiliary LSP). Push-only,
		// compiles the project rules on the first scan of a session, and — like
		// Opengrep — is re-synced via didClose+didOpen so edits trigger a re-scan.
		// Conservative budget until measured against real projects (#239).
		// ast-grep re-scans on didChange (verified: toggling the violation count
		// 3→1→4→2 returns the correct fresh count each touch, with matching doc
		// versions), so reopen isn't needed and didChange is the lighter path.
		// aggregateWaitMs is 1800: its warm scan is ~1.3s, so 1000 was under-budgeted
		// (only masked before because the old with-auxiliary deadline was a global
		// max() floor; now each server has its own caller-cap-bounded deadline, #242,
		// so the budget must actually cover the scan).
		"ast-grep": {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 1800,
			expectSemanticSecondPush: false,
			reopenOnResync: false,
		},
		// zizmor (GitHub Actions security scanner, auxiliary LSP #272). Push-only
		// (no pull diagnostics). Its audit set is compiled-in — there's no rule-load
		// window like Opengrep — so the FIRST publishDiagnostics after didOpen IS the
		// complete result: seedFirstPush. It re-scans on didChange (FULL sync), so no
		// reopen-on-resync. A native single-workflow audit is sub-second offline;
		// online mode may add a GitHub-API round-trip, so 2000ms gives headroom
		// (bounded by the per-edit caller cap as a ceiling, #242), and any late online
		// finding can surface on the next unchanged-content read through the
		// content-bound auxiliary carry-over path.
		zizmor: {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 2000,
			expectSemanticSecondPush: false,
			reopenOnResync: false,
			// #3548: zizmor@main `crates/zizmor/src/lsp.rs` `initialized()`
			// registers `textDocument/didSave` DYNAMICALLY (`include_text: true`),
			// and `did_save` re-audits and republishes with `version: None` — the
			// same surplus shape as opengrep's static save rescan (#3482). This is
			// presently INERT: `applyDynamicCapabilities` (client.ts) does not map
			// a dynamic didSave registration to anything, and `negotiateSaveOptions`
			// (sync-kind.ts) reads only the static `initialize` reply, so
			// `state.saveOptions` never gets set for zizmor and `sendDidSave` never
			// fires (its `if (!save) return;` guard). Set now anyway, measured
			// fact style (like `silentOnClean`'s launch-variant scoping above): the
			// day dynamic registration is honoured, this is the correct value with
			// no further plumbing, and `expectSaveRescan`/`rescansOnSave`'s
			// counting logic does not care how `saveOptions` got set — proven by
			// `ZIZMOR-SAVE-RESCAN-EXPECTED` in
			// tests/clients/lsp/late-auxiliary-findings.test.ts, which sets
			// `state.saveOptions` directly (the same shape as the pre-existing
			// `SAVE-RESCAN-EXPECTED` opengrep test) rather than through the
			// unbuilt dynamic-capability path.
			rescansOnSave: true,
		},
		// docker-language-server (the primary `docker-official` alternate, #5961).
		// Deviation, measured on v0.20.1 with a real buildx: after `didOpen` it
		// publishes on `didChange` only when its finding set changes (open BAD:
		// v0, one row; BAD plus a newline: silent; GOOD: v2, none; GOOD plus a
		// newline: silent; BAD: v4, one row), and no capability declares that.
		// pi-lens clears its cache on resync, so an unchanged set reads as lost;
		// close+reopen publishes each time. Its `didClose` publishes a
		// version-less empty set while every lint carries a version, so
		// `publishesOnClose` drops that set before it can answer the reopen.
		// The other fields are DEFAULT_STRATEGY's: nothing else was measured.
		"docker-official": {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			reopenOnResync: true,
			publishesOnClose: true,
		},
		// typos (source-code spell checker, auxiliary LSP #283). Push-only (no pull
		// diagnostics). Its dictionary is compiled in — there's NO rule-load window
		// like Opengrep — so the FIRST publishDiagnostics after didOpen IS the
		// complete result: seedFirstPush. It re-scans on didChange (FULL sync), so no
		// reopen-on-resync. A native single-file spell scan is sub-100ms, so the seed
		// arrives near-instantly; aggregateWaitMs is a generous ceiling (bounded by
		// the per-edit caller cap, #242) that the early seed resolves well under.
		typos: {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			reopenOnResync: false,
			// #3548: see `publishesOnClose`'s doc comment above — typos'
			// `did_close` always publishes an empty, version-less set.
			publishesOnClose: true,
		},
		// fallow (dead-code scanner, auxiliary LSP #6173). Push-only. Measured
		// against fallow-lsp 3.37.0 over raw stdio and through the production
		// touch seam: it publishes on first open and on `didSave` only, never
		// on `didChange` (identical, newline-only and semantic changes all
		// silent for 3 s; close+reopen silent 3.5 s), and a `didSave` publishes
		// at the current version 577-600 ms later. It advertises the bare-
		// number sync shape (`textDocumentSync: 1`), which carries no save
		// options, so `negotiateSaveOptions` honours `changeAnsweredOnSave`
		// for that shape (sync-kind.ts); a saved touch then sends the save
		// through the ordinary #3405 path. NOT `rescansOnSave`: fallow's save
		// publish answers the change's own send, so counting it as additional
		// leaves a timed-out touch's mark expecting a second publication
		// that never comes (#6173 r2).
		// seedFirstPush: the open publish already carries the complete set
		// (one `unused-export` finding, version 1, in the raw probe).
		// aggregateWaitMs stays at the 1500 default: the measured save-to-
		// publish latency fits inside it with margin.
		fallow: {
			seedFirstPush: true,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			changeAnsweredOnSave: true,
		},
		// marksman (Markdown LSP, #274). Push-based; native binary so the per-file
		// parse is fast, but its value is CROSS-file (broken intra-repo links,
		// missing anchors/heading refs) which needs the workspace index — so the
		// first push after didOpen can be empty before indexing completes. Don't
		// seed it (like opengrep/rust-analyzer); a modest 1500ms aggregate covers
		// warm edits, and any late cross-file finding surfaces on the next touch.
		marksman: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			// #645: a full-tree sweep opens every markdown file, all racing the
			// SAME one-time workspace index build — pay the 1500ms budget once
			// per sweep (the first markdown file touched), not once per file.
			// 250ms covers a warm per-file publish (native binary, fast parse)
			// once the index has already had a full aggregateWaitMs window.
			workspaceIndexing: true,
			workspaceIndexingWarmWaitMs: 250,
			// #799 / run 35914033696: marksman is push-only and publishes NOTHING on
			// a clean transition — there is no pull fallback and no sync-confirm protocol (unlike
			// typescript's tsserver commands), so a clean markdown file's touch
			// waits its full budget with zero signal either way. Marking it
			// `silentOnClean` lets the generic push-only clean-confirm gate
			// (`touchFile`, the `classifyCascadeWaitTier`-driven fallback next to
			// the tsserver sync-confirm block) treat "no publish within budget,
			// notify succeeded" as CONFIRMED clean instead of inconclusive/timed
			// out — closing the observed 2x20s-per-sweep burn on clean markdown
			// (evidence: agents.md timed out at 20009ms/20014ms on both the
			// warm-up attempt and its retry, with zero diagnostics either time).
			silentOnClean: true,
			// #6161 F2: warm DIRTY publish latency through the production
			// touch path on a 210-file copy of this repo's Markdown, 30 samples
			// each for 1-finding and ~200-finding edits, idle and under bounded
			// CPU load (MEASUREMENT.md): loaded p99 856 ms across the realistic
			// cells. 1300 ms = that p99 x 1.5, rounded up. Residual: a very
			// large finding set publishing past 1300 ms reads clean until the
			// next touch (findings surface then; not lost). Raw numbers:
			// tests/fixtures/lsp-wait-measurements/marksman-6161.json.
			silentQuietWindowMs: 1300,
		},
		// cue lsp serve (#1522, #1519, #1520). Measured directly against the real
		// v0.17.1 binary (`getWorkspaceDiagnosticsSupport` reports
		// `mode: "push-only"`; no pull support advertised).
		//
		// It reports load/parse (syntax) errors as you type, but leaves
		// conflicting-value/constraint-failure (evaluation) errors to `cue vet`
		// — the #1522 cue-vet auxiliary runner covers that gap. So the syntax
		// diagnostics this strategy governs are a REAL but PARTIAL signal, not
		// full CUE validation.
		//
		// The repaired clean-signal probe measured cue as publishing a versioned
		// clean-transition set (run 35914033696), so this marker stays absent:
		// the cascade must retain its normal early-publish path.
		//
		// seedFirstPush: true — the one cold-open case that DOES publish (a
		// file that is already broken) sends the complete single diagnostic on
		// its first push; there is no observed partial-then-complete sequence to
		// wait out.
		//
		// aggregateWaitMs: 2000 covers the measured warm edit-to-publish latency
		// (~930ms, syntax reparse) with margin; a cold spawn's first push (~2.1s
		// end-to-end including process start) is bounded separately by
		// maxClientWaitMs, not this per-diagnostics budget.
		// intelephense (php, #3310). Measured directly against the real v1.18.5
		// binary over a raw JSON-RPC session answering `workspace/configuration`
		// the way pi-lens does (2026-09-23, linux):
		//
		//   +284ms  initialize response — NO diagnosticProvider (push-only)
		//   +295ms  publishDiagnostics diags=0  version=undefined   <- pre-index
		//   +301ms  indexingStarted
		//   +689ms  indexingEnded
		//   +696ms  publishDiagnostics diags=2  version=undefined   <- the answer
		//
		// so `emptyFirstPublish: "indexing"`: the first publish is an artifact of
		// the cold index, not an answer. The same session on a genuinely CLEAN
		// file publishes `[]` at +304ms and `[]` AGAIN at +663ms (right after
		// `indexingEnded`), which is what lets the held publish be released by
		// the server's own second publish instead of by a timer — and a WARM
		// touch (a second file, index already built) publishes the real set
		// FIRST at +5ms, so the hold costs nothing once the session is warm.
		//
		// seedFirstPush: false — the measurement above is the direct refutation
		// of "the first push is complete" for this server.
		// pullRetryBudgetMs: 0 — no pull provider is advertised at all.
		// aggregateWaitMs: 8000 — the budget must cover the cold index window,
		// which is what the second (real) publish waits on: ~0.4s for a 139-file
		// index on the dev box, ~5s on the nightly ubuntu runner (#3217's
		// transcript). Per-edit callers cap this as a CEILING (#242), so an
		// interactive edit still waits only its own cap; the uncapped paths (the
		// tool-smoke LSP gate, which itself caps at 8000ms) get the full budget,
		// and the cold index is paid once per session, not once per touch.
		php: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 8000,
			expectSemanticSecondPush: false,
			emptyFirstPublish: "indexing",
			// #3484: the fence reply (+2..4 ms) precedes the publish (~+1 s).
			diagnosticsFence: "reply-first",
		},
		// terraform-ls: NO `emptyFirstPublish` marker (#4615). The earlier
		// `empty-first` reading (2026-09-27..29, and the nightlies 2026-10-17..20)
		// came from a probe that counted terraform-ls's EMPTY set for the
		// WORKSPACE DIRECTORY URI. terraform-ls publishes that set in the same
		// ~1 ms burst as the file's own finding, and the probe's drainer kept rows
		// by server id only, so the directory row was read as the file's first
		// publish. Scoped to the fixture's own document, the first publish carries
		// the finding: `direct` (terraform-ls 0.39.0, 16/16 cold runs). The hold
		// was also a no-op for a dirty file: the one-shot hold is spent on the
		// directory row or an unrelated `.tf` file, never on the finding. On a
		// clean `.tf` file it could swallow the file's own `[]`, which costs a
		// wait to the ceiling (inferred from code, not probed).
		terraform: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
		},
		// yaml-language-server (#3484): the default strategy plus the measured
		// fence order — reply +3..6 ms, publish +207..242 ms after didChange.
		yaml: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			diagnosticsFence: "reply-first",
		},
		// Svelte's pull diagnostics settle after the default 1500ms budget on a
		// cold server. The tool-smoke gate caps waits at 8000ms, so give this
		// server enough aggregate budget to return its seeded findings (#3311).
		svelte: {
			seedFirstPush: false,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 4000,
			expectSemanticSecondPush: false,
		},
		// csharp-ls loads (design-time-builds) the restored project AFTER
		// `initialize` returns, so the publish for a seeded CS0029 lands inside
		// `waitForDiagnostics`, not inside the client wait. MEASURED A/B over two
		// nightly Tool-smoke runs of the same fixture with `dotnet restore` already
		// done — the ONLY difference between them was this budget:
		//   * `aggregateWaitMs` 1500 (the default): run 36054901266 →
		//     `[csharp] touched=0`, 4.05s after `Restored …/toolsmoke.csproj`.
		//     A real compiler error read as clean.
		//   * 8000: run 36058292424 → `[csharp] touched=1`, 6.49s after the same
		//     line; gate run 36059988117 → `lsp_diagnostics returned 1 primary
		//     finding`, 4.86s after it.
		// Both windows INCLUDE workspace bootstrap + spawn + initialize, so they
		// bound the wait from above: the required budget is in (1500, 4860] ms.
		// 6000 covers the measured gate window with margin and stays under the
		// tool-smoke gate's own 8000ms ceiling (that relation is pinned by
		// tests/config/lsp-gate-population.test.ts), so the gate can still witness
		// this budget. CONFIRMED at 6000 by run 36064829436: `✓ csharp csharp-ls 1
		// lsp_diagnostics returned 1 primary finding`, 4.78s after `Restored
		// …csproj`, census unchanged at gated 31 / handshake-only 8 / unavailable 6
		// — so 6000 is measured as sufficient, not merely inferred from the 8000
		// runs above. It is deliberately NOT the ceiling: an `lsp_diagnostics` call
		// that passes no `waitMs` pays this budget in full on a file the server never
		// publishes for (`tools/lsp-diagnostics.ts` leaves `maxClientWaitMs`
		// undefined → `perServerTimeout` has no caller cap), so every 1000ms here
		// is 1000ms of turn latency on the no-publication path (#3402 review r2).
		// Every other field is DEFAULT_STRATEGY's value on purpose: csharp-ls is
		// `mode=pull`/tier-1 authoritative-clean (#3311 investigator table), and
		// nothing has measured its pull retry, so this entry moves the one field
		// that was measured and no other (pinned in
		// tests/clients/lsp/server-strategies.test.ts).
		// expert/vue deliberately have NO entry: the same two runs show
		// `touched=0` at BOTH 1500 and 8000, so the budget is not what stops them
		// publishing and an 8000 entry would buy nothing while costing every
		// uncapped production call 6.5 extra seconds. Expert's cause is a project
		// that boots after the cold call (#3405); its gate row polls to a
		// readiness deadline instead (`lspGateReadiness` in
		// `scripts/smoke-tools.mjs`). A probe that wants a long window sets
		// `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS` — a flat harness override that
		// needs no production budget. fsharp had no entry for the same reason
		// until #5916 sent `AutomaticWorkspaceInit` (#5904); it has one now, below.
		csharp: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 6000,
			// #6077: csharp-ls 0.20/0.21 answer the first pull empty while loading
			// and the finding on a later pull; the hold sends one real retry.
			expectSemanticSecondPush: true,
		},
		// fsautocomplete (#6050) loads the project and type-checks it after
		// `initialize` returns, so the publish for a seeded FS0001 lands inside the
		// touch's wait, past the 1500 default: the first F# check of a session read
		// `inconclusive` and the second, 0.34 s later, `confirmed`. MEASURED with
		// the option #5916 sends in force, fsautocomplete 0.87.0, a cold .fsproj
		// touch. A host with the budget lifted to 30 s, spawn end to publish:
		// 1.95 to 2.20 s (five runs), 1.90 to 2.22 s (five runs on two cores). The
		// CI runner is slower. Tool-smoke A/B on the same fixture, restore to the
		// end of the cold touch (spawn + publish; spawn alone is 1.8 to 2.9 s):
		//   * 1500 (no row): `[fsharp] touched=0` on four nights (runs
		//     48390639786, 48655704336, 48693170792, 48709031128), 3.3 to 4.0 s.
		//   * 3000: run 48730841117 → `touched=0`, 5.63 s, the wait expired.
		//   * 8000: runs 48733870091, 48733881224, 48733891821 → `touched=1`, 6.55,
		//     5.27 and 5.14 s; the gate row 5.97, 4.84 and 4.96 s.
		// So the publish is past 3000 ms and at most 6.55 - 1.83 = 4.72 s after the
		// wait starts (the smallest spawn overhead the 1500 runs leave).
		// Raw numbers: tests/fixtures/lsp-wait-measurements/fsharp-6050.json,
		// pinned by tests/clients/lsp/server-strategies.test.ts. 5000 clears that
		// 4.72 s bound by 6 percent and the estimate at the measured spawn (about
		// 3.9 s) by 1.3 x. It is a ceiling, not a delay: a touch that publishes
		// returns at once. It is paid in full when fsautocomplete never publishes
		// for an uncapped call (+3.5 s over the default, under the tool-smoke
		// gate's 8000 ms ceiling), and by a capped one up to its cap: the per-edit
		// runner's 2500 ms cap can still end a cold per-edit touch before the publish.
		// A budget for the first touch of a session only has no seam:
		// `workspaceIndexing` exists only inside one sweep, a per-edit or
		// single-file touch always counts as a first touch.
		// This number alone does not help a script (`.fsx`), loose or beside a
		// project: on every open and edit fsautocomplete first publishes the set it
		// already holds, `[]` for a script it has not checked, so the cold touch
		// ends on that `[]` at any budget. The real set follows 0.7 to 1.2 s later
		// on a cold server, then `fsharp/documentAnalyzed` with the URI and version
		// (five runs a cell, fsharp-script-6050.json beside the file above).
		// Every other field is DEFAULT_STRATEGY's on purpose: nothing measured
		// fsautocomplete's pull retry or debounce, so this entry moves the one field
		// that was.
		fsharp: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 5000,
			expectSemanticSecondPush: false,
			emptyUntilAnalyzed: "fsharp/documentAnalyzed",
			// #6218: fsautocomplete 0.87.0 declares Incremental sync and
			// `save: {includeText: true}`. pi-lens sends it a ranged didChange
			// and a didSave carrying the same new text in one breath; it handles
			// the save first, then applies the change (computed on the old text)
			// to the saved text. The reporter's mid-write snapshot then read as
			// `#endif has no matching #if` on the empty last line, stamped with
			// the current version: 3/3 raw runs, and through the write and the
			// commit gate. With 1500 ms between the two, or with the save sent
			// on the change's own publish, the same bytes answer clean at the
			// right version (3/3 and 18/18 sends). The save stays: it is what
			// makes fsautocomplete re-check a dependent file, whose publish a
			// later source=lsp read of that file reports.
			didSaveOvertakesChange: true,
		},
		// #6722: Lean publishes `[]` before it has checked a file. The budgets are
		// DEFAULT_STRATEGY's: the check of the fixture ends about 0.4 s after a
		// cold didOpen (lean-6722.json), and a longer one reads unconfirmed.
		lean: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			emptyUntilAnalyzed: "$/lean/fileProgress",
		},
		// deno (the typescript alternate) is a PULL server (`mode=pull`,
		// docs/lsp-capability-matrix.md) that answers every cold touch, but the
		// answer can take longer than DEFAULT_STRATEGY's 1500ms: the pull is
		// abandoned and the touch reads `touched=0` (#5464). MEASURED over the
		// nightly tool-smoke `LSP handshake layer` row, spawn + initialize + pull:
		//   * green 1.27, 1.59, 1.57, 3.80, 3.42s (five runs, 2026-11-06..08);
		//   * red at the 1500 default: 4.60s (d8bd7a331) and 4.15s (242b2e3d2) —
		//     same runner image and deno 2.9.8 on both sides, so the touch time
		//     moved, not the code.
		// A CPU-starved local host (one core shared with 4 busy loops, cold HOME)
		// reproduced the red 3 of 3 at the default and completed in 3.86, 4.02 and
		// 5.49s once the cap was lifted (two further runs ran past an 8000ms pull
		// and are not covered by any budget under the gate's ceiling). Raw numbers:
		// tests/fixtures/lsp-wait-measurements/deno-5464.json, pinned by
		// tests/clients/lsp/server-strategies.test.ts. 7000 = 1.25 x the slowest
		// COMPLETED touch (5.49s). It is a ceiling, not a delay: a pull server that
		// answers returns at once, so a warm or fast touch pays nothing, and the
		// budget is only paid in full when deno never answers an uncapped call.
		// The CI runner was not instrumented for this row: the CI figures are
		// run-log timestamps, the starved ones are this host's.
		// Every other field is DEFAULT_STRATEGY's on purpose: nothing measured
		// deno's pull retry or debounce, so this entry moves the one field that was.
		deno: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 7000,
			expectSemanticSecondPush: false,
		},
		// #6039: every timing field stays at DEFAULT_STRATEGY's value; only
		// `skipUnopenedCreatedWatch` moves, measured against kotlin-language-server
		// 1.3.13 on Temurin 21.
		kotlin: {
			seedFirstPush: false,
			pullRetryBudgetMs: 250,
			debounceMs: 150,
			aggregateWaitMs: 1500,
			expectSemanticSecondPush: false,
			skipUnopenedCreatedWatch: true,
		},
		cue: {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 2000,
			expectSemanticSecondPush: false,
			reopenOnResync: false,
		},
		// lua-language-server is push-only and was silent on clean transitions in
		// the repaired probe (run 35914033696). Keep the marker on the measured
		// server id so the cascade can skip its in-lane wait safely.
		lua: {
			seedFirstPush: true,
			pullRetryBudgetMs: 0,
			debounceMs: 150,
			aggregateWaitMs: 2000,
			expectSemanticSecondPush: false,
			silentOnClean: true,
		},
	};

/** Native TS7 can publish multiple versionless partial-program snapshots for a
 * single open. Its first push is therefore provisional; a quiet window, rather
 * than a protocol-unstable publication count, establishes the settled push. */
const NATIVE_TS7_DIAGNOSTIC_STRATEGY: DiagnosticStrategy = {
	...SERVER_DIAGNOSTIC_STRATEGIES.typescript,
	seedFirstPush: false,
	// #5348: the classic-only marker must not leak through the shared server id.
	// It turns a wait that lapses with no publish into a confirmed clean, and
	// nothing measures that a push-only TS7 build publishes a file's errors
	// inside the budget. Native TS7 7.0.2 and `effect-tsgo` (this strategy is
	// also its) are pull servers, so the marker is not read for them today (see
	// `silentOnClean`).
	silentOnClean: false,
	// #6172: the cold sync bound was measured on the classic server only; the
	// shared server id must not carry it to a typescript-go launch (#5348 shape).
	coldSpawnSyncConfirmMs: undefined,
};

/** Fallback for unknown servers. Conservative defaults. */
const DEFAULT_STRATEGY: DiagnosticStrategy = {
	seedFirstPush: false,
	pullRetryBudgetMs: 250,
	debounceMs: 150,
	aggregateWaitMs: 1500,
	expectSemanticSecondPush: false,
};

/** One strategy field's treatment on a command-override launch (#4833). */
interface OverrideStrategyDecision {
	/**
	 * `inherit` = the override keeps the row's value; `reset` = the default;
	 * `longer` = the longer of the row's budget and the default.
	 */
	readonly keep: "inherit" | "reset" | "longer";
	readonly why: string;
}

/**
 * #4833: what a `serverOverrides.<id>.command` launch does with EVERY
 * {@link DiagnosticStrategy} field of the row keyed by its catalog server id.
 * The row was measured on the catalog binary, but `DEFAULT_STRATEGY` is the
 * default for a server nobody measured, not the fail-safe value of each field:
 * resetting a protocol workaround reads a file sooner (a false clean).
 *
 * Direction of the default, per field. FAIL-SAFE = it waits longer or reads
 * unconfirmed; FAIL-OPEN = it reads clean sooner.
 *   - `inherit` = the row's value is the restrictive direction (it adds work, a
 *     hold or a drop whose worst case is a timeout); resetting would be
 *     fail-open.
 *   - `longer` = a wait budget: never shorter than the default.
 *   - `reset` = an optimistic claim (skip a wait, trust a first push); the
 *     default is fail-safe.
 *
 * Mapped over `keyof DiagnosticStrategy`, so a new field fails to compile until
 * decided; `tests/config/lsp-override-copy-census.test.ts` reads the interface
 * and checks the effect of each decision on every catalog row.
 */
export const OVERRIDE_STRATEGY_FIELDS: {
	readonly [K in keyof DiagnosticStrategy]-?: OverrideStrategyDecision;
} = {
	seedFirstPush: {
		keep: "reset",
		why: "True takes the first push as complete (optimistic); the default waits for the settle.",
	},
	pullRetryBudgetMs: {
		keep: "longer",
		why: "How long an empty first pull is held before it reads clean; zero skips the hold, so never shorter than the default.",
	},
	debounceMs: {
		keep: "longer",
		why: "A settle window; a shorter one reads sooner, so never shorter than the default.",
	},
	aggregateWaitMs: {
		keep: "longer",
		why: "A wait budget measured on the catalog binary (opengrep cold scan 3.5 s); never shorter than the default.",
	},
	expectSemanticSecondPush: {
		keep: "inherit",
		why: "Adds a second pull after an empty fast first pull; the default reads that empty answer.",
	},
	reopenOnResync: {
		keep: "inherit",
		why: "Re-opens an edited document for a scanner that ignores didChange; dropping it loses every later finding.",
	},
	rescansOnSave: {
		keep: "inherit",
		why: "Expects the publish a save triggers; at worst the wait times out as unconfirmed.",
	},
	changeAnsweredOnSave: {
		keep: "reset",
		why: "Permission to send a save this binary never advertised, measured on the catalog binary only; the default grants no bare-number exception, and an object-shaped declaration from the override binary is still honored by negotiation itself.",
	},
	didSaveOvertakesChange: {
		keep: "inherit",
		why: "Holds a save until the server answered the change it saves (#6218); resetting sends both at once, and a server that handles the save first then holds wrong bytes and reports errors they do not have.",
	},
	emptyUntilRefreshed: {
		keep: "inherit",
		why: "Holds the empty answer given before the rules load, the package is prepared or the first build ends; dropping it reads that empty as clean.",
	},
	publishesOnClose: {
		keep: "inherit",
		why: "Drops the version-less close-time empty publish; dropping it lets a stale empty overwrite a real answer.",
	},
	emptyFirstPublish: {
		keep: "inherit",
		why: "Holds the empty pre-index first publish (#3310); dropping it reads that empty as clean.",
	},
	emptyUntilAnalyzed: {
		keep: "inherit",
		why: "Holds an empty publish until the server says it analyzed that version (#6050); dropping it reads an early empty as clean.",
	},
	diagnosticsFence: {
		keep: "inherit",
		why: "Drops version-less publishes that predate the edit; the worst case is a timeout, never a false clean.",
	},
	silentOnClean: {
		keep: "reset",
		why: "True skips the in-lane wait on a clean transition (optimistic); the default waits in full.",
	},
	workDoneProgress: {
		keep: "reset",
		why: "True advertises window.workDoneProgress and holds an empty answer under an active token; an override binary was never measured to send that signal, so it gets the default (no advertisement).",
	},
	progressBeginGraceMs: {
		keep: "reset",
		why: "Read only with workDoneProgress, so it resets with it; an override binary was never measured for its begin delay, so its empty answer keeps the default settled reading.",
	},
	silentQuietWindowMs: {
		keep: "reset",
		why: "Shortens a silent server's wait on a warm latency measured on the catalog binary; an override binary pays the full aggregate.",
	},
	coldSpawnSyncConfirmMs: {
		keep: "reset",
		why: "Lengthens a cold-spawn confirm on a bound measured on the catalog binary; an override binary keeps the push budget.",
	},
	workspaceIndexing: {
		keep: "reset",
		why: "True shortens later same-sweep waits (optimistic); the default pays the full budget every touch.",
	},
	workspaceIndexingWarmWaitMs: {
		keep: "reset",
		why: "Read only with workspaceIndexing, so it resets with it.",
	},
	skipUnopenedCreatedWatch: {
		keep: "inherit",
		why: "Omits workspace/didChangeWatchedFiles Created before didOpen for servers where that notice poisons subsequent publishes; dropping it hangs post-start files until timeout.",
	},
};

/**
 * The row for a command-override launch: the default strategy with the row's
 * `inherit` fields and the longer of its `longer` budgets applied. A field the
 * table does not name resets (fail closed); an id with no row is the default.
 */
function overrideStrategy(serverId: string): DiagnosticStrategy {
	const row = SERVER_DIAGNOSTIC_STRATEGIES[serverId];
	if (!row) return DEFAULT_STRATEGY;
	const strategy: DiagnosticStrategy = { ...DEFAULT_STRATEGY };
	for (const [field, value] of Object.entries(row)) {
		if (!Object.hasOwn(OVERRIDE_STRATEGY_FIELDS, field)) continue;
		const keep =
			OVERRIDE_STRATEGY_FIELDS[field as keyof DiagnosticStrategy].keep;
		if (keep === "inherit") Object.assign(strategy, { [field]: value });
		else if (keep === "longer" && typeof value === "number") {
			const floor = DEFAULT_STRATEGY[field as keyof DiagnosticStrategy];
			if (typeof floor === "number") {
				Object.assign(strategy, { [field]: Math.max(value, floor) });
			}
		}
	}
	return strategy;
}

/**
 * #6161 F3: the ONE read of the measured quiet window a row grants. Both
 * readers of a `silentQuietWindowMs` row — the warm-touch wait cap and the
 * joined-spawn `heldBeforeTouch` clause in `touchFile` — ask here, so the
 * two-field condition (`silentOnClean === true` AND a defined window) cannot
 * diverge between the cap and the held bonus.
 */
export function measuredQuietWindowMs(
	strategy: DiagnosticStrategy,
): number | undefined {
	return strategy.silentOnClean === true
		? strategy.silentQuietWindowMs
		: undefined;
}

export function getStrategy(
	serverId: string,
	launchVariant?: LspLaunchVariant,
): DiagnosticStrategy {
	if (serverId === "typescript" && isTsgoLaunchVariant(launchVariant)) {
		return NATIVE_TS7_DIAGNOSTIC_STRATEGY;
	}
	// #4833: a `serverOverrides.<id>.command` launch runs another binary, so the
	// catalog row's optimistic claims reset and its restrictive fields stay.
	if (launchVariant === "override") return overrideStrategy(serverId);
	return SERVER_DIAGNOSTIC_STRATEGIES[serverId] ?? DEFAULT_STRATEGY;
}

/**
 * The user's `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS` override, read at call time
 * so a changed environment stays live. Undefined when unset or not positive.
 */
export function readEnvDiagnosticsWaitMs(): number | undefined {
	return positiveIntEnv(
		"PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS",
		undefined,
		MAX_TIMER_DELAY_MS,
	);
}

/**
 * #6175: how long after a send this server may still publish: the user's
 * override, else the server's own row, never more than the caller's limit. A
 * fact about the server, not about who asks.
 */
export function serverWaitMs(
	server: {
		readonly serverId: string;
		readonly launchVariant?: LspLaunchVariant | undefined;
	},
	limitMs: number,
): number {
	return Math.min(
		limitMs,
		readEnvDiagnosticsWaitMs() ??
			getStrategy(server.serverId, server.launchVariant).aggregateWaitMs,
	);
}
