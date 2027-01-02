/**
 * Agent+user disposition layer over dispatch diagnostics (#690, unifying #181/
 * #503/#504's discussion). Four dispositions:
 *
 *   false-positive — the rule misfired. Project-persistent, routed nowhere
 *                     special yet (telemetry hookup is a fast-follow).
 *   suppress       — real finding, deliberate policy not to fix. Persistent,
 *                     but the mechanism is an inline `pi-lens-ignore` comment
 *                     written into the source (see suppress-writer.ts), not
 *                     just a store entry — portable, git-visible, discoverable
 *                     without pi-lens's own store. The store entry here is an
 *                     audit-trail mirror, not the enforcement point.
 *   defer          — fix later, not now. Session-ephemeral: held in memory
 *                     only, so it naturally resurfaces on process restart —
 *                     never persisted, never needs pruning.
 *   flagged        — user wants the agent to fix this. Persistent until
 *                     resolved; surfaced through the existing lens_diagnostics
 *                     query (tagged), not a separate file/tool the agent has
 *                     to separately poll.
 *
 * Anchoring: TWO flavors, chosen per-disposition because each one binds to a
 * different thing conceptually:
 *
 *   STRICT ("dd:" prefix) — relativeFile|tool|rule|normalizedMessage|
 *     lineContentHash(diagnostic's own line). Used ONLY for false-positive: a
 *     false-positive judgment is about THIS specific piece of code — if the
 *     line is rewritten, the rule earned a fresh chance to fire on the new
 *     content, so the mark should NOT follow it. Reuses read-guard's
 *     lineContentHash so a no-op formatter/whitespace pass doesn't rot the
 *     anchor, while a semantic edit to the flagged line correctly invalidates
 *     it.
 *   WEAK ("ddw:" prefix) — relativeFile|tool|rule|normalizedMessage, no line
 *     hash at all. Used for defer, flagged, and suppress: these are
 *     intent-level judgments ("I'll get to this", "fix this", "policy says
 *     don't") about a finding identity, not about one exact line's bytes —
 *     they must survive incidental edits elsewhere on the flagged line
 *     (reformatting, a nearby rename) without silently dropping the mark.
 *     suppress's real enforcement is the inline comment (see
 *     suppress-writer.ts) which travels with the code by construction; the
 *     weak-anchored store entry is just an audit mirror plus a second,
 *     belt-and-braces filter.
 *
 * Distinct prefixes ("dd:" vs "ddw:") keep the two id spaces from ever
 * colliding in the same store.
 *
 * Content is hashed only from the diagnostic's own line (for the strict
 * anchor), not a surrounding window as #181's original sketch considered.
 * Two diagnostics on the same file/tool/rule/message whose flagged line
 * happens to have identical content collide on the SAME strict anchor —
 * deliberately: identical content at the same rule/message is a semantically
 * equivalent finding, so marking one intentionally marks all of them (e.g. a
 * copy-pasted line repeated a few times in the same file). If that
 * assumption proves wrong in practice, a surrounding-window hash can be
 * layered on later without changing the store shape.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	commitDurableStore,
	jsonObjectStore,
	readDurableStore,
	recordDurableStoreFault,
} from "./durable-store.js";
import { logDispositionEvent } from "./disposition-logger.js";
import { publishDisposition } from "./disposition-publish.js";
import { getProjectDataDir } from "./file-utils.js";
import { freshnessFromMtime } from "./freshness.js";
import type { OwnJsonFault } from "./json-cache-read.js";
import {
	displayedMessage,
	messageIsCutWhenDisplayed,
	messageWithoutRulePrefix,
	normalizeMessage as sharedNormalizeMessage,
	relativeFile as sharedRelativeFile,
	stableFindingId,
} from "./finding-identity.js";
import { isWithinIdentity, normalizeMapKey } from "./path-utils.js";
import { lineReader } from "./line-alignment.js";
import { lineContentHash } from "./read-guard.js";

/** Minimal shape a diagnostic needs for anchoring/filtering — deliberately
 * narrower than dispatch's `Diagnostic` so this also works over
 * `WidgetDiagnostic` (widget-state.ts), which carries no `id`/`filePath`. */
export interface DispositionCandidate {
	tool?: string;
	rule?: string;
	message: string;
	line?: number;
	/**
	 * Output tier, when the caller has one to give (mirrors dispatch's
	 * `Diagnostic.semantic` / `ProjectDiagnostic.semantic`). Review-round F1
	 * (#1625): a `"blocking"` finding may be dropped ONLY by a STRICT,
	 * content-bound anchor match (false-positive) — never by a WEAK-anchored
	 * suppress/defer. Two distinct secrets sharing the same rule/message (e.g.
	 * two different AWS keys) collapse onto the SAME weak anchor
	 * (`relativeFile|tool|rule|normalizedMessage`, no line-content hash), so a
	 * weak suppress on one silently silenced the other too — unacceptable for
	 * a STOP-tier finding, where "silenced" means "shipped." A missing/
	 * undefined `semantic` is treated as NOT blocking (today's behavior,
	 * unchanged) — this is an opt-in tightening for callers that know their
	 * tier, not a default lockdown of every existing caller. Typed as a plain
	 * `string` (checked against the literal `"blocking"` at the call site)
	 * rather than a narrow union so this interface stays compatible with every
	 * caller's own wider semantic type (dispatch's `OutputSemantic`,
	 * `WidgetDiagnostic`'s `string | undefined`, `ProjectDiagnostic`'s
	 * `ProjectDiagnosticSemantic`) without a cast at every call site.
	 */
	semantic?: string;
	/**
	 * The finding this candidate spells, when it is one of several `(tool,
	 * rule)` spellings expanded from one finding (#3246's identity widening in
	 * `filterDisposed`). The alias ownership test counts findings, not
	 * spellings, so it reads the finding's own `tool` and `rule` from here.
	 * Absent: the candidate is its own finding.
	 */
	finding?: { tool?: string; rule?: string };
	/**
	 * The message as the runner reported it, when `message` is a display form
	 * of it: the widget stores each row on one line (#5967 round 3). The alias
	 * spellings read this one, because the first line of a multi-line message
	 * is lost once its line breaks fold into spaces. Anchors need no such
	 * field: `normalizeMessage` folds whitespace the same way the display does.
	 * Absent: `message` is the runner's own text.
	 */
	rawMessage?: string;
}

export type Disposition = "false-positive" | "suppress" | "defer" | "flagged";
type PersistedDisposition = Exclude<Disposition, "defer">;

export interface DispositionEntry {
	disposition: PersistedDisposition;
	reason?: string;
	createdAt: string;
	lastSeenAt: string;
	/** Last-known position/content of the flagged line at mark time. Only
	 * populated for `flagged` — since flagged is weak-anchored (survives line
	 * drift), the agent needs SOME breadcrumb back to where the finding was
	 * when a bare anchor id is no longer enough to relocate it. */
	line?: number;
	lineText?: string;
}

