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
import type { StoredDiagnosticBinding } from "./diagnostic-binding.js";
import { readLateAuxRearmTtlMs } from "./pending-aux-coverage.js";
import type { RuleId } from "./spec-contract.js";

/**
 * #6234: one client's diagnostic evidence, held at `LSPClientState.evidence`.
 * The field declarations moved here verbatim from `LSPClientState`. Code
 * outside this module reads the fields and never writes them
 * (`tests/config/diagnostic-evidence-write-census.test.ts`); every write is
 * a named operation below.
 */
export interface DiagnosticEvidence {
	readonly pushDiagnostics: Map<string, LSPDiagnostic[]>;
	readonly pushDiagnosticTimestamps: Map<string, number>;
	readonly pendingDiagnostics: Map<string, PendingReceipt>;
	/** The LSP document version (`publishDiagnostics.version`) the cached
	 *  diagnostics for a path were computed against. Only set when the server
	 *  reports a version; absent entries mean "version unknown" and are treated
	 *  as fresh so version-less servers keep working. */
	readonly diagnosticDocVersions: Map<string, number>;
	/** #1095: the content binding for the diagnostics currently stored for a path
	 *  — {version, contentHash} of the document those diagnostics were computed
	 *  against. Set only when the accepted publish carried a version; a version-
	 *  less server never populates this, so its binding reads "unknown" and
	 *  behavior is unchanged. Kept in lockstep with `pushDiagnostics`: written on
	 *  publish accept, cleared by `clearDiagnosticsForPath`. */
	readonly diagnosticBindings: Map<string, StoredDiagnosticBinding>;
	/**
	 * #4786: per path, the phase (`answerPhase` in client.ts) of the last NON-EMPTY
	 * publication an auxiliary sent that went on to the store. Within that phase
	 * an unversioned empty publication is refused
	 * (`auxiliaryEmptyIsNotEvidence` in client.ts). Dropped with the path's diagnostics
	 * in {@link clearDiagnosticsForPath} (didOpen, didChange, didClose), so it holds at most
	 * the paths the diagnostics store holds.
	 */
	nonEmptyAnswerPhases?: Map<string, string>;
	/**
	 * #5131: per path, the bookkeeping that tells the client's OWN first-open
	 * `workspace/didChangeWatchedFiles` apart from the server's answer. Set when
	 * the open of a server that holds its echo queues the notice
	 * (`holdsOwnNoticeEcho`);
	 * `flushed` once the queue sent it as a batch naming this document alone
	 * (any other batch voids the entry: it carries
	 * news besides this document's own bytes); `sawNonEmpty` once a version-less
	 * non-empty publish arrived for the document at the version it was opened
	 * at. A version-less EMPTY publish that then arrives is the server
	 * recompiling from disk on that notice, not an answer: it is held
	 * ({@link holdEmptyEchoOfOwnNotice}). Dropped with the path's diagnostics in
	 * {@link clearDiagnosticsForPath}, and by the next flush, so it holds at
	 * most the paths opened since the last flush plus the one batch sent.
	 */
	ownNoticeEchoes?: Map<string, OwnNoticeEcho>;
	/**
	 * #5775: the paths whose findings this server pushed and has not withdrawn.
	 * Set by a non-empty push receipt, deleted only when an empty push is
	 * stored. Deliberately NOT dropped by {@link clearDiagnosticsForPath}: a
	 * didChange clears the cached findings, but the server has not taken them
	 * back, so a silent-on-clean server's silence after it still means "not
	 * re-examined", never "clean". Holds at most the paths the server reported.
	 */
	unwithdrawnPushFindings?: Set<string>;
	/** #6073: the `serverStatus.revision` each stored answer was given under: a
	 *  publish's when it was stored, a pull's when its request left. `undefined`
	 *  when the server had announced nothing. Keyed by the stored answer itself (a
	 *  `pushDiagnostics` value or one source's slice), so an answer that goes away
	 *  takes its date with it and no answer dates another one. */
	answeredUnder?: WeakMap<LSPDiagnostic[], number | undefined>;
	readonly documentPullDiagnostics: Map<string, LSPDiagnostic[]>;
	readonly documentPullDiagnosticTimestamps: Map<string, number>;
	/** #1667: per-source pull diagnostics for a path — outer key the normalized
	 *  path, inner key the diagnostic identifier (`""` for the bare source).
	 *  `documentPullDiagnostics` holds the DEDUPED UNION of these, recomputed
	 *  after every source's report, so each source can be replaced independently
	 *  without one source's answer wiping another's. Optional: a state built
	 *  before this field existed lazily gains it on first pull. */
	documentPullDiagnosticsBySource?: Map<string, Map<string, LSPDiagnostic[]>>;
	/** #1104: the server-issued `resultId` from the last `textDocument/diagnostic`
	 *  pull for a path (primary or a `relatedDocuments` entry), so the NEXT pull
	 *  can send it as `previousResultId` and receive an `unchanged` report instead
	 *  of a full recompute. Cleared with the rest of a path's diagnostic state by
	 *  `clearDiagnosticsForPath` so a resync never inherits a stale basis.
	 *
	 *  #1667: keyed by (path, diagnostic identifier), not by path alone — result
	 *  ids are per SOURCE. A server registering several diagnostic sources
	 *  (Roslyn: syntax/semantic/analyzers) issues an independent id per source,
	 *  and echoing one source's id to another makes the server answer
	 *  `unchanged` against a basis it never issued. Build keys with
	 *  `pullSourceKey`; the bare (identifier-less) source keys on the plain path
	 *  so single-source servers are byte-identical to before. */
	readonly pullResultIds: Map<string, string>;
	/** #1667: per-path pull generation, bumped by `clearDiagnosticsForPath`. The
	 *  fan-out leaves losing pulls running so their results still merge into the
	 *  cache; a resync that lands in that window must not be overwritten by a
	 *  pull computed against the content it just replaced. A late write whose
	 *  captured generation no longer matches is dropped. */
	pullGenerations?: Map<string, number>;
	/** #1667: the sequence number of the NEWEST request issued for each
	 *  `pullSourceKey(path, identifier)`. The generation counter above only
	 *  guards against a resync; it says nothing about two overlapping fan-outs
	 *  for the SAME unchanged content. `ensureWarmForSweep` touches a file and
	 *  the real touch follows ~60ms later, so touch 2 can re-pull a source and
	 *  store a fresh answer while touch 1's slow answer for that same source is
	 *  still in flight - and the late loser would clobber the newer result.
	 *  Each request stamps its own number here; a write whose stamp is no longer
	 *  the newest is dropped. */
	pullRequestSequences?: Map<string, number>;
	/** #6114: issue tickets per client so retiring a source cannot recycle one. */
	lastPullRequestSequence?: number;
	/** #1889: requests whose caller timed out and sent `$/cancelRequest`, but
	 *  whose server-side request has not settled yet. Cancellation is advisory:
	 *  a server may accept it and keep computing. A later pull for the same
	 *  path/source must not be admitted until this promise settles, or repeated
	 *  caller deadlines can still build an unbounded server queue. */
	abandonedPullRequests?: Map<string, Promise<unknown>>;
	/** #1104: per-path cache of the last `workspace/diagnostic` pull's resultId +
	 *  diagnostics + content binding, so an `unchanged` report in a LATER pull can
	 *  inherit the prior basis instead of the record site staying stuck at
	 *  "unknown" forever. Keyed by normalized path; `uri` retains the server's
	 *  exact spelling for echoing back in `previousResultIds`. */
	readonly workspacePullResultCache: Map<string, WorkspacePullResult>;
	/** #6114: a clean answer belongs to the whole union, a finding to the
	 * source that reported it. A push cannot renew either one's stamp. */
	pullAnswerVersions?: WeakMap<LSPDiagnostic[], number>;
	/** #6014: see {@link LSPWorkspaceDiagnosticsSupport.pullOutcome}. */
	documentPullOutcome?: "answered" | "failed";
	/** #6110: paths asked for a pull in this content lifetime, including a
	 * budget skip. Cleared with the path's pull state; the client owns the set. */
	documentPullRequestedPaths?: Set<string>;
	diagnosticsVersion: number;
	/** #1531: the value `diagnosticsVersion` had when fresh diagnostics were last
	 *  STORED for each path. It records the global counter's value rather than a
	 *  private per-path sequence, so the numbers stay globally monotonic: a
	 *  baseline captured for path A remains comparable even after A's entry is
	 *  evicted, while a publication for path B never moves A's stamp. That is what
	 *  lets the auxiliary evidence check ask "did this aux publish for THIS file?"
	 *  instead of "did anything at all land on this client?". Written in lockstep
	 *  with `pushDiagnostics`/`documentPullDiagnostics`, cleared by
	 *  `clearDiagnosticsForPath`. A plain Map keyed by the already normalized path
	 *  for the same hot-receive-path reason as `diagnosticPublicationCounts`
	 *  above; readers fold their input through `normalizeMapKey`. */
	readonly diagnosticsVersionsByPath: Map<string, number>;
	/** #6050: last analyzed document version, invalidated by its next publish. */
	analyzedVersions?: Map<string, number>;
	/** #3482: how many publications each path received, capped at the
	 *  publications it expects (`publicationCountsForPath`'s `sent`). Counted
	 *  when a receipt is stored (`bumpDiagnosticsVersion`) or superseded
	 *  unstored (resync clear, debounce replacement, a receipt for a closed
	 *  path), never at raw receipt; not reset by a resync clear or a close;
	 *  reset on the first open of a path never closed; one taken back per
	 *  `semgrep/rulesRefreshed` (#3490), so an entry can be 0 or below. */
	readonly publicationStoreCountsByPath: Map<string, number>;
	/** #3482: publications a path expects beyond its open lifetime's sends:
	 *  one per didSave to a `rescansOnSave` server, plus every one its closed
	 *  lifetimes expected, since their queued scans still publish. Set at
	 *  close, kept across the reopen. */
	readonly expectedPublicationsBeyondSends: Map<string, number>;
	/** #6041: per path, the sends a version-less publication may still answer
	 *  and whether the stored one is attributed ({@link noteAnswerableSend},
	 *  {@link noteStoredPublication}). Kept across a close and reopen, as the
	 *  counts are. */
	readonly answerableSends: Map<string, AnswerableSends>;
}

