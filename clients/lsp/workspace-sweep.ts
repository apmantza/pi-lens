/**
 * Workspace diagnostics sweep (#6236, the second LSPService split).
 *
 * Owns `ensureWarmForSweep`, `runWorkspaceDiagnostics` (including its pre-open
 * pass, cache lookup/write-back, warm-attach routing, per-server group worker
 * pool, and `workspace/diagnostic` pull fast path), `collectWorkspaceDiagnosticFiles`,
 * and `SweepIndexGate`. Reaches `LSPService` only through the narrow
 * {@link WorkspaceSweepHost} interface and imports nothing from `./index.js`.
 */
import * as nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { untilAborted, withDeadline } from "../deadline-utils.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import {
	WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
	applyAuxiliarySuppressions,
	dropExcludedServers,
	enabledDefaultAuxiliaryServerIds,
} from "../dispatch/auxiliary-lsp.js";
import {
	MAX_TIMER_DELAY_MS,
	nonNegativeIntEnv,
	positiveIntEnv,
} from "../env-utils.js";
import { testGateRole } from "../file-role.js";
import { getProjectIgnoreMatcher, isExcludedDirName } from "../file-utils.js";
import { logLatency, phaseFinished, phaseStarted } from "../latency-logger.js";
import {
	isAtOrAboveHomeDir,
	normalizeMapKey,
	realpathOrResolve,
} from "../path-utils.js";
import type { ProjectDiskStamp } from "../project-disk-stamp.js";
import { getAmbientAbortSignal } from "../safe-spawn.js";
import { isWarmAttached, tryWarmAttachedDiagnostics } from "../warm-attach.js";
import type { LSPClientInfo, LSPDiagnostic } from "./client.js";
import type { SpawnedServer } from "./client-registry.js";
import { getServersForFileWithConfig } from "./config.js";
import {
	goPackageFilesToAnnounce,
	type ImportScope,
	importTargetsToAnnounce,
} from "./created-import-targets.js";
import {
	type BoundToCurrentDisk,
	hashDiagnosticContent,
	noDiagnosticsStatus,
	type PrimaryUnavailableCause,
	primaryUnavailableCause,
	type TouchFileResult,
	touchCoverageGap,
	touchPrimaryAnswered,
	warmAnswerBinding,
} from "./diagnostic-binding.js";
import { groupFilesByPrimaryServer, runPerServerGroups } from "./grouping.js";
import { demoteInferredProjectDiagnostics } from "./inferred-project.js";
import { lspLanguageIdForFile } from "./language-id.js";
import type { LSPServerInfo } from "./server.js";
import { isAuxiliary } from "./server-traits.js";
import { disabledPrimaries } from "./session-roots.js";
import {
	buildScopeKey,
	createWorkspaceDiagnosticsCacheContext,
} from "./workspace-diagnostics-cache.js";
import { acquireWorkspaceSweepHold } from "./workspace-sweep-hold.js";

const SCOPED_DEPENDENCY_TOUCH_MAX = 32;

// #667: the sweep warm-up round trip's OWN generous, one-time budget —
// deliberately larger than any single per-file sweep budget (`perFileMs` in
// `runWorkspaceDiagnostics`, or the batch tool's per-file wait) because this
// pays for whatever a cold tsserver-style server needs to finish its internal
// project load/index before it can usefully answer ANY diagnostics request,
// not just one file's worth of work. Env-tunable like every other wait budget
// in the LSP layer.
function warmupTimeoutMs(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_WARMUP_TIMEOUT_MS",
		20_000,
		MAX_TIMER_DELAY_MS,
	);
}

// #744: short pause between the first warm-up round trip and the single retry
// `ensureWarmForSweep` gives a server that didn't warm on its first attempt.
// Deliberately small — it's a breather for a server mid-relaunch/index (the
// state where warmup failure is most likely, e.g. a sweep starting seconds
// after an `lsp_service_reset`), not a second full budget. Read at call time so
// tests can drive the retry without waiting out a real backoff. 0 disables the
// pause entirely (retry fires immediately).
function warmupRetryBackoffMs(): number {
	return nonNegativeIntEnv(
		"PI_LENS_LSP_WARMUP_RETRY_BACKOFF_MS",
		500,
		MAX_TIMER_DELAY_MS,
	);
}

/**
 * #1618: discriminated cause for an unconfirmed (`timedOut: true`)
 * `LSPWorkspaceDiagnosticResult` — replaces the old single `timedOutFiles`
 * bucket, which conflated a real budget timeout with a thrown error (the
 * `unconfirmedErrored = length - unconfirmedTimedOut` dead-subtraction bug
 * downstream in `tools/lens-diagnostics.ts` was structurally always 0
 * because the sweep's own catch block set BOTH `error` and `timedOut`) and
 * with a service torn down mid-sweep by the idle-reset race (81 files that
 * left zero trace and rendered as "check didn't complete within budget").
 *
 * - `budget` — the outer per-file `withDeadline` wrapper never got a result
 *   back at all within `perFileMs`.
 * - `inconclusive` — `touchFile`'s own `.inconclusive` flag (#570): the
 *   notify write or the diagnostics wait itself timed out. Also used for a
 *   group skipped after a failed pre-sweep server warm-up (#744) — the
 *   check was never even attempted, which is inconclusive, not a timeout.
 * - `coverage_gap` — legacy/downstream classification for an auxiliary
 *   scanner gap. New sweep results carry the lane ids in
 *   `unconfirmedServerIds` without setting the file-wide `timedOut` verdict.
 * - `service_destroyed` — the LSP service was torn down (`resetLSPService`)
 *   while this sweep was still in flight; the remainder of the sweep never
 *   even attempted a language-server round trip for this file.
 * - `error` — the per-file check threw.
 * - `binding_mismatch` — never set by this module. `tools/lens-diagnostics.ts`
 *   classifies a result into this reason AFTER the sweep returns, when its
 *   content-binding fingerprint no longer matches disk (`boundToCurrentDisk:
 *   false`, or a hash check that failed post-hoc) — the LSP layer itself
 *   considered the touch confirmed, but the file changed under it. Listed
 *   here so both modules share one discriminated union rather than the tools
 *   layer inventing a second, parallel one (#1618 review round 2).
 */
export type LSPWorkspaceUnconfirmedReason =
	| "budget"
	| "inconclusive"
	| "coverage_gap"
	| "service_destroyed"
	| "error"
	| "binding_mismatch"
	// #6637: lookBeforeAnswer says a file may have changed outside pi and the
	// walk that would tell the server could not vouch for it.
	| "stale_risk"
	// #2052: the file lies outside every initialized session cwd, so no client
	// was asked at all. NOT a timeout and NOT a clean result: the sweep has no
	// evidence about this file either way. It shares `timedOut: true` with the
	// other members purely because that flag is what excludes a result from the
	// workspace-cache write-back — persisting a declined file as confirmed
	// clean would replay a false clean on every later sweep, which is the whole
	// defect #2052 exists to close.
	| "outside_project_root"
	// #4403: no primary answered: it could not start, or was still starting
	// (a #744 warm-up failure). Not a deadline, so it must not render as one.
	| "primary_unavailable"
	// #6098: no primary answered because the registry refused every one that
	// would serve the file: pi has not trusted the project. A retry cannot
	// change that.
	| "primary_trust_refused"
	// #6098: at least one primary was refused for that reason and another did not
	// answer for another one (not started, still starting, or disabled).
	| "primary_trust_mixed"
	// #4403: no primary answered because the operator disabled every one that
	// would serve the file. A retry cannot change that.
	| "primary_disabled"
	// #4403 round 4: the operator disabled the primary and its `fallbackFor`
	// alternate could not start, or was still starting. A retry may help.
	| "primary_disabled_fallback"
	// #6083: the touch completed without a deadline lapse, but the primary
	// did not answer — a custom primary with no pull provider has published
	// nothing for this file. Retrying after it publishes may help; until
	// then the file is unconfirmed, never a confirmed clean.
	| "primary_no_diagnostics"
	// #6175: the server declares it reports no diagnostics, so no server checks
	// the file. A rerun cannot change that; it is never a confirmed clean.
	| "no-diagnostics";

/** #4403: the sweep reason for a touch whose primaries did not answer. */
const SWEEP_REASON_FOR_CAUSE: Record<
	PrimaryUnavailableCause,
	LSPWorkspaceUnconfirmedReason
> = {
	unstarted: "primary_unavailable",
	either: "primary_unavailable",
	trustRefused: "primary_trust_refused",
	eitherTrust: "primary_trust_mixed",
	disabled: "primary_disabled",
	disabledFallback: "primary_disabled_fallback",
};

export interface LSPWorkspaceDiagnosticResult {
	filePath: string;
	diagnostics: LSPDiagnostic[];
	count: number;
	error?: string;
	/**
	 * True when this file's primary per-file check was NOT confirmed — either
	 * `touchFile`'s own `.inconclusive` flag was set (#570: the notify write
	 * or the diagnostics wait itself timed out), the OUTER `perFileMs`
	 * `withDeadline` wrapper never got a result back at all, or the check
	 * threw. `diagnostics` is a default-empty placeholder in every one of
	 * those cases, not a confirmed result, and must not be treated as
	 * "confirmed clean" by any caller reconciling this into cached state
	 * (#571). An auxiliary-only gap is represented separately by
	 * `unconfirmedServerIds`: answering lanes remain usable, while cache and
	 * state-replacement consumers still require full coverage. Absent/false
	 * means the primary check completed within budget; workspace-pull results are
	 * always confirmed (a pull either returns a real report or the caller
	 * falls back to per-file, never a silent empty default).
	 */
	timedOut?: boolean;
	/**
	 * #6637: `lookBeforeAnswer.mayBeStale` answered true for this file: a disk
	 * change outside pi may not have reached the server. It is unconfirmed like
	 * `timedOut`, and never authoritative or cacheable.
	 */
	staleRisk?: true;
	/**
	 * #1618: WHY `timedOut` is true — see {@link LSPWorkspaceUnconfirmedReason}.
	 * Always set alongside `timedOut: true` on every path this sweep
	 * produces; absent only on a legacy/test double that predates this field.
	 */
	unconfirmedReason?: LSPWorkspaceUnconfirmedReason;
	/** #6175: every primary declares it reports no diagnostics (primary fact only). */
	primaryNoDiagnostics?: true;
	/** #6175: auxiliary servers whose answer stands beside a no-diagnostics primary. */
	answeredServerIds?: string[];
	/**
	 * Auxiliary lanes that did not contribute evidence for this file. Their
	 * absence narrows coverage, but does not invalidate diagnostics returned by
	 * answering servers. A result carrying this field is usable for delivery,
	 * but is not eligible to replace the fully-covered workspace cache.
	 */
	unconfirmedServerIds?: string[];
	/**
	 * #744: true when this file's per-file check was never even attempted
	 * because its primary language server failed the pre-sweep warm-up (an
	 * initial round trip plus one retry both left it cold — e.g. marksman still
	 * building its workspace index). Such a server would re-pay its full timeout
	 * on every one of its files and drag the whole sweep, so the group is skipped
	 * up front. Always accompanies `timedOut: true` (the result is unconfirmed,
	 * NOT a confirmed-clean `[]`); this flag only records WHY, so the outcome
	 * reads honestly as "skipped after failed warm-up" rather than "ran clean".
	 */
	skippedWarmupFailure?: boolean;
	/**
	 * #1093: wall-clock time (ms) these diagnostics were actually OBSERVED. For
	 * a result served from the workspace-diagnostics cache (a replay of an older
	 * scan) it is that entry's `scannedAt`; for a fresh result (#3573) it is the
	 * stamp taken before the sweep read the file (a pull: before its request).
	 * Callers reconciling this into the footer widget must pass it as the
	 * `observedAt` stamp so a cache-hit replay doesn't re-arm the mtime-staleness
	 * gate (`reconcileStaleWidgetFiles`) and keep a resolved finding on screen
	 * (the #1092 touchedAt-re-arming defect), and so a write that landed while
	 * the sweep was analysing the file is newer than the row.
	 */
	observedAt?: number | undefined;
	/**
	 * #1104: sha256 of the file bytes this result's diagnostics were computed
	 * against, when known — from the pull path's server-answered `resultId`
	 * flow (a "full" `workspace/diagnostic`/`textDocument/diagnostic` report is
	 * bound to the content pi-lens last sent the server (#3505 b); an
	 * "unchanged" report inherits the prior fingerprint) or, for a per-file
	 * touch, the SAME `contentHash` the #1095 push-path binding records. Absent
	 * means "no hash available" (never fabricated) — the cache-record site below
	 * then honestly stores no contentHash and a later `lookup()`'s binding reads
	 * "unknown", exactly the pre-#1104 behavior for that entry. A workspace
	 * pull answer without one is not recorded at all (#3505 b).
	 */
	contentHash?: string;
	/**
	 * Monotonic token reserved when this file entered the scan, rather than when
	 * its asynchronous LSP work settled. Consumers use it to reject late old
	 * results (#1198).
	 */
	writeIndex?: number;
	/** #1198: explicit content-binding verdict from a per-file touch. */
	boundToCurrentDisk?: BoundToCurrentDisk;
}