interface DispositionStateFile {
	dispositions?: Record<string, DispositionEntry>;
}

// "defer" is session-ephemeral by design (#690) — held only in memory so it
// resurfaces for free on the next process run, with no expiry/pruning logic
// needed. Stores WEAK anchors (see module doc) so a deferred finding stays
// hidden all session even if the flagged line itself is edited.
//
// Review-round F3 (#1625): this Set is process-GLOBAL, but a weak anchor
// itself only encodes a RELATIVE path (`relativeFile` derives it from
// `path.relative(cwd, filePath)`, never the cwd's own identity) plus
// tool/rule/normalizedMessage — two unrelated projects sharing the same
// relative path/tool/rule/message (e.g. "src/auth.ts" flagged by the same
// eslint rule in project A and project B) collapse onto the IDENTICAL weak
// anchor string. A defer in project A therefore silently suppressed the same
// finding in project B for the rest of the process's life. The map below is
// keyed by the resolved cwd for exactly that reason.
//
// #4701 F1: the project is the KEY, not part of a composite string, because a
// caller asks two different questions — "is THIS finding deferred"
// (`isDeferredThisSession`) and "is THIS PROJECT marked at all"
// (`hasAnyDispositionMarks`, the read-only turn's cost guard). The second read
// the process-wide `size > 0`, so one `defer` in any project turned the policy
// pass on in every other project. One container answers both, so no derived
// index can disagree with the anchors it was derived from.
const deferredByCwd = new Map<string, Set<string>>();
let widgetDispositionReconciler:
	| ((
			cwd: string,
			target: DispositionMarkTarget,
			disposition: Disposition,
	  ) => void)
	| null = null;

/** Register the widget's mirror of the durable disposition state. */
export function registerWidgetDispositionReconciler(
	reconciler: (
		cwd: string,
		target: DispositionMarkTarget,
		disposition: Disposition,
	) => void,
): void {
	widgetDispositionReconciler = reconciler;
}

/** The anchors deferred in THIS project, or undefined when it has none. */
function deferredAnchorsFor(cwd: string): Set<string> | undefined {
	return deferredByCwd.get(normalizeMapKey(cwd));
}

/** True when THIS project holds at least one session `defer` (#4701 F1). */
function hasDeferredThisSession(cwd: string): boolean {
	return deferredByCwd.has(normalizeMapKey(cwd));
}

/**
 * The shared "nothing to apply here" hoist (#1625 F2, #4701 F1): no durable
 * mark in THIS project and no session `defer` in it either. Both halves are
 * project-scoped, so all three filter entry points answer for the same
 * population — a defer recorded in another project is not a mark this one can
 * apply, and the multi-file lane must not read a single file group for it.
 */
function nothingToApply(
	dispositions: Record<string, DispositionEntry> | undefined,
	cwd: string,
): boolean {
	return !dispositions && !hasDeferredThisSession(cwd);
}

/** Exported (#802) so lens-diagnostic-mark's cross-check against live widget
 * diagnostics matches a message the same way anchor derivation does — a
 * second, slightly different normalizer would make a real match invisible.
 * Re-exports the shared `finding-identity.js` normalizer (#1816) so this
 * module keeps its existing public surface. */
export const normalizeMessage = sharedNormalizeMessage;

// Anchor derivation chokepoint (#1024, #210 class): the `dd:`/`ddw:` id builders
// (computeStrictAnchor/computeWeakAnchor) both derive their path component here,
// so a mark and its later lookup diverge whenever the two callers pass different
// path FORMS of the same file. That is exactly the bug: the mark tool
// (lens-diagnostic-mark.ts) passes a RAW cwd / `path.resolve(cwd, arg)`, while
// the dispatch read side (dispatcher.ts createDispatchContext) passes
// `normalizeMapKey`-canonicalized cwd/filePath — so a Windows drive/segment
// case, symlink/realpath, or slash difference between the two forms silently
// orphans the agent's own false-positive/flagged mark (a #533 dropped-signal).
// Canonicalize BOTH inputs through `normalizeMapKey` (the SAME normalizer the
// read side already relies on — the path identity, realpathSync.native on
// every platform since #4689) BEFORE computing
// the relative path, so write and read produce identical anchors regardless of
// the form the caller held. `normalizeMapKey` is idempotent, so the already-
// canonicalized read side is unaffected; the realpath I/O is acceptable here
// because dispositions are marked/applied far less often than the per-write
// widget hot path, and the read side already pays exactly this cost. Semantics
// are unchanged: the `..`-escape fallback still returns the canonical filePath,
// only now in the same canonical form the non-escape branch uses.
//
// #1816: this used to be a local copy; it is now `finding-identity.js`'s
// `relativeFile` (identical body — canonicalize both inputs through
// `normalizeMapKey` before relativizing), re-exported so the rest of this
// file, and the module doc/comments above referencing `relativeFile`, keep
// working unchanged.
const relativeFile = sharedRelativeFile;

export interface DispositionAnchorArgs {
	cwd: string;
	filePath: string;
	tool?: string;
	rule?: string;
	message: string;
	line?: number;
	/** File content to hash the diagnostic's own line from (strict anchor
	 * only — the weak anchor never looks at this). Omit only when the
	 * content genuinely isn't available — the strict anchor then falls back
	 * to an empty line hash, which is stable but less resistant to another
	 * finding on the same file/rule/message colliding. */
	content?: string;
}

/**
 * The SPAN component of a strict anchor: the `lineContentHash` of the
 * diagnostic's OWN line in `content`. `undefined` when there is no line to
 * hash — no content, no line, or a line outside the content's range.
 *
 * Exported for #3183. The widget store's retention lifetime asks the same
 * question a strict anchor does — "is the marked line still in this file?" —
 * so it reuses this derivation rather than re-spelling it; a second spelling is
 * how the store's answer drifts from the filter's (the retention identity's own
 * drift from `computeWeakAnchor`'s parts cost #3158 a round). Note what is NOT
 * here: the cwd/path component `stableFindingId` adds. Both sides of a
 * retention comparison are the same file, so the span alone discriminates
 * exactly as well while needing no `cwd` — which is why the store can ask it at
 * all (see `retentionIdentity` in `clients/widget-state.ts`).
 */
export function strictAnchorSpan(
	content: string | undefined,
	line: number | undefined,
): string | undefined {
	return strictSpans(content).at(line);
}

/** The strict spans of one content snapshot, for one request. */
export interface StrictSpans {
	/** {@link strictAnchorSpan} of this content. */
	at(line: number | undefined): string | undefined;
	/** {@link strictAnchorSpansIn} of this content. */
	all(): Set<string>;
}

/**
 * Reads `content` at most once per line, on the first question that needs one
 * (#1649, #6911). Request-local on purpose: the content changes under any
 * longer cache.
 */
