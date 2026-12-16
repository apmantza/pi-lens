/**
 * The diagnostic evidence store of one LSP client (#6234): what a server
 * answered for each file, by push or pull, and the stamps and counters that
 * say how current that answer is.
 *
 * Moved verbatim out of `clients/lsp/client.ts` (C1a). The functions take the
 * client's `LSPClientState` because several also read its document state
 * (`documentVersions`, `documentContentHashes`) and identity (`serverId`).
 * This module imports only types from client.ts, so the runtime graph has no
 * cycle (`.dependency-cruiser.cjs` `no-client-cycles`).
 */

import { emitBounded } from "../bounded-telemetry.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { logLatency } from "../latency-logger.js";
import type { LSPClientState, LSPDiagnostic } from "./client.js";
import { readLateAuxRearmTtlMs } from "./pending-aux-coverage.js";
import { getStrategy } from "./wait-policy/index.js";

/**
 * Union of diagnostic lists, first occurrence wins, exact duplicates dropped.
 * Variadic since #1667 so the per-identifier pull sources merge through the
 * SAME key as the push/pull merge rather than growing a second dedupe rule.
 */
function mergeDiagnosticLists(
	...lists: (LSPDiagnostic[] | undefined)[]
): LSPDiagnostic[] {
	const merged: LSPDiagnostic[] = [];
	const seen = new Set<string>();
	for (const diagnostic of lists.flatMap((list) => list ?? [])) {
		const key = [
			diagnostic.range.start.line,
			diagnostic.range.start.character,
			diagnostic.range.end.line,
			diagnostic.range.end.character,
			diagnostic.code ?? "",
			diagnostic.source ?? "",
			diagnostic.message,
		].join(":");
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(diagnostic);
	}
	return merged;
}

export function getMergedDiagnosticsForPath(
	state: LSPClientState,
	normalizedPath: string,
): LSPDiagnostic[] {
	// SAFETY: `diagnostics` is the pre-split field name that older states (and
	// older embedders holding a state built before `pushDiagnostics` existed)
	// still carry. It is absent from `LSPClientState` on purpose — new code
	// must not write it. The cast declares it OPTIONAL, so the read below is
	// still `undefined`-guarded and a state without it falls through to the
	// current field.
	const legacy = state as unknown as {
		diagnostics?: Map<string, LSPDiagnostic[]>;
	};
	return mergeDiagnosticLists(
		state.pushDiagnostics?.get(normalizedPath) ??
			legacy.diagnostics?.get(normalizedPath),
		state.documentPullDiagnostics?.get(normalizedPath),
	);
}

/**
 * #1667: per-source pull-diagnostic bookkeeping.
 *
 * A pull-mode server can expose several diagnostic SOURCES, each named by its
 * registration's `registerOptions.identifier` (Roslyn: syntax, semantic,
 * analyzers). Each source answers independently, with its own `resultId` and
 * its own findings, so per-path state that used to be a single slot has to
 * become one slot per (path, source):
 *
 *  - `pullResultIds` keys on `pullSourceKey(path, identifier)`, so an
 *    `unchanged` report is only ever answered against the id THAT source
 *    issued (#240/#1104 machinery, now per source).
 *  - `documentPullDiagnosticsBySource` holds each source's findings, and
 *    `documentPullDiagnostics` is their deduped union - recomputed whenever a
 *    source reports, so a fresh answer from one source never wipes another's.
 *
 * The bare (identifier-less) source keys on the plain path, so a single-source
 * server stores exactly what it stored before this change.
 */
// NUL is the one byte a filesystem path can never contain, so
// `path + SEP + identifier` is unambiguous: no path/identifier pair can
// produce the same key as a different pair, and the bare source's key (the
// plain path) can never collide with a named source's.
const PULL_SOURCE_KEY_SEPARATOR = "\u0000";
export const BARE_PULL_SOURCE = "";

