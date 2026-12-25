import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDataDir } from "../file-utils.js";
import { writeFileAtomic } from "../atomic-write.js";
import { readJsonCache } from "../json-cache-read.js";
import { createGenerationMap } from "../generation-guard.js";
import {
	isUnderDir,
	normalizeMapKey,
	relativeInside,
	walkUpDirs,
} from "../path-utils.js";
import { loadReverseDependencyIndexFromSnapshot } from "../reverse-deps.js";
import { freshnessFromMtime, statFindingPath } from "../freshness.js";
import { CONTENT_HASH_MAX_BYTES, hashFileBytes } from "../content-stamp.js";
import { logLatency } from "../latency-logger.js";
import { type ProjectDiskStamp, stampCovers } from "../project-disk-stamp.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { compareOrdinal } from "../string-utils.js";
import {
	type FileCreation,
	workspaceDiagnosticsCacheSessionStart,
	workspaceFileCreatedAtFor,
} from "./workspace-diagnostics-session.js";
import {
	fileAnswerNames,
	importSourceNameParts,
} from "../review-graph/import-resolvers.js";
import {
	type DependencyScope,
	judgeDependencyScope,
} from "./dependency-scope.js";
import {
	feedsJsTsGlobalScope,
	goPackageChangedAt,
	implicitScopeOf,
	isGoSourceFile,
} from "./implicit-scope.js";
import type { LSPDiagnostic } from "./client.js";
import {
	createDiskBindingCache,
	type DiagnosticBinding,
} from "./diagnostic-binding.js";

/**
 * #671: per-file cache of the last CONFIRMED `runWorkspaceDiagnostics` sweep
 * result, so a repeat `lens_diagnostics mode=full` with no intervening edits
 * doesn't re-touch every file through the language server(s) again. Mirrors
 * `clients/project-diagnostics/cache.ts`'s load/save + mtime-staleness shape
 * (same `getProjectDataDir`-rooted `cache/` path, same version-guard +
 * fail-open-on-corrupt read), but keyed PER FILE with its own scan timestamp
 * rather than one global `scannedAt` — a workspace sweep can span many
 * seconds/minutes across thousands of files, each finishing at a different
 * time, so a single project-wide timestamp would either understate or
 * overstate every individual file's real staleness window.
 *
 * NEVER persist an inconclusive/timed-out `touchFile` result here — an
 * unconfirmed result read back as "cached clean" on a later sweep is exactly
 * the false-clean bug class #571/#630 already fixed for the live path; a
 * caching layer must not reintroduce that failure shape via a second
 * mechanism. Callers must only pass CONFIRMED results (see
 * `LSPWorkspaceDiagnosticResult.timedOut` in `./index.ts`) into
 * `WorkspaceDiagnosticsCacheEntry`.
 */
// v6 (#6083): a v5 writer recorded an empty-findings clean entry for a
// file whose custom primary never published, and findings===0 entries
// never age out, so that false clean replayed while the file was
// unchanged. v5 caches are rejected and their files re-checked once.
// v5 (#5258): a v4 writer recorded a clean entry for any empty result it
// took as confirmed, including a read no server answered for the file's
// content (the `getDiagnostics` fallback) and a silent-on-clean primary's
// empty aggregate. Those entries look like any confirmed clean and replay
// while the file is unchanged, so v4 caches are rejected and their files
// re-checked once.
// v4 (#4322): a v3 writer could record a clean entry that only auxiliaries
// answered for, while the file's language server never started (invalid JSON
// cached clean on typos' answer). The entry looks like any confirmed clean and
// replays while the file is unchanged, so v3 caches are rejected and their
// files re-checked once.
// v3 (#2776): cached diagnostics must carry per-diagnostic `serverId`
// provenance before replay, because primary/auxiliary partitioning is
// server-owned rather than source-owned. v2 entries predate that contract and
// are rejected so the owning server can re-collect them instead of silently
// demoting old primary findings to auxiliary.
// v2 (#1095): entries may carry an optional `contentHash` fingerprint of the
// file bytes the cached diagnostics were computed against, so a `lookup` can
// surface a content `binding` (boundToCurrentDisk) beyond the mtime proxy.
// Legacy v1 entries are rejected by the version guard and re-scanned — a
// deliberately clean break so no entry lacking the field is ever served.
export const WORKSPACE_DIAGNOSTICS_CACHE_VERSION = 6;
/** Versions a released pi-lens wrote before this one (v1-v5). */
const RELEASED_OLDER_CACHE_VERSIONS: ReadonlySet<number> = new Set([
	1, 2, 3, 4, 5,
]);
const CACHE_FILE = "lsp-workspace-diagnostics.json";