export function strictSpans(content: string | undefined): StrictSpans {
	let every: Set<string> | undefined;
	const lines = lineReader(content ?? "");
	// `lineContentHash`'s own spelling of the reader's number.
	const span = (line: number) =>
		lines.hashAt(line)?.toString(16).padStart(8, "0");
	return {
		at(line) {
			if (content === undefined || line === undefined) return undefined;
			return span(line);
		},
		all: () =>
			(every ??= new Set(
				Array.from({ length: lines.count }, (_, i) => span(i + 1) as string),
			)),
	};
}

/**
 * Every span {@link strictAnchorSpan} could produce for `content` — one hash
 * per line (#3183). Membership answers "does the line a mark was made against
 * still exist in this file", wherever it has since moved to.
 */
export function strictAnchorSpansIn(content: string): Set<string> {
	return strictSpans(content).all();
}

/** Site-specific anchor — see module doc. Used only for false-positive. */
export function computeStrictAnchor(
	args: DispositionAnchorArgs,
	spans = strictSpans(args.content),
): string {
	return stableFindingId("dd:", {
		cwd: args.cwd,
		filePath: args.filePath,
		parts: [
			args.tool ?? "",
			args.rule ?? "",
			normalizeMessage(args.message),
			// An absent/out-of-range line hashes the empty string, exactly as the
			// pre-#3183 `lines[args.line - 1] ?? ""` fallback did: stable, but less
			// resistant to a same-file/rule/message collision (see
			// `DispositionAnchorArgs.content`).
			spans.at(args.line) ?? lineContentHash(""),
		],
	});
}

/** Intent-level anchor — see module doc. Used for defer/flagged/suppress. */
function computeWeakAnchor(
	args: Omit<DispositionAnchorArgs, "content">,
): string {
	return stableFindingId("ddw:", {
		cwd: args.cwd,
		filePath: args.filePath,
		parts: [args.tool ?? "", args.rule ?? "", normalizeMessage(args.message)],
	});
}

/** The WEAK anchor alone, for a reader that needs no line of the file. */
export function weakAnchorForDiagnostic(
	cwd: string,
	filePath: string,
	diagnostic: DispositionCandidate,
): string {
	return computeWeakAnchor({ ...diagnostic, cwd, filePath });
}

/** Both anchors a stored/filtered diagnostic would compute — the one shared
 * derivation both the dispatch-pipeline filter and lens-diagnostics' flagged
 * tag lookup must use so a mark and a fresh diagnostic converge on the same
 * ids. */
export function anchorsForDiagnostic(
	cwd: string,
	filePath: string,
	diagnostic: DispositionCandidate,
	content: string,
	spans = strictSpans(content),
): { strict: string; weak: string } {
	const args: DispositionAnchorArgs = {
		cwd,
		filePath,
		tool: diagnostic.tool,
		rule: diagnostic.rule,
		message: diagnostic.message,
		line: diagnostic.line,
		content,
	};
	return {
		strict: computeStrictAnchor(args, spans),
		weak: computeWeakAnchor(args),
	};
}

function statePath(cwd: string): string {
	return path.join(
		getProjectDataDir(cwd),
		"cache",
		"diagnostic-dispositions.json",
	);
}

// Memoized because applyDispositions runs on every per-edit dispatch (hot
// path), so re-parsing this JSON file on each call is wasted work once a
// project has any real number of dispositions. Keyed on (path, mtimeMs,
// ctimeMs, mode, size) so an external write is still picked up, and so is a
// chmod: a store made unreadable, or repaired, is re-read instead of served
// from a verdict about its old permissions (#5983). Two chmods can share a
// ctime tick, so the mode itself is part of the key. `missing` caches the
// "no state file yet" case too (most files never get a disposition) until a
// write creates one.
interface StateCache {
	path: string;
	missing: boolean;
	mtimeMs: number;
	ctimeMs: number;
	mode: number;
	size: number;
	state: DispositionStateFile;
	// The fault this entry's empty state stands for, or null. Kept so a hit
	// re-records it: the ledger's once-key makes that a no-op within a session,
	// and the first hit after a session reset re-arms the row (#5983).
	fault: StoreFault | null;
}
interface StoreFault {
	kind: OwnJsonFault;
	cause: unknown;
}
let stateCache: StateCache | null = null;

const DISPOSITION_LOCK_WAIT_MS = 2_000;
const DISPOSITION_LOCK_RETRY_MS = 10;

let beforeDispositionCommitForTests: (() => void) | null = null;
let beforeDispositionCacheRefreshForTests: (() => void) | null = null;
let dispositionStatSync: (file: string) => fs.Stats = fs.statSync;

/** Test seam after the caller's cached read and before commit lock acquisition. */
export function _setBeforeDispositionCommitForTests(
	hook: (() => void) | null,
): void {
	beforeDispositionCommitForTests = hook;
}

/** Test seam immediately before the committed state refreshes the cache. */
export function _setBeforeDispositionCacheRefreshForTests(
	hook: (() => void) | null,
): void {
	beforeDispositionCacheRefreshForTests = hook;
}

export function _setDispositionStatForTests(
	statSync: typeof dispositionStatSync | null,
): void {
	dispositionStatSync = statSync ?? fs.statSync;
}

/**
 * Zero-I/O guard for cache-only callers (lens_diagnostics delta/all): true
 * when ANY disposition mark or session defer exists IN THIS PROJECT, so a
 * caller can skip its whole strict/weak filter — including every file stat/read
 * the strict branch would need — in the overwhelmingly common no-marks case.
 * Same hoist shape as applyDispositionsMultiFile's #1625 F2 empty-store early
 * return; `readState` is mtime+size stat-cached, so repeated calls cost one
 * stat.
 *
 * Project-scoped on BOTH halves (#4701 F1). The defer half used to be a
 * process-wide container size, so one `defer` recorded in any project made
 * every project look marked; the read-only turn's cost guard
 * (`resyncCommitGateForReadOnlyTurn`, clients/turn-end/blockers.ts) is the first
 * caller whose answer is load-bearing for a hot path, and it paid the whole
 * policy pass in projects that hold no mark at all.
 */
export function hasAnyDispositionMarks(cwd: string): boolean {
	return Boolean(readState(cwd).dispositions) || hasDeferredThisSession(cwd);
}

/**
 * True when the project's disposition store holds at least one STRICT-anchored
 * `false-positive` mark — the only disposition kind whose immediate application
 * needs file content. A store with only weak suppress/defer marks can never
 * produce a strict-anchor match, so cache-only callers can serve them through
 * the zero-I/O weak filter and skip every stat/read the strict path would
 * charge.
 */
export function hasStrictDispositionMarks(cwd: string): boolean {
	const dispositions = readState(cwd).dispositions;
	if (!dispositions) return false;
	for (const key of Object.keys(dispositions)) {
		if (dispositions[key]?.disposition === "false-positive") return true;
	}
	return false;
}