export function pullSourceKey(
	normalizedPath: string,
	identifier: string | undefined,
): string {
	return identifier === undefined
		? normalizedPath
		: `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
}

/** Every `pullResultIds` key belonging to a path - the bare key plus one per
 *  identifier. Used by the clear path so a resync drops EVERY source's basis. */
function pullSourceKeysForPath(
	state: LSPClientState,
	normalizedPath: string,
): string[] {
	const prefix = `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}`;
	return [
		normalizedPath,
		...[...(state.pullResultIds?.keys() ?? [])].filter((key) =>
			key.startsWith(prefix),
		),
	];
}

export function pullSourcesFor(
	state: LSPClientState,
	normalizedPath: string,
): Map<string, LSPDiagnostic[]> {
	if (!state.documentPullDiagnosticsBySource) {
		state.documentPullDiagnosticsBySource = new Map();
	}
	let sources = state.documentPullDiagnosticsBySource.get(normalizedPath);
	if (!sources) {
		sources = new Map();
		state.documentPullDiagnosticsBySource.set(normalizedPath, sources);
	}
	return sources;
}

/** The answer one pull source last gave for a path. */
export function pulledAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] | undefined {
	return state.documentPullDiagnosticsBySource
		?.get(normalizedPath)
		?.get(identifier ?? BARE_PULL_SOURCE);
}

/** This source's currently stored findings for a path - what an `unchanged`
 *  report inherits. Falls back to the whole per-path list when the source map
 *  has no entry yet, so a state that pulled before this change (or a caller
 *  that seeded `documentPullDiagnostics` directly) still inherits correctly. */
export function pullSourceDiagnostics(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] {
	const sources = state.documentPullDiagnosticsBySource?.get(normalizedPath);
	const stored = pulledAnswer(state, normalizedPath, identifier);
	if (stored) return stored;
	return sources && sources.size > 0
		? []
		: (state.documentPullDiagnostics.get(normalizedPath) ?? []);
}

/** Store one source's findings and republish the union to
 *  `documentPullDiagnostics`, which every reader outside this file uses. */
export function storePullSourceDiagnostics(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
	diagnostics: LSPDiagnostic[],
): void {
	const sources = pullSourcesFor(state, normalizedPath);
	sources.set(identifier ?? BARE_PULL_SOURCE, diagnostics);
	storePullUnion(state, normalizedPath, sources);
}

/** A new reply starts undated. Only retirement can carry the previous union's stamp. */
function storePullUnion(
	state: LSPClientState,
	normalizedPath: string,
	sources: ReadonlyMap<string, LSPDiagnostic[]>,
	stamp?: number,
): void {
	const merged = mergeDiagnosticLists(...sources.values());
	state.documentPullDiagnostics.set(normalizedPath, merged);
	if (stamp !== undefined) state.pullAnswerVersions?.set(merged, stamp);
}

/** #1667: the pull generation for a path. The fan-out deliberately lets losing
 *  pulls run to completion so their findings still reach the cache; a resync
 *  that lands first must win, so every late write re-checks this. */
export function pullGenerationFor(
	state: LSPClientState,
	normalizedPath: string,
): number {
	return state.pullGenerations?.get(normalizedPath) ?? 0;
}

export function bumpPullGeneration(
	state: LSPClientState,
	normalizedPath: string,
): void {
	if (!state.pullGenerations) state.pullGenerations = new Map();
	state.pullGenerations.set(
		normalizedPath,
		(state.pullGenerations.get(normalizedPath) ?? 0) + 1,
	);
}

/** #1667: claim the newest-request slot for a source and return the claim.
 *  Called at REQUEST time; `isNewestPullRequest` re-checks it at WRITE time so
 *  a slow answer from an earlier fan-out cannot overwrite a newer one's. */
export function claimPullRequestSequence(
	state: LSPClientState,
	sourceKey: string,
): number {
	if (!state.pullRequestSequences) state.pullRequestSequences = new Map();
	const next = (state.lastPullRequestSequence ?? 0) + 1;
	state.lastPullRequestSequence = next;
	state.pullRequestSequences.set(sourceKey, next);
	return next;
}

export function isNewestPullRequest(
	state: LSPClientState,
	sourceKey: string,
	sequence: number,
): boolean {
	return (state.pullRequestSequences?.get(sourceKey) ?? 0) === sequence;
}

/**
 * #1667: drop every trace of a diagnostic source the server just unregistered.
 *
 * `client/unregisterCapability` retires a source, but its findings sit in
 * `documentPullDiagnosticsBySource` and its resultId in `pullResultIds`, so
 * without this the union keeps serving a retired source's diagnostics until
 * something resyncs the file. Roslyn and vtsls re-register their sources on
 * solution reload, which is exactly when the old source's findings are stale.
 *
 * Purges the source's slice from every path and republishes each affected
 * path's union, so the removal is visible on the next read rather than only
 * after the next pull.
 */
export function retirePullSource(
	state: LSPClientState,
	identifier: string,
): void {
	const suffix = `${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
	for (const source of [state.pullResultIds, state.pullRequestSequences]) {
		if (!source) continue;
		for (const key of source.keys()) {
			if (key.endsWith(suffix)) source.delete(key);
		}
	}
	for (const [
		normalizedPath,
		sources,
	] of state.documentPullDiagnosticsBySource ?? []) {
		const retired = sources.get(identifier);
		sources.delete(identifier);
		// Removing an empty slice changes no findings and preserves the union's stamp.
		if (retired?.length) {
			const previous = state.documentPullDiagnostics.get(normalizedPath);
			const stamp = previous && state.pullAnswerVersions?.get(previous);
			storePullUnion(state, normalizedPath, sources, stamp);
		}
		if (retired) bumpDiagnosticsVersion(state, normalizedPath);
		// Even a source that never answered may have hidden the bare answer.
		state.diagnosticEmitter.emit("diagnostics", normalizedPath);
	}
}