export interface WorkspaceDiagnosticsCacheEntry {
	diagnostics: LSPDiagnostic[];
	count: number;
	/** The file's own mtime (ms since epoch) at the moment it was scanned. */
	mtimeMs: number;
	/**
	 * #2300: the file's own byte size at the moment it was scanned, from the
	 * SAME stat call `mtimeMs` came from (zero extra syscalls). `isEntryFresh`'s
	 * own-file check is an mtime EQUALITY memo — a same-mtime-bucket external
	 * rewrite (same second/coarse-granularity timestamp, different bytes; the
	 * NTFS-granularity case #2287 N1 named) is invisible to mtime alone. Size
	 * is the cheap second axis; a full content hash stays reserved for the
	 * `contentHash`/binding tier below, not this hot per-file gate.
	 * Optional so a pre-#2300 persisted entry doesn't need a version bump to
	 * stay loadable: `isEntryFresh` fails OPEN (mtime-only) when absent,
	 * mirroring `depIndexAtScan`'s established precedent for this same cache —
	 * an old entry never asserted a size claim, so there is nothing stronger to
	 * hold it to, and every entry this cache writes going forward carries it.
	 */
	sizeBytes?: number;
	/**
	 * Wall-clock time (ms since epoch) this entry was written. The
	 * dependency-staleness check in `isEntryFresh` compares each import's
	 * CURRENT mtime against THIS timestamp, not against `mtimeMs` — a file's
	 * own bytes can be completely untouched while a dependency it imports
	 * changed after this entry was recorded (e.g. a callee's exported
	 * signature changed, breaking this file's call site with zero edits to
	 * this file itself).
	 */
	scannedAt: number;
	/**
	 * Fingerprint of what was actually asked for/covered when this entry was
	 * produced (see `buildScopeKey`) — e.g. `runWorkspaceDiagnostics` touches
	 * `clientScope: "all"` but excludes opengrep (`WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`,
	 * #584 — a separate CLI extractor covers it for that sweep), while
	 * `lsp_diagnostics`' batch/directory scan (`tools/lsp-diagnostics.ts`)
	 * excludes only the auxiliaries the operator's configuration switches off
	 * (#4323, keyed by `buildProbeScopeKey`) and supports a `"primary"`-only
	 * scope. An
	 * entry produced under one scope must never be served to a lookup under a
	 * DIFFERENT scope — that would either silently drop diagnostics the
	 * caller asked for (entry missing a server the caller wants) or return
	 * extras the caller deliberately excluded (double-counting against a
	 * separately-run extractor). Both call sites share this one cache store
	 * but only ever cross-serve entries recorded under an identical key, and
	 * the two writers' keys never match: their payloads differ in inline
	 * suppression (see `buildProbeScopeKey`).
	 */
	scopeKey: string;
	/**
	 * #1095: sha256 of the file bytes (raw UTF-8) the cached diagnostics were
	 * computed against, when the recording call had the content in hand. Lets
	 * `lookup` surface a content `binding` — catching the case where a file's
	 * bytes changed but its mtime did not (the exact-mtime freshness gate would
	 * still consider such an entry fresh). Absent when the recorder had no
	 * content (e.g. the workspace pull sweep) → binding "unknown".
	 */
	contentHash?: string;
	/**
	 * #1793: whether THIS FILE specifically was covered by a reverse-deps
	 * index (`reverseDepsIndex.imports[key] !== undefined`, NOT merely
	 * whether some index was loaded this sweep — #1793 review F2: a whole-cwd
	 * index can exist while this one file was never seen by the
	 * cascade/session-start scan that built it, and a context-level signal
	 * would wrongly credit such a file with dependency knowledge it never
	 * had) when this entry was recorded. `isEntryFresh` uses this to refuse
	 * the mtime-only fail-open path on a LATER, index-less session: an entry
	 * recorded while dependency knowledge existed asserted a stronger claim
	 * than a plain mtime check can back up, and replaying it through the
	 * weaker check just because the CURRENT session is cold reopens the exact
	 * gap #1786's review flagged (F4) — a project-wide dependency change
	 * invisible for as long as the file's own bytes stay untouched. An entry
	 * recorded while ALSO cold (`false`) never asserted more than mtime-only
	 * could verify, so it keeps today's fail-open behavior — accepted, not a
	 * residual this field reopens (see `classifyWorkspaceDiagnosticsCacheExpiry`'s
	 * doc comment). Always present on entries written by this version —
	 * `undefined` marks a pre-#1793 entry and is treated the same as `false`
	 * (fail open), so no cache-version bump was needed. Optional for that
	 * same reason — a pre-#1793 entry on disk simply lacks it.
	 */
	depIndexAtScan?: boolean;
	/**
	 * #6547: the project's disk stamp, read before this answer was computed. The
	 * entry is replayed only while the project still has it. Absent on an entry
	 * of an older version, and where the stamp was unknown; neither is replayed.
	 */
	diskStamp?: string;
}

export interface WorkspaceDiagnosticsCache {
	version: number;
	entries: Record<string, WorkspaceDiagnosticsCacheEntry>;
}

function cachePath(cwd: string): string {
	return path.join(getProjectDataDir(cwd), "cache", CACHE_FILE);
}

// #1669 (review round): every cwd that has ever backed a
// `createWorkspaceDiagnosticsCacheContext` call in this process — the ONLY
// reliable record of which on-disk cache(s) are actually live. A
// `workspace/diagnostic/refresh` reaches us at the per-LSP-client layer
// (`client.ts`), which knows its own `state.root` — a per-SERVER identity
// root that `resolveServerRoot` (`index.ts`) routinely nests BELOW the real
// sweep cwd for a monorepo/multi-root project's nested-boundary-marker
// subproject — but has no way to know which cwd(s) `runWorkspaceDiagnostics`/
// `tools/lsp-diagnostics.ts` actually swept under. Clearing at `state.root`
// would miss the real cache file entirely and write a stray empty one at a
// fabricated path. Recording every real cwd here, at the one funnel both
// callers already share, lets a refresh invalidate every cache that could
// legitimately be affected without threading cwd knowledge into client.ts.
// Bounded defensively: a session touching more than this many distinct sweep
// roots is already pathological, and dropping new entries past the cap is
// safe (a "not yet registered" cwd's cache was never able to receive a
// pre-refresh entry in the first place).
//
// Known residual (#1707): a monorepo subproject this process has NOT swept
// yet, under a cwd DIFFERENT from `state.root`, is reachable by neither this
// registry nor the `state.root` fallback the refresh handler also applies
// (`client.ts`) — a refresh arriving before that subproject's first sweep
// clears nothing for it. Filed rather than silently claimed as solved; the
// real fix needs `LSPService` to tell a client its actual sweep cwd(s), not
// just its per-server root.
const MAX_REGISTERED_CWDS = 64;
const _registeredCwds = new Set<string>();

/** Drop every cache this process has ever swept under. Best-effort, matching
 *  `clearWorkspaceDiagnosticsCache`'s own fail-open posture. See the
 *  `_registeredCwds` doc comment above for the #1707 residual this does not
 *  cover. */
export function clearAllWorkspaceDiagnosticsCaches(): void {
	for (const cwd of _registeredCwds) {
		clearWorkspaceDiagnosticsCache(cwd);
	}
}

/**
 * Clear the client root and every ancestor up to the session workspace root.
 * A language server may identify a nested monorepo member while the sweep
 * stores that member's files in the enclosing workspace cache. The refresh
 * request knows the former, so walk only the bounded ancestor chain rather
 * than writing to unrelated filesystem roots.
 */
export function clearWorkspaceDiagnosticsCacheAtAndAbove(
	cwd: string,
	ceiling = process.cwd(),
): void {
	const root = path.resolve(cwd);
	const workspaceRoot = path.resolve(ceiling);
	clearWorkspaceDiagnosticsCache(root);
	if (relativeInside(workspaceRoot, root) === undefined) return;
	if (normalizeMapKey(root) === normalizeMapKey(workspaceRoot)) return;
	// Spelled climb: the caches are registered under the caller's spelling of
	// each root, and `workspaceRoot` is that spelling too.
	for (const ancestor of walkUpDirs(path.dirname(root), { spelling: true })) {
		clearWorkspaceDiagnosticsCache(ancestor);
		if (normalizeMapKey(ancestor) === normalizeMapKey(workspaceRoot)) return;
	}
}