// Test seam for `applyDispositionsMultiFile`'s per-group content read (#1625
// F2) — Vitest can't `vi.spyOn` a bare ESM `node:fs` named export directly
// ("Module namespace is not configurable in ESM"), so the F2 regression test
// (proving the empty-store hoist means zero reads, not just fast ones)
// swaps this indirection instead, mirroring `dispositionStatSync` above.
let multiFileReadFileSync: typeof fs.readFileSync = fs.readFileSync;

export function _setMultiFileReadForTests(
	readFileSync: typeof fs.readFileSync | null,
): void {
	multiFileReadFileSync = readFileSync ?? fs.readFileSync;
}
function readState(cwd: string): DispositionStateFile {
	const p = statePath(cwd);
	let stat: fs.Stats;
	try {
		stat = dispositionStatSync(p);
	} catch (err) {
		// ENOENT is the honest "no marks yet"; any other stat error (a parent
		// directory this process cannot search) is an unreadable store (#5983).
		// The code is read before the cache so a missing entry cached from an
		// ENOENT is not served for a later EACCES.
		const faulted = (err as NodeJS.ErrnoException).code !== "ENOENT";
		if (
			stateCache &&
			stateCache.path === p &&
			stateCache.missing &&
			(stateCache.fault !== null) === faulted
		) {
			return servedFromCache(stateCache, p);
		}
		const empty: DispositionStateFile = {};
		const fault: StoreFault | null = faulted
			? { kind: "unreadable", cause: err }
			: null;
		if (fault) recordDurableStoreFault(p, fault.kind, fault.cause);
		stateCache = {
			path: p,
			missing: true,
			mtimeMs: -1,
			ctimeMs: -1,
			mode: -1,
			size: -1,
			state: empty,
			fault,
		};
		return empty;
	}
	if (
		stateCache &&
		stateCache.path === p &&
		!stateCache.missing &&
		stateCache.mtimeMs === stat.mtimeMs &&
		stateCache.ctimeMs === stat.ctimeMs &&
		stateCache.mode === stat.mode &&
		stateCache.size === stat.size
	) {
		return servedFromCache(stateCache, p);
	}
	// A file this process cannot read as itself reads as the empty store and is
	// recorded (#5983): no mark in it is applied, so the findings it would
	// have hidden are shown, and the next commit refuses to overwrite it rather
	// than publish one mark over a store that "was empty". Caching that empty
	// state against this stat is not a trap: a rewrite changes mtime/size and a
	// permission repair changes ctime or mode, either of which invalidates it on
	// the next readState call.
	let fault: StoreFault | null = null;
	const state = readDurableStore(p, STATE_SHAPE, (err) => {
		fault = { kind: err.fault, cause: err.cause };
	});
	stateCache = {
		path: p,
		missing: false,
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		mode: stat.mode,
		size: stat.size,
		state,
		fault,
	};
	return state;
}

// A cache hit still answers for the store's fault: a session reset clears the
// ledger but not this module-level cache, so without this a store that stays
// broken records no row in the second session and later (#5983).
function servedFromCache(entry: StateCache, p: string): DispositionStateFile {
	if (entry.fault) {
		recordDurableStoreFault(p, entry.fault.kind, entry.fault.cause);
	}
	return entry.state;
}

const STATE_SHAPE = jsonObjectStore<DispositionStateFile>(["dispositions"]);

// Atomic tmp+rename via clients/atomic-write.ts (#762; shared with
// instance-registry.ts / recent-touches.ts / review-graph/builder.ts): a
// cross-process reader must never observe a partially-written file —
// rename() replaces the destination atomically on both POSIX and Windows
// (libuv uses MOVEFILE_REPLACE_EXISTING), so a concurrent readState sees
// either the old JSON or the new JSON, never a torn write that fails to
// parse. Unlike those best-effort writers, `bestEffort: false` here means a
// failure still propagates (matches the pre-atomic writeFileSync's behavior,
// which never swallowed errors either) — a disposition mark silently vanishing
// is a correctness bug for this store, not just a lost observability sample.
function refreshStateCache(p: string, state: DispositionStateFile): void {
	// Refresh the cache from the write we just did instead of invalidating it —
	// avoids an immediate re-stat+re-parse of the file we already have in hand,
	// and guards against coarse filesystem mtime granularity making a
	// read-immediately-after-write look like a cache hit on stale data.
	const stat = fs.statSync(p);
	stateCache = {
		path: p,
		missing: false,
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		mode: stat.mode,
		size: stat.size,
		state,
		fault: null,
	};
}

function commitDisposition(
	cwd: string,
	anchor: string,
	entry: DispositionEntry,
): void {
	const p = statePath(cwd);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	const hook = beforeDispositionCommitForTests;
	beforeDispositionCommitForTests = null;
	hook?.();
	const outcome = commitDurableStore({
		path: p,
		shape: STATE_SHAPE,
		merge: (state) => {
			state.dispositions ??= {};
			state.dispositions[anchor] = entry;
			return state;
		},
		serialize: (state) => JSON.stringify(state, null, 2),
		waitMs: DISPOSITION_LOCK_WAIT_MS,
		retryMs: DISPOSITION_LOCK_RETRY_MS,
		timeoutMessage: "timed out acquiring diagnostic disposition store lock",
		onContention: "throw",
		afterWriteLocked: (state) => {
			const cacheHook = beforeDispositionCacheRefreshForTests;
			beforeDispositionCacheRefreshForTests = null;
			cacheHook?.();
			refreshStateCache(p, state);
		},
	});
	if (outcome.kind === "written") return;
	if (
		outcome.kind === "contention" ||
		outcome.kind === "refused" ||
		outcome.kind === "failed" ||
		outcome.kind === "hook-failed"
	)
		throw outcome.error;
	throw new Error(`diagnostic disposition commit unexpectedly ${outcome.kind}`);
}

/** Test-only escape hatch — the state cache is module-level, so tests that
 * write the store file out-of-band (or across separate cwds sharing a stat
 * coincidence) need to reset it between cases. */
export function _resetStateCacheForTests(): void {
	stateCache = null;
}

/** Target diagnostic info for markDisposition/isDeferredThisSession-adjacent
 * calls — a superset of DispositionAnchorArgs (same fields), named
 * separately because the tool site conceptually has "a diagnostic" rather
 * than "anchor args" in hand. */
export type DispositionMarkTarget = DispositionAnchorArgs;

/** Fire-and-forget mark telemetry (see markDisposition's doc): the NDJSON log
 * entry (project-relative path — rule-tuning data, not machine layout) and
 * the bus event (absolute normalized path — in-process consumers navigate).
 * Neither can throw into the mark path; both are already internally
 * fail-safe, but the try/catch keeps a future regression in either from
 * breaking a mark. */