/** #1531: bump the client-global diagnostics counter and stamp the path it was
 * bumped FOR. The single seam every "fresh diagnostics stored" site goes
 * through, so the per-path stamp can never drift from the global counter. */
export function bumpDiagnosticsVersion(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.diagnosticsVersion += 1;
	state.diagnosticsVersionsByPath?.set(
		normalizedPath,
		state.diagnosticsVersion,
	);
	countPublication(state, normalizedPath);
}

/** #3482: count one publication for the path: stored, or superseded before it
 * could be (a resync clear, or a newer receipt inside the debounce window).
 * Capped at the publications the path expects, so a surplus publish while
 * nothing is outstanding is absorbed instead of shortening every later
 * backlog; the republish after `semgrep/rulesRefreshed` is rebaselined instead
 * ({@link rebaselineForRulesRefresh}). Nothing is counted for a path that
 * expects none. */
export function countPublication(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const counts = state.publicationStoreCountsByPath;
	if (!counts) return;
	const { sent } = publicationCountsForPath(state, normalizedPath);
	if (sent === 0) return;
	counts.set(
		normalizedPath,
		Math.min((counts.get(normalizedPath) ?? 0) + 1, sent),
	);
}

/** #3490: opengrep sends `semgrep/rulesRefreshed` once its rules are loaded,
 * then republishes every file it has a scan recorded for (opengrep@1a5fd9d
 * `Scan_helpers.refresh_rules`). That republish answers no send, so take one
 * publication back from every path that already received one, a closed path
 * included (any publish means a recorded scan, so the republish will come,
 * and a closed path counts it as it is dropped, #3482), counted or
 * still inside the debounce; the republish then restores the count instead of
 * answering an outstanding send. A path with no receipt yet is left alone:
 * whether the refresh reaches it is not observable, and a publication taken
 * back for good would hold every later late-auxiliary delivery for it. The
 * same harm follows if the refresh scan itself fails and never republishes
 * (residual). */