/**
 * #645: tracks, for ONE `runWorkspaceDiagnostics` sweep, which server ids
 * have already had at least one file pay the full `aggregateWaitMs` wait
 * budget. `touchFile` consults this (via `LSPTouchFileOptions.sweepIndexGate`)
 * only for servers whose strategy is marked `workspaceIndexing: true` —
 * every other server is untouched. Deliberately a plain per-sweep object
 * (created fresh by `runWorkspaceDiagnostics`, never stored on `LSPService`
 * itself) so this is scoped to a single sweep call and can never leak state
 * across sweeps or affect a per-edit touch, which never receives one.
 */
export interface SweepIndexGate {
	/**
	 * Returns true the first time it's called for `serverId` in this sweep
	 * (and records that it was called), false on every subsequent call for
	 * the same `serverId`. Synchronous and side-effecting by design — callers
	 * must call it exactly once per touched file's server list (see
	 * `touchFile`'s upfront per-server precompute) so a single `touchFile`
	 * call's internal helper re-invocations don't each consume a separate
	 * "first touch" slot.
	 */
	consumeFirstTouch(serverId: string): boolean;
}

/** Create a fresh, empty {@link SweepIndexGate} for one `runWorkspaceDiagnostics` call. */
export function createSweepIndexGate(): SweepIndexGate {
	const seen = new Set<string>();
	return {
		consumeFirstTouch(serverId: string): boolean {
			if (seen.has(serverId)) return false;
			seen.add(serverId);
			return true;
		},
	};
}

const WORKSPACE_DIAGNOSTICS_CONCURRENCY = 8;

// #621: a single-server group (the common case — one language, one server)
// used to pre-open its ENTIRE file list in one uninterrupted burst (#608)
// before the per-file diagnostics-wait loop even started. That coalesces
// watched-files notifications into one flush (the #608 fix's intent), but at
// real project scale (~150 files) it also dumps the whole group on the
// server's single-threaded request queue essentially at once, forcing it to
// ingest/typecheck the full burst before any per-file diagnostics request
// even gets a turn — observed to collapse to near-100% per-file timeouts on
// a ~150-file TS project (pi-drykiss dogfooding). `lsp_diagnostics`'
// bounded-concurrency batch/directory mode (tools/lsp-diagnostics.ts, default
// 8) never has this problem: it only ever has ~8 files in flight at once.
// Chunking the pre-open+process cycle to the same width gets both properties:
// each chunk's opens still land inside `WatchedFilesQueue`'s 100ms debounce
// window and coalesce into one flush (bounded burst, not per-file — the
// original #608 bug pre-opened lazily one file at a time with a full
// diagnostics wait in between, which is what defeated the debounce), while no
// single burst ever exceeds this width regardless of total group size.
const WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE = positiveIntEnv(
	"PI_LENS_LSP_WORKSPACE_PREOPEN_CHUNK",
	8,
);

// #584: opengrep has no `workspace/diagnostic` pull support (push-only,
// docs/servercapabilities.md) and `reopenOnResync: true` (wait-policy/strategies.ts)
// means every per-file LSP touch already forces a full re-scan anyway — there's
// no incremental win from routing it through the sweep's per-file loop. On a
// full workspace sweep it instead dominates the per-file wait (its own
// wait-tier budget is the slowest of any spawned server) and serializes with
// everything else in its server group (#387). Its findings for a BULK/
// full-workspace scan come from `opengrep-client.ts` — a dedicated CLI
// extractor that scans the whole tree once and is read via
// `project-diagnostics/extractors.ts`, same architecture as knip/jscpd/
// gitleaks. The per-edit real-time LSP path (clientScope "primary"/
// "with-auxiliary") is untouched by this — opengrep still attaches there.
export { WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS };

// Budget for one project-wide `workspace/diagnostic` pull (#387 Item 2). Larger
// than a per-file wait — it's a single request but scans the whole program —
// yet bounded so a hung server still falls back to the per-file path.
function workspacePullBudgetMs(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_WORKSPACE_PULL_MS",
		30_000,
		MAX_TIMER_DELAY_MS,
	);
}

// Hard cap on the workspace-diagnostics walk. Even though this is an explicit,
// user-invoked project-wide tool, the walk must be bounded so a misrooted run
// (e.g. cwd that resolves to $HOME) can't enumerate an entire home tree (#250).
// Generous — real projects are well under this; override for monorepos.
const DEFAULT_MAX_WORKSPACE_DIAGNOSTIC_FILES = 5000;

export function getMaxWorkspaceDiagnosticFiles(): number {
	return positiveIntEnv(
		"PI_LENS_LSP_WORKSPACE_MAX_FILES",
		DEFAULT_MAX_WORKSPACE_DIAGNOSTIC_FILES,
	);
}

/**
 * Async, event-loop-yielding walk of the workspace to find LSP-supported source
 * files. Uses `fs.promises.readdir` so each directory read hands control back to
 * the loop — a synchronous `readdirSync` recursion blocks the loop for the whole
 * O(N) enumeration (~44ms at 1.4k files, scaling linearly on monorepos).
 *
 * Directory/file exclusion goes through the SAME ignore matcher every other scan
 * surface uses: `isExcludedDirName` for default dependency/build dirs plus the
 * project's `.pi-lens.json` / `.gitignore` patterns via `getProjectIgnoreMatcher`.
 * Previously this walk used its own hardcoded skip-dir set, which silently
 * dropped user `"ignore": [...]` patterns and diverged from the canonical list
 * (#243). The walk is also hard-capped (#250).
 */
export async function collectWorkspaceDiagnosticFiles(
	root: string,
	maxFiles: number = getMaxWorkspaceDiagnosticFiles(),
	signal?: AbortSignal,
	homeDir?: string,
): Promise<string[]> {
	const files: string[] = [];
	// #747/#250: the 5000-file cap alone bounds total work, but from a cwd at or
	// above $HOME the walk still traverses (and pulls diagnostics for) 5000 files
	// spread across every unrelated repo under home. Refuse outright — walking
	// nothing is the honest result; the caller (runWorkspaceDiagnostics →
	// tools/lens-diagnostics.ts) renders "unsafe root" so an empty sweep never
	// reads as a clean project. Same ceiling as fresh-fetch.ts / the cheap-tier
	// scanner. By real path on both sides (#4911).
	if (
		isAtOrAboveHomeDir(
			realpathOrResolve(root),
			realpathOrResolve(homeDir ?? os.homedir()),
		)
	)
		return files;
	const ignoreMatcher = getProjectIgnoreMatcher(root);
	// #703: prime the tracked-files set once before the walk so a tracked file
	// matching a `.gitignore`/global pattern still gets its workspace
	// diagnostics pulled. Fail-open on no-git/spawn failure.
	await ignoreMatcher.ensureTrackedIndex();
	async function walk(current: string): Promise<void> {
		if (signal?.aborted || files.length >= maxFiles) return;
		let entries: nodeFs.Dirent[];
		try {
			entries = await nodeFs.promises.readdir(current, {
				withFileTypes: true,
			});
		} catch {
			return;
		}
		for (const entry of entries) {
			if (signal?.aborted || files.length >= maxFiles) return;
			if (entry.isSymbolicLink()) continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (isExcludedDirName(entry.name)) continue;
				if (ignoreMatcher.isIgnored(full, true)) continue;
				await walk(full);
			} else if (
				// #1974: the getServersForFileWithConfig lookup (an extension match
				// against the registered LSP servers; Bash's pathFilter also reads up
				// to 4 KB of the file from disk) still gates first, ahead of
				// isIgnored's per-call minimatch pattern compile — the same
				// order-independent shape as the four walkers fixed for #1974.
				entry.isFile() &&
				getServersForFileWithConfig(full).length > 0 &&
				!ignoreMatcher.isIgnored(full, false)
			) {
				files.push(full);
			}
		}
	}
	await walk(root);
	return files;
}

export interface WorkspaceSweepTouchOptions {
	diagnostics?: "none" | "document";
	collectDiagnostics?: boolean;
	clientScope?: "primary" | "with-auxiliary" | "all";
	source?: string;
	maxClientWaitMs?: number;
	maxDiagnosticsWaitMs?: number;
	replyDeadlineAt?: number;
	excludeServerIds?: ReadonlySet<string>;
	sweepIndexGate?: SweepIndexGate;
	warmupOverride?: boolean;
	warmupAttempt?: number;
}

export interface WorkspaceWarmupOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface WorkspaceWarmupResult {
	performedWarmup: boolean;
	failedServerIds: string[];
	/** #799: true when `failedServerIds` came from the negative cache
	 * (`demonstratedCold`) rather than a fresh warm-up attempt — lets a
	 * caller/log distinguish "we already knew this was cold" from "this
	 * attempt just failed". */
	skippedFromCache?: boolean;
	/**
	 * #6098: the cause the warm-up's own touch stated when it named a refusal
	 * (`trust-refused`). Absent otherwise: the sweep then derives the cause
	 * from the ids as before.
	 */
	trustRefusedCause?: Extract<
		PrimaryUnavailableCause,
		"trustRefused" | "eitherTrust"
	>;
}

export interface WorkspaceSweepOptions {
	maxFiles?: number;
	signal?: AbortSignal;
	onProgress?: (completed: number, total: number) => void;
	/** Called after a cold sweep warm-up successfully brings a server group
	 * online. The caller may use this to refresh host observability UI. */
	onServerReady?: () => void;
	/**
	 * Reserve per-file reconciliation order at scan admission time. The
	 * callback is never called at result-settlement time (#1198).
	 */
	nextWriteIndex?: () => number;
	/**
	 * Explicit file list (#461): skip the project walk entirely and route
	 * exactly these files through the sweep. Used by lens_diagnostics'
	 * `paths` scope restrictor so a wrapper (e.g. "git-staged files only")
	 * gets the full mode=full treatment without paying for a whole-project
	 * walk. Caller is responsible for resolving/deduping/filtering these
	 * (lens-diagnostics.ts already applies the ignore matcher the same way
	 * the walk does before calling in).
	 */
	files?: string[];
	/**
	 * Auxiliary servers the operator's configuration turns off
	 * (`--no-ast-grep`, `astGrep.enabled=false`; #4944), left unstarted on
	 * top of `WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`.
	 */
	excludeServerIds?: ReadonlySet<string>;
	/**
	 * #6418: per-target-file exclusions, so a nested project's project-scoped
	 * switch decides that file rather than the sweep's cwd. Takes precedence
	 * over {@link excludeServerIds} when present.
	 */
	excludeServerIdsForFile?: (
		filePath: string,
	) => ReadonlySet<string> | undefined;
	/**
	 * #6547: the project's disk stamp from `lookBeforeAnswer`, read before this
	 * sweep. Without it every file is asked again and no stored answer is served.
	 */
	diskStamp?: ProjectDiskStamp | undefined;
	/**
	 * #6637: `lookBeforeAnswer.mayBeStale`, the one value the answer already
	 * computes. A stale file is never served from or written to the stored cache,
	 * and its fresh sweep result is unconfirmed.
	 */
	mayBeStale?: (filePath: string) => boolean;
}

/**
 * Narrow host interface the workspace sweep needs from `LSPService` (#6236).
 *
 * Keeps `workspace-sweep.ts` decoupled from `index.ts` (zero imports from
 * `./index.js`): `LSPService` supplies the one production implementation, and
 * unit tests can drive the sweep through a fake host with no real server.
 */