function emitMarkTelemetry(
	cwd: string,
	target: DispositionMarkTarget,
	disposition: Disposition,
	anchor: string,
	reason: string | undefined,
	existing: DispositionEntry | undefined,
	identity: { model?: string; provider?: string } | undefined,
): void {
	try {
		logDispositionEvent({
			event: "mark",
			disposition,
			tool: target.tool,
			rule: target.rule,
			filePath: relativeFile(target.filePath, cwd),
			line: target.line,
			reason,
			anchor,
			previousDisposition: existing?.disposition,
			model: identity?.model || undefined,
			provider: identity?.provider || undefined,
		});
		publishDisposition({
			cwd,
			filePath: target.filePath,
			message: target.message,
			disposition,
			tool: target.tool,
			rule: target.rule,
			line: target.line,
			anchor,
			reason,
		});
	} catch {
		// never let telemetry break a mark
	}
}

/**
 * Record a disposition. Picks the anchor flavor per-disposition (see module
 * doc): strict for false-positive, weak for everything else. Returns the
 * anchor actually used, so callers (the mark tool) can report/verify it.
 *
 * This is THE single choke point for mark telemetry — the NDJSON log
 * (disposition-logger.ts, #181's FP-rule-tuning signal) and the
 * `pilens:diagnostic:disposition` bus event (disposition-publish.ts) both
 * hang off it, so the agent tool and any future UI caller are covered without
 * per-caller wiring.
 */
export function markDisposition(
	cwd: string,
	target: DispositionMarkTarget,
	disposition: Disposition,
	reason?: string,
	identity?: { model?: string; provider?: string },
): string {
	const anchor =
		disposition === "false-positive"
			? computeStrictAnchor(target)
			: computeWeakAnchor(target);
	// Captured for BOTH branches: a defer never writes the store, but a store
	// entry can already exist at the same weak anchor (a prior flagged/suppress
	// mark) — the log should record what this mark shadowed either way.
	const existing = readState(cwd).dispositions?.[anchor];
	if (disposition === "defer") {
		// A defer never writes the store, so this map is its only record; the
		// project entry is created with the first anchor and cleared whole.
		const projectKey = normalizeMapKey(cwd);
		const anchors = deferredByCwd.get(projectKey);
		if (anchors) anchors.add(anchor);
		else deferredByCwd.set(projectKey, new Set([anchor]));
		widgetDispositionReconciler?.(cwd, target, disposition);
		emitMarkTelemetry(
			cwd,
			target,
			disposition,
			anchor,
			reason,
			existing,
			identity,
		);
		return anchor;
	}

	const now = new Date().toISOString();
	const capturesFixContext = disposition === "flagged";
	const lineText = capturesFixContext
		? (
				target.content?.split(/\r?\n/)[
					target.line !== undefined ? target.line - 1 : -1
				] ?? existing?.lineText
			)?.trim()
		: existing?.lineText;
	const entry: DispositionEntry = {
		disposition,
		reason: reason ?? existing?.reason,
		createdAt: existing?.createdAt ?? now,
		lastSeenAt: now,
		line: capturesFixContext ? (target.line ?? existing?.line) : existing?.line,
		lineText,
	};
	commitDisposition(cwd, anchor, entry);
	// The durable commit is the guard for this mirror: a failed commit must not
	// make the in-memory widget claim that a mark exists.
	widgetDispositionReconciler?.(cwd, target, disposition);
	emitMarkTelemetry(
		cwd,
		target,
		disposition,
		anchor,
		reason,
		existing,
		identity,
	);
	return anchor;
}

export function getDisposition(
	cwd: string,
	anchor: string,
): DispositionEntry | undefined {
	return readState(cwd).dispositions?.[anchor];
}

/** #1625 F3: `anchor` alone is ambiguous across projects — a weak anchor
 * encodes only a RELATIVE path plus tool/rule/message, never the project's
 * own identity, so `cwd` must be supplied to disambiguate which project's
 * defer is being checked. */
export function isDeferredThisSession(cwd: string, anchor: string): boolean {
	return deferredAnchorsFor(cwd)?.has(anchor) === true;
}

/**
 * Session-boundary reset (#4701 F1, shapes 17 and 74): `defer` is
 * session-ephemeral by design (#690), so a new session must see every deferred
 * finding again. Until this existed the only reset was the test-only seam, so a
 * `defer` stayed suppressed, and its project stayed "marked" for the read-only
 * turn's cost guard, for the life of the PROCESS.
 *
 * Reached from `resetSessionScopedState`; the session-state conformance suite
 * derives that reachability and proves the reset re-arms both halves.
 */
export function resetDeferredDispositions(): void {
	deferredByCwd.clear();
}

/** Test-only alias of {@link resetDeferredDispositions} — defer state is
 * module-level (one process = one session), so tests reset it between cases. */
export function _resetDeferredForTests(): void {
	resetDeferredDispositions();
}

/** One candidate's alias spellings, before the ownership test: the display
 * form of a cut message, then, for a blocking candidate only, the `[<rule>] `
 * -stripped form of the message and of that display form. The stripped form
 * is a spelling of the STOP block, which renders only blockers; a non-blocking
 * finding keeps the #5367 matching (#5711 review r1 F1). See
 * {@link messageAliases}. */
function aliasSpellings(candidate: DispositionCandidate): string[] {
	const message = candidate.rawMessage ?? candidate.message;
	const spellings: string[] = [];
	if (messageIsCutWhenDisplayed(message)) {
		spellings.push(displayedMessage(message));
	}
	if (candidate.semantic !== "blocking") return spellings;
	for (const spelling of [message, ...spellings]) {
		const bare = messageWithoutRulePrefix(spelling, candidate.rule);
		if (bare !== undefined) spellings.push(bare);
	}
	return spellings;
}

/**
 * The alias spellings each candidate may be matched through, beyond its own
 * message, or nothing for that candidate.
 *
 * #5367: a cascade line prints `displayedMessage(d.message)` (first line, cut
 * at 100 characters), so an agent that marks what it was SHOWN spells a
 * message no finding carries: the anchor hashes `normalizeMessage(message)`,
 * which folds whitespace and case but never cuts. #5709: a rendered line also
 * prints a runner's `[<rule>] ` prefix inside the message, and an agent that
 * splits it off into `rule` spells the rest. So the aliases are the display
 * form of a cut message, and the `[<rule>] `-stripped form of the message and
 * of its display form (`messageWithoutRulePrefix`, the finding's OWN rule
 * only).
 *
 * Every alias is honored only while that spelling names one live finding:
 * when two live findings in this batch render to the same text, either could
 * be the one the mark quotes, and a false-positive on a STOP-tier error must
 * not silently silence a different error beside it (the #1625 F1 reason, one
 * layer down; #5711 review r1 for the stripped forms). Ownership counts
 * FINDINGS, each its own `(tool, rule)` and NORMALIZED message: two candidates
 * that are one finding under two `(tool, rule)` spellings (#3248's identity
 * widening, which names the finding in `candidate.finding`) are one owner,
 * while two tools, or two rules, reporting the same text are two (#5711, the
 * same-line collision). A spelling is keyed with the `(tool, rule)` the
 * candidate carries, the other two inputs of its anchor, so two findings
 * collide only where one mark could reach both: through a spelling that omits
 * what tells them apart.
 *
 * Cost is bounded and cold: a candidate whose message renders whole and opens
 * with no bracket of its own rule is skipped before any hashing, and the whole
 * derivation runs only after the caller's empty-store early return, so a
 * project with no marks pays nothing on the per-edit dispatch path.
 */