export function rebaselineForRulesRefresh(state: LSPClientState): void {
	const counts = state.publicationStoreCountsByPath;
	for (const [normalizedPath, published] of counts) {
		counts.set(normalizedPath, published - 1);
	}
	// A first receipt still in the debounce is counted when it flushes.
	for (const normalizedPath of state.pendingDiagnostics.keys()) {
		if (
			counts.has(normalizedPath) ||
			publicationCountsForPath(state, normalizedPath).sent === 0
		)
			continue;
		counts.set(normalizedPath, -1);
	}
	logLatency({
		type: "phase",
		phase: "lsp_rules_refreshed",
		filePath: state.root,
		durationMs: 0,
		metadata: {
			serverId: state.serverId,
			rebaselinedPaths: counts.size,
			heldEmptyPublishes: state.heldEmptyPublishes ?? 0,
		},
	});
	// Per refresh, not per session: a later refresh reports its own holds.
	state.heldEmptyPublishes = 0;
}

/** #3482: expected and counted publications for a path. `sent` is the open
 * lifetime's sends, derived from `documentVersions` (0 on the first open, +1
 * per resync), plus {@link LSPClientState.expectedPublicationsBeyondSends},
 * so the late-auxiliary drain can bind a mark to the scanner's backlog: the
 * publications still due at the mark must land first. Both counts span a
 * close and reopen, so a mark keeps its frame across one. */
export function publicationCountsForPath(
	state: LSPClientState,
	normalizedPath: string,
): { sent: number; published: number } {
	const lastSent = state.documentVersions.get(normalizedPath);
	return {
		sent:
			(lastSent === undefined ? 0 : lastSent + 1) +
			(state.expectedPublicationsBeyondSends?.get(normalizedPath) ?? 0),
		published: state.publicationStoreCountsByPath?.get(normalizedPath) ?? 0,
	};
}

/** #6041: see {@link LSPClientState.answerableSends}. */
export interface AnswerableSends {
	/** Content hashes of the path's sends since its backlog was last 0: the
	 *  sends a version-less publication may still answer. */
	readonly hashes: Set<string>;
	/** When the path's latest send went out. */
	lastSentAt: number;
	/** Owed answers presumed never to come: they were owed when a send
	 *  followed a quiet gap longer than the late-auxiliary re-arm TTL. */
	presumedLost: number;
	/** The last publication stored was version-less while `hashes` held more
	 *  than one hash. Kept across a cache clear: it then guards nothing a push
	 *  store does not reset first. */
	unattributed: boolean;
}

/** #6041: what a touch reads from {@link answerBacklogForPath}. */
export interface AnswerBacklog {
	/** Sends still owed an answer: `sent - published`, where a reported scan
	 *  failure counts as published, less the sends presumed lost. */
	owedSends: number;
	/** The stored publication may answer a send of other bytes than the last
	 *  one sent, so it is no answer for them. */
	unattributed: boolean;
}

function owedSendsForPath(
	state: LSPClientState,
	normalizedPath: string,
	excludingLatest = 0,
): number {
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	const owed = Math.max(0, sent - published - excludingLatest);
	const presumedLost = state.answerableSends?.get(normalizedPath)?.presumedLost;
	return owed - Math.min(presumedLost ?? 0, owed);
}

/**
 * #6041: record a send a version-less publication may answer, once it left and
 * is counted in `sent`. The hashes start over when nothing was owed before it:
 * every earlier send was answered or reported failed. Opengrep reports a scan
 * it lost (`noteScanReplyFailure`), so that is exact for it. A loss nobody
 * reports would keep the hashes for good; as a fallback, a send after a quiet
 * gap longer than the late-auxiliary re-arm TTL presumes what is owed lost.
 */