// #1669 (review round): per-cwd epoch, mirroring
// `clients/review-graph/builder.ts`'s workspace-cache epoch shape — AGENTS.md's
// canonical pattern for "a durable commit followed by an out-of-guard mirror
// refresh" (shape 12). A sweep's `createWorkspaceDiagnosticsCacheContext` loads
// the file ONCE and `persist()` blind-overwrites the whole map at the end; a
// refresh landing mid-sweep would otherwise be UNDONE the moment that sweep's
// own (now-stale) in-memory copy is written back. Capture the epoch at
// context-creation (read) time; refuse to publish if it advanced before
// `persist()` (write) time — the clear wins, and the next sweep starts clean.
// Per N4, `lookup()` also checks it on every call, so an in-flight sweep
// stops serving pre-refresh entries the moment its OWN epoch goes stale, not
// only at `persist()` time.
//
// #1669 review R2: this map is IN-MEMORY ONLY, deliberately — a round-3
// attempt to also persist it inside the cache file (a `generation` field)
// was reverted here: nothing actually READ that field to invalidate entries
// on load, so it was inert machinery (verified by the round-4 review:
// replacing the disk read with a constant left every test green). A cwd
// this process has never opened a context for — most concretely a monorepo
// subproject a sweep hasn't reached yet — still has no epoch here at all;
// see the `state.root` fallback's doc comment on `clearWorkspaceDiagnosticsCache`
// below and #1707 for that residual gap, tracked rather than silently
// claimed as solved.
//
// #1754: the per-cwd epochs are the shared `GenerationMap` primitive rather
// than a hand-rolled Map, so the capture-before-load/check-before-write shape
// here is the same code the dispatch-availability guards run, and a dropped
// write is visible in the degradation ledger instead of silent.
//
// Two properties this file relies on, both documented on the primitive:
//
// - The map issues stamps from ONE monotonic ticket counter, so a cwd dropped
//   at the retained-key bound reads 0 — a stamp no live handle holds — and its
//   outstanding contexts report stale. Fail-closed, which for this cache means
//   "recompute", the same outcome a real refresh produces. The pre-#1754 map
//   was unbounded; the bound is new and costs at most one extra sweep for a
//   cwd that fell off the end.
// - `normalizeMapKey` runs `realpathSync.native` on Windows and, since #3098,
//   on POSIX as well. A handle re-runs
//   it only after the map has been invalidated, so an uninterrupted sweep pays
//   that syscall once at context creation rather than once per `lookup()`, and
//   an interrupted one pays it per check to stay correct if the cwd's realpath
//   answer moved.
const _cacheEpochs = createGenerationMap("workspace-diagnostics-cache", {
	normalizeKey: normalizeMapKey,
});

/** Fail-safe on any read/parse/shape problem: return `undefined` so the
 * caller treats a stale/missing/corrupt cache as "nothing cached" — every
 * file then falls through to a fresh touch, same fail-open posture as
 * `loadProjectDiagnosticsSnapshot`. */
export function loadWorkspaceDiagnosticsCache(
	cwd: string,
): WorkspaceDiagnosticsCache | undefined {
	return readJsonCache<WorkspaceDiagnosticsCache>(cachePath(cwd), (parsed) => {
		if (!parsed || typeof parsed !== "object") return undefined;
		const cache = parsed as WorkspaceDiagnosticsCache;
		if (cache.version !== WORKSPACE_DIAGNOSTICS_CACHE_VERSION) {
			// Every released older version is a migration; an unknown version is
			// not, and stays silent as before.
			if (RELEASED_OLDER_CACHE_VERSIONS.has(cache.version)) {
				recordDegradationOnce({
					kind: "lsp-workspace-cache-migration",
					subject: path.resolve(cwd),
					reason: `rejected v${cache.version} cache with ${
						cache.entries && typeof cache.entries === "object"
							? Object.keys(cache.entries).length
							: 0
					} entries during cache version migration`,
				});
			}
			return undefined;
		}
		if (!cache.entries || typeof cache.entries !== "object") return undefined;
		const validEntries: Record<string, WorkspaceDiagnosticsCacheEntry> = {};
		for (const [key, entry] of Object.entries(cache.entries)) {
			if (!entry || typeof entry !== "object") continue;
			if (
				!Array.isArray(entry.diagnostics) ||
				entry.diagnostics.some(
					(diagnostic) =>
						!diagnostic ||
						typeof diagnostic !== "object" ||
						typeof diagnostic.serverId !== "string" ||
						diagnostic.serverId.length === 0,
				)
			) {
				continue;
			}
			validEntries[key] = entry;
		}
		return { ...cache, entries: validEntries };
	});
}

export function saveWorkspaceDiagnosticsCache(
	cwd: string,
	cache: WorkspaceDiagnosticsCache,
): void {
	const filePath = cachePath(cwd);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	// bestEffort: false — persist()'s catch is the error policy here, and it
	// must observe the failure so `dirty` stays set and the next sweep retries.
	writeFileAtomic(filePath, JSON.stringify(cache, null, 2), {
		bestEffort: false,
	});
}

/**
 * Drop every entry from the persisted cache so the next sweep from either
 * call site (`runWorkspaceDiagnostics` or `tools/lsp-diagnostics.ts`) pays for
 * a fresh pull instead of replaying entries the server just told us to
 * distrust. Used by the `workspace/diagnostic/refresh` handler (#1669) — a
 * server-initiated signal (typically a project-wide config change) that
 * everything it has already reported may be stale, so this on-disk cache must
 * not survive it either.
 *
 * Best-effort, matching `persist()`'s fail-open policy: a write failure just
 * means the next sweep may reuse stale entries once more, never worth
 * crashing the caller (a live LSP request handler) over.
 */
export function clearWorkspaceDiagnosticsCache(cwd: string): void {
	const root = path.resolve(cwd);
	// Bump FIRST: any sweep context already loaded (whose own `persist()`
	// hasn't run yet) must observe an epoch mismatch regardless of exactly
	// when its write lands relative to this clear.
	_cacheEpochs.bump(root);
	try {
		saveWorkspaceDiagnosticsCache(root, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {},
		});
	} catch {
		// best-effort — see doc comment above.
	}
}

// ---------------------------------------------------------------------------
// #1782: serve-time freshness bound on entries that ASSERT findings
// ---------------------------------------------------------------------------

/**
 * Ceiling on how long a finding-bearing entry may keep serving INSIDE one
 * session. The session bound alone leaves a multi-day session replaying hour-one
 * findings forever; four hours is short enough that a stale blocker cannot
 * outlive the work that caused it, and long enough that a normal working
 * session re-touches a finding-bearing file only a handful of times.
 */
export const WORKSPACE_DIAGNOSTICS_FINDING_MAX_AGE_MS = 4 * 60 * 60_000;

/** Why a cached entry was refused at serve time. */
export type WorkspaceDiagnosticsCacheExpiryReason =
	| "pre-session"
	| "max-age"
	| "file-created";