/** The evidence a new client starts with: the same values `createLSPClient`'s
 *  state literal set before #6234. A field absent here is created on its first
 *  write, as before. */
export function createDiagnosticEvidence(): DiagnosticEvidence {
	return {
		pushDiagnostics: new Map(),
		pushDiagnosticTimestamps: new Map(),
		documentPullDiagnostics: new Map(),
		documentPullDiagnosticTimestamps: new Map(),
		pendingDiagnostics: new Map(),
		diagnosticsVersion: 0,
		diagnosticsVersionsByPath: new Map(),
		publicationStoreCountsByPath: new Map(),
		expectedPublicationsBeyondSends: new Map(),
		answerableSends: new Map(),
		diagnosticDocVersions: new Map(),
		diagnosticBindings: new Map(),
		pullResultIds: new Map(),
		documentPullDiagnosticsBySource: new Map(),
		pullGenerations: new Map(),
		pullRequestSequences: new Map(),
		workspacePullResultCache: new Map(),
	};
}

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
		state.evidence.pushDiagnostics?.get(normalizedPath) ??
			legacy.diagnostics?.get(normalizedPath),
		state.evidence.documentPullDiagnostics?.get(normalizedPath),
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
		...[...(state.evidence.pullResultIds?.keys() ?? [])].filter((key) =>
			key.startsWith(prefix),
		),
	];
}

function pullSourcesFor(
	state: LSPClientState,
	normalizedPath: string,
): Map<string, LSPDiagnostic[]> {
	if (!state.evidence.documentPullDiagnosticsBySource) {
		state.evidence.documentPullDiagnosticsBySource = new Map();
	}
	let sources =
		state.evidence.documentPullDiagnosticsBySource.get(normalizedPath);
	if (!sources) {
		sources = new Map();
		state.evidence.documentPullDiagnosticsBySource.set(normalizedPath, sources);
	}
	return sources;
}

/** The answer one pull source last gave for a path. */
function pulledAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] | undefined {
	return state.evidence.documentPullDiagnosticsBySource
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
	const sources =
		state.evidence.documentPullDiagnosticsBySource?.get(normalizedPath);
	const stored = pulledAnswer(state, normalizedPath, identifier);
	if (stored) return stored;
	return sources && sources.size > 0
		? []
		: (state.evidence.documentPullDiagnostics.get(normalizedPath) ?? []);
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
	state.evidence.documentPullDiagnostics.set(normalizedPath, merged);
	if (stamp !== undefined)
		state.evidence.pullAnswerVersions?.set(merged, stamp);
}

/** #1667: the pull generation for a path. The fan-out deliberately lets losing
 *  pulls run to completion so their findings still reach the cache; a resync
 *  that lands first must win, so every late write re-checks this. */
export function pullGenerationFor(
	state: LSPClientState,
	normalizedPath: string,
): number {
	return state.evidence.pullGenerations?.get(normalizedPath) ?? 0;
}

function bumpPullGeneration(
	state: LSPClientState,
	normalizedPath: string,
): void {
	if (!state.evidence.pullGenerations)
		state.evidence.pullGenerations = new Map();
	state.evidence.pullGenerations.set(
		normalizedPath,
		(state.evidence.pullGenerations.get(normalizedPath) ?? 0) + 1,
	);
}

/** #1667: claim the newest-request slot for a source and return the claim.
 *  Called at REQUEST time; `isNewestPullRequest` re-checks it at WRITE time so
 *  a slow answer from an earlier fan-out cannot overwrite a newer one's. */
export function claimPullRequestSequence(
	state: LSPClientState,
	sourceKey: string,
): number {
	if (!state.evidence.pullRequestSequences)
		state.evidence.pullRequestSequences = new Map();
	const next = (state.evidence.lastPullRequestSequence ?? 0) + 1;
	state.evidence.lastPullRequestSequence = next;
	state.evidence.pullRequestSequences.set(sourceKey, next);
	return next;
}