export function noteAnswerableSend(
	state: LSPClientState,
	normalizedPath: string,
	hash: string,
): void {
	const byPath = state.answerableSends;
	if (!byPath) return;
	const now = Date.now();
	let answerable = byPath.get(normalizedPath);
	if (!answerable) {
		answerable = {
			hashes: new Set(),
			lastSentAt: now,
			presumedLost: 0,
			unattributed: false,
		};
		byPath.set(normalizedPath, answerable);
	}
	// A presumed-lost send that answered after all leaves no credit behind.
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	answerable.presumedLost = Math.min(
		answerable.presumedLost,
		Math.max(0, sent - published - 1),
	);
	const owedBefore = owedSendsForPath(state, normalizedPath, 1);
	const quietGap = now - answerable.lastSentAt > readLateAuxRearmTtlMs();
	if (owedBefore > 0 && quietGap) answerable.presumedLost += owedBefore;
	if (owedBefore === 0 || quietGap) answerable.hashes.clear();
	answerable.hashes.add(hash);
	answerable.lastSentAt = now;
}

/**
 * #6041: a version-less publication names no send, and opengrep answers
 * concurrent scans out of order, so a stored one is the answer for the last
 * bytes sent only when every send it may answer carried those bytes. Decided
 * when it is stored, against the sends recorded then, and held until the next
 * push store.
 */
export function noteStoredPublication(
	state: LSPClientState,
	normalizedPath: string,
	versionless: boolean,
): void {
	const stored = state.pushDiagnostics.get(normalizedPath);
	noteAnsweredUnder(state, stored, state.serverStatus?.revision);
	const answerable = state.answerableSends?.get(normalizedPath);
	if (!answerable) return;
	answerable.unattributed = versionless && answerable.hashes.size > 1;
}

export function answerBacklogForPath(
	state: LSPClientState,
	normalizedPath: string,
): AnswerBacklog {
	return {
		owedSends: owedSendsForPath(state, normalizedPath),
		unattributed:
			state.answerableSends?.get(normalizedPath)?.unattributed === true,
	};
}

/**
 * #6041: opengrep sends `telemetry/event` when a reply raised. For
 * `Scan_helpers.scan_file` that is a scan that will never publish: the file
 * was rewritten while it ran (opengrep 1.30.0, measured: every send it never
 * answered had exactly one such report). The report names no file, so it
 * counts as the answer of the one path that owes one; with none or several
 * owing it counts for none. Any other shape is not this report.
 */
export function noteScanReplyFailure(
	state: LSPClientState,
	params: unknown,
): void {
	const { message, stack } = (params ?? {}) as {
		message?: unknown;
		stack?: unknown;
	};
	if (
		message !== "Error resolving reply" ||
		typeof stack !== "string" ||
		!stack.includes("Scan_helpers.scan_file.get_diagnostics")
	)
		return;
	const owing = new Set<string>();
	for (const normalizedPath of [
		...state.documentVersions.keys(),
		...(state.expectedPublicationsBeyondSends?.keys() ?? []),
	])
		if (owedSendsForPath(state, normalizedPath) > 0) owing.add(normalizedPath);
	const [only] = owing;
	if (owing.size === 1 && only !== undefined) {
		countPublication(state, only);
		return;
	}
	incrementDegradationCount({
		kind: "lsp-scan-failure-unattributed",
		subject: state.serverId,
		reason: `a scan reported failed while ${String(owing.size)} paths owed an answer; counted for none`,
	});
}

/**
 * #5040: when the diagnostics this client holds for `normalizedPath` were last
 * stored — the later of the push and pull stamps, i.e. exactly the `ts`
 * `getAllDiagnostics()` reports for the path, without building that map. The
 * one owner of the per-file publish stamp: `getAllDiagnostics` and
 * `pruneDiagnostics` read it too, so a new reader never re-derives the
 * max-of-two-maps rule. `undefined` when nothing is tracked for the path.
 */