/**
 * #1782: decide whether an entry has aged out of its right to be SERVED.
 *
 * The bound applies only to entries that assert findings. That asymmetry is
 * deliberate, not an oversight:
 *
 * - A finding-bearing entry makes a POSITIVE claim ("this file has errors
 *   right now"). Replayed after the config that produced it changed, it renders
 *   as a current blocking gate failure that no gate ever ran — the #1782
 *   defect, where five `typescript:2339` errors born under inferred settings
 *   (#1640) were still rendered as fresh `blocking` rows 28 hours and one
 *   session later, because no newer pull ever re-answered those files and
 *   nothing expired them.
 * - A clean entry makes only a NEGATIVE claim: "the file and its dependencies
 *   are unchanged". Expiring clean entries too would force a full re-touch of
 *   every swept file on the first sweep of every session, which is the exact
 *   cost #671 built this cache to avoid, while the harm it would prevent is a
 *   missing finding rather than a fabricated blocker.
 *
 * So the re-touch volume this policy adds is bounded by the number of files
 * that previously REPORTED something, not by the size of the repo.
 *
 * #1786 review F4, closed by #1793: `isEntryFresh` used to fail OPEN to
 * mtime-only whenever `getImports` returned `undefined` — no
 * reverse-dependency index this session, which is the normal state of a cold
 * session before the cascade has built one — for EVERY clean entry,
 * regardless of what it had asserted when it was recorded. #1793 closes that
 * for any entry recorded WHILE a dependency index was available
 * (`depIndexAtScan`): such an entry now refuses to serve on a later,
 * index-less session instead of falling back to mtime-only, and the refused
 * entry is evicted rather than left to be refused again forever (see the
 * `lookup` doc comment on the deletion below).
 *
 * ACCEPTED, not residual: an entry recorded on an EQUALLY cold session
 * (`depIndexAtScan` false/absent, including every entry on disk from before
 * this fix) keeps the mtime-only fallback. It never asserted more than
 * mtime-only could verify in the first place, so there is nothing stronger
 * to hold it to — this is exactly the population #1793's acceptance
 * criteria left alone, not a gap this policy silently reopens. #1814 closed
 * a narrower, adjacent gap in the per-file dependency check itself: a
 * session WITH a warm index could still fail-open per-file for a file
 * outside that index's own coverage (see `getImports`'s doc comment below).
 *
 * Pure and exported so the policy is unit-testable without a filesystem.
 */
export function classifyWorkspaceDiagnosticsCacheExpiry(
	entry: WorkspaceDiagnosticsCacheEntry,
	now: number,
	sessionStartedAt: number,
	fileCreatedAt = 0,
): WorkspaceDiagnosticsCacheExpiryReason | undefined {
	const findings = Array.isArray(entry.diagnostics)
		? entry.diagnostics.length
		: 0;
	if (findings > 0 && entry.scannedAt < sessionStartedAt) return "pre-session";
	// #4320, #4346: `fileCreatedAt` is the latest Created sent for a file in
	// this entry's dependency scope (`createdInScopeAt` in the context below),
	// so an entry scanned no later than it may answer for a file set its
	// servers no longer see: a "cannot find module" the new file answers, or a
	// clean answer a new global or package file breaks. This is the dependency
	// check on the creation axis, so it binds clean entries too; the scope
	// itself is narrower for them (see `createdInScopeAt`).
	// 0 means no creation this session.
	if (fileCreatedAt > 0 && entry.scannedAt <= fileCreatedAt) {
		return "file-created";
	}
	if (findings === 0) return undefined;
	if (now - entry.scannedAt > WORKSPACE_DIAGNOSTICS_FINDING_MAX_AGE_MS) {
		return "max-age";
	}
	return undefined;
}

/**
 * True when `filePath`'s cached entry is still trustworthy enough to reuse
 * instead of paying for a fresh `touchFile`.
 *
 * Two invalidation layers, after the project stamp `lookup` checks (#6547):
 * 1. The file's OWN mtime must be unchanged since it was scanned, unless the
 *    entry carries a content stamp that proves the bytes are unchanged — a
 *    touch must not discard a valid result (#4541). A stat failure
 *    (deleted/unreadable) invalidates. #2300: when the entry also carries a
 *    `sizeBytes`, the current size must match too — an external rewrite that
 *    lands in the same mtime bucket with a different length is otherwise
 *    invisible to mtime alone. A pre-#2300 entry without `sizeBytes` fails
 *    OPEN to the mtime-only check (see the field's doc comment).
 * 2. When a reverse-dependency index is available (`getImports` returns an
 *    array rather than `undefined`), every file THIS file imports must not
 *    have changed after `entry.scannedAt` either — this is the fix for the
 *    cross-file blind spot plain mtime-checking has: a TypeScript diagnostic
 *    on file A can change purely because a dependency B's exported shape
 *    changed, with zero edits to A's own bytes/mtime.
 *
 * `getImports` returning `undefined` means "this file's dependency claim
 * can't be verified this session" — either no dependency graph is available
 * at all (no cascade/session-start has built `clients/reverse-deps.ts`'s
 * persisted index yet), OR an index IS available but was never told about
 * THIS file (#1814: the index exists and covers other files, just not this
 * one — `getImports` used to mask that second case with `?? []`, coercing it
 * to an empty array and letting the loop below iterate zero times and report
 * fresh, indistinguishable from a file the index actually confirmed has zero
 * imports). Both are real, expected states — we fail OPEN per-file to
 * mtime-only invalidation in that case, UNLESS the entry itself was recorded
 * while a dependency index WAS available for THIS file (`entry.depIndexAtScan`
 * — see its doc comment for the per-file vs whole-session distinction, #1793
 * review F2). #1793/#1814: such an entry asserted a stronger claim than
 * mtime-only can back up, so serving it through the weaker check just
 * because THIS session can't verify it (whole-session cold, or this file
 * just outside coverage) would resurrect the exact blind spot #1786's
 * review flagged (F4) — a project-wide dependency change invisible for as
 * long as the file's own bytes stay untouched. `lookup` (the sole caller)
 * DELETES an entry this function refuses for that reason, rather than
 * leaving it to be refused again on every later cold sweep (#1793 review
 * F3) — see its own doc comment for why eviction, not a stamp downgrade,
 * bounds the repeat cost. An entry recorded on an equally cold session
 * (`depIndexAtScan` false/absent) never made that stronger claim, so it
 * keeps the mtime-only fallback — matching the same blind spot the
 * cheap-tier `project-diagnostics.json` cache already accepts today; that is
 * accepted design for #1793's acceptance criteria, not a gap this function
 * reopens. Once a reverse-deps index covers this file, this function
 * upgrades to using it automatically — no separate cache format/version
 * needed.
 *
 * #1708 sweep: the dependency check below compares a captured `scannedAt`
 * against each dependency's mtime, the same shape `findingPathFreshness`
 * under-tolerated. `MTIME_DRIFT_TOLERANCE_MS` (`blocker-freshness.ts`) keeps
 * it from over-invalidating on the same host mtime-vs-`Date.now()` skew
 * (#1491/#1498) rather than just a redundant re-touch.
 */