function messageAliases<T extends DispositionCandidate>(
	candidates: T[],
): Map<T, string[]> {
	const spelled = new Map<T, string[]>();
	const owners = new Map<string, Set<string>>();
	const keyOf = (
		identity: { tool?: string; rule?: string },
		message: string,
	): string =>
		[identity.tool ?? "", identity.rule ?? "", normalizeMessage(message)].join(
			"\u0000",
		);
	const ownerOf = (candidate: T): string =>
		keyOf(candidate.finding ?? candidate, candidate.message);
	for (const candidate of candidates) {
		const spellings = aliasSpellings(candidate);
		if (spellings.length === 0) continue;
		spelled.set(candidate, spellings);
		const owner = ownerOf(candidate);
		for (const spelling of spellings) {
			const key = keyOf(candidate, spelling);
			const known = owners.get(key);
			if (known === undefined) owners.set(key, new Set([owner]));
			else known.add(owner);
		}
	}
	if (spelled.size === 0) return new Map();
	// #5367 r1 F1: every live candidate owns the alias its own folded text
	// equals, aliased or not. An uncut finding does, and so does a cut one whose
	// text folds to another's display form ("error\ndetail" and the form
	// "error detail"), and a bare finding whose text is another's stripped form
	// (`M` and `[r] M`). Without this, a mark naming that text also hid the
	// sibling whose alias it is. Counted after the alias pass, so the alias set
	// itself stays limited to the spellings derived above.
	for (const candidate of candidates) {
		owners.get(keyOf(candidate, candidate.message))?.add(ownerOf(candidate));
	}
	const aliases = new Map<T, string[]>();
	for (const [candidate, spellings] of spelled) {
		const kept: string[] = [];
		for (const spelling of spellings) {
			if ((owners.get(keyOf(candidate, spelling))?.size ?? 0) === 1) {
				kept.push(spelling);
			}
		}
		if (kept.length > 0) aliases.set(candidate, kept);
	}
	return aliases;
}

/**
 * Drop diagnostics disposed false-positive/suppress, or deferred this session,
 * from `diagnostics`. `flagged` diagnostics are kept as-is — callers that want
 * to surface the flag (e.g. lens_diagnostics' rendering) look it up separately
 * via getDisposition on the WEAK anchor (anchorsForDiagnostic(...).weak).
 *
 * Computes both anchors per diagnostic (cheap — same hash primitive, twice)
 * since false-positive is keyed strict while defer/suppress are keyed weak;
 * see module doc for why each disposition binds the way it does.
 *
 * Review-round F1 (#1625): a `d.semantic === "blocking"` diagnostic can be
 * dropped ONLY by the STRICT (false-positive) branch — never by a WEAK-
 * anchored suppress or defer. Two distinct secrets sharing the same
 * rule/message (e.g. two different AWS keys on different lines) collapse
 * onto the SAME weak anchor, so a weak suppress/defer on one would silently
 * silence the other too; unacceptable for a STOP-tier finding. `flagged` is
 * unaffected either way — it never drops anything, blocking or not.
 */
export function applyDispositions<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePath: string,
	content: string,
): T[] {
	const matched = matchedDispositions(diagnostics, cwd, filePath, content);
	return matched.size === 0
		? diagnostics
		: diagnostics.filter((d) => !matched.has(d));
}

/** The mark that drops one candidate in {@link matchedDispositions}: the anchor it
 * is stored under and what it says, and every stored anchor that drops the
 * candidate, this one first. Two marks can name one finding (a STOP-form
 * spelling and its full identity); a reader asking whether a given mark hides
 * the finding reads `anchors`, since either mark alone would (#5967 r2 F5). */
export interface DispositionMatch {
	anchor: string;
	disposition: "false-positive" | "suppress" | "defer";
	anchors: string[];
}

/**
 * Record that the mark stored under `anchor` drops `key`. Every anchor is
 * kept; the decision (`anchor`, `disposition`) is the first persisted mark,
 * or a defer while no persisted mark is known. A defer lives in memory for
 * one session and is never a row's tag, so it never takes the decision from
 * a false-positive or a suppress that also names the row: the widget tags the
 * row from the decision, and an untagged error counts as blocking (PR #6271
 * thread PRRT_kwDORt8rec7FGIBn).
 */
export function addDispositionMatch<K>(
	matched: Map<K, DispositionMatch>,
	key: K,
	anchor: string,
	disposition: DispositionMatch["disposition"],
): void {
	const known = matched.get(key);
	if (known === undefined) {
		matched.set(key, { anchor, disposition, anchors: [anchor] });
		return;
	}
	if (!known.anchors.includes(anchor)) known.anchors.push(anchor);
	if (known.disposition === "defer" && disposition !== "defer") {
		known.anchor = anchor;
		known.disposition = disposition;
	}
}

/**
 * The decision {@link applyDispositions} filters by, per candidate: the marks
 * that drop it ({@link addDispositionMatch}), or no entry for a candidate no
 * mark drops. A reader that
 * must say WHICH mark hid a finding (the widget's tag, the mark tool's match
 * count, #5967) reads it here instead of re-deriving the anchors, so it sees
 * the same aliases and the same blocker rule the filter applies.
 */
export function matchedDispositions<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePath: string,
	content: string,
	spans = strictSpans(content),
): Map<T, DispositionMatch> {
	const matched = new Map<T, DispositionMatch>();
	if (!diagnostics.length) return matched;
	const dispositions = readState(cwd).dispositions;
	if (nothingToApply(dispositions, cwd)) return matched;
	const deferred = deferredAnchorsFor(cwd);
	// #5367, #5709: a match spelled from a RENDERED line - see `messageAliases`.
	// Computed once for the batch, because its ambiguity test is over the
	// batch's live findings, not over one candidate.
	const aliases = messageAliases(diagnostics);
	for (const d of diagnostics) {
		const isBlocking = d.semantic === "blocking";
		// The alias anchors use the same two derivations the primary pair uses,
		// with the message replaced by an alias spelling. The WEAK anchors are
		// checked only for a non-blocking candidate: #1625 F1 already guarantees
		// a blocking finding drops on its STRICT anchor alone.
		const messages = [d.message, ...(aliases.get(d) ?? [])];
		for (const message of messages) {
			// The SAME shared derivation for every spelling: a second spelling of
			// the anchor build is how a match and a diagnostic stop converging in
			// the first place.
			const { strict, weak } = anchorsForDiagnostic(
				cwd,
				filePath,
				message === d.message ? d : { ...d, message },
				content,
				spans,
			);
			if (dispositions?.[strict]?.disposition === "false-positive") {
				addDispositionMatch(matched, d, strict, "false-positive");
			}
			// Belt-and-braces: the inline `pi-lens-ignore` comment is the real
			// suppress enforcement (see suppress-writer.ts) and normally already
			// dropped this finding upstream via applyInlineSuppressions. This is
			// a harmless second cover for the store-only audit trail case -
			// gated off blocking findings per F1 above (the inline comment,
			// unaffected by this gate, remains the real suppress mechanism for
			// those too).
			if (!isBlocking && dispositions?.[weak]?.disposition === "suppress") {
				addDispositionMatch(matched, d, weak, "suppress");
			}
			if (!isBlocking && deferred?.has(weak)) {
				addDispositionMatch(matched, d, weak, "defer");
			}
		}
	}
	return matched;
}