export function diagnosticsPublishedAtForPath(
	state: LSPClientState,
	normalizedPath: string,
): number | undefined {
	const ts = Math.max(
		state.pushDiagnosticTimestamps?.get(normalizedPath) ?? 0,
		state.documentPullDiagnosticTimestamps?.get(normalizedPath) ?? 0,
	);
	return ts > 0 ? ts : undefined;
}

/** #5131: see {@link LSPClientState.ownNoticeEchoes}. */
export interface OwnNoticeEcho {
	readonly uri: string;
	/** The sent version the notice and the publishes are judged at. */
	readonly sentVersion: number;
	flushed: boolean;
	sawNonEmpty: boolean;
}

/**
 * #5131: the open queued a watched-files notice for `uri`; remember it so the
 * echo can be told from an answer once the queue sends it.
 */
export function noteOwnNoticeQueued(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	sentVersion: number,
): void {
	(state.ownNoticeEchoes ??= new Map()).set(normalizedPath, {
		uri,
		sentVersion,
		flushed: false,
		sawNonEmpty: false,
	});
}

/**
 * #5131: the watch queue sent `changes`. An entry survives only as the sole
 * document of its own batch; an already-sent entry never survives a later
 * flush, which may carry the news a server's clear answers (#4320: a sibling's
 * Created clears an importer's cached miss).
 */
export function noteOwnNoticeFlushed(
	state: LSPClientState,
	changes: ReadonlyArray<{ uri: string }>,
): void {
	const echoes = state.ownNoticeEchoes;
	if (!echoes) return;
	for (const [normalizedPath, echo] of echoes) {
		if (!echo.flushed && changes.length === 1 && changes[0]?.uri === echo.uri)
			echo.flushed = true;
		else echoes.delete(normalizedPath);
	}
}

/**
 * #5131: an EMPTY version-less publish for a document whose own notice was
 * sent alone, after a non-empty one for the same version, is the server
 * recompiling from disk on that notice (groovy-language-server: the notice
 * resets its change tracker, the recompile skips the file, and the clear
 * erases the `unable to resolve class` it published 5 ms earlier). It cannot
 * say it is about newer bytes, so it does not downgrade the earlier answer.
 * Holds one publish: the entry is spent, so a later clear (a dependency that
 * resolved) is an answer again. Versioned servers stamp what a publish is
 * about and are not judged here.
 */
export function holdEmptyEchoOfOwnNotice(
	state: LSPClientState,
	normalizedPath: string,
	diagnosticCount: number,
	docVersion: number | undefined,
): boolean {
	const echo = state.ownNoticeEchoes?.get(normalizedPath);
	if (
		!echo ||
		docVersion !== undefined ||
		echo.sentVersion !== state.documentVersions.get(normalizedPath)
	)
		return false;
	if (diagnosticCount > 0) {
		echo.sawNonEmpty = true;
		return false;
	}
	if (!echo.flushed || !echo.sawNonEmpty) return false;
	state.ownNoticeEchoes?.delete(normalizedPath);
	countPublication(state, normalizedPath);
	incrementDegradationCount({
		kind: "lsp-watched-echo-held",
		subject: state.serverId,
		reason:
			"an empty version-less publish followed the client's own watched-files notice for a document the server had already reported on",
	});
	return true;
}

/**
 * Drop what the PULL path owns for a path: its findings (per source and the
 * union), their timestamps, every source's `resultId` basis, the cached
 * workspace-pull entry, and invalidate any pull still in flight. Push state is
 * not touched: the publish path alone writes it, and a server does not
 * re-publish what it already told us (#6012).
 *
 * Shared by the resync clear below and by the `workspace/diagnostic/refresh`
 * handler, which says "your pull results may be stale" and nothing about what
 * the server published.
 */