export function isEntryFresh(
	filePath: string,
	entry: WorkspaceDiagnosticsCacheEntry,
	getImports: (filePath: string) => string[] | undefined,
): boolean {
	let ownStat: fs.Stats;
	try {
		ownStat = fs.statSync(filePath);
	} catch {
		return false; // deleted / unreadable
	}
	// #2300: same axis reused from the stat above — no extra syscall.
	if (entry.sizeBytes !== undefined && ownStat.size !== entry.sizeBytes) {
		return false;
	}
	if (ownStat.mtimeMs !== entry.mtimeMs) {
		// #4541: current-version entries with a raw-byte stamp survive a touch;
		// legacy entries without one retain the strict mtime contract.
		if (
			entry.contentHash === undefined ||
			ownStat.size > CONTENT_HASH_MAX_BYTES
		)
			return false;
		try {
			if (hashFileBytes(filePath) !== entry.contentHash) return false;
		} catch {
			return false;
		}
	}

	const imports = getImports(filePath);
	if (imports === undefined) {
		// #1793: an entry recorded WITH dependency knowledge must not fall
		// back to the weaker mtime-only check just because this session is
		// cold — see the doc comment above. An entry that never had that
		// knowledge (false/absent) keeps the existing fail-open behavior.
		return entry.depIndexAtScan !== true;
	}
	for (const dep of imports) {
		let mtimeMs: number | undefined;
		try {
			mtimeMs = fs.statSync(dep).mtimeMs;
		} catch {
			return false; // dependency deleted/unreadable: fail closed
		}
		const verdict = freshnessFromMtime({
			mtimeMs,
			referenceMs: entry.scannedAt,
		});
		if (verdict.verdict === "stale") return false;
	}
	return true;
}

/** Cache-map key helper — every read/write of `WorkspaceDiagnosticsCache.entries`
 * must go through this so `/`↔`\` and casing differences (#210's read-guard
 * bug class) can never produce a false cache miss OR a false cache hit. */
export function cacheKeyFor(filePath: string): string {
	return normalizeMapKey(filePath);
}

/**
 * Fingerprint identifying "what a touch actually covered" — see the
 * `scopeKey` doc on `WorkspaceDiagnosticsCacheEntry`. The workspace sweep
 * (`runWorkspaceDiagnostics`) builds its key from `touchFile`'s `clientScope`
 * and `excludeServerIds`, so an entry is only ever reused where its coverage
 * is IDENTICAL to what the new lookup is asking for. `tools/lsp-diagnostics.ts`'s
 * batch/directory scan builds its key with `buildProbeScopeKey` (#4323).
 */
export function buildScopeKey(
	clientScope: "all" | "primary",
	excludeServerIds?: readonly string[],
): string {
	const excluded = excludeServerIds
		? [...excludeServerIds].sort(compareOrdinal)
		: [];
	return `${clientScope}|${excluded.join(",")}`;
}

/**
 * #4323: the `lsp_diagnostics` batch/directory key. The two writers store
 * different payloads: this tool records the inline-suppressed set and its
 * replay skips inline suppression, while the workspace sweep records its
 * diagnostics before `pi-lens-ignore` is applied. So a probe key never equals
 * a sweep key, even when both leave the same servers out (`--no-opengrep`
 * gives the sweep's `all|opengrep` coverage). The auxiliaries the operator's
 * configuration turns off sit under an `off=` part no sweep key carries; with
 * nothing turned off the key is `buildScopeKey(clientScope)`, as before.
 */
export function buildProbeScopeKey(
	clientScope: "all" | "primary",
	configDisabledServerIds?: Iterable<string>,
): string {
	const off = [...(configDisabledServerIds ?? [])].sort(compareOrdinal);
	const base = buildScopeKey(clientScope);
	return off.length === 0 ? base : `${base}off=${off.join(",")}`;
}

export interface WorkspaceDiagnosticsCacheLookup {
	diagnostics: LSPDiagnostic[];
	count: number;
	/**
	 * #1095: content binding of the cached entry — {version?, contentHash?,
	 * boundToCurrentDisk}. `boundToCurrentDisk` is verified lazily against
	 * current disk bytes: `false` when the recorded `contentHash` no longer
	 * matches disk (bytes changed without an mtime bump the freshness gate would
	 * catch), `"unknown"` when the entry has no `contentHash` (recorder had no
	 * content) or disk is unreadable. `version` is always absent here — the
	 * persisted cache binds by content fingerprint, not LSP document version.
	 */
	binding: DiagnosticBinding;
	/**
	 * Wall-clock time (ms) the cached diagnostics were originally scanned
	 * (`entry.scannedAt`). A cache HIT is a replay of an OLD observation, not a
	 * fresh one — callers reconciling this back into the footer widget must
	 * stamp `touchedAt` with THIS value, never `Date.now()`, or a repeat check
	 * that merely re-serves the cache would permanently disarm the widget's
	 * mtime-staleness gate (#1093 / #1092).
	 */
	scannedAt: number;
}

/**
 * Shared read/write handle over ONE project's workspace-diagnostics cache,
 * used by both `LSPService.runWorkspaceDiagnostics` and
 * `tools/lsp-diagnostics.ts`'s batch/directory sweep (`mapWithConcurrency`)
 * so a file swept by either tool can benefit the other's next sweep under
 * the same `scopeKey`, instead of each keeping (or worse, hand-duplicating)
 * its own cache.
 *
 * Loads the on-disk cache and the project's persisted reverse-dependency
 * index (if any — see `isEntryFresh`'s fail-open behavior when it's absent)
 * exactly ONCE per call site per sweep; `record` only mutates an in-memory
 * copy, and nothing is written back to disk until `persist()` is called
 * (typically once, after the sweep's per-file loop — including a
 * cancelled/partial one, so already-completed files' fresh results aren't
 * thrown away).
 */