export interface WorkspaceSweepHost {
	checkDestroyed(): boolean;
	demonstratedReadyKeyFor(
		server: LSPServerInfo,
		filePath: string,
	): Promise<string | undefined>;
	isDemonstratedReady(key: string): boolean;
	isDemonstratedCold(key: string): boolean;
	markDemonstratedCold(key: string): void;
	getRegisteredClient(key: string): LSPClientInfo | undefined;
	touchFile(
		filePath: string,
		content: string,
		options?: WorkspaceSweepTouchOptions,
	): Promise<TouchFileResult | undefined>;
	getClientForFile(
		filePath: string,
		maxWaitMs?: number,
	): Promise<SpawnedServer | undefined>;
	getClientsForFile(
		filePath: string,
		excludeServerIds?: ReadonlySet<string>,
	): Promise<{ clients: SpawnedServer[] }>;
	shouldSkipNotify(
		filePath: string,
		contentHash: string,
		serverId: string,
		client: LSPClientInfo,
	): boolean;
	preOpenNotify(
		key: string | undefined,
		entry: SpawnedServer,
		send: () => Promise<boolean | void>,
	): Promise<void>;
	sweepDocumentDrift(): Promise<void>;
	hasLiveClientHoldingDocument(filePath: string): boolean;
	serverIdsNotHoldingDocument(filePath: string): Promise<ReadonlySet<string>>;
	announceCreatedFiles(
		filePaths: readonly string[],
		extraFiles?: readonly string[],
	): void;
	/**
	 * Optional hook so `LSPService` routes internal sweep warm-up calls back
	 * through `service.ensureWarmForSweep` (preserving test spies on that public
	 * entry). When omitted, `WorkspaceSweep` runs its own `ensureWarmForSweep`.
	 */
	ensureWarmForSweep?(
		representativeFile: string,
		options?: WorkspaceWarmupOptions,
	): Promise<WorkspaceWarmupResult>;
}

export class WorkspaceSweep {
	constructor(private readonly host: WorkspaceSweepHost) {}