export function invalidatePullStateForPath(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.documentPullRequestedPaths?.delete(normalizedPath);
	state.documentPullDiagnostics?.delete(normalizedPath);
	state.documentPullDiagnosticTimestamps?.delete(normalizedPath);
	// #1104: a resync invalidates any `unchanged`-report basis too — the next
	// pull must not inherit a resultId/contentHash computed against the
	// content this resync just replaced.
	// #1667: every SOURCE's basis, not just the bare one - a multi-source server
	// holds one resultId per identifier, and leaving even one behind lets the
	// next pull inherit against content this resync replaced.
	for (const key of pullSourceKeysForPath(state, normalizedPath)) {
		state.pullResultIds?.delete(key);
	}
	// The generation bump invalidates in-flight work even without a newer
	// request. The sequence check separately rejects overlapping pulls.
	state.documentPullDiagnosticsBySource?.delete(normalizedPath);
	// #1667: invalidate any pull still in flight for this path. The fan-out lets
	// losing pulls run to completion so their findings still reach the cache;
	// without this bump one of them could resurrect what this resync cleared.
	bumpPullGeneration(state, normalizedPath);
	state.workspacePullResultCache?.delete(normalizedPath);
}

/** Exported for tests: the quiet-window timer cancel on clear/resync is the
 * headline #1412 safety property (a stale versionless publication must never
 * land after the document content changed). */
export function clearDiagnosticsForPath(
	state: LSPClientState,
	normalizedPath: string,
): void {
	// SAFETY: same pre-split field names as `getMergedDiagnosticsForPath`.
	// Clearing must cover the legacy maps too, or a state that still carries
	// them replays a stale diagnostic after the clear. Both are declared
	// OPTIONAL, so every use below is `?.`-guarded on a state that lacks them.
	const legacy = state as unknown as {
		diagnostics?: Map<string, LSPDiagnostic[]>;
		diagnosticTimestamps?: Map<string, number>;
	};
	state.pushDiagnostics?.delete(normalizedPath);
	const pending = state.pendingDiagnostics?.get(normalizedPath);
	if (pending) {
		clearTimeout(pending.timer);
		// #3482: the scan answered; its receipt is dropped with the cache it
		// would have filled, so it still counts toward the backlog.
		countPublication(state, normalizedPath);
	}
	state.pendingDiagnostics?.delete(normalizedPath);
	state.pushDiagnosticTimestamps?.delete(normalizedPath);
	state.diagnosticDocVersions?.delete(normalizedPath);
	// #4786: the finding this phase stamp stood for is gone with the cache.
	state.nonEmptyAnswerPhases?.delete(normalizedPath);
	state.ownNoticeEchoes?.delete(normalizedPath);
	// #1095: a cleared path must never serve a stale content binding alongside a
	// later publish — drop it with the diagnostics it described. (The last-sent
	// `documentContentHashes` record is intentionally retained: it describes what
	// we sent, which the NEXT publish for that version still needs to bind to.)
	state.diagnosticBindings?.delete(normalizedPath);
	// #1531: the per-path publication stamp describes diagnostics that no longer
	// exist — drop it with them. Safe because the stamps hold the GLOBAL counter's
	// value: a baseline captured before this clear still compares less than any
	// later publication for the path, so dropping the entry cannot manufacture a
	// missed answer.
	state.diagnosticsVersionsByPath?.delete(normalizedPath);
	state.analyzedVersions?.delete(normalizedPath);
	invalidatePullStateForPath(state, normalizedPath);
	legacy.diagnostics?.delete(normalizedPath);
	legacy.diagnosticTimestamps?.delete(normalizedPath);
}

/**
 * #4764: the empty answers this client stored BEFORE it reported its config
 * failure came from the same rule-less server, so they are retracted rather
 * than left to read as a clean scan. Only EMPTY publications are retracted: a
 * non-empty answer is a real finding, and clearing it would lose evidence.
 *
 * Only the STORED answer is dropped: its cache entry, stamp, version and
 * binding. A publication still inside its debounce window is left to the
 * store-time gate in {@link auxiliaryEmptyIsNotEvidence}: a pending finding
 * is stored, a pending empty is refused and counted. `clearDiagnosticsForPath`
 * is not used here because it cancels that pending timer, and a newer finding
 * would be lost with it.
 */