export interface WorkspaceDiagnosticsCacheContext {
	/** Cached complete imports for a file, when the reverse-dependency index covers it. */
	importsFor(filePath: string): string[] | undefined;
	/**
	 * #4346, #4368 r1 F1: whether {@link lookup} will answer `filePath` under
	 * `scopeKey` with a clean entry bound to the bytes on disk. Such an answer
	 * cannot show a missing import a new module fixes: every import those bytes
	 * name resolved when it was recorded. Every other file is answered by its
	 * server now, or by a findings replay, and its imports must reach the
	 * server first. It asks {@link lookup}, so a clean entry a creation in its
	 * dependency scope refuses is dropped here as that lookup would drop it,
	 * and the file is resolved like a file with no entry.
	 */
	servesClean(filePath: string, scopeKey: string): boolean;
	/**
	 * #6547: whether `filePath` was clean when it last held the bytes on disk,
	 * even if that answer is refused now. The created-import scan resolves these
	 * files after the others: any change in the project refuses all of them at
	 * once, and they would use up its cap before a file that has a finding.
	 */
	wasClean(filePath: string, scopeKey: string): boolean;
	/**
	 * #4346: `filePath`'s imports as this call resolved them (the created-module
	 * producer, `importTargetsToAnnounce`). A finding entry's dependency scope
	 * is complete only for a file noted here with `complete` (the producer saw
	 * every dependency form, #4346 r2) and every unresolved source spelling a
	 * name; see `createdInScopeAt`.
	 */
	noteImportScope(
		filePath: string,
		scope: {
			targets: readonly string[];
			unresolved: readonly string[];
			complete: boolean;
		},
	): void;
	/** Fresh cached result for `filePath` under `scopeKey`, or `undefined`
	 * when there's no entry, the entry's scope doesn't match, or it fails the
	 * mtime/dependency freshness check. */
	lookup(
		filePath: string,
		scopeKey: string,
	): WorkspaceDiagnosticsCacheLookup | undefined;
	/**
	 * Record a CONFIRMED fresh result. NEVER call this with an
	 * inconclusive/timed-out/errored touch result — see the module doc
	 * comment. `mtimeMs` must be the file's mtime at (or as close as
	 * practical to) the moment it was actually scanned.
	 */
	record(
		filePath: string,
		scopeKey: string,
		diagnostics: LSPDiagnostic[],
		mtimeMs: number,
		/** #1095: sha256 of the raw-UTF-8 file bytes the diagnostics were computed
		 *  against, when the caller had content in hand. Omit when unavailable —
		 *  the entry's binding then reads "unknown". */
		contentHash?: string,
		/** #2300: the file's byte size at the same moment as `mtimeMs`, from the
		 *  same stat call — see `WorkspaceDiagnosticsCacheEntry.sizeBytes`. Omit
		 *  when unavailable — `isEntryFresh` then fails open to mtime-only for
		 *  this entry. */
		sizeBytes?: number,
		/** #3505: `Date.now()` taken before the file was read, the entry's
		 *  `scannedAt`. Omit to stamp now. */
		scannedAt?: number,
	): void;
	/**
	 * #3505 (b): drop `filePath`'s entry. For a confirmed answer the sweep may
	 * not persist (a workspace pull not bound to bytes pi-lens sent): the entry
	 * it supersedes must not stay behind to be replayed.
	 */
	forget(filePath: string): void;
	/** Best-effort disk write of everything recorded so far. Swallows any
	 * write failure — a failed cache write should never fail the sweep that
	 * produced the data. Safe to call more than once (subsequent calls are a
	 * cheap no-op once nothing new has been recorded). */
	persist(): void;
}

/** #4346: what one producer call learned of a file's imports. */
interface ImportScope {
	targets: ReadonlySet<string>;
	/** The name parts of its unresolved import sources. */
	unresolvedNames: ReadonlySet<string>;
	/** False when an unresolved source spells no name a file could answer, or
	 * the producer reported the scope incomplete (#4346 r2 F1/F2). */
	complete: boolean;
}