	/**
	 * #667: shared warm-check/ensure-warm step for BOTH `lsp_diagnostics`
	 * (`tools/lsp-diagnostics.ts`'s batch/directory sweep) and
	 * `lens_diagnostics mode=full` (`runWorkspaceDiagnostics` below) — one
	 * implementation instead of two hand-copied ones, since both already
	 * share `groupFilesByPrimaryServer`/`runPerServerGroups` (#631).
	 *
	 * Root cause this closes (#667): `serverCountReady:1` only proves the
	 * server process spawned and passed the LSP `initialize` handshake — it
	 * does NOT prove the server can usefully answer a diagnostics request
	 * yet. tsserver-style servers can still be loading/indexing the project
	 * internally for seconds after `initialize` resolves, and without this
	 * check whichever file(s) land first in a sweep pay that cost as
	 * individual per-file timeouts (observed: the first 5 files of a
	 * 100-file sweep all hit the exact per-file ceiling with
	 * `serverCountReady:1`, file 6 onward clean and fast).
	 *
	 * `representativeFile` should be one file from the group/batch about to
	 * be swept — used only to resolve which server(s) serve it and, if
	 * needed, to perform the warm-up touch itself.
	 *
	 * Cheap/no-op when every non-auxiliary server for `representativeFile`
	 * has already answered a confirmed diagnostics touch earlier in THIS
	 * session (`isDemonstratedReady` — set by `touchFile`): resolves
	 * the server list and root(s) (no spawn, no I/O beyond that) and
	 * returns immediately. Only when at least one candidate server hasn't
	 * demonstrated readiness does this perform one deliberate warm-up
	 * `touchFile` round trip against `representativeFile`, bounded by its
	 * OWN generous budget (`warmupTimeoutMs`/`PI_LENS_LSP_WARMUP_TIMEOUT_MS`
	 * — distinct from the per-file sweep budget), and waits for it to
	 * settle (success, timeout, or abort) before returning. This does NOT
	 * change the per-file wait budgets or confirmed/unconfirmed contract
	 * (#242/#611/#634) the sweep itself uses — it only runs once, before
	 * the sweep's own loop starts.
	 *
	 * Returns `performedWarmup: true` only when the round trip actually ran
	 * (false = already warm, no-op) — tests assert on this to guard against
	 * the warm-up becoming a mandatory extra round trip on every sweep.
	 *
	 * #744: a warm-up that TIMES OUT is no longer left as a silent dead end.
	 * The old one-shot behavior left a wedged server (observed live: marksman,
	 * a `workspaceIndexing` server, burned the full 20s and stayed cold) with
	 * no re-warm and no skip — so every subsequent per-file touch in the sweep
	 * re-paid a full per-file budget against it and timed out again, dragging
	 * the whole sweep. Now: on a failed warm-up this retries exactly once (after
	 * a short `warmupRetryBackoffMs` breather — the state where warm-up fails is
	 * usually a server mid-relaunch/index that just needs a moment), and if the
	 * retry ALSO leaves the server cold it is reported in `failedServerIds`. The
	 * caller (the sweep loop) skips that server's files up front and marks them
	 * unconfirmed, so per-file touches stop paying its timeout. This is a
	 * sweep-scoped skip (the caller discards `failedServerIds` when the sweep
	 * ends), deliberately NOT the global `broken` cooldown map: a server that is
	 * merely still indexing is not broken and must not be cooldown-banned across
	 * the whole session — it just wasn't ready for THIS sweep.
	 *
	 * "Failed warm-up" is measured per non-auxiliary server via the SAME
	 * `demonstratedReady` signal `touchFile` marks on a confirmed round trip: a
	 * server whose key is still absent from `demonstratedReady` after both
	 * attempts never proved it can answer diagnostics, unless another rooted
	 * member of its `fallbackFor` family did (#3939: a never-spawned alternate or
	 * a preferred that lost to its working alternate is not a failure). Warm-up stays
	 * `clientScope:"primary"` (not the sweep's `"all"`) on purpose: `"all"`
	 * would additionally spawn the sweep-EXCLUDED auxiliaries
	 * (`WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`), which is work this warm-up does not
	 * need. (Before #1549 it was also unsafe: `touchFile`'s `inconclusive` flag was
	 * touch-wide, so one slow advisory auxiliary suppressed the `demonstratedReady`
	 * marking for a perfectly healthy primary — falsely condemning it. The verdict is
	 * per-server now, and the marking loop skips only the servers that did not answer
	 * for themselves, so the scope choice is a cost argument rather than a
	 * correctness one.) Recording per-primary-server outcomes and skipping
	 * on those is the correct, non-regressing way to cover the servers the sweep
	 * actually gates on (the sweep groups by primary server, so the group this
	 * warms IS the one whose per-file touches would drag).
	 */
	async ensureWarmForSweep(
		representativeFile: string,
		options: WorkspaceWarmupOptions = {},
	): Promise<WorkspaceWarmupResult> {
		if (this.host.checkDestroyed() || options.signal?.aborted) {
			return { performedWarmup: false, failedServerIds: [] };
		}
		const servers = getServersForFileWithConfig(representativeFile).filter(
			(s) => !isAuxiliary(s),
		);
		if (servers.length === 0) {
			return { performedWarmup: false, failedServerIds: [] };
		}

		// A server with no resolvable root never spawns a client for this file
		// either way, so it can't block "already warm" — only servers that WILL
		// actually be used count toward the readiness check. Same key
		// derivation `touchFile` uses to mark readiness (`demonstratedReadyKeyFor`)
		// so this lines up exactly regardless of what a client instance itself
		// reports as its `.root`.
		const keys = await Promise.all(
			servers.map((server) =>
				this.host.demonstratedReadyKeyFor(server, representativeFile),
			),
		);
		// #3939 F1: a `fallbackFor` pair is ONE family. Acquisition serves the file
		// from the first member that spawns (`getClientForFile`) and starts an
		// alternate only when its preferred declines (`getClientsForFile`), so the
		// member that never served is cold by construction, not by failure. Any
		// rooted member that demonstrated readiness satisfies the whole family; a
		// family with no ready member keeps every rooted member cold, so a selected
		// fallback that fails to answer still counts. Same identity rule as
		// `getClientsForFile`: an alternate joins an EARLIER attached preferred
		// (registry order); one whose preferred is not attached (denied, wrong
		// extension) heads its own family. Walking only backwards cannot cycle.
		const headOf = new Map<string, string>();
		const familyHead = servers.map((server) => {
			const preferredHead =
				server.fallbackFor === undefined
					? undefined
					: headOf.get(server.fallbackFor);
			const head = preferredHead ?? server.id;
			headOf.set(server.id, head);
			return head;
		});
		const isColdAt = (i: number): boolean => {
			const key = keys[i];
			if (key === undefined || this.host.isDemonstratedReady(key)) {
				return false;
			}
			return !servers.some((_, j) => {
				const peerKey = keys[j];
				return (
					peerKey !== undefined &&
					familyHead[j] === familyHead[i] &&
					this.host.isDemonstratedReady(peerKey)
				);
			});
		};
		const alreadyWarm = servers.every((_, i) => !isColdAt(i));
		if (alreadyWarm) return { performedWarmup: false, failedServerIds: [] };

		// #799: negative cache. Every server that still needs warming (not
		// already `demonstratedReady`) was ALSO left cold by a warm-up earlier
		// this session (`demonstratedCold`, populated below when a warm-up's
		// initial attempt + retry both fail) — skip straight to the group-skip
		// accounting the caller already has for `failedServerIds`, instead of
		// re-paying the initial-attempt + retry round trip all over again. A
		// MIXED group (one server cached cold, another never tried) still runs
		// the real warm-up — the never-tried server deserves its fair shot, and
		// `touchFile`'s multi-server spawn already covers both in one call.
		const cachedColdServerIds: string[] = [];
		let allNonWarmCached = true;
		for (let i = 0; i < servers.length; i++) {
			const key = keys[i];
			if (key === undefined || !isColdAt(i)) continue;
			if (this.host.isDemonstratedCold(key)) {
				cachedColdServerIds.push(servers[i].id);
			} else {
				allNonWarmCached = false;
			}
		}
		if (allNonWarmCached && cachedColdServerIds.length > 0) {
			logLatency({
				type: "phase",
				phase: "lsp_sweep_warmup_cached_cold",
				filePath: representativeFile,
				durationMs: 0,
				metadata: { serverIds: cachedColdServerIds },
			});
			return {
				performedWarmup: false,
				failedServerIds: cachedColdServerIds,
				skippedFromCache: true,
			};
		}

		let content: string;
		try {
			content = await nodeFs.promises.readFile(representativeFile, "utf-8");
		} catch {
			// Nothing to warm up with — the real sweep's own read will surface
			// the file error.
			return { performedWarmup: false, failedServerIds: [] };
		}
		if (options.signal?.aborted) {
			return { performedWarmup: false, failedServerIds: [] };
		}

		const timeoutMs = options.timeoutMs ?? warmupTimeoutMs();

		// A non-auxiliary server that WILL spawn for this file (resolvable key)
		// but whose key is still absent from `demonstratedReady` after an attempt
		// never proved it can answer diagnostics — that's a failed warm-up. A
		// server with an unresolvable key never spawns here, so it can't fail this
		// way and is excluded (never skipped by the caller for this file).
		// #2525: same split the readiness logic above already makes — `keys[i]`
		// is `undefined` exactly when the server resolves no key for this file,
		// i.e. it will never spawn here (DenoServer without a deno.json). The
		// `lsp_sweep_warmup_*` records must not claim to have warmed it. Free:
		// `keys` is already resolved, so this costs no filesystem work.
		const rootedServerIds: string[] = [];
		const unrootedServerIds: string[] = [];
		for (let i = 0; i < servers.length; i++) {
			if (keys[i] !== undefined) rootedServerIds.push(servers[i].id);
			else unrootedServerIds.push(servers[i].id);
		}
		const unrootedCandidates = {
			count: unrootedServerIds.length,
			ids: unrootedServerIds,
		};

		const stillColdServerIds = (): string[] => {
			const cold: string[] = [];
			for (let i = 0; i < servers.length; i++) {
				if (isColdAt(i)) cold.push(servers[i].id);
			}
			return cold;
		};

		let trustRefusedCause:
			| Extract<PrimaryUnavailableCause, "trustRefused" | "eitherTrust">
			| undefined;
		const runWarmupTouch = async (attempt: number): Promise<void> => {
			if (options.signal?.aborted) return;
			const startedAt = Date.now();
			logLatency({
				type: "phase",
				phase: "lsp_sweep_warmup_start",
				filePath: representativeFile,
				durationMs: 0,
				metadata: {
					serverIds: rootedServerIds,
					unrootedCandidates,
					timeoutMs,
					attempt,
				},
			});
			const warmupAttempt = this.host.touchFile(representativeFile, content, {
				diagnostics: "document",
				// #3187: stays FALSE. This touch wants a verdict, not findings: its
				// `clientScope: "primary"` evidence does not speak for the auxiliaries
				// the sweep's own `clientScope: "all"` touch waits on, so collecting
				// here would prime this file's `lastKnownDiagnostics` from a narrower
				// scope than the result that follows (and an empty confirm would delete
				// a previously confirmed record). `touchFile`'s sync-confirm gates key
				// off `source` instead, so the verdict still arrives at ~grace+RTT.
				collectDiagnostics: false,
				clientScope: "primary",
				source: "lsp_sweep_warmup",
				maxClientWaitMs: timeoutMs,
				maxDiagnosticsWaitMs: timeoutMs,
				// #669: the caller's cap here is the warm-up budget for a genuinely
				// COLD server — it must act as a floor, not the usual ceiling, or
				// `perServerTimeout` silently shrinks it to the strategy's normal
				// warm-state `aggregateWaitMs` (e.g. 1000ms for typescript) instead
				// of the requested 20000ms.
				warmupOverride: true,
				// #799: only attempt 1 gets the cold-start floor — see the
				// `warmupAttempt` doc on `LSPTouchFileOptions`.
				warmupAttempt: attempt,
			});
			const warmed = await untilAborted(
				withDeadline(warmupAttempt, {
					ms: timeoutMs,
					onTimeout: "undefined",
				}),
				options.signal,
			);
			const stated = warmed?.primaryUnavailableCause;
			trustRefusedCause =
				stated === "trustRefused" || stated === "eitherTrust"
					? stated
					: undefined;
			const coldServerIds = stillColdServerIds();
			logLatency({
				type: "phase",
				phase: options.signal?.aborted
					? "lsp_sweep_warmup_aborted"
					: coldServerIds.length > 0
						? "lsp_sweep_warmup_failed"
						: "lsp_sweep_warmup_done",
				filePath: representativeFile,
				durationMs: Date.now() - startedAt,
				metadata: {
					serverIds: rootedServerIds,
					unrootedCandidates,
					timeoutMs,
					attempt,
					coldServerIds,
				},
			});
		};

		await runWarmupTouch(1);
		let failedServerIds = stillColdServerIds();
		// #3502: the clients this warm-up judged. A cold verdict is cached only
		// for the client it is about; one retired while the warm-up awaited (a
		// crash respawn, an eviction) leaves its replacement to earn its own.
		// No client at all (a spawn that fails) is a verdict too, #799's
		// negative cache for it; registration forgets it (`ensureClientForServer`).
		const warmedClients = keys.map((key) =>
			key === undefined ? undefined : this.host.getRegisteredClient(key),
		);

		// One retry, and only when the first attempt actually left a server cold —
		// a short backoff first so a server mid-relaunch/index gets a breather
		// rather than an immediate second hammer.
		// #6098: a trust refusal is instant and a retry cannot change it, so it
		// pays no backoff and no second attempt.
		if (
			failedServerIds.length > 0 &&
			trustRefusedCause === undefined &&
			!options.signal?.aborted
		) {
			const backoffMs = warmupRetryBackoffMs();
			if (backoffMs > 0) {
				await untilAborted(
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, backoffMs);
						timer.unref?.();
					}),
					options.signal,
				);
			}
			if (!options.signal?.aborted) {
				await runWarmupTouch(2);
				failedServerIds = stillColdServerIds();
			}
		}

		// #5097: an abort cut this warm-up, and its pull was cancelled with it, so
		// the server was never asked to finish: unknown, not cold. The sweep's own
		// signal and the call's ambient scope are two spellings of the same Esc.
		const abandoned =
			options.signal?.aborted === true ||
			getAmbientAbortSignal()?.aborted === true;
		// #6098: a refusal is not cached cold: the cached skip carries no cause,
		// and the next sweep's own refused touch is instant and states it again.
		if (
			failedServerIds.length > 0 &&
			!abandoned &&
			trustRefusedCause === undefined
		) {
			// #799: record the negative cache so a LATER sweep this session
			// skips straight past re-paying this warm-up (initial + retry).
			// Cleared automatically the moment the server demonstrates
			// readiness through any path (`markDemonstratedReadyKey`).
			for (let i = 0; i < servers.length; i++) {
				const key = keys[i];
				if (
					key !== undefined &&
					failedServerIds.includes(servers[i].id) &&
					this.host.getRegisteredClient(key) === warmedClients[i]
				) {
					this.host.markDemonstratedCold(key);
				}
			}
		}
		return {
			performedWarmup: true,
			failedServerIds,
			...(trustRefusedCause !== undefined && { trustRefusedCause }),
		};
	}

	private runWarmupForSweep(
		representativeFile: string,
		options?: WorkspaceWarmupOptions,
	): Promise<WorkspaceWarmupResult> {
		if (this.host.ensureWarmForSweep) {
			return this.host.ensureWarmForSweep(representativeFile, options);
		}
		return this.ensureWarmForSweep(representativeFile, options);
	}

	/**
	 * Actively scan every LSP-supported source file under a project root.
	 * This is intentionally expensive and used only by explicit project-wide tools.
	 */
	async runWorkspaceDiagnostics(
		cwd: string,
		options: WorkspaceSweepOptions = {},
	): Promise<LSPWorkspaceDiagnosticResult[]> {
		// #1618: hold the shared sweep gate for this call's ENTIRE lifetime —
		// counter-based (not a boolean) so two overlapping `mode=full` calls each
		// release independently, and try/finally so a throw or an aborted sweep
		// still releases it (a leaked hold would permanently disable idle reset,
		// the inverse defect). While held, `clients/runtime-turn.ts`'s idle-reset
		// timer defers instead of destroying this service mid-sweep.
		const releaseSweepHold = acquireWorkspaceSweepHold();
		try {
			return await this.runWorkspaceDiagnosticsSwept(cwd, options);
		} finally {
			releaseSweepHold();
		}
	}

	private async runWorkspaceDiagnosticsSwept(
		cwd: string,
		options: WorkspaceSweepOptions = {},
	): Promise<LSPWorkspaceDiagnosticResult[]> {
		const startedAt = Date.now();
		const root = path.resolve(cwd);
		// #6418: resolve the config exclusions (and the cache scope key) for
		// each target file, so a nested project's switch decides that file.
		const sweepExcludedServerIdsForFile = (
			filePath: string,
		): ReadonlySet<string> => {
			const configExcluded = options.excludeServerIdsForFile
				? options.excludeServerIdsForFile(filePath)
				: options.excludeServerIds;
			return new Set([
				...WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS,
				...(configExcluded ?? []),
			]);
		};
		const sweepScopeKeyForFile = (filePath: string): string =>
			buildScopeKey("all", [...sweepExcludedServerIdsForFile(filePath)]);
		const { signal } = options;
		// #1783: second heartbeat for the drift backstop. The per-file touch
		// below already carries one, but a round that answers every file from
		// the #671 cache never calls touchFile at all — and that is precisely the
		// round whose stale answers the pi-codec witness recorded. Same rate
		// limit, same non-awaited contract.
		void this.host.sweepDocumentDrift().catch(() => {});
		// Cap the per-file LSP sweep: a Next.js-scale project can route thousands
		// of files through the language server at concurrency 8, and without a
		// caller cap that grinds for tens of minutes (#341). `maxFiles` lets
		// lens_diagnostics' `maxLspFiles` bound it; falls back to the env/default.
		const maxFiles =
			typeof options.maxFiles === "number" &&
			Number.isFinite(options.maxFiles) &&
			options.maxFiles > 0
				? Math.floor(options.maxFiles)
				: getMaxWorkspaceDiagnosticFiles();
		const files = options.files
			? options.files.slice(0, maxFiles)
			: await collectWorkspaceDiagnosticFiles(root, maxFiles, signal);
		// Per-file wall-clock: a language server that hangs during spawn/initialize
		// would otherwise park a worker on `touchFile` FOREVER (the per-edit
		// diagnostic wait is bounded, but client acquisition here is not) — the root
		// of an observed multi-hour hang. Budget each file so the worker always
		// returns to the loop (and its abort check). Env-tunable.
		const perFileMs = positiveIntEnv(
			"PI_LENS_LSP_WORKSPACE_PER_FILE_MS",
			15_000,
			MAX_TIMER_DELAY_MS,
		);
		const results: LSPWorkspaceDiagnosticResult[] = [];
		let completed = 0;
		let timedOutFiles = 0;
		let lastHeartbeat = Date.now();

		// #671: reuse the last CONFIRMED per-file result instead of re-touching
		// every file through the language server(s) again when nothing relevant
		// changed since the last sweep. `createWorkspaceDiagnosticsCacheContext`
		// (`workspace-diagnostics-cache.ts`) is shared with `tools/lsp-
		// diagnostics.ts`'s batch/directory sweep so a file swept by either tool
		// benefits the other's next sweep under the SAME `scopeKey` — see that
		// module's doc comment for the invalidation rules (own-mtime +
		// best-effort cross-file dependency staleness) and why `scopeKey` exists
		// (this sweep's `excludeServerIds` differs from that tool's).
		const workspaceDiagnosticsCacheCtx = createWorkspaceDiagnosticsCacheContext(
			root,
			options.diskStamp,
		);
		// #6418: pair each recorded entry with the scope key its touch actually
		// used, so a project switch that flips mid-sweep cannot key rows under a
		// scope that did not produce them.
		const scopeKeyAtTouch = new Map<string, string>();
		const touchScopedOpenDependencies = async (
			filePath: string,
		): Promise<boolean> => {
			if (options.files === undefined) return true;
			// Import coverage is language-neutral. Undefined means this file was
			// not covered by the facts seam, so its cache entry is not eligible.
			const imports = workspaceDiagnosticsCacheCtx.importsFor(filePath);
			if (!imports) return false;
			const openImports = imports.filter((dependency) =>
				this.host.hasLiveClientHoldingDocument(dependency),
			);
			const capped = openImports.length > SCOPED_DEPENDENCY_TOUCH_MAX;
			if (capped) {
				recordDegradationOnce({
					kind: "lsp_dependency_touch_capped",
					subject: filePath,
					reason: `scoped full scan limited open import touches to ${SCOPED_DEPENDENCY_TOUCH_MAX}`,
				});
			}
			await Promise.all(
				openImports
					.slice(0, SCOPED_DEPENDENCY_TOUCH_MAX)
					.map(async (dependency) => {
						let content: string;
						try {
							content = await fs.readFile(dependency, "utf8");
						} catch {
							return;
						}
						await this.host.touchFile(dependency, content, {
							diagnostics: "none",
							source: "lens_diagnostics_full_dependency",
							clientScope: "all",
							excludeServerIds:
								await this.host.serverIdsNotHoldingDocument(dependency),
						});
					}),
			);
			return !capped;
		};
		// #4320: lookups below run before any touch, so a module created since
		// the last sweep must reach its servers first. #4346: so must one only
		// a file's imports name (created outside pi-lens), for every file a
		// fresh clean entry will not answer (#4368 r1 F1), and a Go file's
		// package files; each resolved file's imports go to the cache. #6547: the
		// files that were clean until the project changed go in their own capped
		// call, as in the batch, so they displace none of the others.
		const wasClean: string[] = [];
		const others: string[] = [];
		for (const filePath of files) {
			const scopeKey = sweepScopeKeyForFile(filePath);
			const group = workspaceDiagnosticsCacheCtx.wasClean(filePath, scopeKey)
				? wasClean
				: others;
			// Asked second: it drops the entry it refuses.
			if (!workspaceDiagnosticsCacheCtx.servesClean(filePath, scopeKey))
				group.push(filePath);
		}
		const noteScope = (filePath: string, scope: ImportScope) =>
			workspaceDiagnosticsCacheCtx.noteImportScope(filePath, scope);
		this.host.announceCreatedFiles(
			[...files, ...goPackageFilesToAnnounce(files)],
			[
				...(await importTargetsToAnnounce(root, others, noteScope)),
				...(await importTargetsToAnnounce(root, wasClean, noteScope)),
			],
		);
		const cachedResults: LSPWorkspaceDiagnosticResult[] = [];
		const filesToTouch: string[] = [];
		const stale = (filePath: string) => options.mayBeStale?.(filePath) === true;
		const writeIndexByPath = new Map<string, number | undefined>();
		for (const filePath of files) {
			// Reserve order before cache lookup/touch admission. A result that settles
			// later is still ordered by when this scan began observing the file (#1198).
			writeIndexByPath.set(
				normalizeMapKey(filePath),
				options.nextWriteIndex?.(),
			);
			const lookupScopeKey = sweepScopeKeyForFile(filePath);
			const cached = stale(filePath)
				? undefined
				: workspaceDiagnosticsCacheCtx.lookup(filePath, lookupScopeKey);
			// #1095 (P2-1 bug-class sweep): both sweeps share cache entries under the
			// same scopeKey, so this service sweep must apply the SAME content-binding
			// gate the tools/lsp-diagnostics.ts sibling site does — an entry whose
			// recorded fingerprint no longer matches disk (bytes changed WITHOUT an
			// mtime bump the freshness check would catch, exactly what contentHash
			// exists to detect) must NOT be replayed and reconciled as confirmed via
			// mode=full. On a mismatch, fall through to a fresh touch.
			if (cached && cached.binding.boundToCurrentDisk !== false) {
				const dependenciesConfirmed =
					await touchScopedOpenDependencies(filePath);
				if (dependenciesConfirmed) {
					// #6418: a pull that re-answers this cached file clean records it
					// under the scope this lookup served, never a key recomputed after a
					// mid-sweep config flip.
					scopeKeyAtTouch.set(normalizeMapKey(filePath), lookupScopeKey);
					cachedResults.push({
						filePath,
						diagnostics: cached.diagnostics,
						count: cached.count,
						// #1093: a cache hit replays an older observation — carry its
						// scan time so mode=full's footer reconcile stamps `touchedAt`
						// with when the truth was seen, not now().
						observedAt: cached.scannedAt,
						contentHash: cached.binding.contentHash,
						boundToCurrentDisk: cached.binding.boundToCurrentDisk,
						writeIndex: writeIndexByPath.get(normalizeMapKey(filePath)),
					});
				} else filesToTouch.push(filePath);
			} else {
				filesToTouch.push(filePath);
			}
		}
		completed = cachedResults.length;
		if (cachedResults.length > 0) {
			options.onProgress?.(completed, files.length);
		}
		// #1782: which files this sweep is REPLAYING from cache, and which of those
		// a workspace pull then explicitly re-answered clean. A project-wide pull
		// report names files far beyond the group that asked for it; an explicit
		// zero-diagnostic answer for a replayed file is authoritative and must
		// supersede the replay, in the sweep's result list AND on disk. Without
		// this, a server that re-checked a file and found it clean could not
		// dislodge the stale entry by any means available to a user — the
		// 2026-08-20 dogfood's 23:07 record.
		const cacheServedKeys = new Set(
			cachedResults.map((result) => normalizeMapKey(result.filePath)),
		);
		const cachedDiagnosticsByKey = new Map(
			cachedResults.map((result) => [
				normalizeMapKey(result.filePath),
				result.diagnostics,
			]),
		);
		const supersededCacheKeys = new Set<string>();
		// #6434: cached extraClean entries whose pull-server findings this sweep
		// clears are dropped through the record loop's forget path instead of
		// rewritten under a partial-scope key no cache lookup reads.
		const forgottenExtraCleanKeys = new Set<string>();
		// #3505 (b): files a workspace pull answered this sweep. Their answer is
		// persisted only when it is bound to bytes pi-lens sent (see the record
		// loop below).
		const pullAnsweredFiles = new Set<string>();
		// Per-file scan mtime captured as each file completes below, so a
		// confirmed fresh result can be written back into the cache with the
		// mtime it was ACTUALLY scanned at (not re-stat'd after the fact, which
		// could race a concurrent edit).
		const scannedMtimeByFile = new Map<string, number>();
		// #2300: size from the SAME stat call as the mtime above — zero extra
		// syscalls — so the cache write below can give `isEntryFresh` a size
		// axis alongside the mtime.
		const scannedSizeByFile = new Map<string, number>();
		// #3505: the entry's `scannedAt`, the reference its dependencies' mtimes
		// are compared against. Taken per file before its read, not once when
		// the whole sweep records, so a dependency written while this file was
		// being analysed is newer than the entry.
		const scannedAtByFile = new Map<string, number>();
		// #3505: stamp and stat a file BEFORE the read its answer is computed
		// from. A stat taken after the read records a write that landed in
		// between as the entry's own state, and the pre-edit verdict is then
		// served for it. Synchronous, so it adds no event-loop tick to the
		// timing-sensitive open burst (see `processFile`).
		const noteScanStat = (filePath: string): void => {
			scannedAtByFile.set(filePath, Date.now());
			try {
				const scanStat = nodeFs.statSync(filePath);
				scannedMtimeByFile.set(filePath, scanStat.mtimeMs);
				scannedSizeByFile.set(filePath, scanStat.size);
			} catch {
				// Best-effort: a failed stat just means this file won't be
				// eligible for caching below (no entry gets written for it).
			}
		};

		// Group files by their primary language server (#387, extracted as
		// `groupFilesByPrimaryServer` for #631). tsserver — and most servers — is
		// single-threaded per project: N concurrent touches to ONE server don't
		// parallelize, they queue. That inflates the working set (each didOpen can
		// force a project recheck) and cascades per-file-budget timeouts by queue
		// position (observed: 51/123 files "timed out" purely from being behind
		// others in an 8-wide flat pool). So serialize WITHIN a server (one
		// in-flight touch each) and parallelize ACROSS servers — real parallelism
		// where it exists (a mixed TS+Python repo runs both), no flooding where it
		// doesn't. Capped so a many-language monorepo can't spawn unbounded groups.
		// Only files that failed the cache-freshness check above go through this
		// (and the touch loop below) at all.
		const groups = groupFilesByPrimaryServer(filesToTouch);
		// #645: shared across every file/group in THIS sweep — lets a
		// `workspaceIndexing`-strategy server (marksman) pay its full
		// aggregateWaitMs budget only for the first file that touches it,
		// instead of every markdown file independently racing the same cold
		// workspace-index build. Scoped to this one call (never stored on the
		// service), so it can't leak into a later sweep or a per-edit touch.
		const sweepIndexGate = createSweepIndexGate();
		// Opt-in project-wide pull: one `workspace/diagnostic` per server instead of
		// N per-file opens (#387 Item 2). Gated off by default — a cold server can
		// answer with an empty/partial report that reads as a false "all clean", and
		// the pull covers only the primary server (files with auxiliary scanners
		// would lose those). Enabled per group only when the server advertises it and
		// no file in the group has an auxiliary; any miss falls back to per-file.
		const workspacePullEnabled = process.env.PI_LENS_LSP_WORKSPACE_PULL === "1";

		// Start marker: without this a hang leaves no trace that the sweep even
		// began (the completion log below never fires). Per-file `lsp_touch_file`
		// phases + these heartbeats let a hang be bracketed to a file/time.
		logLatency({
			type: "phase",
			phase: "lsp_workspace_diagnostics_start",
			filePath: root,
			durationMs: 0,
			metadata: {
				fileCount: files.length,
				cacheHits: cachedResults.length,
				filesToTouch: filesToTouch.length,
				maxFiles,
				perFileMs,
				serverGroups: groups.length,
			},
		});

		// #608: pre-open every swept file's document, across whichever server(s)
		// it belongs to, in ONE fast pass BEFORE a group's serial per-file
		// diagnostics-wait loop starts (see the per-group worker below).
		// `handleNotifyOpen`'s workspace/didChangeWatchedFiles enqueue (#271)
		// only coalesces opens that land within its 100ms debounce window
		// (`WatchedFilesQueue`, watch-queue.ts) — it arms the flush timer on
		// the FIRST enqueue and just accumulates on every call after that
		// until the timer fires. The per-file loop waits up to several
		// seconds per file for diagnostics before moving to the next one, so
		// consecutive first-opens during a sweep land far outside that 100ms
		// window: every previously-unopened file used to fire its OWN
		// project-wide recheck notification instead of one for the whole
		// sweep, and later files timed out purely from queueing behind those
		// rechecks (#608). Firing every file's open notification here,
		// back-to-back with no diagnostics wait between them, keeps them
		// inside the debounce window so `WatchedFilesQueue` coalesces them
		// into (at most a small handful of) flushes per server the same way
		// a per-edit dispatch burst already does. By the time `processFile`
		// below calls `touchFile`, each document is already in
		// `openDocuments`, so `handleNotifyOpen` takes the cheap already-open
		// `didChange` branch and enqueues nothing further. Content read here
		// is cached so `processFile` doesn't re-read the same file from disk.
		//
		// Only used on the per-file fallback path — a group whose
		// `workspace/diagnostic` pull (#387 Item 2) succeeds never opens
		// per-file documents at all, so pre-opening ahead of a pull attempt
		// would be pure waste (and would break that path's "no per-file
		// opens" guarantee). Called from inside each group's own serial loop
		// (below), so it inherits the SAME #387 shape: one in-flight open at
		// a time per server, parallel across distinct servers via the
		// existing group-worker pool.
		const contentCache = new Map<string, string>();
		const preOpenGroupFiles = async (
			groupFiles: readonly string[],
		): Promise<void> => {
			if (isWarmAttached()) return;
			for (const filePath of groupFiles) {
				if (signal?.aborted) return;
				let content: string;
				noteScanStat(filePath);
				try {
					content = await nodeFs.promises.readFile(filePath, "utf-8");
				} catch {
					continue; // processFile's own read will surface the real error.
				}
				contentCache.set(filePath, content);
				const contentHash = hashDiagnosticContent(content);
				const languageId = lspLanguageIdForFile(filePath);
				// #615: this pre-open pass had NO bound at all — unlike every other
				// per-file step in this sweep (`processFile`'s `touchFile` call
				// below is `withDeadline`-wrapped). `getClientsForFile` can wait on
				// a server spawn/initialize handshake, and `notify.open` can wait
				// on a stuck notification write; either hanging left the WHOLE
				// sweep stuck with no heartbeat and no escape (a real dogfooding
				// incident: `lsp_workspace_diagnostics_start` logged, then total
				// silence — and pressing Escape didn't help either, since the
				// per-iteration `signal?.aborted` check above never gets a turn
				// while stuck inside a single file's await). Two bounds, not one:
				// `withDeadline` catches a hang with no abort press at all; racing
				// the abort signal directly means an explicit Escape unblocks
				// immediately too, instead of waiting out the rest of `perFileMs`.
				// `onTimeout:"undefined"` mirrors the existing catch-based "best
				// effort" intent below: a timed-out/aborted pre-open just means
				// `processFile`'s own touchFile call pays for the open instead,
				// exactly like a thrown error already did.
				const preOpenAttempt = withDeadline(
					(async () => {
						const { clients } = await this.host.getClientsForFile(
							filePath,
							sweepExcludedServerIdsForFile(filePath),
						);
						for (const entry of clients) {
							// #1714: this pass is the sweep's SECOND source of `didOpen`
							// volume, and it reaches the server without passing the drain
							// barrier. `preOpenNotify` below charges it to the same backlog
							// ledger and leaves a scanner already at its ceiling out of
							// the burst; an auxiliary's key is what it charges.
							const auxKey = isAuxiliary(entry.info)
								? await this.host.demonstratedReadyKeyFor(entry.info, filePath)
								: undefined;
							// #6162: a document this client already holds with exactly
							// these bytes needs no burst — re-sending them clears the
							// client's cached answer, and a server that does not
							// republish unchanged text (marksman, clangd) then never
							// re-answers, so the sweep touch below lapses inconclusive
							// with the warm finding gone. `shouldSkipNotify` is the
							// same rule `touchFile` debounces by; no client-level guard,
							// because the client also serves intentional resends.
							//
							// Held bytes alone are not enough (round 2):
							// `getAllDiagnostics`' prune can drop the cached answer
							// while keeping the sent-content record, and the
							// collecting touch debounces on that same record. A
							// server that would republish on a resend then gets
							// nothing, every sweep. Require a held answer too:
							// `getDiagnosticsVersionForPath` reads 0 when no
							// answer stands for the path (pruned or never
							// published), which is the client's own cached-answer
							// read. The touch's skip is unchanged: once this
							// resend restores the answer, the touch collects it.
							if (
								this.host.shouldSkipNotify(
									filePath,
									contentHash,
									entry.info.id,
									entry.client,
								) &&
								(entry.client.getDiagnosticsVersionForPath?.(filePath) ?? 0) > 0
							) {
								continue;
							}
							// #1783: deliberately NOT recorded for the drift backstop.
							// This pass can skip a scanner at its backlog ceiling, so its
							// coverage is partial by design, and `processFile` runs
							// `touchFile` over every file in the group immediately after
							// — that call records with a full-coverage check. Stamping
							// here would only claim a coverage this loop does not have.
							await this.host.preOpenNotify(auxKey, entry, async () => {
								try {
									return await entry.client.notify.open(
										filePath,
										content,
										languageId,
									);
								} catch {
									// Best-effort: a failed pre-open just means processFile's own
									// touchFile call below pays for the open instead. Not
									// delivered, so not charged to the backlog.
									return false;
								}
							});
						}
					})(),
					{ ms: perFileMs, onTimeout: "undefined" },
				);
				await untilAborted(preOpenAttempt, signal);
			}
		};

		// #1618: a service destroyed mid-sweep (idle-reset race, an explicit
		// `resetLSPService` call, session replacement, …) must stop the loop for
		// every file it has not yet reached and record WHY — never a bare
		// `timedOut` that reads identically to a budget timeout. Cheap: no
		// language-server round trip, just a results push.
		const markServiceDestroyed = (remainingFiles: readonly string[]): void => {
			for (const filePath of remainingFiles) {
				results.push({
					filePath,
					diagnostics: [],
					count: 0,
					timedOut: true,
					unconfirmedReason: "service_destroyed",
					writeIndex: writeIndexByPath.get(normalizeMapKey(filePath)),
				});
				timedOutFiles += 1;
				completed += 1;
			}
			options.onProgress?.(completed, files.length);
		};

		const processFile = async (filePath: string): Promise<void> => {
			try {
				// #671: captured ahead of the (possibly slow) touchFile wait below, so
				// the cache entry records the mtime this file had AT scan time.
				// #3505: and before the read, so it describes the bytes the answer is
				// computed from. Content the pre-open pass read carries the stat that
				// pass took before it. Deliberately synchronous (not
				// `nodeFs.promises.stat`): this loop is timing-sensitive (its opens
				// must land inside `WatchedFilesQueue`'s 100ms debounce window — see
				// workspace-diagnostics-sweep-batch-open.test.ts /
				// -preopen-chunk.test.ts), and a blocking `statSync` costs a few
				// microseconds with no extra event-loop tick, where an awaited
				// promise would insert one.
				let content = contentCache.get(filePath);
				if (content === undefined) {
					noteScanStat(filePath);
					content = await nodeFs.promises.readFile(filePath, "utf-8");
				}
				// #4944: the incumbent answers every auxiliary; drop the rows and the
				// coverage-gap names of the ones this sweep's exclusion set (the
				// scope key below claims) leaves out, and read the answer from here.
				const excludedServerIds = sweepExcludedServerIdsForFile(filePath);
				// onTimeout:"undefined" so a hung file yields no diagnostics and the
				// worker moves on; a real touchFile rejection still propagates to the
				// catch below and is recorded as an error.
				const attached = isWarmAttached()
					? await tryWarmAttachedDiagnostics(
							filePath,
							content,
							perFileMs,
							"sweep",
							enabledDefaultAuxiliaryServerIds(excludedServerIds),
						)
					: undefined;
				if (attached && !attached.available) {
					await this.runWarmupForSweep(filePath, { signal });
				}
				// #1179 (shape-5 structural fix): normalize both sources into the
				// `TouchFileResult` wrapper shape so the flag reads below come off
				// EXPLICIT fields, not a non-enumerable side-channel a copy would drop.
				// The warm-attach IPC branch resolves a plain diagnostics array with
				// `inconclusive` re-surfaced as an enumerable DTO field (and, since
				// #5030, the binding the same way; the IPC client already rejects an
				// inconclusive answer, so `available` implies confirmed) — wrap it as
				// `{ diags }`;
				// the incumbent branch already returns the wrapper.
				scopeKeyAtTouch.set(
					normalizeMapKey(filePath),
					buildScopeKey("all", [...excludedServerIds]),
				);
				const answer = attached?.available
					? dropExcludedServers(attached.response, excludedServerIds)
					: undefined;
				const touchResult = answer
					? {
							// #4645: the incumbent's membership answer, applied on receipt
							// through the owner's rule. This sweep records its rows into
							// the workspace cache, and an attached process has no live
							// tsserver to re-ask on a replay, so the verdict stays in the
							// rows: the form the batch cache stores (`replayable()`). The
							// environment rule still runs at render, against the install
							// state of that render.
							diags:
								answer.projectIdentity === undefined
									? answer.diagnostics
									: await demoteInferredProjectDiagnostics(answer.diagnostics, {
											filePath,
											cwd,
											identityCache: new Map([
												[filePath, answer.projectIdentity],
											]),
										}),
							// #1470: the incumbent's coverage gap crosses the socket as an
							// explicit DTO field, so carry it onto the wrapper the sweep
							// reads. Dropping it here would let a partially covered
							// incumbent answer be persisted as a confirmed sweep result —
							// the same false clean this change closes on the local route.
							...(answer.unconfirmedServerIds !== undefined && {
								unconfirmedServerIds: answer.unconfirmedServerIds,
							}),
							// #6105: the incumbent declined the file, so this sweep reads
							// the decline as it reads its own.
							...(answer.skipReason !== undefined && {
								skipReason: answer.skipReason,
							}),
							...(answer.primaryNoDiagnostics === true && {
								primaryNoDiagnostics: true as const,
							}),
							...(answer.answeredServerIds !== undefined && {
								answeredServerIds: answer.answeredServerIds,
							}),
							...(answer.deferredServerIds !== undefined && {
								deferredServerIds: answer.deferredServerIds,
							}),
							// #6083: the incumbent's shared primary-answer verdict
							// crosses the socket as an explicit DTO field; an older
							// incumbent's confirmation stands in for it.
							primaryAnswered: touchPrimaryAnswered(answer),
							// #5030: the incumbent's content binding, read below as a local
							// touch's is. An incumbent that sends none reads as not current.
							binding: warmAnswerBinding(answer),
						}
					: await withDeadline(
							this.host.touchFile(filePath, content, {
								diagnostics: "document",
								collectDiagnostics: true,
								clientScope: "all",
								source: "lens_diagnostics_full",
								// #6547: a slow file's answer is worth this file's whole
								// budget. Cut short, the same check starts over on every
								// sweep and the file is never confirmed.
								replyDeadlineAt: Date.now() + perFileMs,
								// #584: opengrep's findings for a full sweep come from the
								// `opengrep-client.ts` CLI extractor (one project-wide scan,
								// cached, read via extractors.ts) instead — see the
								// `excludeServerIds` doc on `LSPTouchFileOptions`.
								excludeServerIds: excludedServerIds,
								// #645: lets a workspaceIndexing server (marksman) pay its
								// full wait budget only once across this whole sweep.
								sweepIndexGate,
							}),
							{ ms: perFileMs, onTimeout: "undefined" },
						);
				const diagnostics = touchResult?.diags;
				// #571: prefer #570's real per-touch inconclusive signal
				// (`touchFile`'s `.inconclusive` flag — set when the notify write or the
				// diagnostics wait itself timed out) over this sweep's own OUTER
				// `perFileMs` deadline, which only catches a touch that never returned at
				// all within budget. Either one means the result wasn't confirmed.
				const inconclusive = touchResult?.inconclusive === true;
				// #1470/#1493: an auxiliary that never reported — cut off by the grace
				// timer, or silent with nothing published for this content — is the
				// THIRD reason this result is not a confirmed observation, and it is
				// deliberately not `inconclusive`. The
				// record loop below persists every `!timedOut` result into the workspace
				// cache, so reading `inconclusive` alone caches a partially covered
				// answer as clean and replays it on every later sweep. The warm-attach
				// incumbent reaches this branch through the aux GRACE wait (its touch
				// runs `clientScope: "with-auxiliary"`), where all three no-answer shapes
				// arise. #1459 added the two pre-wait doors for the sweep's own local
				// `clientScope: "all"` touch — a scanner whose breaker was open, or whose
				// resync the fan-out gate deferred. #1533 closed the last hole: `"all"`
				// still never enters the grace wait, but it now derives the SAME evidence
				// from post-wait state, so a silent auxiliary narrows this scope too
				// instead of aggregating as a confirmed clean. Every route is gated here.
				const unconfirmedServerIds = touchCoverageGap(touchResult);
				const coverageGap = unconfirmedServerIds.length > 0;
				// #2052: the touch DECLINED this file — it is outside every
				// initialized session cwd, so nothing was asked and `diags` is an
				// empty placeholder, not an observation. Before this, the sweep
				// never read `skipReason`, so a declined foreign file fell through
				// as `timedOut: false` with zero diagnostics: reported CONFIRMED
				// CLEAN, and then written into the workspace cache by the record
				// loop below, which replays that false clean on every later sweep.
				const declinedOutsideRoot =
					touchResult?.skipReason === "outside-project-root";
				const primaryNoDiagnostics = touchResult?.primaryNoDiagnostics === true;
				const noDiagnosticsDeclined =
					touchResult?.skipReason === "no-diagnostics";
				const noDiag = noDiagnosticsStatus({
					primaryNoDiagnostics,
					skipReason: touchResult?.skipReason,
					answeredServerIds: touchResult?.answeredServerIds,
					unconfirmedServerIds,
					deferredServerIds: touchResult?.deferredServerIds,
				});
				const noDiagAnswered =
					noDiag !== undefined && noDiag.answeredServerIds.length > 0;
				// #1549: the sweep verdict is per answering lane. An auxiliary gap
				// narrows coverage, but a primary answer remains usable; only absence of
				// the touch result or a primary-scoped inconclusive verdict poisons it.
				// #6083: an unpublished custom primary is a third poison — its
				// touch is neither inconclusive nor coverage-gapped, so reading
				// only those two persisted it as confirmed clean below. The
				// touch's own verdict is the one shared answer.
				// #6175: an auxiliary that answered beside a no-diagnostics primary
				// is its answer (clean or findings), not a timeout.
				const primaryAnswered = touchPrimaryAnswered(touchResult);
				const timedOut =
					touchResult === undefined ||
					inconclusive ||
					declinedOutsideRoot ||
					(!primaryAnswered && !noDiagAnswered);
				if (timedOut) timedOutFiles += 1;
				// #1618: WHY, in priority order — the outer deadline (nothing came
				// back at all) outranks an inner inconclusive signal, which outranks
				// a narrower auxiliary coverage gap.
				// #2052: `outside_project_root` is checked FIRST among the reasons a
				// touch produced no observation. A declined file cannot be
				// `inconclusive` (nothing was asked, so nothing timed out), and
				// rendering it as "didn't complete within budget" would tell the
				// reader to retry a request that will always be refused.
				const unconfirmedReason: LSPWorkspaceUnconfirmedReason | undefined =
					touchResult === undefined
						? "budget"
						: declinedOutsideRoot
							? "outside_project_root"
							: inconclusive
								? touchResult?.inconclusiveReason === "primary-unavailable"
									? SWEEP_REASON_FOR_CAUSE[
											touchResult.primaryUnavailableCause ?? "unstarted"
										]
									: "inconclusive"
								: !primaryAnswered
									? noDiagnosticsDeclined
										? "no-diagnostics"
										: "primary_no_diagnostics"
									: undefined;
				// #1104 (shape 5 — AGENTS.md): the touch's content binding is an
				// EXPLICIT enumerable field on the wrapper now (#1179), so it survives
				// `applyAuxiliarySuppressions` below rebuilding `.diags` via `.filter()`
				// — read it off `touchResult`, not off the derived array. A version-
				// less/pull-less server composed no binding, so `contentHash` stays
				// undefined here (honest "unknown" downstream), matching prior behavior.
				const rawBinding = touchResult?.binding;
				// #586: honor each auxiliary profile's native inline-suppression
				// comment (e.g. opengrep's `// nosemgrep`, #441) — computed from the
				// raw `diagnostics` (before this drops its non-enumerable
				// `.inconclusive` flag, already read above) so a `lens_diagnostics
				// mode=full` sweep suppresses the same findings the per-edit dispatch
				// runner does, instead of only the latter honoring it.
				// #692: also honor a profile's `skipTestFiles` gate (e.g. ast-grep,
				// #687/#688) — those PRs added the gate only to the per-edit merge
				// loop (`clients/dispatch/runners/lsp.ts`), so a `mode=full` sweep
				// re-surfaced every ast-grep finding on `*.test.ts` files wholesale,
				// duplicating what the per-edit path already suppresses. `content`
				// was already read above for this file, so `detectFileRole` gets the
				// higher-accuracy content-aware classification at no extra cost.
				// #3041: `filePath`/`scanRoot` additionally apply each rule's own
				// `ignores` carve-out (#965). ast-grep's LSP does NOT apply it to the
				// per-document diagnostics it publishes (only its own `scan` walk
				// does), so without this the sweep re-surfaces exactly what the NAPI
				// runner skips on the same file.
				const filteredDiagnostics = diagnostics
					? applyAuxiliarySuppressions(diagnostics, content, {
							fileRole: testGateRole(filePath),
							filePath,
							scanRoot: root,
						})
					: diagnostics;
				results.push({
					filePath,
					diagnostics: filteredDiagnostics ?? [],
					count: filteredDiagnostics?.length ?? 0,
					...(timedOut && { timedOut: true, unconfirmedReason }),
					...(primaryNoDiagnostics && { primaryNoDiagnostics: true as const }),
					...(primaryNoDiagnostics &&
						touchResult?.answeredServerIds !== undefined &&
						touchResult.answeredServerIds.length > 0 && {
							answeredServerIds: [...touchResult.answeredServerIds],
						}),
					...(coverageGap && {
						unconfirmedServerIds: [...unconfirmedServerIds],
					}),
					contentHash: rawBinding?.contentHash,
					boundToCurrentDisk: rawBinding?.boundToCurrentDisk,
					writeIndex: writeIndexByPath.get(normalizeMapKey(filePath)),
				});
			} catch (err) {
				results.push({
					filePath,
					diagnostics: [],
					count: 0,
					error: err instanceof Error ? err.message : String(err),
					// An errored check is exactly as inconclusive as a timed-out one —
					// no confirmed result was obtained, so reconciliation (#571) must
					// skip it the same way. #1618: distinct from every OTHER
					// `timedOut: true` reason — an `error` must never render as "didn't
					// complete within budget" (the old dead-subtraction bug in
					// tools/lens-diagnostics.ts's `unconfirmedErrored` computation).
					timedOut: true,
					unconfirmedReason: "error",
					writeIndex: writeIndexByPath.get(normalizeMapKey(filePath)),
				});
			}
			completed += 1;
			// User-facing progress (streamed to the tool's onUpdate). Per-file so the
			// bar moves; the tool throttles the actual UI writes.
			options.onProgress?.(completed, files.length);
			// Time-based heartbeat (every ~10s): a hang shows the last heartbeat
			// then silence, so latency.log pinpoints how far it got.
			if (Date.now() - lastHeartbeat >= 10_000) {
				lastHeartbeat = Date.now();
				logLatency({
					type: "phase",
					phase: "lsp_workspace_diagnostics_progress",
					filePath: root,
					// Cumulative elapsed at a heartbeat: the sweep has not finished, so
					// it is an age (#5379); the completed sweep logs the span.
					ageMs: Date.now() - startedAt,
					metadata: {
						completed,
						total: files.length,
						timedOutFiles,
						aborted: signal?.aborted ?? false,
					},
				});
			}
		};

		// One worker per server group (serial within a server), up to the
		// concurrency cap across distinct servers — `runPerServerGroups` (#631)
		// is the same primitive `tools/lsp-diagnostics.ts`'s batch/directory scan
		// now uses for its own file list.
		const groupWorkers = Math.min(
			WORKSPACE_DIAGNOSTICS_CONCURRENCY,
			groups.length,
		);
		// #1723 residual, named as a deferred gap on PR #1805 and closed here:
		// the SCAN-side twin of the runner chokepoint #1805 wired in
		// `dispatcher.ts`'s `runRunner`. This sweep is the site whose COMPLETION
		// (`lsp_workspace_diagnostics`) is the `lastPhase` on #1723's own
		// 18 270 ms reproduction, so until this bracket existed the record could
		// only ever name the phase that finished BEFORE the block, never the one
		// burning the time during it.
		//
		// ONE bracket for the whole fan-out, not one per file (#2272 review F1).
		// Per-file bracketing was the first shape and it was inert for exactly
		// the case above: `phaseFinished` pushes onto a ring capped at
		// `RECENT_PHASE_CAP` (5, clients/latency-logger.ts), while `turn_end`
		// reads `getPhaseForWindow` AFTER the sweep returns. A 225-file sweep
		// therefore evicted the blocking file's own bracket unless the block
		// landed in the last five files, and the survivors were then rejected by
		// `MIN_PLAUSIBLE_ELAPSED_FRACTION` for being far shorter than the block
		// window. The phase string is a constant carrying no per-file identity,
		// so 225 brackets never held more information than one — they only cost
		// 225 map inserts and destroyed the ring. One bracket keeps the same
		// discriminating identity, survives to the read point, and spans the
		// block by construction.
		//
		// Paired in `finally`, per `phaseFinished`'s contract: an abandoned
		// bracket would misattribute every LATER loop_block to this sweep. The
		// leak guard is what the tests pin: emptying this `finally` reds three
		// of them. `finally` rather than a trailing call covers a throw that
		// escapes the fan-out; abort and service-destroyed both RETURN from the
		// worker callback rather than throwing, so those two paths alone would
		// not distinguish the two spellings.
		const sweepPhase = phaseStarted("lsp_workspace_diagnostics_touch");
		try {
			await runPerServerGroups(
				groups,
				groupWorkers,
				async (group) => {
					if (signal?.aborted) return;
					// #1618: checked before any per-group work (pull attempt, warm-up,
					// per-file loop) so a service already destroyed when this group
					// starts never pays for a language-server round trip it cannot get.
					if (this.host.checkDestroyed()) {
						markServiceDestroyed(group.files);
						return;
					}
					// Fast path: one project-wide pull for the whole group (opt-in).
					if (!isWarmAttached() && workspacePullEnabled && !group.multiServer) {
						// #3505: the server reads the files after this instant.
						const pullStartedAt = Date.now();
						const pulled = await this.tryWorkspacePull(
							group.files,
							perFileMs,
							cacheServedKeys,
						);
						if (pulled) {
							// #6434: the pull covers only its own server. A cached file whose
							// findings include any server outside that set is not answered by
							// this pull: keep its replay and entry, so an auxiliary finding
							// survives a primary-only pull. A cached file already clean on
							// that set keeps its sweep-scope replay untouched, so the next
							// sweep still reads it. A cached entry whose only findings came
							// from the pull's server is cleared below: supersede its replay
							// for this sweep and drop the stale entry through the record
							// loop's forget path rather than writing a partial-scope key no
							// cache lookup reads.
							const clearedExtraClean: LSPWorkspaceDiagnosticResult[] = [];
							for (const clean of pulled.extraClean) {
								// Every extraClean key came from cacheServedKeys, so its
								// cached diagnostics are present in this map.
								const key = normalizeMapKey(clean.filePath);
								const cachedDiagnostics = cachedDiagnosticsByKey.get(key)!;
								if (
									cachedDiagnostics.some(
										(diagnostic) => diagnostic.serverId !== pulled.pullServerId,
									)
								) {
									continue;
								}
								if (cachedDiagnostics.length === 0) continue;
								supersededCacheKeys.add(key);
								forgottenExtraCleanKeys.add(key);
								clearedExtraClean.push(clean);
							}
							// #1782: an explicit zero-diagnostic answer for a file this
							// sweep served from cache SUPERSEDES that cached replay. Route
							// it through the same result list every other answer uses, so
							// the footer reconcile in `tools/lens-diagnostics.ts` clears
							// the widget rows — no second eviction path to keep in step.
							for (const result of [...pulled.results, ...clearedExtraClean]) {
								results.push({
									...result,
									writeIndex: writeIndexByPath.get(
										normalizeMapKey(result.filePath),
									),
								});
								pullAnsweredFiles.add(result.filePath);
								// #671: a pull result is always confirmed (see
								// `tryWorkspacePull`'s doc comment), so it's cache-eligible
								// too — best-effort stat since the pull already resolved the
								// diagnostics for this file some time ago.
								try {
									const pullStat = nodeFs.statSync(result.filePath);
									scannedMtimeByFile.set(result.filePath, pullStat.mtimeMs);
									scannedSizeByFile.set(result.filePath, pullStat.size);
									scannedAtByFile.set(result.filePath, pullStartedAt);
								} catch {
									// Not cache-eligible without a confirmed mtime.
								}
							}
							completed += group.files.length;
							options.onProgress?.(completed, files.length);
							return;
						}
					}
					// #667: warm-check before this group's own per-file loop starts —
					// cheap/no-op when the group's primary server already demonstrated
					// readiness (from an earlier sweep, or an earlier group sharing the
					// same server root, this session); pays one deliberate warm-up round
					// trip against the group's first file only when genuinely cold. Not
					// needed above the pull fast path: a `workspace/diagnostic` pull
					// already covers the WHOLE group with its own generous per-server
					// budget in one shot — the per-file "first N files eat individual
					// timeouts" failure mode this fixes doesn't apply there.
					const first = group.files[0];
					if (first && !isWarmAttached()) {
						const warmup = await this.runWarmupForSweep(first, { signal });
						if (signal?.aborted) return;
						// #744: the group's primary server failed warm-up (initial round
						// trip + one retry both left it cold). Every per-file touch to it
						// would re-pay its full timeout and time out again, dragging the
						// whole sweep — the exact wedged-marksman failure mode this closes.
						// So skip this group's files and record each as UNCONFIRMED
						// (timedOut + skippedWarmupFailure), never as confirmed-clean `[]`:
						// the group is keyed by its primary server, so a non-empty
						// `failedServerIds` means that primary's `fallbackFor` family (the
						// primary alone, when it has no alternate) couldn't warm.
						if (warmup.failedServerIds.length > 0) {
							logLatency({
								type: "phase",
								phase: "lsp_sweep_group_skipped_warmup",
								filePath: first,
								durationMs: 0,
								metadata: {
									failedServerIds: warmup.failedServerIds,
									// #799: distinguishes a fresh warm-up failure from a
									// negative-cache hit (this sweep never re-attempted warm-up
									// at all — it was already known cold from earlier this
									// session).
									skippedFromCache: warmup.skippedFromCache ?? false,
									skippedFiles: group.files.length,
								},
							});
							for (const filePath of group.files) {
								// #4403 round 4 (N1): the group's server may be the
								// `fallbackFor` alternate of a primary the operator
								// disabled; the reason then keeps that denial.
								const { disabledServerIds, fallbackServerIds } =
									disabledPrimaries(filePath);
								results.push({
									filePath,
									diagnostics: [],
									count: 0,
									timedOut: true,
									unconfirmedReason:
										SWEEP_REASON_FOR_CAUSE[
											warmup.trustRefusedCause ??
												primaryUnavailableCause(
													[...warmup.failedServerIds, ...disabledServerIds],
													disabledServerIds,
													fallbackServerIds,
												)
										],
									skippedWarmupFailure: true,
								});
								timedOutFiles += 1;
								completed += 1;
							}
							options.onProgress?.(completed, files.length);
							return;
						}
						if (warmup.performedWarmup) options.onServerReady?.();
					}
					// #608/#621: batch-open a CHUNK of this group's files before
					// waiting on diagnostics for any of them individually — see
					// `preOpenGroupFiles` above. Chunking (rather than the whole
					// group at once) bounds how much a single burst can dump on
					// the server's request queue at real project scale, while each
					// chunk's opens still land inside the debounce window and
					// coalesce into one flush — see `WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE`.
					for (
						let chunkStart = 0;
						chunkStart < group.files.length;
						chunkStart += WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE
					) {
						if (signal?.aborted) return;
						// #1618: a service destroyed WHILE this group's chunk loop was
						// already running (the group-start check above can't see a
						// destruction that lands mid-loop) — stop here and mark every
						// file from this chunk onward, rather than letting the remaining
						// chunks pay for pre-opens/touches against a torn-down service.
						if (this.host.checkDestroyed()) {
							markServiceDestroyed(group.files.slice(chunkStart));
							return;
						}
						const chunk = group.files.slice(
							chunkStart,
							chunkStart + WORKSPACE_SWEEP_PREOPEN_CHUNK_SIZE,
						);
						await preOpenGroupFiles(chunk);
						for (const filePath of chunk) {
							// Honor cancellation between files (#341); already-collected
							// results are returned as a partial.
							if (signal?.aborted) return;
							if (this.host.checkDestroyed()) {
								markServiceDestroyed(
									group.files.slice(group.files.indexOf(filePath)),
								);
								return;
							}
							await processFile(filePath);
						}
					}
				},
				signal,
			);
		} finally {
			phaseFinished(sweepPhase);
		}

		// #6637: a file the look could not vouch for is unconfirmed even when a
		// live server answered from its old dependency view. Applied before the
		// per-reason tally, cache write and caller partition.
		for (const [index, result] of results.entries()) {
			if (result.timedOut || result.error || !stale(result.filePath)) continue;
			results[index] = {
				...result,
				timedOut: true,
				unconfirmedReason: "stale_risk",
				staleRisk: true,
			};
			if (!result.timedOut) timedOutFiles += 1;
		}
		// #1618: per-reason tally alongside the flat `timedOutFiles` count (kept
		// for the existing `scripts/analyze-pi-lens-logs.mjs` consumer) — a
		// dashboard reading only the flat count can no longer mistake 81
		// service-destroyed files for 81 budget-exhausted ones.
		const unconfirmedByReason: Partial<
			Record<LSPWorkspaceUnconfirmedReason, number>
		> = {};
		for (const result of results) {
			if (!result.timedOut) continue;
			const reason = result.unconfirmedReason ?? "budget";
			unconfirmedByReason[reason] = (unconfirmedByReason[reason] ?? 0) + 1;
		}
		const partiallyCoveredFiles = results.filter(
			(result) => (result.unconfirmedServerIds?.length ?? 0) > 0,
		).length;
		// Code-unit comparator (#1883): this list ships as the
		// `unconfirmedServerIds` field on the `lsp_workspace_diagnostics` record,
		// so its order must be deterministic across locales — localeCompare is
		// deliberately avoided.
		const unconfirmedServerIds = [
			...new Set(
				results.flatMap((result) => result.unconfirmedServerIds ?? []),
			),
		].sort((a, b) => Number(a > b) - Number(a < b));
		// #3505 (b): pull answers not bound to bytes pi-lens sent. The record
		// loop below delivers but does not cache them (and drops the entry each
		// supersedes), so a pull sweep that caches nothing says so here.
		let pullUnbound = 0;
		for (const result of results) {
			if (
				pullAnsweredFiles.has(result.filePath) &&
				result.contentHash === undefined
			)
				pullUnbound += 1;
		}
		logLatency({
			type: "phase",
			phase: "lsp_workspace_diagnostics",
			filePath: root,
			durationMs: Date.now() - startedAt,
			metadata: {
				filesChecked: files.length,
				cacheHits: cachedResults.length,
				diagnosticCount: results.reduce(
					(sum, result) => sum + (result?.count ?? 0),
					0,
				),
				serverGroups: groups.length,
				concurrency: groupWorkers,
				maxFiles,
				timedOutFiles,
				unconfirmedByReason,
				partiallyCoveredFiles,
				pullUnbound,
				...(unconfirmedServerIds.length > 0 && { unconfirmedServerIds }),
				aborted: signal?.aborted ?? false,
			},
		});

		// #671: record every CONFIRMED fresh result (`!timedOut && !error`) back
		// into the cache, keyed by the mtime it was actually scanned at
		// (`scannedMtimeByFile`, captured per-file above), then persist once.
		// Deliberately survives an aborted/partial sweep — whatever completed
		// before the abort is still real, confirmed work and shouldn't be thrown
		// away; files that never got a confirmed result (including ones an abort
		// cut off before `processFile` ran) are simply absent from
		// `scannedMtimeByFile` and are skipped, leaving any pre-existing cache
		// entry for them exactly as `createWorkspaceDiagnosticsCacheContext`
		// loaded it (already-stale entries stay unreachable via `lookup`'s own
		// freshness check; nothing here needs to explicitly evict them).
		for (const result of results) {
			const scannedAt = scannedMtimeByFile.get(result.filePath);
			if (
				result.error ||
				result.timedOut ||
				(result.unconfirmedServerIds?.length ?? 0) > 0 ||
				scannedAt === undefined
			) {
				continue;
			}
			// #5030: a stale-bound answer with no fingerprint (an incumbent built
			// before the binding crossed the socket reads as one, see
			// `warmAnswerBinding`) cannot be disk-gated at replay, so the entry
			// would serve its rows as this file's current answer. One that carries
			// its fingerprint stays recordable: `lookup` withholds it while the
			// bytes differ.
			if (
				result.boundToCurrentDisk === false &&
				result.contentHash === undefined
			) {
				continue;
			}
			// #3505 (b): a pull answer is persisted only when it is bound to the
			// bytes pi-lens sent the server. Its stat is taken after the answer, so
			// without that binding a write that landed while the server answered
			// is recorded as the entry's own state and the pre-edit verdict is
			// served from cache. The answer still reaches this sweep's results;
			// the entry it supersedes (#1782) is dropped rather than replayed.
			// #6434: a pull-cleared extraClean entry is dropped the same way, so a
			// partial-scope clean answer never claims the sweep all-scope key and
			// the next sweep re-establishes the entry with a full touch.
			if (
				forgottenExtraCleanKeys.has(normalizeMapKey(result.filePath)) ||
				(pullAnsweredFiles.has(result.filePath) &&
					result.contentHash === undefined)
			) {
				workspaceDiagnosticsCacheCtx.forget(result.filePath);
				continue;
			}
			// #1104: thread the per-result `contentHash` (from either the
			// `tryWorkspacePull` fast path or a per-file touch's own #1095 binding)
			// into the cache entry — previously this call never passed one, so
			// every pull-served entry read binding "unknown" forever and the #1095
			// P2-1 service-sweep binding gate above (`cached.binding.
			// boundToCurrentDisk !== false`) could never demote a pull-cached
			// entry. Absent `contentHash` (no binding was available) behaves
			// exactly as before.
			workspaceDiagnosticsCacheCtx.record(
				result.filePath,
				scopeKeyAtTouch.get(normalizeMapKey(result.filePath)) ??
					sweepScopeKeyForFile(result.filePath),
				result.diagnostics,
				scannedAt,
				result.contentHash,
				scannedSizeByFile.get(result.filePath),
				scannedAtByFile.get(result.filePath),
			);
		}
		workspaceDiagnosticsCacheCtx.persist();

		// #1782: drop every cached replay a pull answered clean — returning both
		// would hand the footer reconcile two contradictory results for one file,
		// and the stale one could win on ordering.
		const servedCacheResults =
			supersededCacheKeys.size === 0
				? cachedResults
				: cachedResults.filter(
						(result) =>
							!supersededCacheKeys.has(normalizeMapKey(result.filePath)),
					);
		// #3573: a fresh result is observed at its read, the same stamp its cache
		// entry carries, so a write that landed while the sweep was still
		// analysing the file is newer than the widget row it reconciles into.
		const freshResults = results.map((result) => ({
			...result,
			observedAt: scannedAtByFile.get(result.filePath),
		}));
		return [...servedCacheResults, ...freshResults].filter(Boolean);
	}

	/**
	 * #387 Item 2: one `workspace/diagnostic` pull covering a whole server group,
	 * instead of N per-file opens. Returns per-file results (files absent from the
	 * report are reported clean), or `undefined` when the server doesn't advertise
	 * workspace pull / the pull fails — the caller then falls back to per-file.
	 *
	 * #1782: the report is project-wide, so it routinely names files this group
	 * never asked about — including files this sweep already served from the
	 * cache. Those answers used to be dropped on the floor: the mapping below
	 * only ever looked up `groupFiles`. That is how a server can explicitly
	 * re-answer a file with ZERO diagnostics while the cache and the widget keep
	 * rendering its stale blockers, which is what the 2026-08-20 dogfood recorded
	 * at 23:07. `reanswerFor` opts a caller into those extra answers: pass the
	 * normalized keys of files served from cache, and any of them the report
	 * explicitly names with zero diagnostics comes back in `extraClean` as a
	 * confirmed clean result.
	 *
	 * Only an EXPLICIT zero-diagnostic entry qualifies. Absence from the report
	 * reads as clean for `groupFiles`, which this sweep did ask about, but it is
	 * genuinely UNKNOWN for a file nobody asked about — a server may report only
	 * what it re-checked.
	 */
	private async tryWorkspacePull(
		groupFiles: string[],
		perFileMs: number,
		reanswerFor?: ReadonlySet<string>,
	): Promise<
		| {
				results: LSPWorkspaceDiagnosticResult[];
				extraClean: LSPWorkspaceDiagnosticResult[];
				pullServerId: string;
		  }
		| undefined
	> {
		try {
			const first = groupFiles[0];
			if (!first) return undefined;
			const spawned = await this.host.getClientForFile(first, perFileMs);
			if (!spawned) return undefined;
			const pullServerId = spawned.client.serverId;
			if (
				!spawned.client.getWorkspaceDiagnosticsSupport().workspaceDiagnostics
			) {
				return undefined;
			}
			const report = await spawned.client.requestWorkspaceDiagnostics(
				Math.max(perFileMs, workspacePullBudgetMs()),
			);
			if (!report) return undefined;
			// Last-wins per file: the report builder does not dedup, so a server
			// naming the same URI twice appears twice in `report` (#1786 review F2).
			const byPath = new Map<
				string,
				{
					filePath: string;
					diagnostics: LSPDiagnostic[];
					contentHash?: string;
				}
			>();
			for (const entry of report) {
				byPath.set(normalizeMapKey(entry.filePath), entry);
			}
			const results = groupFiles.map((filePath) => {
				const entry = byPath.get(normalizeMapKey(filePath));
				const diagnostics = entry?.diagnostics ?? [];
				// A pull that got here returned a real workspace/diagnostic report
				// (see the `!report` guard above) — always confirmed, unlike a
				// per-file touchFile default-empty on timeout.
				// #1104: `contentHash` comes straight from the client's pull layer —
				// a file absent from the report (reported "clean" here) carries none,
				// same honest "unknown" the record site already applies for it.
				return {
					filePath,
					diagnostics,
					count: diagnostics.length,
					timedOut: false,
					contentHash: entry?.contentHash,
				};
			});
			// #1782: harvest explicit clean answers for files this group never asked
			// about but the caller is serving from cache. Same confirmed status as
			// the mapping above — it is the same report.
			//
			// #1786 review F2: iterate `byPath`, not `report`. The report BUILDER
			// (`clients/lsp/client.ts`'s `requestWorkspaceDiagnostics`) pushes one
			// output entry per report item with no dedup, so a server that names the
			// same URI twice yields two entries for one file. Walking the raw list
			// would emit two results for one file — breaking the caller's
			// one-result-per-file invariant — and would let a zero-diagnostic
			// duplicate evict a cached blocker that the SAME report also reports as
			// still failing. `byPath` is last-wins and unique per file, and
			// `withFindings` refuses eviction whenever ANY entry for that file
			// reports findings, whatever the order. Refusing costs a stale entry one
			// more sweep; evicting on a contradicted answer discards a live blocker.
			const extraClean: LSPWorkspaceDiagnosticResult[] = [];
			if (reanswerFor && reanswerFor.size > 0) {
				const asked = new Set(groupFiles.map((f) => normalizeMapKey(f)));
				const withFindings = new Set<string>();
				for (const entry of report) {
					if (entry.diagnostics.length > 0) {
						withFindings.add(normalizeMapKey(entry.filePath));
					}
				}
				for (const [key, entry] of byPath) {
					// The membership filter is load-bearing: a report names files far
					// beyond this sweep, and a file nobody asked about and nothing is
					// replaying has no business entering the sweep's results.
					if (asked.has(key) || !reanswerFor.has(key)) continue;
					if (entry.diagnostics.length > 0 || withFindings.has(key)) continue;
					extraClean.push({
						filePath: entry.filePath,
						diagnostics: [],
						count: 0,
						timedOut: false,
						contentHash: entry.contentHash,
					});
				}
			}
			return { results, extraClean, pullServerId };
		} catch {
			return undefined;
		}
	}
}