/**
 * WEAK-anchor-only disposition filter for the "instant" (cache-only)
 * lens_diagnostics modes (delta/all). Drops diagnostics disposed `suppress`
 * or deferred this session — both WEAK-anchored (`file|tool|rule|message`, no
 * line-content hash; see module doc), so this needs ZERO file I/O: it computes
 * only the weak anchor and never touches the diagnostic's line content.
 *
 * `false-positive` is deliberately NOT filtered here: it is STRICT-anchored,
 * which requires the flagged line's content to re-derive its hash, and reading
 * every findings file just for that would defeat the instant contract of these
 * cache-only modes. A false-positive mark still filters at the next per-edit
 * dispatch (`dispatcher.ts`) and in `mode=full`'s merge — both of which already
 * have file content in hand and call `applyDispositions` (the full,
 * content-based filter). suppress/defer, being intent-level and weak-anchored,
 * are the marks that must apply the instant a query re-serves cached findings,
 * and they do so here without any read.
 *
 * Review-round F1 (#1625): this filter is ENTIRELY weak-anchored — it has no
 * strict-anchor branch to fall back to — so a `d.semantic === "blocking"`
 * diagnostic is never dropped here at all, regardless of any suppress/defer
 * mark. The full `applyDispositions` (content in hand, at the next per-edit
 * dispatch or mode=full merge) is the only place a blocking finding can ever
 * be suppressed, and only via its STRICT branch.
 */
export function applyWeakDispositions<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePath: string,
): T[] {
	if (!diagnostics.length) return diagnostics;
	const dispositions = readState(cwd).dispositions;
	if (nothingToApply(dispositions, cwd)) return diagnostics;
	const deferred = deferredAnchorsFor(cwd);
	return diagnostics.filter((d) => {
		if (d.semantic === "blocking") return true;
		const weak = computeWeakAnchor({
			cwd,
			filePath,
			tool: d.tool,
			rule: d.rule,
			message: d.message,
			line: d.line,
		});
		if (deferred?.has(weak)) return false;
		if (dispositions?.[weak]?.disposition === "suppress") return false;
		return true;
	});
}

/**
 * Multi-file variant of {@link applyDispositions} for lanes whose findings
 * span many files in ONE report — gitleaks/trivy/govulncheck/opengrep
 * project-wide scans (#1617), unlike the dispatch path's one-`ctx.filePath`-
 * at-a-time shape. Groups by `filePathOf(diagnostic)`, reads each file's
 * CURRENT content once, then delegates to `applyDispositions` per group —
 * same anchor derivation, same strict/weak split, no cloned logic (#1617's
 * single-source-of-truth requirement).
 *
 * Content read is best-effort: a file that no longer exists, or that this
 * process can't read, degrades to `content: ""` for that group rather than
 * dropping its diagnostics outright. `applyDispositions` already treats a
 * missing/empty content argument safely — the STRICT (false-positive) anchor
 * hashes the diagnostic's own line, so an empty content can't collide with a
 * mark made against the file's real content and the finding simply isn't
 * matched (fails OPEN — still reported); the WEAK anchor (suppress/defer)
 * never looks at content at all, so those marks keep applying regardless.
 * This is a deliberate choice, not an oversight: a security finding must
 * never silently vanish just because its file went unreadable at filter
 * time (a security finding staying VISIBLE on a read failure is the safe
 * default; a stale mark quietly reappearing is recoverable, a leaked secret
 * quietly disappearing is not).
 *
 * Review-round F2 (#1625): the empty-store early return is checked HERE,
 * before any per-group file read — not left to `applyDispositions` to notice
 * once already inside the per-group loop. Every mode=full analyzer call
 * (9 lanes) runs through this on every scan, and the overwhelmingly common
 * case is zero marks in the project; measured ~270ms of synchronous
 * `fs.readFileSync` per analyzer per run for that common case before this
 * hoist (reading every finding's file just to discover there was nothing to
 * filter), ~0-1ms after.
 */
export function applyDispositionsMultiFile<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePathOf: (diagnostic: T) => string,
): T[] {
	return filterPerFileGroup(diagnostics, cwd, filePathOf, (group, filePath) => {
		let content = "";
		try {
			content = multiFileReadFileSync(filePath, "utf-8");
		} catch {
			// Unreadable/missing — fail open, see doc above.
		}
		return applyDispositions(group, cwd, filePath, content);
	});
}

/**
 * WEAK-anchor variant of {@link applyDispositionsMultiFile} for cache-only
 * readers whose per-file records can hold findings citing a DIFFERENT file
 * (#5044: a helm-lint row for `Chart.yaml` stored under the written
 * template's widget key). Anchoring the whole record on the store key lets a
 * mark on the edited file hide the other file's finding and hides the
 * finding from its own mark — the shape #5067 fixed for the dispatch path.
 *
 * Zero I/O: a weak anchor reads only the path component of its file, never
 * content (see {@link applyWeakDispositions}'s contract), so each group is
 * anchored on its own path and no file is read. Same grouping, same
 * `nothingToApply` hoist, same order preservation — both multi-file lanes
 * ride the one shared pass below so they cannot drift.
 */
export function applyWeakDispositionsMultiFile<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePathOf: (diagnostic: T) => string,
): T[] {
	return filterPerFileGroup(diagnostics, cwd, filePathOf, (group, filePath) =>
		applyWeakDispositions(group, cwd, filePath),
	);
}

/**
 * The bytes a stored mark may be matched against for a file the caller does
 * NOT hold in hand, or `undefined` when this process must not trust that file
 * to suppress anything. #5067 wrote the rule for the dispatch stack; #5044
 * round 2 (F2) moves it here so the stack and the two cache-only readers ask
 * the same question and cannot answer it differently:
 *
 * - a cited owner outside the project root on the IDENTITY axis
 *   ({@link isWithinIdentity} — a `..` spelling or a link out is outside);
 * - or one whose current bytes this process cannot read.
 *
 * `applyFindingPolicyByOwner` maps `undefined` onto fail-closed: the group's
 * findings pass the inline and disposition steps — weak-anchored marks
 * included — and only the rule policy, which reads no content, still applies.
 * The cache-only readers map it onto keeping every row of the group and
 * looking up no mark at all ({@link cachedAnchorMarks}'s `refused` lane).
 *
 * Cited owners are the whole population. A record's own key is the file the
 * session wrote and its content is the caller's own input, so it keeps the
 * documented fail-open weak fallback (#1617 F1) — callers pass `cited: false`
 * for it, or read their supplied content past this check.
 *
 * The bytes come from a THUNK, not an argument: the identity answer is decided
 * before anything is opened, so a file the project does not contain is never
 * read (`applyFindingPolicyByOwner`'s pre-#5044 short-circuit, which an eager
 * argument would have quietly widened).
 */