export function createWorkspaceDiagnosticsCacheContext(
	cwd: string,
	/** From `lookBeforeAnswer`, read before this call's first answer (#6547). */
	diskStamp: ProjectDiskStamp | undefined,
): WorkspaceDiagnosticsCacheContext {
	const root = path.resolve(cwd);
	if (_registeredCwds.size < MAX_REGISTERED_CWDS || _registeredCwds.has(root)) {
		_registeredCwds.add(root);
	}
	// #1669: captured at load time — see the epoch doc comment above.
	const epoch = _cacheEpochs.capture(root);
	const existing = loadWorkspaceDiagnosticsCache(root);
	const entries: Record<string, WorkspaceDiagnosticsCacheEntry> = {
		...existing?.entries,
	};
	const reverseDepsIndex = loadReverseDependencyIndexFromSnapshot({
		cwd: root,
	});
	// #1814: `getImports` returns `undefined` for TWO distinct situations —
	// no reverse-deps index loaded this session at all, OR an index IS loaded
	// but doesn't cover this specific file (never seen by the
	// cascade/session-start scan that built it). #1793/#1800 only closed the
	// first: `?? []` used to coerce the second into an empty array, so
	// `isEntryFresh`'s dependency loop iterated zero times and returned
	// fresh — a file the index never saw was indistinguishable from a file
	// the index confirmed has zero imports (the #1800 review's probe F). Not
	// coercing here lets `isEntryFresh`'s existing `imports === undefined`
	// branch (and its own `entry.depIndexAtScan` check) treat both cases
	// alike, with no separate branch needed.
	const getImports = (filePath: string): string[] | undefined =>
		reverseDepsIndex?.imports[cacheKeyFor(filePath)];
	// #1793 review F2, extended by #1814: per-FILE knowledge is exactly
	// "`getImports` returned something", so it is DERIVED from `getImports`
	// rather than re-checking `reverseDepsIndex.imports[key] !== undefined`
	// in parallel — a hand-duplicated copy of the same coverage check is
	// exactly the kind of drift #1814 fixed (`?? []` masked one of the two
	// call sites but not the other, pre-fix). `record` stamps THIS.
	const hasDepKnowledge = (filePath: string): boolean =>
		getImports(filePath) !== undefined;
	// #1095: per-sweep disk-fingerprint memo (per file+mtime) for binding verify.
	const diskBindingCache = createDiskBindingCache();
	// #4346: per-context state for the dependency scope; one batch or sweep,
	// so none outlives the files it was learned from.
	const importScopes = new Map<string, ImportScope>();
	const feedsGlobalScope = new Map<string, boolean>();
	const answerNames = new Map<string, readonly string[]>();
	const feedsGlobalScopeOf = (created: string): boolean => {
		let feeds = feedsGlobalScope.get(created);
		if (feeds === undefined) {
			feeds = feedsJsTsGlobalScope(created);
			feedsGlobalScope.set(created, feeds);
		}
		return feeds;
	};
	const answerNamesOf = (created: string): readonly string[] => {
		let found = answerNames.get(created);
		if (!found) {
			found = fileAnswerNames(created);
			answerNames.set(created, found);
		}
		return found;
	};
	const goPackageChangedAtByDir = new Map<string, number | undefined>();

	/**
	 * #4346: the latest Created sent for a file in `entry`'s dependency scope,
	 * by a server that could answer for it, at a root holding `filePath`, at or
	 * after the entry's scan (the eviction fold counts for every file).
	 *
	 * The scope is F's imports (the graph's edges, this call's resolution, and
	 * any file whose stem or directory an unresolved source spells) plus its
	 * implicit scope (`implicit-scope.ts`: the TS/JS ambient files for a JS/TS
	 * file, the package's files for a Go file). A finding entry whose scope
	 * pi-lens cannot enumerate (another language, an unresolved source with no
	 * name, a dependency form the extraction does not capture, a JS/TS target
	 * that re-exports, or no resolution this call) counts every created file: its claim
	 * is positive, so an unknown scope fails closed, as #4320 did for every
	 * entry. A clean entry counts only what can be enumerated: refusing it on
	 * every creation is the cost this cache exists to avoid (#1782).
	 *
	 * Servers: a finding entry's own (`serverId`, #2776); any for a clean
	 * entry, which names none.
	 */
	const createdInScopeAt = (
		filePath: string,
		key: string,
		entry: WorkspaceDiagnosticsCacheEntry,
		onOutOfScope: () => void,
	): number => {
		const serverIds = new Set(entry.diagnostics.map((d) => d.serverId));
		const findings = serverIds.size > 0;
		const scope = importScopes.get(key);
		// Asked once per entry, not once per creation record: a sweep looks up
		// thousands of entries past up to MAX_FILE_CREATIONS records (#4370). And
		// `implicit` only past a record: most sweeps have none (#6547).
		let asked: { implicit: DependencyScope["implicit"] } | undefined;
		let indexed: ReadonlySet<string> | undefined;
		const dependencies: DependencyScope = {
			self: key,
			importsPath: (created) => {
				indexed ??= new Set(getImports(filePath) ?? []);
				return indexed.has(created) || scope?.targets.has(created) === true;
			},
			unresolvedNames: scope?.unresolvedNames,
			get implicit() {
				return (asked ??= {
					implicit: implicitScopeOf(key, feedsGlobalScopeOf),
				}).implicit;
			},
			complete: scope?.complete === true,
		};
		// Roots are per client, so few; `isUnderDir` canonicalizes both sides.
		const holds = new Map<string, boolean>();
		return workspaceFileCreatedAtFor(
			(serverId) => !findings || serverIds.has(serverId),
			(root) => {
				let held = holds.get(root);
				if (held === undefined) {
					held = isUnderDir(filePath, root);
					holds.set(root, held);
				}
				return held;
			},
			(creation: FileCreation) => {
				if (creation.at < entry.scannedAt) return false;
				// #4535: a record that names its root stands for closed files that
				// changed there, and which entries read them is not known.
				if (creation.path === creation.root) return true;
				const verdict = judgeDependencyScope(
					dependencies,
					creation.path,
					answerNamesOf,
				);
				if (verdict === "in" || (findings && verdict === "unknown"))
					return true;
				onOutOfScope();
				return false;
			},
		);
	};

	/**
	 * #4346: whether a Go file's package changed after `scannedAt`: its
	 * directory's entries (a file added, removed or renamed) or any Go file's
	 * bytes, on the mtime axis the import edges use. An unreadable directory
	 * counts as changed. One read per directory per context.
	 */
	const goPackageChangedSince = (key: string, scannedAt: number): boolean => {
		if (!isGoSourceFile(key)) return false;
		const dir = path.posix.dirname(key);
		if (!goPackageChangedAtByDir.has(dir)) {
			goPackageChangedAtByDir.set(dir, goPackageChangedAt(dir));
		}
		return (
			freshnessFromMtime({
				mtimeMs: goPackageChangedAtByDir.get(dir),
				referenceMs: scannedAt,
			}).verdict !== "fresh"
		);
	};
	let dirty = false;
	// #1782 (AC4): one BOUNDED record per context, not one per expired entry —
	// a sweep that ages out 400 ghosts emits a single line carrying the count,
	// the oldest age, and the per-reason split. Flushed from `persist()`, the
	// end-of-sweep hook both call sites already run.
	//
	// #1786 review F6: the counters DRAIN on flush rather than hiding behind a
	// once-only latch. A latch is correct only while every call site persists
	// exactly once; draining stays correct when one does not, and it still emits
	// nothing on a repeat `persist()` with no new expiries, because the count is
	// back to zero. Bounded either way: one record per batch of expiries, never
	// one per entry.
	let expiredCount = 0;
	let oldestExpiredAgeMs = 0;
	const expiredByReason: Record<WorkspaceDiagnosticsCacheExpiryReason, number> =
		{ "pre-session": 0, "max-age": 0, "file-created": 0 };
	// #1793: a bounded counter for the NEW refusal path — an entry recorded
	// with dependency knowledge that this (cold) session can't revalidate.
	// Folded into the same expiry-telemetry record/flush shape rather than a
	// second event kind, so a sweep's whole "what did I refuse to serve"
	// picture stays in one line.
	let depIndexColdRefusalCount = 0;
	// #4346: entries served although a Created reached their servers after
	// their scan, because no created file was in their dependency scope. The
	// decision acceptance item 4 makes; counted, never one record per entry.
	let servedPastCreationCount = 0;
	// #6547: entries refused because the project changed since their scan.
	let projectChangedCount = 0;

	const flushExpiryTelemetry = (): void => {
		if (
			expiredCount === 0 &&
			depIndexColdRefusalCount === 0 &&
			servedPastCreationCount === 0 &&
			projectChangedCount === 0
		) {
			return;
		}
		logLatency({
			type: "phase",
			phase: "lsp_workspace_diagnostics_cache_expiry",
			filePath: root,
			durationMs: 0,
			metadata: {
				expiredEntries: expiredCount,
				oldestExpiredAgeMs,
				preSession: expiredByReason["pre-session"],
				maxAge: expiredByReason["max-age"],
				fileCreated: expiredByReason["file-created"],
				depIndexColdRefusals: depIndexColdRefusalCount,
				servedPastCreation: servedPastCreationCount,
				projectChanged: projectChangedCount,
				sessionStartedAt: workspaceDiagnosticsCacheSessionStart(),
				maxAgeMs: WORKSPACE_DIAGNOSTICS_FINDING_MAX_AGE_MS,
			},
		});
		expiredCount = 0;
		oldestExpiredAgeMs = 0;
		expiredByReason["pre-session"] = 0;
		expiredByReason["max-age"] = 0;
		expiredByReason["file-created"] = 0;
		depIndexColdRefusalCount = 0;
		servedPastCreationCount = 0;
		projectChangedCount = 0;
	};

	const lookup = (
		filePath: string,
		scopeKey: string,
	): WorkspaceDiagnosticsCacheLookup | undefined => {
		// #1669 review N4: the epoch guarded `persist()` but not `lookup()` —
		// an in-flight sweep kept REPLAYING disowned entries into its OWN
		// served results for the rest of its run even though the on-disk
		// cache was already correctly cleared (disk stayed clean, but the
		// user still saw stale results for the remainder of THIS sweep).
		// Check on every call, not just at load time: a refresh landing
		// mid-sweep must stop lookups from serving pre-refresh entries
		// immediately, not only prevent them from being written back.
		// `cacheEpoch` is in-memory only (see its doc comment) — this runs
		// per file, and a same-process clear always updates memory
		// synchronously, so this needs no disk read to be authoritative.
		if (!epoch.isCurrent()) return undefined;
		const key = cacheKeyFor(filePath);
		const entry = entries[key];
		if (!entry || entry.scopeKey !== scopeKey) return undefined;
		// #1782: age gate BEFORE the mtime/dependency gate — it is two number
		// comparisons and no syscalls, so an expired entry costs strictly less
		// than a served one did. An entry that asserts findings and predates
		// this session (or has aged past the in-session ceiling) is DROPPED,
		// not served: the caller falls through to a fresh touch, and that
		// re-touch is what re-subjects the file to every live-publish gate,
		// including the #1640 inferred-project demote (which needs a live
		// tsserver for the file and therefore cannot fire on a pure cache hit).
		// Deleting rather than merely refusing keeps the on-disk file from
		// carrying ghosts forever: the #1782 cache was rewritten hours after
		// the entries went stale and still contained them.
		const now = Date.now();
		let pastCreation = false;
		const expiry = classifyWorkspaceDiagnosticsCacheExpiry(
			entry,
			now,
			workspaceDiagnosticsCacheSessionStart(),
			createdInScopeAt(filePath, key, entry, () => {
				pastCreation = true;
			}),
		);
		if (expiry) {
			delete entries[key];
			dirty = true;
			expiredCount += 1;
			expiredByReason[expiry] += 1;
			oldestExpiredAgeMs = Math.max(
				oldestExpiredAgeMs,
				Math.max(0, now - entry.scannedAt),
			);
			return undefined;
		}
		// #1793, widened by #1814: an entry that asserted dependency
		// knowledge this session can't revalidate is DELETED, not merely
		// refused — mirroring the #1782 age gate just above. Refusing
		// without deleting (the #1793 review's F3 finding) would leave
		// the same stale entry to be refused again on every LATER cold
		// sweep too, and both `record()` call sites (`index.ts`,
		// `tools/lsp-diagnostics.ts`) skip recording an unconfirmed
		// (`timedOut`/`error`) touch — so a file whose forced re-touch
		// happens to time out would pay that timeout budget on EVERY
		// sweep forever, whereas pre-fix it served instantly. Deleting
		// bounds the repeat cost to exactly what a file that was NEVER
		// cached already costs: one re-touch attempt per sweep until a
		// CONFIRMED result lands — a real, accepted, pre-existing cost
		// class, not a new one. The first confirmed re-touch (this
		// session or a later one) re-records the file stamped against
		// THAT session's own dependency knowledge, healing it either
		// way. `!hasDepKnowledge(filePath)` (#1814) covers BOTH "no
		// index this session at all" (#1793's original population) AND
		// "an index exists but doesn't cover this file" (#1814's
		// addition, the probe F gap) — one check for both, since both
		// mean the same thing to this entry: nothing here can revalidate
		// the stronger claim it made when it was recorded.
		if (entry.depIndexAtScan === true && !hasDepKnowledge(filePath)) {
			delete entries[key];
			dirty = true;
			depIndexColdRefusalCount += 1;
			return undefined;
		}
		// #6547: nothing in the project may have changed since the answer. The
		// import checks of `isEntryFresh` know direct imports only, so a module
		// deleted behind a re-export left its importer clean. They still run: they
		// see what the stamp's walk skips and a change made after it was read. An
		// unknown stamp refuses the entry, as does a file outside the walk.
		if (diskStamp === undefined || !stampCovers(diskStamp, key))
			return undefined;
		if (entry.diskStamp !== diskStamp.digest) {
			// A stamp the project left never comes back (it carries ctimes), so the
			// entry is dropped, not kept to be refused at every check.
			delete entries[key];
			dirty = true;
			projectChangedCount += 1;
			return undefined;
		}
		if (!isEntryFresh(filePath, entry, getImports)) return undefined;
		if (goPackageChangedSince(key, entry.scannedAt)) return undefined;
		if (pastCreation) servedPastCreationCount += 1;
		return {
			diagnostics: entry.diagnostics,
			count: entry.count,
			binding: {
				contentHash: entry.contentHash,
				boundToCurrentDisk: diskBindingCache.boundToCurrentDisk(filePath, {
					contentHash: entry.contentHash,
				}),
			},
			scannedAt: entry.scannedAt,
		};
	};

	return {
		importsFor(filePath) {
			return getImports(filePath);
		},
		servesClean(filePath, scopeKey) {
			const entry = entries[cacheKeyFor(filePath)];
			if (!entry || entry.diagnostics.length > 0) return false;
			const answer = lookup(filePath, scopeKey);
			return (
				answer !== undefined && answer.binding.boundToCurrentDisk !== false
			);
		},
		wasClean(filePath, scopeKey) {
			const entry = entries[cacheKeyFor(filePath)];
			if (entry?.diagnostics.length !== 0 || entry.scopeKey !== scopeKey)
				return false;
			// Never throws: one file it cannot stat must not end a whole batch.
			const now = statFindingPath(filePath);
			return now.state === "present" && now.mtimeMs === entry.mtimeMs;
		},
		noteImportScope(filePath, { targets, unresolved, complete: enumerated }) {
			const unresolvedNames = new Set<string>();
			let complete = enumerated;
			for (const source of unresolved) {
				const parts = importSourceNameParts(source);
				if (parts.length === 0) complete = false;
				for (const part of parts) unresolvedNames.add(part);
			}
			importScopes.set(cacheKeyFor(filePath), {
				targets: new Set(targets.map(cacheKeyFor)),
				unresolvedNames,
				complete,
			});
		},
		lookup,
		record(
			filePath,
			scopeKey,
			diagnostics,
			mtimeMs,
			contentHash,
			sizeBytes,
			scannedAt = Date.now(),
		) {
			entries[cacheKeyFor(filePath)] = {
				diagnostics,
				count: diagnostics.length,
				mtimeMs,
				scannedAt,
				scopeKey,
				// #1793: stamp whether THIS FILE actually had dependency
				// knowledge this sweep (not just whether SOME index was
				// loaded — see `hasDepKnowledge`'s doc comment), so a later
				// cold session can refuse to revalidate this entry via the
				// weaker mtime-only path only when that refusal is warranted.
				depIndexAtScan: hasDepKnowledge(filePath),
				...(contentHash !== undefined && { contentHash }),
				...(sizeBytes !== undefined && { sizeBytes }),
				...(diskStamp !== undefined && { diskStamp: diskStamp.digest }),
			};
			dirty = true;
		},
		forget(filePath) {
			delete entries[cacheKeyFor(filePath)];
			dirty = true;
		},
		persist() {
			// #1782: emit the expiry record even when nothing new was recorded —
			// a sweep whose only outcome was aging out ghosts is exactly the run a
			// dogfood needs to see in `latency.log`.
			flushExpiryTelemetry();
			if (!dirty) return;
			// #1669: a refresh invalidated this cwd's cache after we loaded it —
			// publishing this sweep's (now-stale-relative-to-the-refresh) in-memory
			// copy would resurrect exactly what the refresh cleared. Drop the
			// write; the next sweep loads clean and recomputes.
			const published = epoch.guardedWrite(root, () => {
				try {
					saveWorkspaceDiagnosticsCache(root, {
						version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
						entries,
					});
					return true;
				} catch {
					// Best-effort: a failed cache write just means the next sweep pays
					// the full cost again — never worth failing the sweep itself over.
					return false;
				}
			});
			// `undefined` means the guard dropped the write as stale: this
			// in-memory copy is worthless, so stop advertising it as pending.
			// `false` means the write itself failed, so `dirty` stays set and the
			// next sweep retries. Same three outcomes as the pre-#1754 guard.
			if (published !== false) dirty = false;
		},
	};
}