export function isNewestPullRequest(
	state: LSPClientState,
	sourceKey: string,
	sequence: number,
): boolean {
	return (
		(state.evidence.pullRequestSequences?.get(sourceKey) ?? 0) === sequence
	);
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
	for (const source of [
		state.evidence.pullResultIds,
		state.evidence.pullRequestSequences,
	]) {
		if (!source) continue;
		for (const key of source.keys()) {
			if (key.endsWith(suffix)) source.delete(key);
		}
	}
	for (const [normalizedPath, sources] of state.evidence
		.documentPullDiagnosticsBySource ?? []) {
		const retired = sources.get(identifier);
		sources.delete(identifier);
		// Removing an empty slice changes no findings and preserves the union's stamp.
		if (retired?.length) {
			const previous =
				state.evidence.documentPullDiagnostics.get(normalizedPath);
			const stamp =
				previous && state.evidence.pullAnswerVersions?.get(previous);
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
	sentWhenReceived?: number,
): void {
	state.evidence.diagnosticsVersion += 1;
	state.evidence.diagnosticsVersionsByPath?.set(
		normalizedPath,
		state.evidence.diagnosticsVersion,
	);
	countPublication(state, normalizedPath, sentWhenReceived);
}

/** #3482: count one publication for the path: stored, or superseded before it
 * could be (a resync clear, or a newer receipt inside the debounce window).
 * Capped at the publications the path expects, so a surplus publish while
 * nothing is outstanding is absorbed instead of shortening every later
 * backlog; the republish after `semgrep/rulesRefreshed` is rebaselined instead
 * ({@link rebaselineForRulesRefresh}). Nothing is counted for a path that
 * expects none.
 *
 * #6230: a receipt counted after its quiet window is capped at the sends that
 * had left when it ARRIVED (`sentWhenReceived`): it cannot answer a send made
 * after it. Measured, tinymist 0.15.14: it publishes three times for a didOpen,
 * the third about 380 ms later, and that receipt, still in its quiet window
 * when the next change left, was counted as that change's answer; the change's
 * own late answer then read as the send after it. */
export function countPublication(
	state: LSPClientState,
	normalizedPath: string,
	sentWhenReceived?: number,
): void {
	const counts = state.evidence.publicationStoreCountsByPath;
	if (!counts) return;
	const { sent } = publicationCountsForPath(state, normalizedPath);
	if (sent === 0) return;
	// The cap bounds this receipt's increment, never a count already credited:
	// a late receipt with a low arrival count leaves the total as it was.
	const counted = counts.get(normalizedPath) ?? 0;
	counts.set(
		normalizedPath,
		Math.max(counted, Math.min(counted + 1, sent, sentWhenReceived ?? sent)),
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
	const counts = state.evidence.publicationStoreCountsByPath;
	for (const [normalizedPath, published] of counts) {
		counts.set(normalizedPath, published - 1);
	}
	// A first receipt still in the debounce is counted when it flushes.
	for (const normalizedPath of state.evidence.pendingDiagnostics.keys()) {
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
 * per resync), plus {@link DiagnosticEvidence.expectedPublicationsBeyondSends},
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
			(state.evidence.expectedPublicationsBeyondSends?.get(normalizedPath) ??
				0),
		published:
			state.evidence.publicationStoreCountsByPath?.get(normalizedPath) ?? 0,
	};
}

/** #6041: see {@link DiagnosticEvidence.answerableSends}. */
export interface AnswerableSends {
	/** Content hashes of the path's sends since its backlog was last 0: the
	 *  sends a version-less publication may still answer. */
	readonly hashes: Set<string>;
	/** When the path's latest send went out. */
	lastSentAt: number;
	/** Owed answers presumed never to come as publications of their own: they
	 *  were owed when a send followed a quiet gap longer than the server's
	 *  lapse ({@link AnswerRules.owedLapsesAfterMs}), or a publication the
	 *  server made after reading every send answered them together (#6230). */
	presumedLost: number;
	/** #6230: the server replied to a request sent after the latest send (the
	 *  diagnostics fence), so it has read every send, and a server that
	 *  answers in order publishes next for the latest bytes. */
	readThrough: boolean;
	/** #6230: a send found owed answers after the wait-budget lapse of a
	 *  server that answers in send order and declares REPUBLISH_ON_CHANGE. Each version-less publication stored while
	 *  it is set is unattributed: it may be a presumed-lost send's late answer
	 *  (a slow compile), and the wire cannot tell that from the answer to a
	 *  later send (a skipped unchanged answer, a coalesced burst). Cleared by
	 *  a send that finds nothing owed (a fence reply credits what was owed, so
	 *  the send after it does). */
	lapsed: boolean;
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
	const presumedLost =
		state.evidence.answerableSends?.get(normalizedPath)?.presumedLost;
	return owed - Math.min(presumedLost ?? 0, owed);
}

/**
 * #6041: record a send a version-less publication may answer, once it left and
 * is counted in `sent`. The hashes start over when nothing was owed before it:
 * every earlier send was answered or reported failed. Opengrep reports a scan
 * it lost (`noteScanReplyFailure`), so that is exact for it. A loss nobody
 * reports would keep the hashes for good; as a fallback, a send after a quiet
 * gap longer than the server's lapse presumes what is owed lost: for a server
 * that declares it skips an equal republish (REPUBLISH_ON_CHANGE), after its
 * whole wait budget, and the path is marked {@link AnswerableSends.lapsed};
 * for every other server, after the late-auxiliary re-arm TTL. Presuming every
 * owed send lost keeps a send a declared skipper never answers (an unchanged
 * answer, a burst it coalesces) from staying owed; the mark keeps a slow
 * answer from binding to a later send. A conformant server pushes after every
 * change, so its owed send is a slow answer, and a wait-budget lapse would let
 * that answer confirm a later send (#6230 round 3).
 */
export function noteAnswerableSend(
	state: LSPClientState,
	normalizedPath: string,
	hash: string,
): void {
	const byPath = state.evidence.answerableSends;
	if (!byPath) return;
	const now = Date.now();
	let answerable = byPath.get(normalizedPath);
	if (!answerable) {
		answerable = {
			hashes: new Set(),
			lastSentAt: now,
			presumedLost: 0,
			lapsed: false,
			unattributed: false,
			readThrough: false,
		};
		byPath.set(normalizedPath, answerable);
	}
	answerable.readThrough = false;
	// A presumed-lost send that answered after all leaves no credit behind.
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	answerable.presumedLost = Math.min(
		answerable.presumedLost,
		Math.max(0, sent - published - 1),
	);
	const owedBefore = owedSendsForPath(state, normalizedPath, 1);
	const lapse = answerRulesOf(state).owedLapsesAfterMs;
	const quietGap =
		now - answerable.lastSentAt > (lapse ?? readLateAuxRearmTtlMs());
	if (owedBefore === 0) answerable.lapsed = false;
	else if (quietGap) {
		answerable.presumedLost += owedBefore;
		if (lapse !== undefined) answerable.lapsed = true;
	}
	if (owedSendsForPath(state, normalizedPath, 1) === 0)
		answerable.hashes.clear();
	answerable.hashes.add(hash);
	answerable.lastSentAt = now;
}

/**
 * PUBLISH_VERSION for a version-less publication (#6041, #6230), decided when
 * it is stored, against the sends recorded then, and held until the next push
 * store. It names no send, so it is the answer for the last bytes sent when:
 *
 * - every send it may answer carried those bytes (#6041's hash attribution,
 *   the only binding for a server that answers out of order: opengrep runs
 *   its scans in parallel and declares the deviation); or
 * - the server answers in send order (the default) and this publication
 *   brings the path's backlog to zero: nothing older is still owed, so it is
 *   the answer to the latest send.
 *
 * A server that publishes once for two sends, or never for a send whose answer
 * did not change, leaves one owed, so its next publication stays unattributed
 * until a send finds nothing owed or the quiet gap presumes the owed lost
 * ({@link noteAnswerableSend}). The diagnostics fence (client.ts
 * `armDiagnosticsFence`) refines this rule for a measured reply-first server:
 * it drops, and counts as answered, what the server published before it read
 * the latest send; once the fence's reply proves the server read every send
 * ({@link noteSendsRead}), its next publication answers the latest one and
 * settles what was owed.
 */
function noteStoredPublication(
	state: LSPClientState,
	normalizedPath: string,
	versionless: boolean,
): void {
	const stored = state.evidence.pushDiagnostics.get(normalizedPath);
	noteAnsweredUnder(state, stored, state.serverStatus?.revision);
	const answerable = state.evidence.answerableSends?.get(normalizedPath);
	if (!answerable) return;
	if (
		versionless &&
		answerable.readThrough &&
		answerRulesOf(state).publishOrder === "in-order"
	) {
		answerable.presumedLost += owedSendsForPath(state, normalizedPath);
		answerable.readThrough = false;
		answerable.unattributed = false;
		return;
	}
	answerable.unattributed =
		versionless &&
		(answerable.lapsed ||
			(answerable.hashes.size > 1 &&
				!(
					answerRulesOf(state).publishOrder === "in-order" &&
					owedSendsForPath(state, normalizedPath) === 0
				)));
}

/** #6230: the server answered a request sent after the path's latest send
 *  (the diagnostics fence's reply), so it has read every send. */
export function noteSendsRead(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const answerable = state.evidence.answerableSends?.get(normalizedPath);
	if (answerable) answerable.readThrough = true;
}

/** #6041: the backlog a touch reads. `unattributed` is derived from
 *  {@link readStoredAnswer} (#6230 I3), so it says what every other reader
 *  hears. */
export function answerBacklogForPath(
	state: LSPClientState,
	normalizedPath: string,
): AnswerBacklog {
	const reading = readStoredAnswer(state, normalizedPath);
	return {
		owedSends: owedSendsForPath(state, normalizedPath),
		unattributed:
			(reading.kind === "unconfirmed" &&
				reading.rule === "PUBLISH_VERSION" &&
				reading.reason === "unattributed") ||
			(reading.kind === "finding" && reading.pushBinding === "unattributed"),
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
		...(state.evidence.expectedPublicationsBeyondSends?.keys() ?? []),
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
		state.evidence.pushDiagnosticTimestamps?.get(normalizedPath) ?? 0,
		state.evidence.documentPullDiagnosticTimestamps?.get(normalizedPath) ?? 0,
	);
	return ts > 0 ? ts : undefined;
}

/** #5131: see {@link DiagnosticEvidence.ownNoticeEchoes}. */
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
	(state.evidence.ownNoticeEchoes ??= new Map()).set(normalizedPath, {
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
	const echoes = state.evidence.ownNoticeEchoes;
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
	const echo = state.evidence.ownNoticeEchoes?.get(normalizedPath);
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
	state.evidence.ownNoticeEchoes?.delete(normalizedPath);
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
function invalidatePullStateForPath(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.evidence.documentPullRequestedPaths?.delete(normalizedPath);
	state.evidence.documentPullDiagnostics?.delete(normalizedPath);
	state.evidence.documentPullDiagnosticTimestamps?.delete(normalizedPath);
	// #1104: a resync invalidates any `unchanged`-report basis too — the next
	// pull must not inherit a resultId/contentHash computed against the
	// content this resync just replaced.
	// #1667: every SOURCE's basis, not just the bare one - a multi-source server
	// holds one resultId per identifier, and leaving even one behind lets the
	// next pull inherit against content this resync replaced.
	for (const key of pullSourceKeysForPath(state, normalizedPath)) {
		state.evidence.pullResultIds?.delete(key);
	}
	// The generation bump invalidates in-flight work even without a newer
	// request. The sequence check separately rejects overlapping pulls.
	state.evidence.documentPullDiagnosticsBySource?.delete(normalizedPath);
	// #1667: invalidate any pull still in flight for this path. The fan-out lets
	// losing pulls run to completion so their findings still reach the cache;
	// without this bump one of them could resurrect what this resync cleared.
	bumpPullGeneration(state, normalizedPath);
	state.evidence.workspacePullResultCache?.delete(normalizedPath);
}

/**
 * The resync clear, one of the evidence's three clears (#6234): the bytes the
 * server holds for the path were replaced (didOpen, didChange, didClose), so
 * every answer about the old bytes goes.
 *
 * Drops for the path: the push answer, its stamp, version, binding and phase,
 * the own-notice echo, the pending receipt (its timer cancelled, counted as an
 * answer), the per-path publication stamp, the analysed version, and all the
 * pull state {@link invalidatePullStateForPath} drops (bumping the pull
 * generation). Keeps the unwithdrawn-findings mark (#5775), the publication
 * backlog counts and the answerable sends, which span the resync, and the
 * request sequences, which the generation already outdates.
 *
 * Exported for tests: the quiet-window timer cancel on clear/resync is the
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
	state.evidence.pushDiagnostics?.delete(normalizedPath);
	// #3482: the scan answered; its receipt is dropped with the cache it
	// would have filled, so it still counts toward the backlog.
	dropPendingReceipt(state, normalizedPath);
	state.evidence.pushDiagnosticTimestamps?.delete(normalizedPath);
	state.evidence.diagnosticDocVersions?.delete(normalizedPath);
	// #4786: the finding this phase stamp stood for is gone with the cache.
	state.evidence.nonEmptyAnswerPhases?.delete(normalizedPath);
	state.evidence.ownNoticeEchoes?.delete(normalizedPath);
	// #1095: a cleared path must never serve a stale content binding alongside a
	// later publish — drop it with the diagnostics it described. (The last-sent
	// `documentContentHashes` record is intentionally retained: it describes what
	// we sent, which the NEXT publish for that version still needs to bind to.)
	state.evidence.diagnosticBindings?.delete(normalizedPath);
	// #1531: the per-path publication stamp describes diagnostics that no longer
	// exist — drop it with them. Safe because the stamps hold the GLOBAL counter's
	// value: a baseline captured before this clear still compares less than any
	// later publication for the path, so dropping the entry cannot manufacture a
	// missed answer.
	state.evidence.diagnosticsVersionsByPath?.delete(normalizedPath);
	state.evidence.analyzedVersions?.delete(normalizedPath);
	invalidatePullStateForPath(state, normalizedPath);
	legacy.diagnostics?.delete(normalizedPath);
	legacy.diagnosticTimestamps?.delete(normalizedPath);
}

/**
 * The retraction clear, one of the evidence's three clears (#6234). Drops, for
 * every path whose STORED push answer is empty: that answer, its stamp,
 * version, binding and per-path publication stamp. Keeps everything else:
 * findings, pending receipts, pull state, phases and counts.
 *
 * #4764: the empty answers this client stored BEFORE it reported its config
 * failure came from the same rule-less server, so they are retracted rather
 * than left to read as a clean scan. Only EMPTY publications are retracted: a
 * non-empty answer is a real finding, and clearing it would lose evidence.
 *
 * Only the STORED answer is dropped: its cache entry, stamp, version and
 * binding. A publication still inside its debounce window is left to the
 * store-time gate in client.ts's `auxiliaryEmptyIsNotEvidence`: a pending finding
 * is stored, a pending empty is refused and counted. `clearDiagnosticsForPath`
 * is not used here because it cancels that pending timer, and a newer finding
 * would be lost with it.
 */
export function retractUnscannedEmptyPublications(
	state: LSPClientState,
): number {
	let retracted = 0;
	const emptyStoredPaths: string[] = [];
	for (const [normalizedPath, diags] of state.evidence.pushDiagnostics) {
		if (diags.length === 0) emptyStoredPaths.push(normalizedPath);
	}
	for (const normalizedPath of emptyStoredPaths) {
		state.evidence.pushDiagnostics.delete(normalizedPath);
		state.evidence.pushDiagnosticTimestamps.delete(normalizedPath);
		state.evidence.diagnosticDocVersions.delete(normalizedPath);
		state.evidence.diagnosticBindings.delete(normalizedPath);
		state.evidence.diagnosticsVersionsByPath.delete(normalizedPath);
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
	if (!state.evidence.abandonedPullRequests)
		state.evidence.abandonedPullRequests = new Map();
	state.evidence.abandonedPullRequests.set(sourceKey, requestPromise);
	const release = () => {
		if (
			state.evidence.abandonedPullRequests?.get(sourceKey) === requestPromise
		) {
			state.evidence.abandonedPullRequests.delete(sourceKey);
		}
	};
	requestPromise.then(release, release);
}

/** #6073: the only writer of {@link DiagnosticEvidence.answeredUnder}. */
function noteAnsweredUnder(
	state: LSPClientState,
	answer: LSPDiagnostic[] | undefined,
	given: number | undefined,
): void {
	if (answer)
		(state.evidence.answeredUnder ??= new WeakMap()).set(answer, given);
}

/** #3482: a didSave to a `rescansOnSave` server (opengrep) brings one more
 * publication that answers no send, so the path expects it. Raised before the
 * save is written, so the rescan can never land first and be absorbed by the
 * cap. The caller decides the server rescans (#6230 I4: this module reads no
 * server identity). */
export function expectSaveRescan(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const beyond = state.evidence.expectedPublicationsBeyondSends;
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
	const beyond = state.evidence.expectedPublicationsBeyondSends;
	const current = beyond?.get(normalizedPath);
	if (beyond && current !== undefined && current > 0)
		beyond.set(normalizedPath, current - 1);
}

// ---------------------------------------------------------------------------
// #6234 (C1b): the named operations. Every write to `state.evidence` that
// client.ts used to make in place now goes through one of these, so each
// field has one owner (`tests/config/diagnostic-evidence-write-census.test.ts`
// refuses a write outside this module).
// ---------------------------------------------------------------------------

/** A push receipt waiting out its quiet window, keyed by path in
 *  {@link DiagnosticEvidence.pendingDiagnostics}. */
export interface PendingReceipt {
	timer: ReturnType<typeof setTimeout>;
	hasEligibleFinding: () => boolean;
	/** #6230: the path's `sent` count when the receipt arrived; it is counted
	 *  against no later send ({@link countPublication}). */
	sentWhenReceived: number;
}

/** One `workspace/diagnostic` answer kept so a later `unchanged` report can
 *  inherit it ({@link DiagnosticEvidence.workspacePullResultCache}). */
export interface WorkspacePullResult {
	uri: string;
	resultId: string;
	diagnostics: LSPDiagnostic[];
	contentHash?: string;
}

// #1104: bound on `workspacePullResultCache` — one entry per distinct
// file the server has ever returned a `resultId` for across this client's
// lifetime. A full clear on overflow (rather than an LRU) is fine, same
// reasoning as `DISK_BINDING_MEMO_MAX` in diagnostic-binding.ts: each entry is
// cheaply rebuilt by the next full pull, the worst case is just one extra full
// (non-`unchanged`) report per affected file.
const WORKSPACE_PULL_RESULT_CACHE_MAX = 4096;

/** #3482: drop the path's pending receipt, if any: cancel its timer and count
 *  it, since the scan answered even though its answer is never stored. Used by
 *  a newer receipt that replaces it, by the resync clear and by a close that
 *  keeps its findings. */
export function dropPendingReceipt(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const pending = state.evidence.pendingDiagnostics?.get(normalizedPath);
	if (!pending) return;
	clearTimeout(pending.timer);
	state.evidence.pendingDiagnostics.delete(normalizedPath);
	countPublication(state, normalizedPath, pending.sentWhenReceived);
}

/** Start the path's quiet window with this receipt. */
export function armPendingReceipt(
	state: LSPClientState,
	normalizedPath: string,
	receipt: PendingReceipt,
): void {
	state.evidence.pendingDiagnostics.set(normalizedPath, receipt);
}

/** The receipt's own timer fired: it leaves the quiet window, to be stored or
 *  refused by the caller. */
export function takePendingReceipt(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.evidence.pendingDiagnostics.delete(normalizedPath);
}

/** Client shutdown: cancel every quiet-window timer and drop the receipts. */
export function cancelAllPendingReceipts(state: LSPClientState): void {
	for (const { timer } of state.evidence.pendingDiagnostics.values()) {
		clearTimeout(timer);
	}
	state.evidence.pendingDiagnostics.clear();
}

/** #5737 round 2: a close that keeps the path's findings. Its pending receipt
 *  is dropped (still counted as answered), and the pull generation advances so
 *  a pull in flight for the document cannot write over the kept findings. */
export function retainFindingsOnClose(
	state: LSPClientState,
	normalizedPath: string,
): void {
	dropPendingReceipt(state, normalizedPath);
	bumpPullGeneration(state, normalizedPath);
}

/** #5775: the server sent a finding for the path, stored or not. Only a stored
 *  empty push ({@link storePushAnswer}) takes the mark back. */
export function noteUnwithdrawnPushFinding(
	state: LSPClientState,
	normalizedPath: string,
): void {
	(state.evidence.unwithdrawnPushFindings ??= new Set()).add(normalizedPath);
}

/**
 * #5775: may a finding the server sent for the path still stand, so its
 * silence is no clean answer? Yes while the server has not withdrawn one with
 * a stored empty push, and (#6230 CR5) while the stored empty push is one the
 * reading refused as the answer to a send older than one still owed: it
 * withdrew nothing for the latest send, whose own answer may still come.
 * A versioned empty push for an older version is not refused here: it is what
 * a clean repeat leaves stored (lua-language-server skips it), and a server
 * that versions its answers drops one a later change supersedes (measured,
 * lua-language-server 3.18: the clean v2 is never published once v3 follows).
 */
export function hasUnwithdrawnPushFinding(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	if (state.evidence.unwithdrawnPushFindings?.has(normalizedPath)) return true;
	const reading = readStoredAnswer(state, normalizedPath);
	return (
		reading.kind === "unconfirmed" &&
		reading.rule === "PUBLISH_VERSION" &&
		reading.reason === "unattributed"
	);
}

/** #4786: a non-empty auxiliary receipt that goes on to the store stands for
 *  its phase ({@link DiagnosticEvidence.nonEmptyAnswerPhases}). */
export function stampNonEmptyAnswerPhase(
	state: LSPClientState,
	normalizedPath: string,
	phase: string,
): void {
	(state.evidence.nonEmptyAnswerPhases ??= new Map()).set(
		normalizedPath,
		phase,
	);
}

/**
 * Store one publication as the path's push answer: the two store sites of the
 * publish handler (seed-first-push and the quiet-window timer) wrote the same
 * sequence by hand.
 *
 * Records the document version the diagnostics were computed against when the
 * server reports it, so waitForDiagnostics can reject results that lag behind
 * the latest didChange; an unversioned publication proves no version, so an
 * earlier publication's entry is dropped and cannot vouch for this answer.
 *
 * #1095: binds the stored diagnostics to the content they were computed
 * against, only when the server reported a version AND the sent-content
 * fingerprint for exactly that version is still held; otherwise no contentHash
 * is recorded and the binding reads "unknown", so a version-less server
 * behaves as before. Superseded pushes are dropped by the caller before this,
 * so a binding never lags the latest sent version.
 */
export function storePushAnswer(
	state: LSPClientState,
	normalizedPath: string,
	diagnostics: LSPDiagnostic[],
	docVersion: number | undefined,
	sentWhenReceived?: number,
): void {
	const evidence = state.evidence;
	evidence.pushDiagnostics.set(normalizedPath, diagnostics);
	if (diagnostics.length === 0)
		evidence.unwithdrawnPushFindings?.delete(normalizedPath);
	evidence.pushDiagnosticTimestamps.set(normalizedPath, Date.now());
	if (docVersion !== undefined) {
		evidence.diagnosticDocVersions.set(normalizedPath, docVersion);
	} else {
		evidence.diagnosticDocVersions.delete(normalizedPath);
	}
	if (docVersion === undefined) {
		evidence.diagnosticBindings.delete(normalizedPath);
	} else {
		const sent = state.documentContentHashes.get(normalizedPath);
		evidence.diagnosticBindings.set(normalizedPath, {
			version: docVersion,
			contentHash: sent && sent.version === docVersion ? sent.hash : undefined,
		});
	}
	bumpDiagnosticsVersion(state, normalizedPath, sentWhenReceived);
	noteStoredPublication(state, normalizedPath, docVersion === undefined);
}

/** #6050: a new publish is a new check: the last analysed notice is not about
 *  it. */
export function forgetAnalyzedVersion(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.evidence.analyzedVersions?.delete(normalizedPath);
}

/** #6050: the server said it analysed this version of the path. */
export function noteAnalyzedVersion(
	state: LSPClientState,
	normalizedPath: string,
	analyzed: number,
): void {
	state.evidence.analyzedVersions ??= new Map();
	state.evidence.analyzedVersions.set(normalizedPath, analyzed);
}

/**
 * The refresh clear, one of the evidence's three clears (#6234), for
 * `workspace/diagnostic/refresh`: the server says its pull answers may be
 * stale.
 *
 * Drops the whole workspace-pull cache, and for every open document the pull
 * state {@link invalidatePullStateForPath} drops (bumping the pull
 * generation), the binding and the per-path publication stamp. Keeps the push
 * answer, its pending receipt and every other push field.
 *
 * #1669 review F3: a server-initiated "everything may be stale" signal must
 * drop the per-document PULL state a normal resync drops (pullResultIds,
 * documentPullDiagnostics, the per-source slices, the pull generation, ...) —
 * dropping only `workspacePullResultCache` left every open document's OTHER
 * pull state intact, so the next pull would echo a disowned
 * `previousResultId`, get back `kind: "unchanged"`, and re-confirm stale
 * diagnostics under a fresh timestamp; nothing would ever re-pull on its own.
 * This is cheap and always runs — every refresh in a burst gets its own,
 * unlike the re-pull pool.
 *
 * #6012: ONLY pull state. The refresh asks the client to RE-PULL; it says
 * nothing about what the server published, and a server does not re-publish
 * unchanged diagnostics. rust-analyzer sends this request a few ms after it
 * publishes the cargo-check errors, so clearing push state here erased the
 * errors it had just reported (a borrow error read `✓ Rust clean`) and
 * cancelled the receipt still in its quiet window. The publish path alone owns
 * push state. The binding and the publication stamp are written by both paths
 * (a full pull sets them too), so they go on every refresh, as they did
 * before: a kept pair could describe the pull answer just dropped.
 */
export function clearPullStateOnRefresh(state: LSPClientState): void {
	state.evidence.workspacePullResultCache.clear();
	for (const normalizedPath of state.openDocuments) {
		invalidatePullStateForPath(state, normalizedPath);
		state.evidence.diagnosticBindings?.delete(normalizedPath);
		state.evidence.diagnosticsVersionsByPath?.delete(normalizedPath);
	}
}

/**
 * A pull round confirmed `answer` for the path: stamp the publication, bind it
 * to the bytes last sent (#1104: the caller's generation check excluded any
 * intervening resync), and date the answer by the new stamp. A complete round
 * also dates each non-empty source slice; a partial round dates the answer
 * only, so a later partial round can rebuild the union without replacing a
 * finding.
 */
export function stampPullAnswer(
	state: LSPClientState,
	normalizedPath: string,
	answer: LSPDiagnostic[],
	complete: boolean,
): void {
	bumpDiagnosticsVersion(state, normalizedPath);
	state.evidence.diagnosticBindings.set(normalizedPath, {
		contentHash: state.documentContentHashes.get(normalizedPath)?.hash,
	});
	state.evidence.pullAnswerVersions ??= new WeakMap();
	state.evidence.pullAnswerVersions.set(
		answer,
		state.evidence.diagnosticsVersion,
	);
	if (!complete) return;
	for (const slice of pullSourcesFor(state, normalizedPath).values()) {
		if (slice.length > 0)
			state.evidence.pullAnswerVersions.set(
				slice,
				state.evidence.diagnosticsVersion,
			);
	}
}

/** #6110: a pull was asked for the path in this content lifetime (a budget
 *  skip included). */
export function notePullRequested(
	state: LSPClientState,
	normalizedPath: string,
): void {
	(state.evidence.documentPullRequestedPaths ??= new Set()).add(normalizedPath);
}

/** #6073: date the answer one pull source holds for a path, by the readiness
 *  the request left under. An `unchanged` report is a fresh answer too. A path
 *  this client holds no pulled answer for dates nothing. */
export function datePullAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
	answeredAt: number,
	revision: number | undefined,
): void {
	if (!state.evidence.documentPullDiagnostics.has(normalizedPath)) return;
	state.evidence.documentPullDiagnosticTimestamps.set(
		normalizedPath,
		answeredAt,
	);
	const answer = pulledAnswer(state, normalizedPath, identifier);
	noteAnsweredUnder(state, answer, revision);
}

/** #1104: store a `relatedDocuments` entry's findings. They were not computed
 *  against content this client sent for that document, so its binding is
 *  dropped and reads "unknown" rather than borrowing the primary's hash. */
export function storeRelatedPullAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
	diagnostics: LSPDiagnostic[],
): void {
	storePullSourceDiagnostics(state, normalizedPath, identifier, diagnostics);
	state.evidence.diagnosticBindings.delete(normalizedPath);
}

/** #1104/#1667: the `resultId` a source's next pull echoes as
 *  `previousResultId`; `undefined` forgets the basis. */
export function recordPullResultId(
	state: LSPClientState,
	sourceKey: string,
	resultId: string | undefined,
): void {
	if (resultId !== undefined) {
		state.evidence.pullResultIds.set(sourceKey, resultId);
	} else {
		state.evidence.pullResultIds.delete(sourceKey);
	}
}

/** #6014: a document pull answered. */
export function notePullAnswered(state: LSPClientState): void {
	state.evidence.documentPullOutcome = "answered";
}

/** #6014: a document pull failed; an earlier answer still stands. */
export function notePullFailed(state: LSPClientState): void {
	if (state.evidence.documentPullOutcome !== "answered")
		state.evidence.documentPullOutcome = "failed";
}

/** #1104: an `unchanged` workspace report renews the cached answer's
 *  `resultId`. */
export function renewWorkspacePullResultId(
	state: LSPClientState,
	normalizedPath: string,
	prior: WorkspacePullResult,
	resultId: string,
): void {
	state.evidence.workspacePullResultCache.set(normalizedPath, {
		...prior,
		resultId,
	});
}

/** #1104: cache a full workspace report that carried a `resultId`, or forget
 *  the path's entry when it carried none. Bounded by
 *  {@link WORKSPACE_PULL_RESULT_CACHE_MAX}: a full clear on overflow. */
export function recordWorkspacePullResult(
	state: LSPClientState,
	normalizedPath: string,
	result: WorkspacePullResult | undefined,
): void {
	const results = state.evidence.workspacePullResultCache;
	if (result === undefined) {
		results.delete(normalizedPath);
		return;
	}
	if (results.size >= WORKSPACE_PULL_RESULT_CACHE_MAX) results.clear();
	results.set(normalizedPath, result);
}

/** #3482: the first open of a path never closed starts its publication count
 *  over; a reopened path keeps its counts, since its closed lifetime's scans
 *  still land. Runs after the open's resync clear, which counts a dropped
 *  pre-open receipt. */
export function resetPublicationCountOnFirstOpen(
	state: LSPClientState,
	normalizedPath: string,
): void {
	if (!state.evidence.expectedPublicationsBeyondSends?.has(normalizedPath))
		state.evidence.publicationStoreCountsByPath?.delete(normalizedPath);
}

/** #3482: the scans this lifetime expected still publish, after the close
 *  (counted as they are dropped) or after a reopen, so the counts span it. */
export function carryExpectedPublicationsAcrossClose(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.evidence.expectedPublicationsBeyondSends?.set(
		normalizedPath,
		publicationCountsForPath(state, normalizedPath).sent,
	);
}

// ---------------------------------------------------------------------------
// #6230: the one reading of a path's stored answer. The wait, the path
// version, `getAllDiagnostics`, the binding and the answer backlog all derive
// from {@link readStoredAnswer}, so no reader can pick its own subset of the
// rules (shapes 71 and 83). Invariants (docs: the PR body's state table):
//
// I1. Findings stand: no rule turns a non-empty answer into unconfirmed or none.
//     A finding the send backlog does not attribute (`pushBinding`
//     "unattributed") is still listed, but settles a wait only at its
//     deadline: the latest send's own answer may yet replace it (slice 2).
// I2. Clean names its basis: an empty answer reads clean only when it is
//     versioned to the current bytes, attributed by the send backlog, or every
//     pull source is current; anything else is unconfirmed with the rule id.
// I3. One reading: the path version is 0 and the binding undefined whenever
//     the reading is neither finding nor clean.
// I4. Specifics enter only by rule: this module reads no server id and no
//     strategy row; the server's departures arrive as {@link AnswerRules}.
// I5. Clears only lower: a clear moves a reading towards none, never to clean.
// ---------------------------------------------------------------------------

/**
 * #6230: what the reading needs to know about the server, resolved once per
 * client from its declared deviations and its measured strategy row
 * (`answerRulesFor` in clients/lsp/answer-rules.ts), each field named by the
 * rule it decides.
 */
export interface AnswerRules {
	/** PUBLISH_VERSION: how a version-less publication binds to a send.
	 *  `in-order` (the default): by the send backlog, then by bytes;
	 *  `out-of-order` (a declared deviation): by bytes alone (#6041). */
	readonly publishOrder: "in-order" | "out-of-order";
	/** FIRST_PUBLISH: the first push is the complete answer
	 *  (`seedFirstPush`), so an empty one stands while a pull is due (#6110). */
	readonly firstPushComplete: boolean;
	/** DOCUMENT_ANALYZED: an empty publish is an answer only once the server
	 *  said it analysed that version (`emptyUntilAnalyzed`, #6050). */
	readonly emptyUntilAnalyzed: boolean;
	/** PUBLISH_VERSION and REPUBLISH_ON_CHANGE: how long an owed send may go
	 *  unanswered before the next send presumes it will not be answered on
	 *  its own (coalesced into a later publication, or skipped as unchanged).
	 *  Set only for an in-order primary that declares REPUBLISH_ON_CHANGE.
	 *  Absent (a conformant server, an auxiliary, an out-of-order server): the
	 *  late-auxiliary re-arm TTL (`readLateAuxRearmTtlMs`). */
	readonly owedLapsesAfterMs?: number | undefined;
}

/** The rules of a server that follows the specification and declares no
 *  departure: what a state built without a resolved profile reads. */
export const CONFORMANT_ANSWER_RULES: AnswerRules = {
	publishOrder: "in-order",
	firstPushComplete: false,
	emptyUntilAnalyzed: false,
};

function answerRulesOf(state: LSPClientState): AnswerRules {
	return state.answerRules ?? CONFORMANT_ANSWER_RULES;
}

/** Why an empty answer reads clean (I2). */
export type CleanBasis = "versioned-current" | "attributed" | "pull-current";

/** PUBLISH_VERSION's verdict on the push answer: bound to the bytes last
 *  sent, stamped with an older version, or a version-less one no send
 *  binding attributes. */
export type PushBinding = "current" | "older-version" | "unattributed";

/** #6230: what a path's stored answer says, read when it is asked. */
export type StoredAnswerReading =
	| {
			readonly kind: "finding";
			readonly diagnostics: LSPDiagnostic[];
			readonly publishedAt: number | undefined;
			readonly binding: StoredDiagnosticBinding | undefined;
			/** PUBLISH_VERSION on the push part; the finding stands whatever
			 *  it says (I1). */
			readonly pushBinding: PushBinding;
	  }
	| {
			readonly kind: "clean";
			readonly basis: CleanBasis;
			readonly publishedAt: number | undefined;
			readonly binding: StoredDiagnosticBinding | undefined;
	  }
	| {
			readonly kind: "unconfirmed";
			readonly rule: RuleId;
			readonly reason: string;
	  }
	| { readonly kind: "none" };

const NO_ANSWER: StoredAnswerReading = { kind: "none" };

/** A reading that answers for the path: a finding or a named clean. */
export function readingAnswers(reading: StoredAnswerReading): boolean {
	return reading.kind === "finding" || reading.kind === "clean";
}

/**
 * #1667: the diagnostic sources to pull for a document - always the bare
 * request (a server may answer it even while registering named sources, and it
 * is the ONLY request a single-source server understands), plus one per
 * distinct `identifier` on a live `textDocument/diagnostic` registration.
 *
 * Derived from `dynamicRegistrations` on every call rather than cached in a
 * parallel list: the registration map is the single source of truth, and
 * `client/unregisterCapability` must be able to retire a source immediately.
 */
export function pullDiagnosticSources(
	state: LSPClientState,
): (string | undefined)[] {
	const identifiers = new Set<string>();
	for (const registration of state.dynamicRegistrations?.values() ?? []) {
		if (registration.method !== "textDocument/diagnostic") continue;
		if (registration.identifier) identifiers.add(registration.identifier);
	}
	// Sorted for a stable, reproducible request order in logs and tests; the
	// fan-out is parallel, so order carries no priority.
	return [undefined, ...[...identifiers].sort((a, b) => a.localeCompare(b))];
}

/** #5487: loading or failed to load: no pull answer is a verdict yet. */
export function serverNotReady(state: LSPClientState): boolean {
	return (
		state.serverStatus?.quiescent === false || !!state.serverStatus?.failed
	);
}

/** #6073: is an empty answer given at readiness revision `given` still evidence
 * of a clean file? Only while the server is ready and announced no loading or
 * failure since. Two ready revisions always have one between them; a first notice
 * of "ready" says what the silence before it did, so it counts as no change. */
export function emptyAnswerStands(
	state: LSPClientState,
	given: number | undefined,
): boolean {
	// #6094 deliberately NOT gated on active progress here: this predicate
	// also settles waits, and gating it would make a touch wait out the
	// server's whole check inline (the #5485 trade #6094 refuses). The
	// progress downgrade lives at the touch verdict instead
	// (`progressServerIds` in clients/lsp/index.ts), where it costs no wait.
	return (
		!serverNotReady(state) &&
		(given ?? 1) === (state.serverStatus?.revision ?? 1)
	);
}

/** #6050: has the server yet to say it analyzed the version the path's stored
 * publish names (`emptyUntilAnalyzed`)? An empty set may then be the one it
 * publishes before the check. A later receipt still in its quiet window is the
 * answer the notice is about, so the stored one does not speak for it. */
function storedVersionAwaitsAnalysis(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	if (!answerRulesOf(state).emptyUntilAnalyzed) return false;
	const stored = state.evidence.diagnosticDocVersions?.get(normalizedPath);
	return (
		stored === undefined ||
		state.evidence.analyzedVersions?.get(normalizedPath) !== stored ||
		state.evidence.pendingDiagnostics.has(normalizedPath)
	);
}

/** #6114: an empty pull needs a current answer from every live source (#240). */
export function allPullSourcesCurrent(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	const sources =
		state.evidence.documentPullDiagnosticsBySource?.get(normalizedPath);
	if (!sources?.size) return false;
	return pullDiagnosticSources(state).every((id) => {
		const answer = sources.get(id ?? BARE_PULL_SOURCE);
		return (
			answer !== undefined &&
			emptyAnswerStands(state, state.evidence.answeredUnder?.get(answer))
		);
	});
}

/** PUBLISH_VERSION on the stored push answer: a version names the bytes (an
 *  older one is not this document's answer); a version-less one carries the
 *  verdict {@link noteStoredPublication} reached when it was stored. */
function pushBindingOf(
	state: LSPClientState,
	normalizedPath: string,
): PushBinding {
	const stored = state.evidence.diagnosticDocVersions.get(normalizedPath);
	if (stored !== undefined) {
		const sent = state.documentVersions.get(normalizedPath);
		return sent !== undefined && stored < sent ? "older-version" : "current";
	}
	return state.evidence.answerableSends.get(normalizedPath)?.unattributed ===
		true
		? "unattributed"
		: "current";
}

/** The rule that refuses a stored EMPTY push answer as clean, if any (I2). */
function refusalOfEmptyPush(
	state: LSPClientState,
	normalizedPath: string,
	push: LSPDiagnostic[],
	pushBinding: PushBinding,
): StoredAnswerReading | undefined {
	if (pushBinding !== "current")
		return {
			kind: "unconfirmed",
			rule: "PUBLISH_VERSION",
			reason: pushBinding,
		};
	if (storedVersionAwaitsAnalysis(state, normalizedPath))
		return {
			kind: "unconfirmed",
			rule: "DOCUMENT_ANALYZED",
			reason: "not-analyzed",
		};
	// #6110: a partial empty push cannot replace a requested pull.
	if (
		state.evidence.documentPullRequestedPaths?.has(normalizedPath) &&
		state.workspaceDiagnosticsSupport.mode === "pull" &&
		!answerRulesOf(state).firstPushComplete
	)
		return { kind: "unconfirmed", rule: "FIRST_PUBLISH", reason: "pull-due" };
	if (!emptyAnswerStands(state, state.evidence.answeredUnder?.get(push)))
		return {
			kind: "unconfirmed",
			rule: "SERVER_STATUS_READY",
			reason: "readiness-changed",
		};
	return undefined;
}

/**
 * #6230: the one reading of what the client holds for a path. With
 * `minVersion`, an answer stored at or before that publication stamp is not
 * new and reads `none`. Findings stand (I1); an empty answer reads clean only
 * on a named basis (I2).
 */
export function readStoredAnswer(
	state: LSPClientState,
	normalizedPath: string,
	options: { readonly minVersion?: number | undefined } = {},
): StoredAnswerReading {
	const evidence = state.evidence;
	const push = evidence.pushDiagnostics?.get(normalizedPath);
	const pulled = evidence.documentPullDiagnostics?.get(normalizedPath);
	// SAFETY: the pre-split field `getMergedDiagnosticsForPath` also reads,
	// declared OPTIONAL there; read the same way here.
	const legacy = (
		state as unknown as {
			diagnostics?: Map<string, LSPDiagnostic[]>;
		}
	).diagnostics?.get(normalizedPath);
	if (push === undefined && pulled === undefined && legacy === undefined)
		return NO_ANSWER;
	const stamp = evidence.diagnosticsVersionsByPath?.get(normalizedPath) ?? 0;
	if (options.minVersion !== undefined && stamp <= options.minVersion)
		return NO_ANSWER;
	const publishedAt = diagnosticsPublishedAtForPath(state, normalizedPath);
	const binding = evidence.diagnosticBindings?.get(normalizedPath);
	const pushBinding =
		push === undefined ? "current" : pushBindingOf(state, normalizedPath);
	// #6110: decided from the lengths: a merge only drops duplicates, and a
	// reader of the path version must not enumerate 1000 findings.
	if ((push ?? legacy ?? []).length > 0 || (pulled ?? []).length > 0)
		return {
			kind: "finding",
			get diagnostics() {
				return getMergedDiagnosticsForPath(state, normalizedPath);
			},
			publishedAt,
			binding,
			pushBinding,
		};
	if (allPullSourcesCurrent(state, normalizedPath))
		return { kind: "clean", basis: "pull-current", publishedAt, binding };
	if (push === undefined) {
		// An empty pull union that is not current: a live source has not
		// answered (#6114), or the readiness it answered under changed (#6073).
		const sources =
			evidence.documentPullDiagnosticsBySource?.get(normalizedPath);
		const allAnswered = pullDiagnosticSources(state).every((id) =>
			sources?.has(id ?? BARE_PULL_SOURCE),
		);
		return allAnswered
			? {
					kind: "unconfirmed",
					rule: "SERVER_STATUS_READY",
					reason: "readiness-changed",
				}
			: {
					kind: "unconfirmed",
					rule: "DYNAMIC_REGISTRATION",
					reason: "pull-source-unanswered",
				};
	}
	return (
		refusalOfEmptyPush(state, normalizedPath, push, pushBinding) ?? {
			kind: "clean",
			basis: evidence.diagnosticDocVersions.has(normalizedPath)
				? "versioned-current"
				: "attributed",
			publishedAt,
			binding,
		}
	);
}