export function trustedCitedOwnerContent(
	anchor: string,
	cwd: string,
	read: () => string | undefined,
): string | undefined {
	if (!isWithinIdentity(anchor, cwd)) return undefined;
	return read();
}

/** What the marks stored against ONE anchor path may do to the cached rows
 *  anchored on it ({@link cachedAnchorMarks}). */
export type CachedAnchorMarks =
	/** The anchor's current bytes still describe the revision these rows were
	 * observed against, so both anchor halves may be derived from them. */
	| { marks: "strict"; content: string }
	/** The anchor moved after the newest observation among the group's rows, or
	 * the store holds only weak marks: intent-level marks apply, and a STRICT
	 * anchor waits for the next real dispatch to re-derive both sides against
	 * matching revisions. */
	| { marks: "weak-only" }
	/** A file the record only CITES (`WidgetDiagnostic.citedFile`, #5020) that
	 * this process must not trust to suppress anything — outside the project
	 * root, or unreadable ({@link trustedCitedOwnerContent}, #5067). No
	 * disposition of any kind is looked up for these rows; all of them pass. */
	| { marks: "refused" };

/**
 * The ONE per-anchor decision a cache-only reader runs before it lets a stored
 * mark touch a cached row: stat the anchor, ask the freshness kernel whether
 * it moved past the newest observation among the rows anchored on it, and read
 * its current bytes through the caller's reader. Both cache-only readers used
 * to own a copy: `tools/lens-diagnostics.ts` gated its strict-immediate path
 * this way, while `clients/widget-state.ts`'s reconcile pass re-derived a
 * STRICT anchor from a cited file's CURRENT bytes with no gate at all — so one
 * `lens_diagnostic_mark` took a STOP-tier finding out of the footer while
 * `lens_diagnostics mode=all` still listed the same row (#5044 round 2 F1). A
 * stale cited anchor gets `""`'s semantics here: `marks: "weak-only"`, the
 * same answer the cached reader has always given.
 *
 * `rows` carries each row's own observation stamp; the newest of them is the
 * reference the anchor's mtime is compared against (the newest, because one
 * group can hold rows recorded by different runs, and the freshest of them is
 * the youngest revision the bytes may still describe). The comparison itself
 * is the freshness kernel's, drift tolerance included (#1710's 50 ms).
 *
 * `strictAnchors: false` is a store that holds only weak suppress/defer marks:
 * the record key's own rows then need neither stat nor read (#1625 F2's
 * zero-I/O hoist, which is what makes a marks-only query on a clean project
 * cheap). A CITED group is still checked, because the refusal a weak mark
 * cannot be trusted with is exactly what an unowned file must not get.
 */
export function cachedAnchorMarks<T extends { observedAt?: number }>(input: {
	cwd: string;
	anchor: string;
	rows: readonly T[];
	/** True when `anchor` is a file the record only CITES, so #5067's owner rule
	 *  applies to it; false for the record key's own rows. */
	cited: boolean;
	/** True when the store holds a STRICT (false-positive) mark, so the bytes
	 *  are needed to derive the strict anchor; false serves the weak filter. */
	strictAnchors: boolean;
	/** Reads the anchor's current bytes given the stat taken here, or `undefined`
	 *  when it cannot. Each reader keeps its registered reader: the bounded
	 *  per-revision content memo in `tools/lens-diagnostics.ts`, the
	 *  once-per-reconcile read (with its degradation record) in
	 *  `clients/widget-state.ts`. */
	readContent: (
		anchor: string,
		stat: { mtimeMs: number; size: number },
	) => string | undefined;
}): CachedAnchorMarks {
	const { anchor, cwd, rows, cited, strictAnchors } = input;
	if (!cited && !strictAnchors) return { marks: "weak-only" };
	let stat: fs.Stats;
	try {
		stat = fs.statSync(anchor);
	} catch {
		// none: an unstatable anchor is the expected shape of a deleted or
		// unreadable file, not a degradation this call hides: a CITED owner is
		// refused outright, so every row of its group stays visible (fail closed,
		// #5067), and the record key's own rows take #1617 F1's documented weak
		// fallback, where the intent-level mark still applies. Both outcomes are
		// visible to the caller as the returned `marks` mode.
		return cited ? { marks: "refused" } : { marks: "weak-only" };
	}
	let content: string | undefined;
	if (cited) {
		// #5067's owner rule, asked once and by its owner: outside the project
		// root on the identity axis, or unreadable, and this cited group is
		// refused outright. The reader stays behind the thunk so an unowned file
		// is never opened.
		content = trustedCitedOwnerContent(anchor, cwd, () =>
			input.readContent(anchor, stat),
		);
		if (content === undefined) return { marks: "refused" };
	}
	if (!strictAnchors) return { marks: "weak-only" };
	const referenceMs = rows.reduce<number>(
		(latest, row) => Math.max(latest, row.observedAt ?? 0),
		0,
	);
	if (
		referenceMs > 0 &&
		freshnessFromMtime({ mtimeMs: stat.mtimeMs, referenceMs }).verdict ===
			"stale"
	) {
		return { marks: "weak-only" };
	}
	content ??= input.readContent(anchor, stat);
	if (content === undefined) {
		return { marks: "weak-only" };
	}
	return { marks: "strict", content };
}

/** The one group-by-file-then-filter pass both multi-file lanes share: the
 * #1625 F2 empty-store hoist BEFORE any per-group work, groups in first-seen
 * order, and the caller's original order/dedup preserved by reference. */
function filterPerFileGroup<T extends DispositionCandidate>(
	diagnostics: T[],
	cwd: string,
	filePathOf: (diagnostic: T) => string,
	applyGroup: (group: T[], filePath: string) => T[],
): T[] {
	if (!diagnostics.length) return diagnostics;
	const dispositions = readState(cwd).dispositions;
	if (nothingToApply(dispositions, cwd)) return diagnostics;
	const groups = new Map<string, T[]>();
	for (const d of diagnostics) {
		const filePath = filePathOf(d);
		const group = groups.get(filePath);
		if (group) group.push(d);
		else groups.set(filePath, [d]);
	}
	const kept = new Set<T>();
	for (const [filePath, group] of groups) {
		for (const d of applyGroup(group, filePath)) {
			kept.add(d);
		}
	}
	// Preserve the caller's original order/dedup by reference rather than the
	// per-group insertion order above.
	return diagnostics.filter((d) => kept.has(d));
}