export function retractUnscannedEmptyPublications(
	state: LSPClientState,
): number {
	let retracted = 0;
	const emptyStoredPaths: string[] = [];
	for (const [normalizedPath, diags] of state.pushDiagnostics) {
		if (diags.length === 0) emptyStoredPaths.push(normalizedPath);
	}
	for (const normalizedPath of emptyStoredPaths) {
		state.pushDiagnostics.delete(normalizedPath);
		state.pushDiagnosticTimestamps.delete(normalizedPath);
		state.diagnosticDocVersions.delete(normalizedPath);
		state.diagnosticBindings.delete(normalizedPath);
		state.diagnosticsVersionsByPath.delete(normalizedPath);
		retracted += 1;
		emitBounded(
			"lsp_publish_dropped_server_config_failed",
			`${state.serverId}:dropped:${normalizedPath}`,
			{
				filePath: normalizedPath,
				durationMs: 0,
				metadata: {
					serverId: state.serverId,
					via: "retracted",
					message: state.configLoadFailure?.message ?? "",
				},
			},
			{
				ledgerKind: "lsp-server-config-load-failed",
				reason: `stored empty answer retracted: ${state.configLoadFailure?.message ?? ""}`,
				risingEdgePer: "identity",
			},
		);
	}
	return retracted;
}

export function trackAbandonedPullRequest(
	state: LSPClientState,
	sourceKey: string,
	requestPromise: Promise<unknown>,
): void {
	if (!state.abandonedPullRequests) state.abandonedPullRequests = new Map();
	state.abandonedPullRequests.set(sourceKey, requestPromise);
	const release = () => {
		if (state.abandonedPullRequests?.get(sourceKey) === requestPromise) {
			state.abandonedPullRequests.delete(sourceKey);
		}
	};
	requestPromise.then(release, release);
}

/** #6073: the only writer of {@link LSPClientState.answeredUnder}. */
export function noteAnsweredUnder(
	state: LSPClientState,
	answer: LSPDiagnostic[] | undefined,
	given: number | undefined,
): void {
	if (answer) (state.answeredUnder ??= new WeakMap()).set(answer, given);
}

/** #3482: a didSave to a `rescansOnSave` server (opengrep) brings one more
 * publication that answers no send, so the path expects it. Raised before the
 * save is written, so the rescan can never land first and be absorbed by the
 * cap. */
export function expectSaveRescan(
	state: LSPClientState,
	normalizedPath: string,
): void {
	if (!getStrategy(state.serverId, state.launchVariant).rescansOnSave) return;
	const beyond = state.expectedPublicationsBeyondSends;
	beyond?.set(normalizedPath, (beyond.get(normalizedPath) ?? 0) + 1);
}

/**
 * #4532 gap 9 round 5: a standalone save whose notification did not leave gives
 * its rescan expectation back.
 *
 * Before round 5 the expectation was never given back, because a save that
 * failed to leave did so on a dead connection and a dead client's backlog no
 * longer binds (`captureAuxPublicationBacklog`). That is no longer the only
 * failure: `saveDebouncedPush` retries a save the client survived, and the retry
 * raises its own expectation. Keeping the failed attempt's leaves a SURPLUS,
 * which binds the path to one more publication than arrives and withholds the
 * one the retry does produce (#3482's surplus shape, `late-auxiliary-findings`
 * `REPLAY-SAVE-RESCAN`).
 */
export function giveBackSaveRescan(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const beyond = state.expectedPublicationsBeyondSends;
	const current = beyond?.get(normalizedPath);
	if (beyond && current !== undefined && current > 0)
		beyond.set(normalizedPath, current - 1);
}
