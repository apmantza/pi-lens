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
import { getProcessSingleton } from "../process-singletons.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { logLatency } from "../latency-logger.js";
import type { LSPClientState, LSPDiagnostic } from "./client.js";
import type { StoredDiagnosticBinding } from "./diagnostic-binding.js";
import { readLateAuxRearmTtlMs } from "./pending-aux-coverage.js";
import type { RuleId } from "./spec-contract.js";

/** #6627: a pull nobody waits for any more that the server has not settled,
 *  and the {@link toldRevisionOf} it was sent under. */
interface AbandonedPull {
	readonly told: number;
	readonly request: Promise<unknown>;
	/** #6162: set for a pull left open for its late reply, until its ceiling. */
	open?: OpenPull;
}

/** #6162: a timed-out pull that is not cancelled yet. Its `request` settles
 *  with what the reply stored, so a repeat ask can wait on it. */
export interface OpenPull {
	/** The pull generation at the send: a later one discards the reply. */
	readonly generation: number;
	/** Sends `$/cancelRequest`. */
	readonly cancel: () => void;
	/** After this long it is cancelled and no longer holds a new ask back. */
	readonly ceilingMs: number;
}

/** #1889: with this many abandoned pulls open, a source sends no more. A pull
 *  counts only once it is abandoned, so touches that overlap can each send one
 *  first and leave more open than this (5 seen with four at once). */
const MAX_ABANDONED_PULLS = 2;

/**
 * #6234 (scope update): one client's diagnostic evidence, exposed at
 * `LSPClientState.evidence` as a read-only view. The mutable fields live in
 * module-private `EvidenceState` behind the named operations below, so an
 * outside write fails type-checking (`tsc`) and no source census is needed.
 */
interface EvidenceState {
	pushDiagnostics: Map<string, LSPDiagnostic[]>;
	pushDiagnosticTimestamps: Map<string, number>;
	pendingDiagnostics: Map<string, PendingReceipt>;
	diagnosticDocVersions: Map<string, number>;
	diagnosticBindings: Map<string, StoredDiagnosticBinding>;
	nonEmptyAnswerPhases?: Map<string, string>;
	ownNoticeEchoes?: Map<string, OwnNoticeEcho>;
	unwithdrawnPushFindings?: Set<string>;
	standingPushFindings?: Set<string>;
	answeredUnder?: WeakMap<readonly ReadonlyDiagnostic[], number | undefined>;
	documentPullDiagnostics: Map<string, LSPDiagnostic[]>;
	documentPullDiagnosticTimestamps: Map<string, number>;
	documentPullDiagnosticsBySource?: Map<string, Map<string, LSPDiagnostic[]>>;
	pullResultIds: Map<string, string>;
	pullGenerations?: Map<string, number>;
	pullRequestSequences?: Map<string, number>;
	/** #6162: when each source last answered for a path, by source key. */
	pullAnswerSerials?: Map<string, number>;
	lastPullRequestSequence?: number;
	abandonedPullRequests?: Map<string, AbandonedPull[]>;
	toldRevision?: number;
	workspacePullResultCache: Map<string, WorkspacePullResult>;
	pullAnswerVersions?: WeakMap<readonly ReadonlyDiagnostic[], number>;
	documentPullOutcome?: "answered" | "failed";
	documentPullRequestedPaths?: Set<string>;
	diagnosticsVersion: number;
	diagnosticsVersionsByPath: Map<string, number>;
	analyzedVersions?: Map<string, number>;
	sendLedgers: Map<string, PathSendLedger>;
	expectedPublicationsBeyondSends: Map<string, number>;
	/** #6549: the server published for a file with nothing owed, so it may say
	 *  one answer several times (taplo: three empty sets for each clean send)
	 *  and the number of its publications does not say which send they answer. */
	publishesBeyondSends?: boolean;
}

/** A read-only WeakMap view (the platform type has no ReadonlyWeakMap). */
export type ReadonlyWeakMap<K extends object, V> = Pick<
	WeakMap<K, V>,
	"get" | "has"
>;

/** Read-only diagnostic view: prevents an outside write to a stored
 * diagnostic's message or nested range through the public evidence view. */
export interface ReadonlyDiagnostic {
	readonly severity: LSPDiagnostic["severity"];
	readonly message: string;
	readonly range: {
		readonly start: { readonly line: number; readonly character: number };
		readonly end: { readonly line: number; readonly character: number };
	};
	readonly code?: string | number;
	readonly source?: string;
	readonly serverId?: string;
	readonly relatedInformation?: readonly {
		readonly location: {
			readonly uri: string;
			readonly range: {
				readonly start: {
					readonly line: number;
					readonly character: number;
				};
				readonly end: {
					readonly line: number;
					readonly character: number;
				};
			};
		};
		readonly message: string;
	}[];
}

/** A cached workspace pull result as the read-only view exposes it. */
export type WorkspacePullResultView = Readonly<
	Omit<WorkspacePullResult, "diagnostics">
> & { readonly diagnostics: readonly ReadonlyDiagnostic[] };

/** One client's diagnostic evidence, exposed read-only at `state.evidence`. */
export interface DiagnosticEvidence {
	readonly pushDiagnostics: ReadonlyMap<string, readonly ReadonlyDiagnostic[]>;
	readonly pushDiagnosticTimestamps: ReadonlyMap<string, number>;
	readonly pendingDiagnostics: ReadonlyMap<string, Readonly<PendingReceipt>>;
	readonly diagnosticDocVersions: ReadonlyMap<string, number>;
	readonly diagnosticBindings: ReadonlyMap<
		string,
		Readonly<StoredDiagnosticBinding>
	>;
	readonly nonEmptyAnswerPhases: ReadonlyMap<string, string> | undefined;
	readonly ownNoticeEchoes:
		| ReadonlyMap<string, Readonly<OwnNoticeEcho>>
		| undefined;
	readonly unwithdrawnPushFindings: ReadonlySet<string> | undefined;
	/** #6592: paths whose last publish, stored or not, carried a finding. By the
	 *  protocol it stands until the server pushes again; a pull does not end it. */
	readonly standingPushFindings: ReadonlySet<string> | undefined;
	readonly answeredUnder:
		| ReadonlyWeakMap<readonly ReadonlyDiagnostic[], number | undefined>
		| undefined;
	readonly documentPullDiagnostics: ReadonlyMap<
		string,
		readonly ReadonlyDiagnostic[]
	>;
	readonly documentPullDiagnosticTimestamps: ReadonlyMap<string, number>;
	readonly documentPullDiagnosticsBySource:
		| ReadonlyMap<string, ReadonlyMap<string, readonly ReadonlyDiagnostic[]>>
		| undefined;
	readonly pullResultIds: ReadonlyMap<string, string>;
	readonly pullGenerations: ReadonlyMap<string, number> | undefined;
	readonly pullRequestSequences: ReadonlyMap<string, number> | undefined;
	readonly pullAnswerSerials: ReadonlyMap<string, number> | undefined;
	readonly lastPullRequestSequence: number | undefined;
	readonly abandonedPullRequests:
		| ReadonlyMap<string, readonly AbandonedPull[]>
		| undefined;
	readonly toldRevision: number | undefined;
	readonly workspacePullResultCache: ReadonlyMap<
		string,
		WorkspacePullResultView
	>;
	readonly pullAnswerVersions:
		| ReadonlyWeakMap<readonly ReadonlyDiagnostic[], number>
		| undefined;
	readonly documentPullOutcome: "answered" | "failed" | undefined;
	readonly documentPullRequestedPaths: ReadonlySet<string> | undefined;
	readonly diagnosticsVersion: number;
	readonly diagnosticsVersionsByPath: ReadonlyMap<string, number>;
	readonly analyzedVersions: ReadonlyMap<string, number> | undefined;
	readonly sendLedgers: ReadonlyMap<string, Readonly<PathSendLedger>>;
	readonly expectedPublicationsBeyondSends: ReadonlyMap<string, number>;
}

const evidenceStateKey = getProcessSingleton<{ readonly key: symbol }>(
	"lsp-diagnostic-evidence-state",
	1,
	() => ({ key: Symbol("pi-lens.lsp.diagnostic-evidence.state") }),
);
const EVIDENCE_STATE = evidenceStateKey.key;

/** The mutable state behind one client's read-only evidence view. The key is
 *  process-wide so a reloaded module copy still finds the same record. */
function dataOf(state: LSPClientState): EvidenceState {
	// SAFETY: every evidence view is built by `createDiagnosticEvidence`, which
	// defines this private symbol record on it; no other producer exists.
	return (state.evidence as unknown as { [EVIDENCE_STATE]: EvidenceState })[
		EVIDENCE_STATE
	]!;
}

/** The evidence a new client starts with: the same values `createLSPClient`'s
 *  state literal set before #6234. A field absent here is created on its first
 *  write, as before. */
export function createDiagnosticEvidence(): DiagnosticEvidence {
	const data: EvidenceState = {
		pushDiagnostics: new Map(),
		pushDiagnosticTimestamps: new Map(),
		documentPullDiagnostics: new Map(),
		documentPullDiagnosticTimestamps: new Map(),
		pendingDiagnostics: new Map(),
		diagnosticsVersion: 0,
		diagnosticsVersionsByPath: new Map(),
		sendLedgers: new Map(),
		expectedPublicationsBeyondSends: new Map(),
		diagnosticDocVersions: new Map(),
		diagnosticBindings: new Map(),
		pullResultIds: new Map(),
		documentPullDiagnosticsBySource: new Map(),
		pullGenerations: new Map(),
		pullRequestSequences: new Map(),
		pullAnswerSerials: new Map(),
		workspacePullResultCache: new Map(),
	};
	const view: DiagnosticEvidence = {
		get pushDiagnostics() {
			return data.pushDiagnostics;
		},
		get pushDiagnosticTimestamps() {
			return data.pushDiagnosticTimestamps;
		},
		get pendingDiagnostics() {
			return data.pendingDiagnostics;
		},
		get diagnosticDocVersions() {
			return data.diagnosticDocVersions;
		},
		get diagnosticBindings() {
			return data.diagnosticBindings;
		},
		get nonEmptyAnswerPhases() {
			return data.nonEmptyAnswerPhases;
		},
		get ownNoticeEchoes() {
			return data.ownNoticeEchoes;
		},
		get unwithdrawnPushFindings() {
			return data.unwithdrawnPushFindings;
		},
		get standingPushFindings() {
			return data.standingPushFindings;
		},
		get answeredUnder() {
			return data.answeredUnder;
		},
		get documentPullDiagnostics() {
			return data.documentPullDiagnostics;
		},
		get documentPullDiagnosticTimestamps() {
			return data.documentPullDiagnosticTimestamps;
		},
		get documentPullDiagnosticsBySource() {
			return data.documentPullDiagnosticsBySource;
		},
		get pullResultIds() {
			return data.pullResultIds;
		},
		get pullGenerations() {
			return data.pullGenerations;
		},
		get pullRequestSequences() {
			return data.pullRequestSequences;
		},
		get pullAnswerSerials() {
			return data.pullAnswerSerials;
		},
		get lastPullRequestSequence() {
			return data.lastPullRequestSequence;
		},
		get abandonedPullRequests() {
			return data.abandonedPullRequests;
		},
		get toldRevision() {
			return data.toldRevision;
		},
		get workspacePullResultCache() {
			return data.workspacePullResultCache;
		},
		get pullAnswerVersions() {
			return data.pullAnswerVersions;
		},
		get documentPullOutcome() {
			return data.documentPullOutcome;
		},
		get documentPullRequestedPaths() {
			return data.documentPullRequestedPaths;
		},
		get diagnosticsVersion() {
			return data.diagnosticsVersion;
		},
		get diagnosticsVersionsByPath() {
			return data.diagnosticsVersionsByPath;
		},
		get analyzedVersions() {
			return data.analyzedVersions;
		},
		get sendLedgers() {
			return data.sendLedgers;
		},
		get expectedPublicationsBeyondSends() {
			return data.expectedPublicationsBeyondSends;
		},
	};
	Object.defineProperty(view, EVIDENCE_STATE, { value: data });
	Object.freeze(view);
	return view;
}

/** Test-only named operation: the clear table seeds every field directly.
 *  Production code never calls this; the public view remains read-only. */
export function _evidenceStateForTests(state: LSPClientState): EvidenceState {
	return dataOf(state);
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
		dataOf(state).pushDiagnostics?.get(normalizedPath) ??
			legacy.diagnostics?.get(normalizedPath),
		dataOf(state).documentPullDiagnostics?.get(normalizedPath),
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
		...[...(dataOf(state).pullResultIds?.keys() ?? [])].filter((key) =>
			key.startsWith(prefix),
		),
	];
}

function pullSourcesFor(
	state: LSPClientState,
	normalizedPath: string,
): Map<string, LSPDiagnostic[]> {
	const evidence = dataOf(state);
	if (!evidence.documentPullDiagnosticsBySource) {
		evidence.documentPullDiagnosticsBySource = new Map();
	}
	let sources = evidence.documentPullDiagnosticsBySource.get(normalizedPath);
	if (!sources) {
		sources = new Map();
		evidence.documentPullDiagnosticsBySource.set(normalizedPath, sources);
	}
	return sources;
}

/** The answer one pull source last gave for a path. */
function pulledAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] | undefined {
	return dataOf(state)
		.documentPullDiagnosticsBySource?.get(normalizedPath)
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
		dataOf(state).documentPullDiagnosticsBySource?.get(normalizedPath);
	const stored = pulledAnswer(state, normalizedPath, identifier);
	if (stored) return stored;
	return sources && sources.size > 0
		? []
		: (dataOf(state).documentPullDiagnostics.get(normalizedPath) ?? []);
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
	dataOf(state).documentPullDiagnostics.set(normalizedPath, merged);
	if (stamp !== undefined) dataOf(state).pullAnswerVersions?.set(merged, stamp);
}

/** #1667: the pull generation for a path. The fan-out deliberately lets losing
 *  pulls run to completion so their findings still reach the cache; a resync
 *  that lands first must win, so every late write re-checks this. */
export function pullGenerationFor(
	state: LSPClientState,
	normalizedPath: string,
): number {
	return dataOf(state).pullGenerations?.get(normalizedPath) ?? 0;
}

/** #6162: a place in the one order of sends, answers and resyncs. */
export function takeAnswerSerial(): number {
	return ++answerSerials.last;
}

/** #6162: whether a report sent at `sentSerial` is too old for a path it did
 *  not ask about: the path was resynced or closed since. A `late` report, one
 *  past our limit, also yields to an answer the same source gave after the send;
 *  in time, the last answer wins. A push or another source never counts: their
 *  findings are stored beside this source's, not over them. */
export function movedSinceSerial(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
	sentSerial: number,
	late: boolean,
): boolean {
	const answered = dataOf(state).pullAnswerSerials?.get(
		pullSourceKey(normalizedPath, identifier),
	);
	return (
		pullGenerationFor(state, normalizedPath) > sentSerial ||
		(late && (answered ?? 0) > sentSerial)
	);
}

function bumpPullGeneration(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const evidence = dataOf(state);
	if (!evidence.pullGenerations) evidence.pullGenerations = new Map();
	evidence.pullGenerations.set(normalizedPath, takeAnswerSerial());
}

/** #1667: claim the newest-request slot for a source and return the claim.
 *  Called at REQUEST time; `isNewestPullRequest` re-checks it at WRITE time so
 *  a slow answer from an earlier fan-out cannot overwrite a newer one's. */
export function claimPullRequestSequence(
	state: LSPClientState,
	sourceKey: string,
): number {
	const evidence = dataOf(state);
	if (!evidence.pullRequestSequences) evidence.pullRequestSequences = new Map();
	const next = (evidence.lastPullRequestSequence ?? 0) + 1;
	evidence.lastPullRequestSequence = next;
	evidence.pullRequestSequences.set(sourceKey, next);
	return next;
}

/** #6162: did a pull for this path go out after the claim `since`? Read from the
 *  claims, because the outcome of a round that asked twice names only the last. */
export function pullSentSince(
	state: LSPClientState,
	normalizedPath: string,
	since: number,
): boolean {
	const prefix = `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}`;
	return [...(dataOf(state).pullRequestSequences?.keys() ?? [])].some(
		(key) =>
			(key === normalizedPath || key.startsWith(prefix)) &&
			(dataOf(state).pullRequestSequences?.get(key) ?? 0) > since,
	);
}

export function isNewestPullRequest(
	state: LSPClientState,
	sourceKey: string,
	sequence: number,
): boolean {
	return (dataOf(state).pullRequestSequences?.get(sourceKey) ?? 0) === sequence;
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
		dataOf(state).pullResultIds,
		dataOf(state).pullRequestSequences,
		dataOf(state).pullAnswerSerials,
	]) {
		if (!source) continue;
		for (const key of source.keys()) {
			if (key.endsWith(suffix)) source.delete(key);
		}
	}
	for (const [normalizedPath, sources] of dataOf(state)
		.documentPullDiagnosticsBySource ?? []) {
		const retired = sources.get(identifier);
		sources.delete(identifier);
		// Removing an empty slice changes no findings and preserves the union's stamp.
		if (retired?.length) {
			const previous =
				dataOf(state).documentPullDiagnostics.get(normalizedPath);
			const stamp = previous && dataOf(state).pullAnswerVersions?.get(previous);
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
	dataOf(state).diagnosticsVersion += 1;
	dataOf(state).diagnosticsVersionsByPath?.set(
		normalizedPath,
		dataOf(state).diagnosticsVersion,
	);
}

/** #6162: one serial per answer in this process, so a restarted server's first
 *  answer is newer than its predecessor's last, whichever module copy took it. */
const answerSerials = getProcessSingleton<{ last: number }>(
	"lsp-diagnostic-answer-serial",
	1,
	() => ({ last: 0 }),
);

/** #6162: the server answered for the path: a publication, or any accepted pull
 *  report, `unchanged` included. A retired source is no answer. */
function noteAnswerSerial(state: LSPClientState, normalizedPath: string): void {
	const ledger = dataOf(state).sendLedgers?.get(normalizedPath);
	if (ledger) ledger.answerSerial = ++answerSerials.last;
}

/** #6230 L2: the per-path send ledger. The send ordinal is the sole identity
 *  of a version-less publication; arrivals pair to owed sends in order. */
export interface StoredAnswerStamp {
	readonly kind: "versionless" | "versioned";
	readonly pairedSend?: number;
	readonly unattributed: boolean;
	/** #6549: an empty set that may answer an older send, from a server that
	 *  says one answer several times ({@link owedAnswerQuietMs}) or none for an
	 *  unchanged result ({@link AnswerRules.skipsUnchanged}, #6582). It counts
	 *  for the latest send from this time on. */
	readonly countsFrom?: number;
}

export interface PathSendLedger {
	/** Receipts credited to sends, capped at the send sequence present at
	 *  receipt. May be -1 after a rules refresh takes one back. */
	answered: number;
	/** Whether a receipt has ever been credited for this path. */
	credited: boolean;
	/** The fence replied after the latest send (ordering proof). */
	readThrough: boolean;
	/** A declared out-of-order PUBLISH_VERSION burst is outstanding. */
	ambiguous: boolean;
	/** #6495: owed sends were written off as lost since the last send made with
	 *  nothing owed, so a later receipt may be an older send's answer. */
	presumedLost?: boolean;
	/** #6549: an older send was still owed its answer when the latest one went
	 *  out, so an empty set that arrives may be that answer. */
	overtaken?: boolean;
	/** When the oldest send still owed an answer went out. */
	owedSince?: number;
	/** When the latest publication arrived. */
	lastPublishedAt?: number;
	/** #6162: which answer was this path's latest. A send keeps it. */
	answerSerial?: number;
	/** #6524: a publication arrived since the latest send. */
	publishedSinceSend?: boolean;
	/** #6524: a clear no send of this file explains arrived since the latest
	 *  send, so only a fresh send says what the file holds. */
	recheckOwed?: boolean;
	/** When the latest send went out (declared skip quiet gap). */
	lastSentAt: number;
	/** The stored push answer's ledger stamp (version-less pairing). */
	storedAnswer?: StoredAnswerStamp;
}

function ledgerFor(
	state: LSPClientState,
	normalizedPath: string,
): PathSendLedger {
	const ledgers = dataOf(state).sendLedgers;
	let ledger = ledgers.get(normalizedPath);
	if (!ledger) {
		ledger = {
			answered: 0,
			credited: false,
			readThrough: false,
			ambiguous: false,
			lastSentAt: 0,
		};
		ledgers.set(normalizedPath, ledger);
	}
	return ledger;
}

/** #6230 L2: the pairing result of one publication receipt, carried to the
 *  store that may follow inside the quiet window. */
export interface PublicationReceipt {
	readonly versionless: boolean;
	readonly pairedSend?: number;
	readonly unattributed: boolean;
	/** #6549: an older send may still be owed this answer. Findings stand
	 *  whichever send they answer (I1); an empty set then proves nothing. */
	readonly overtaken?: boolean;
	/** #6524: how this publication stands to the sends before it. `answer`:
	 *  the first one since the latest send. `unsent`: nothing was owed (every
	 *  send answered, or the file never sent). `unclear`: a later one while an
	 *  older send may still be owed. */
	readonly follows: "answer" | "unsent" | "unclear";
}

/** #6230 L2: the one publication-receipt writer. Credits at most one send,
 *  capped at the send sequence present when the publication ARRIVED, so a
 *  receipt can never answer a send made after it. A version-less receipt pairs
 *  to the send ordinal current at arrival. While an older send is owed too
 *  ({@link PathSendLedger.overtaken}), an empty set is unattributed until the
 *  receipts have caught up with the sends. The count proves nothing on a server
 *  that says one answer several times, so its last empty set counts once it was
 *  quiet ({@link owedAnswerQuietMs}). A declared out-of-order burst keeps every
 *  receipt unattributed. */
export function recordPublicationReceipt(
	state: LSPClientState,
	normalizedPath: string,
	docVersion: number | undefined,
	sentAtReceipt?: number,
): PublicationReceipt {
	const { sent } = publicationCountsForPath(state, normalizedPath);
	const cap =
		sentAtReceipt === undefined ? sent : Math.min(sent, sentAtReceipt);
	const versionless = docVersion === undefined;
	const follows = followsOf(state, normalizedPath, sent);
	if (sent === 0) {
		// #6352 F1: a publish for a path before any send (a workspace file)
		// still creates the ledger, so its stored answer carries pairedSend 0
		// and a later send makes it older -> unattributed.
		ledgerFor(state, normalizedPath);
		return {
			versionless,
			...(versionless ? { pairedSend: sent, unattributed: false } : {}),
			unattributed: false,
			follows,
		};
	}
	const hadLedger = dataOf(state).sendLedgers.has(normalizedPath);
	const ledger = ledgerFor(state, normalizedPath);
	const answeredBefore = ledger.answered;
	if (versionless && answeredBefore >= cap)
		dataOf(state).publishesBeyondSends = true;
	ledger.publishedSinceSend = true;
	ledger.lastPublishedAt = Date.now();
	if (
		versionless &&
		ledger.readThrough &&
		answerRulesOf(state).publishOrder === "in-order"
	) {
		ledger.answered = Math.max(answeredBefore, cap);
		ledger.credited = true;
		ledger.readThrough = false;
		return { versionless, pairedSend: cap, unattributed: false, follows };
	}
	ledger.answered = Math.max(answeredBefore, Math.min(answeredBefore + 1, cap));
	ledger.credited = true;
	if (!versionless) return { versionless, unattributed: false, follows };
	// A state seeded without any recorded send transition (tests) pairs to
	// the latest derived send; a live receipt at sent 0 created its ledger above.
	if (!hadLedger)
		return { versionless, pairedSend: cap, unattributed: false, follows };
	return {
		versionless,
		pairedSend: cap,
		unattributed: ledger.ambiguous,
		overtaken:
			ledger.overtaken === true &&
			(ledger.answered < sent || dataOf(state).publishesBeyondSends === true),
		follows,
	};
}

function followsOf(
	state: LSPClientState,
	normalizedPath: string,
	sent: number,
): PublicationReceipt["follows"] {
	if (sent === 0) return "unsent";
	const ledger = dataOf(state).sendLedgers.get(normalizedPath);
	if (!ledger?.publishedSinceSend) return "answer";
	return owedSendsForPath(state, normalizedPath) > 0 ? "unclear" : "unsent";
}

/**
 * #6524: is this publication evidence about the file, for a server that clears
 * files nobody sent ({@link AnswerRules.clearsUnsentFiles})? The one
 * place that decides it; a wait or a store asks here.
 *
 * - `answer`: yes. Findings always are (I1), and so is an empty set that names
 *   its version or is the first publication since the file's latest send.
 * - `held`: every send was already answered, so the server compiled some other
 *   file. The clear says nothing about this one; the earlier answer stands.
 * - `unconfirmed`: a finding already came for the latest send, but an older
 *   send may still be owed, so the clear may be the real answer or not.
 */
export function unsentClearVerdict(
	state: LSPClientState,
	diagnosticCount: number,
	receipt: PublicationReceipt,
): "answer" | "held" | "unconfirmed" {
	if (
		!answerRulesOf(state).clearsUnsentFiles ||
		diagnosticCount > 0 ||
		!receipt.versionless ||
		receipt.follows === "answer"
	)
		return "answer";
	return receipt.follows === "unsent" ? "held" : "unconfirmed";
}

/** #6524: record a clear {@link unsentClearVerdict} refused: the file's next
 *  check owes it a send, and the server gets one counted row. */
export function noteUnsentClear(
	state: LSPClientState,
	normalizedPath: string,
	verdict: "held" | "unconfirmed",
): void {
	ledgerFor(state, normalizedPath).recheckOwed = true;
	incrementDegradationCount({
		kind: "lsp-unsent-clear-held",
		subject: state.serverId,
		reason: `the server cleared a file that was not sent again; the clear is ${verdict}, and the file's next check sends it`,
	});
}

/** #6524: the stored answer needs a fresh send, even of the same bytes. */
export function recheckOwedForPath(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	return dataOf(state).sendLedgers?.get(normalizedPath)?.recheckOwed === true;
}

/** #3490: opengrep sends `semgrep/rulesRefreshed` once its rules are loaded,
 * then republishes every file it has a scan recorded for. That republish
 * answers no send, so take one publication back from every path that already
 * received one; the republish then restores the count instead of answering an
 * outstanding send. */
export function rebaselineForRulesRefresh(state: LSPClientState): void {
	const ledgers = dataOf(state).sendLedgers;
	let rebaselined = 0;
	for (const [normalizedPath, ledger] of ledgers) {
		if (!ledger.credited) continue;
		ledger.answered -= 1;
		rebaselined += 1;
		void normalizedPath;
	}
	// A first receipt still in the debounce is counted when it flushes.
	for (const normalizedPath of dataOf(state).pendingDiagnostics.keys()) {
		const existing = ledgers.get(normalizedPath);
		if (
			(existing?.credited ?? false) ||
			publicationCountsForPath(state, normalizedPath).sent === 0
		)
			continue;
		const ledger = ledgerFor(state, normalizedPath);
		ledger.answered = -1;
		ledger.credited = true;
		rebaselined += 1;
	}
	logAwaitedNotice(state, rebaselined);
}

/** #4763: the row that says the awaited notice came and what was held for it.
 *  #6634: or, with `titleMissing`, that a wait ended while Expert's progress
 *  title had still not come. */
export function logAwaitedNotice(
	state: LSPClientState,
	rebaselinedPaths = 0,
	titleMissing = false,
): void {
	logLatency({
		type: "phase",
		phase: "lsp_rules_refreshed",
		filePath: state.root,
		durationMs: 0,
		metadata: {
			serverId: state.serverId,
			rebaselinedPaths,
			heldEmptyPublishes: state.heldEmptyPublishes ?? 0,
			...(titleMissing && { titleMissing: true }),
		},
	});
	// Per refresh, not per session: a later refresh reports its own holds.
	state.heldEmptyPublishes = 0;
}

/** #3482: expected and counted publications for a path. `sent` is the open
 * lifetime's sends, derived from `documentVersions` (0 on the first open, +1
 * per resync), plus {@link DiagnosticEvidence.expectedPublicationsBeyondSends}.
 * `published` is the ledger's answered count, spanning a close and reopen. */
export function publicationCountsForPath(
	state: LSPClientState,
	normalizedPath: string,
): { sent: number; published: number } {
	const lastSent = state.documentVersions.get(normalizedPath);
	return {
		sent:
			(lastSent === undefined ? 0 : lastSent + 1) +
			(dataOf(state).expectedPublicationsBeyondSends?.get(normalizedPath) ?? 0),
		published: dataOf(state).sendLedgers?.get(normalizedPath)?.answered ?? 0,
	};
}

/** #6094: has any file ever received a publication or a pull answer? The
 * version counts every stored answer and no resync or close resets it; the
 * ledgers add the receipts that stored nothing. */
export function hasAnyAnswer(state: LSPClientState): boolean {
	return (
		dataOf(state).diagnosticsVersion > 0 ||
		[...dataOf(state).sendLedgers.values()].some((ledger) => ledger.credited)
	);
}

/** #6547: with the request unanswered, may the file still hold an error the
 *  server has not published? An error it did publish stands; an empty set or
 *  hints alone do not rule one out. */
export function publicationLeavesErrorsOpen(
	published: readonly LSPDiagnostic[],
): boolean {
	return !published.some(({ severity }) => (severity ?? 1) === 1);
}

/** #6041: what a touch reads from {@link answerBacklogForPath}. */
export interface AnswerBacklog {
	/** Sends still owed an answer (`sent - answered`). */
	owedSends: number;
	/** The stored publication may answer a send older than the latest, so it
	 *  is no answer for the latest bytes. */
	unattributed: boolean;
	/** #6230: every receipt of an ambiguous version-less burst has arrived,
	 *  so waiting cannot repair attribution; one fresh send of the latest
	 *  content is owed. Derived only here; every reader consumes this verdict. */
	recoveryOwed: boolean;
	/** #6549: when an empty answer that no send attributes was published. It is
	 *  no answer for any reader; one that can ask the server asks about it. */
	unattributedAt?: number | undefined;
	/** #6495: the stored publication reads as an answer for the latest send
	 *  (clean, or findings bound to it), and no send was written off as lost. */
	currentAnswer?: true;
}

function owedSendsForPath(
	state: LSPClientState,
	normalizedPath: string,
): number {
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	return Math.max(0, sent - published);
}

/**
 * #6230 L2: record a send. The send ordinal is derived from `documentVersions`;
 * this transition clears the fence proof, clears a declared deviation mark when
 * nothing was owed before this send, and records out-of-order ambiguity.
 *
 * #6549: with an older send still owed, this one overtakes it. A server that
 * merges two sends into one answer, or says nothing for an unchanged one, would
 * owe that debt for ever, so it is written off after a quiet spell
 * ({@link owedAnswerQuietMs}).
 */
export function noteAnswerableSend(
	state: LSPClientState,
	normalizedPath: string,
	answersOnRequest: boolean,
): void {
	const ledger = ledgerFor(state, normalizedPath);
	const now = Date.now();
	const { sent } = publicationCountsForPath(state, normalizedPath);
	const priorOwed = Math.max(0, sent - 1 - ledger.answered);
	const rules = answerRulesOf(state);
	const quietSince = ledger.publishedSinceSend
		? ledger.lastPublishedAt
		: undefined;
	const notComing =
		now - (quietSince ?? ledger.lastSentAt) >=
		owedAnswerQuietMs(
			ledger,
			quietSince,
			answersOnRequest ? readLateAuxRearmTtlMs() : OWED_ANSWER_QUIET_MS,
		);
	ledger.readThrough = false;
	ledger.publishedSinceSend = false;
	ledger.recheckOwed = false;
	if (priorOwed === 0) {
		ledger.ambiguous = false;
		ledger.presumedLost = false;
		ledger.overtaken = false;
		ledger.owedSince = now;
	} else if (rules.publishOrder === "out-of-order") {
		if (now - ledger.lastSentAt > readLateAuxRearmTtlMs()) {
			// The declared out-of-order auxiliary's late-answer bound: its
			// older owed sends are presumed lost, so pairing starts over.
			ledger.answered += priorOwed;
			ledger.ambiguous = false;
			ledger.presumedLost = true;
		} else {
			ledger.ambiguous = true;
		}
	} else {
		if (notComing) {
			ledger.answered += priorOwed;
			ledger.presumedLost = true;
			ledger.overtaken = false;
			ledger.owedSince = now;
		} else {
			ledger.overtaken = true;
		}
	}
	ledger.lastSentAt = now;
}

/** #6549: the longest quiet spell an owed answer is given. Late answers were
 *  measured up to 4 s (marksman, a large document). Without a limit, a server
 *  that skipped one answer would read unconfirmed at every later edit. */
const OWED_ANSWER_QUIET_MS = 10_000;

/** #6549: how long the server must stay quiet before the older answers it owes
 *  are taken as not coming. Answers come in the order of the sends, so once one
 *  arrived (`publishedAt`), the next follows after about one more check: no
 *  longer than the oldest owed answer took, and twice that leaves room. With no
 *  answer since the latest send, the limit. A server that also gives its
 *  verdict on request (tsserver) loses nothing by a longer limit. */
function owedAnswerQuietMs(
	ledger: PathSendLedger,
	publishedAt: number | undefined,
	limitMs: number = OWED_ANSWER_QUIET_MS,
): number {
	return publishedAt === undefined
		? limitMs
		: Math.min(2 * (publishedAt - (ledger.owedSince ?? 0)), limitMs);
}

/** #6549: how long until the stored empty set counts for the latest send, if the
 *  server says nothing more. `undefined`: time does not make it count. */
export function msUntilEmptyAnswerCounts(
	state: LSPClientState,
	normalizedPath: string,
): number | undefined {
	const stamp = dataOf(state).sendLedgers?.get(normalizedPath)?.storedAnswer;
	return stamp?.countsFrom === undefined ||
		stamp.unattributed ||
		stamp.pairedSend !== publicationCountsForPath(state, normalizedPath).sent
		? undefined
		: Math.max(0, stamp.countsFrom - Date.now());
}

/** #6230: the server answered a request sent after the path's latest send
 *  (the diagnostics fence's reply), so it has read every send. */
export function noteSendsRead(
	state: LSPClientState,
	normalizedPath: string,
): void {
	ledgerFor(state, normalizedPath).readThrough = true;
}

/** #6417: a touch read the server's silence as a clean answer to every send so
 *  far, so none of them is owed one. Silence reads clean only while the server
 *  has no finding standing (`judgeSilence`), so no recorded row hangs on it. */
export function noteSilenceReadClean(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const ledger = ledgerFor(state, normalizedPath);
	const { sent } = publicationCountsForPath(state, normalizedPath);
	ledger.answered = Math.max(ledger.answered, sent);
}

/** #6041: the backlog a touch reads. `unattributed` is derived from
 *  {@link readStoredAnswer} (#6230 I3), so it says what every other reader
 *  hears. */
export function answerBacklogForPath(
	state: LSPClientState,
	normalizedPath: string,
): AnswerBacklog {
	const reading = readStoredAnswer(state, normalizedPath);
	const owedSends = owedSendsForPath(state, normalizedPath);
	const unattributed =
		(reading.kind === "unconfirmed" &&
			reading.rule === "PUBLISH_VERSION" &&
			reading.reason === "unattributed") ||
		(reading.kind === "finding" && reading.pushBinding === "unattributed");
	// A publication still in the debounce replaces the stored one (#6495).
	const currentAnswer =
		!dataOf(state).pendingDiagnostics.has(normalizedPath) &&
		(reading.kind === "clean" ||
			(reading.kind === "finding" && reading.pushBinding === "current")) &&
		dataOf(state).sendLedgers?.get(normalizedPath)?.presumedLost !== true;
	return {
		owedSends,
		unattributed,
		...(currentAnswer && { currentAnswer }),
		...(unattributed &&
			reading.kind === "unconfirmed" && {
				unattributedAt: diagnosticsPublishedAtForPath(state, normalizedPath),
			}),
		// #6230: the terminal burst state. A fresh send has zero prior debt
		// (`noteAnswerableSend` clears `ambiguous`), so the send itself is the
		// transition waiting can never make.
		// #6549: an empty set that waiting makes count needs no send.
		recoveryOwed:
			unattributed &&
			owedSends === 0 &&
			msUntilEmptyAnswerCounts(state, normalizedPath) === undefined,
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
		...(dataOf(state).expectedPublicationsBeyondSends?.keys() ?? []),
	])
		if (owedSendsForPath(state, normalizedPath) > 0) owing.add(normalizedPath);
	const [only] = owing;
	if (owing.size === 1 && only !== undefined) {
		recordPublicationReceipt(
			state,
			only,
			undefined,
			publicationCountsForPath(state, only).sent,
		);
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
		dataOf(state).pushDiagnosticTimestamps?.get(normalizedPath) ?? 0,
		dataOf(state).documentPullDiagnosticTimestamps?.get(normalizedPath) ?? 0,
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
	(dataOf(state).ownNoticeEchoes ??= new Map()).set(normalizedPath, {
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
	const echoes = dataOf(state).ownNoticeEchoes;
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
 * recompiling from disk on that notice (measured on groovy-language-server run
 * as a config-declared server; the built-in row gets no such notice, #6524:
 * the notice resets its change tracker, the recompile skips the file, and the
 * clear erases the error it published 5 ms earlier). It cannot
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
	const echo = dataOf(state).ownNoticeEchoes?.get(normalizedPath);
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
	dataOf(state).ownNoticeEchoes?.delete(normalizedPath);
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
	dataOf(state).documentPullRequestedPaths?.delete(normalizedPath);
	dataOf(state).documentPullDiagnostics?.delete(normalizedPath);
	dataOf(state).documentPullDiagnosticTimestamps?.delete(normalizedPath);
	// #1104: a resync invalidates any `unchanged`-report basis too — the next
	// pull must not inherit a resultId/contentHash computed against the
	// content this resync just replaced.
	// #1667: every SOURCE's basis, not just the bare one - a multi-source server
	// holds one resultId per identifier, and leaving even one behind lets the
	// next pull inherit against content this resync replaced.
	for (const key of pullSourceKeysForPath(state, normalizedPath)) {
		dataOf(state).pullResultIds?.delete(key);
	}
	// The generation bump invalidates in-flight work even without a newer
	// request. The sequence check separately rejects overlapping pulls.
	dataOf(state).documentPullDiagnosticsBySource?.delete(normalizedPath);
	// #1667: invalidate any pull still in flight for this path. The fan-out lets
	// losing pulls run to completion so their findings still reach the cache;
	// without this bump one of them could resurrect what this resync cleared.
	bumpPullGeneration(state, normalizedPath);
	dataOf(state).workspacePullResultCache?.delete(normalizedPath);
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
	dataOf(state).pushDiagnostics?.delete(normalizedPath);
	// #3482: the scan answered; its receipt is dropped with the cache it
	// would have filled, so it still counts toward the backlog.
	dropPendingReceipt(state, normalizedPath);
	dataOf(state).pushDiagnosticTimestamps?.delete(normalizedPath);
	dataOf(state).diagnosticDocVersions?.delete(normalizedPath);
	// #4786: the finding this phase stamp stood for is gone with the cache.
	dataOf(state).nonEmptyAnswerPhases?.delete(normalizedPath);
	dataOf(state).ownNoticeEchoes?.delete(normalizedPath);
	// #1095: a cleared path must never serve a stale content binding alongside a
	// later publish — drop it with the diagnostics it described. (The last-sent
	// `documentContentHashes` record is intentionally retained: it describes what
	// we sent, which the NEXT publish for that version still needs to bind to.)
	dataOf(state).diagnosticBindings?.delete(normalizedPath);
	// #1531: the per-path publication stamp describes diagnostics that no longer
	// exist — drop it with them. Safe because the stamps hold the GLOBAL counter's
	// value: a baseline captured before this clear still compares less than any
	// later publication for the path, so dropping the entry cannot manufacture a
	// missed answer.
	dataOf(state).diagnosticsVersionsByPath?.delete(normalizedPath);
	dataOf(state).analyzedVersions?.delete(normalizedPath);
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
	for (const [normalizedPath, diags] of dataOf(state).pushDiagnostics) {
		if (diags.length === 0) emptyStoredPaths.push(normalizedPath);
	}
	for (const normalizedPath of emptyStoredPaths) {
		dataOf(state).pushDiagnostics.delete(normalizedPath);
		dataOf(state).pushDiagnosticTimestamps.delete(normalizedPath);
		dataOf(state).diagnosticDocVersions.delete(normalizedPath);
		dataOf(state).diagnosticBindings.delete(normalizedPath);
		dataOf(state).diagnosticsVersionsByPath.delete(normalizedPath);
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

/** #6627: the server was told of a change (a document's text, a closed or
 *  created file), so an open pull may answer for older content. A re-send of
 *  the same text and a save change nothing here. */
export function noteServerTold(state: LSPClientState): void {
	const evidence = dataOf(state);
	evidence.toldRevision = (evidence.toldRevision ?? 0) + 1;
}

/** #6627: what an answer given now would be about: everything the server was
 *  told, and the readiness it announced. */
export function toldRevisionOf(state: LSPClientState): number {
	return (
		(dataOf(state).toldRevision ?? 0) + (state.serverStatus?.revision ?? 0)
	);
}

/** `told` is the {@link toldRevisionOf} read before the send. */
export function trackAbandonedPullRequest(
	state: LSPClientState,
	sourceKey: string,
	request: Promise<unknown>,
	told: number,
	kept?: OpenPull,
): void {
	const evidence = dataOf(state);
	evidence.abandonedPullRequests ??= new Map();
	const open = evidence.abandonedPullRequests;
	const pull: AbandonedPull = { told, request, ...(kept && { open: kept }) };
	open.set(sourceKey, [...(open.get(sourceKey) ?? []), pull]);
	const release = () => {
		const left = (open.get(sourceKey) ?? []).filter((one) => one !== pull);
		if (left.length > 0) open.set(sourceKey, left);
		else open.delete(sourceKey);
	};
	// The ceiling only asks. A server that ends the request frees the slot; one
	// that never does stays counted, and nothing waits on it any more.
	const ceiling =
		kept &&
		setTimeout(() => {
			kept.cancel();
			delete pull.open;
		}, kept.ceilingMs);
	ceiling?.unref?.();
	const settled = () => {
		if (ceiling) clearTimeout(ceiling);
		release();
	};
	request.then(settled, settled);
}

/** #6162: the open pull a repeat of the same question may wait on. */
export function openPullToJoin(
	state: LSPClientState,
	sourceKey: string,
	normalizedPath: string,
): Promise<unknown> | undefined {
	const told = toldRevisionOf(state);
	const generation = pullGenerationFor(state, normalizedPath);
	return dataOf(state)
		.abandonedPullRequests?.get(sourceKey)
		?.find((pull) => pull.told === told && pull.open?.generation === generation)
		?.request;
}

/** #6162: cancel the pulls left open for one document (its server was told
 *  newer content, or it closed), or all of them (shutdown). */
export function cancelOpenPulls(
	state: LSPClientState,
	normalizedPath?: string,
): void {
	for (const [sourceKey, pulls] of dataOf(state).abandonedPullRequests ?? []) {
		if (
			normalizedPath !== undefined &&
			sourceKey !== normalizedPath &&
			!sourceKey.startsWith(`${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}`)
		)
			continue;
		for (const pull of pulls) pull.open?.cancel();
	}
}

/**
 * #1889/#6627: why a source may not be pulled now, or `undefined` when it may.
 * An abandoned pull blocks a repeat of the same question; it never blocks a
 * question about newer content until {@link MAX_ABANDONED_PULLS} are open.
 */
export function abandonedPullBlocks(
	state: LSPClientState,
	sourceKey: string,
): "same-content" | "open-limit" | undefined {
	const evidence = dataOf(state);
	const open = evidence.abandonedPullRequests?.get(sourceKey) ?? [];
	if (open.length >= MAX_ABANDONED_PULLS) return "open-limit";
	return open.some(({ told }) => told === toldRevisionOf(state))
		? "same-content"
		: undefined;
}

/** #6073: the only writer of {@link DiagnosticEvidence.answeredUnder}. */
function noteAnsweredUnder(
	state: LSPClientState,
	answer: LSPDiagnostic[] | undefined,
	given: number | undefined,
): void {
	if (answer)
		(dataOf(state).answeredUnder ??= new WeakMap()).set(answer, given);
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
	const beyond = dataOf(state).expectedPublicationsBeyondSends;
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
	const beyond = dataOf(state).expectedPublicationsBeyondSends;
	const current = beyond?.get(normalizedPath);
	if (beyond && current !== undefined && current > 0)
		beyond.set(normalizedPath, current - 1);
}

// ---------------------------------------------------------------------------
// #6234 (C1b): the named operations. Every write to the module-private
// evidence state goes through one of these; the public `DiagnosticEvidence`
// view is read-only, so `tsc` refuses an outside write.
// ---------------------------------------------------------------------------

/** A push receipt waiting out its quiet window, keyed by path in
 *  {@link DiagnosticEvidence.pendingDiagnostics}. */
export interface PendingReceipt {
	timer: ReturnType<typeof setTimeout>;
	/** `undefined`: a newer send superseded the receipt, so it is never stored. */
	hasEligibleFinding: () => boolean | undefined;
	/** #6230 L2: the receipt's pairing result, carried to its store. */
	receipt?: PublicationReceipt;
}

/** One `workspace/diagnostic` answer kept so a later `unchanged` report can
 *  inherit it ({@link DiagnosticEvidence.workspacePullResultCache}). */
export interface WorkspacePullResult {
	uri: string;
	resultId: string;
	diagnostics: readonly LSPDiagnostic[];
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
	const pending = dataOf(state).pendingDiagnostics?.get(normalizedPath);
	if (!pending) return;
	clearTimeout(pending.timer);
	dataOf(state).pendingDiagnostics.delete(normalizedPath);
}

/** Start the path's quiet window with this receipt. */
export function armPendingReceipt(
	state: LSPClientState,
	normalizedPath: string,
	receipt: PendingReceipt,
): void {
	dataOf(state).pendingDiagnostics.set(normalizedPath, receipt);
}

/** The receipt's own timer fired: it leaves the quiet window, to be stored or
 *  refused by the caller. */
export function takePendingReceipt(
	state: LSPClientState,
	normalizedPath: string,
): void {
	dataOf(state).pendingDiagnostics.delete(normalizedPath);
}

/** Client shutdown: cancel every quiet-window timer and drop the receipts. */
export function cancelAllPendingReceipts(state: LSPClientState): void {
	for (const { timer } of dataOf(state).pendingDiagnostics.values()) {
		clearTimeout(timer);
	}
	dataOf(state).pendingDiagnostics.clear();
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
	(dataOf(state).unwithdrawnPushFindings ??= new Set()).add(normalizedPath);
}

/** #6592: every publish replaces the server's last one for the path, also one
 *  this client goes on to drop: a server does not repeat an empty set because
 *  the first named an older version or arrived while it was loading. */
export function notePublishedSet(
	state: LSPClientState,
	normalizedPath: string,
	diagnosticCount: number,
): void {
	if (diagnosticCount > 0)
		(dataOf(state).standingPushFindings ??= new Set()).add(normalizedPath);
	else dataOf(state).standingPushFindings?.delete(normalizedPath);
}

/** #6592: did a clear drop a finding that only another push can bring back?
 *  True for a pull server that pushes some findings (rust-analyzer: those of
 *  `cargo check`), until it publishes for the path again. */
export function pushedFindingMissing(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	return (
		state.workspaceDiagnosticsSupport.mode === "pull" &&
		dataOf(state).standingPushFindings?.has(normalizedPath) === true &&
		!dataOf(state).pushDiagnostics.get(normalizedPath)?.length
	);
}

/** #5775 / #6230 L2 CR5: may a finding still stand so the server's silence is
 *  no clean answer? True while the server has not withdrawn a finding with a
 *  stored empty push, and while the stored reading is unconfirmed (an
 *  unattributed empty push withdrew nothing for the latest send). */
export function hasUnwithdrawnPushFinding(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	if (state.evidence.unwithdrawnPushFindings?.has(normalizedPath)) return true;
	return readStoredAnswer(state, normalizedPath).kind === "unconfirmed";
}

/** #4786: a non-empty auxiliary receipt that goes on to the store stands for
 *  its phase ({@link DiagnosticEvidence.nonEmptyAnswerPhases}). */
export function stampNonEmptyAnswerPhase(
	state: LSPClientState,
	normalizedPath: string,
	phase: string,
): void {
	(dataOf(state).nonEmptyAnswerPhases ??= new Map()).set(normalizedPath, phase);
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
	receipt?: PublicationReceipt,
): void {
	const evidence = dataOf(state);
	evidence.pushDiagnostics.set(normalizedPath, diagnostics);
	noteAnsweredUnder(state, diagnostics, state.serverStatus?.revision);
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
	bumpDiagnosticsVersion(state, normalizedPath);
	noteAnswerSerial(state, normalizedPath);
	const ledger = dataOf(state).sendLedgers?.get(normalizedPath);
	if (ledger) {
		if (docVersion === undefined) {
			const pairedSend =
				receipt?.pairedSend ??
				publicationCountsForPath(state, normalizedPath).sent;
			const mayAnswerOlder =
				receipt?.overtaken === true && diagnostics.length === 0;
			const repeats = evidence.publishesBeyondSends === true;
			// #6582: this server owes no answer to a send that changed nothing, so
			// the count never catches up. Its next check may take longer than the
			// last one did: only the whole limit rules a later finding out.
			const skips = answerRulesOf(state).skipsUnchanged;
			ledger.storedAnswer = {
				kind: "versionless",
				pairedSend,
				unattributed:
					receipt?.unattributed === true ||
					(mayAnswerOlder && !repeats && !skips),
				...(mayAnswerOlder &&
					(repeats || skips) && {
						countsFrom:
							(ledger.lastPublishedAt ?? 0) +
							(skips
								? OWED_ANSWER_QUIET_MS
								: owedAnswerQuietMs(ledger, ledger.lastPublishedAt)),
					}),
			};
		} else {
			ledger.storedAnswer = {
				kind: "versioned",
				unattributed: false,
			};
		}
	}
}

/** #6050: a new publish is a new check: the last analysed notice is not about
 *  it. */
export function forgetAnalyzedVersion(
	state: LSPClientState,
	normalizedPath: string,
): void {
	dataOf(state).analyzedVersions?.delete(normalizedPath);
}

/** #6050: the server said it analysed this version of the path. */
export function noteAnalyzedVersion(
	state: LSPClientState,
	normalizedPath: string,
	analyzed: number,
): void {
	const evidence = dataOf(state);
	evidence.analyzedVersions ??= new Map();
	evidence.analyzedVersions.set(normalizedPath, analyzed);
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
	noteServerTold(state);
	dataOf(state).workspacePullResultCache.clear();
	for (const normalizedPath of state.openDocuments) {
		invalidatePullStateForPath(state, normalizedPath);
		dataOf(state).diagnosticBindings?.delete(normalizedPath);
		dataOf(state).diagnosticsVersionsByPath?.delete(normalizedPath);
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
	answer: readonly ReadonlyDiagnostic[],
	complete: boolean,
): void {
	bumpDiagnosticsVersion(state, normalizedPath);
	const evidence = dataOf(state);
	evidence.diagnosticBindings.set(normalizedPath, {
		contentHash: state.documentContentHashes.get(normalizedPath)?.hash,
	});
	evidence.pullAnswerVersions ??= new WeakMap();
	evidence.pullAnswerVersions.set(answer, evidence.diagnosticsVersion);
	if (!complete) return;
	for (const slice of pullSourcesFor(state, normalizedPath).values()) {
		if (slice.length > 0)
			evidence.pullAnswerVersions.set(slice, evidence.diagnosticsVersion);
	}
}

/** #6110: a pull was asked for the path in this content lifetime (a budget
 *  skip included). */
export function notePullRequested(
	state: LSPClientState,
	normalizedPath: string,
): void {
	(dataOf(state).documentPullRequestedPaths ??= new Set()).add(normalizedPath);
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
	if (!dataOf(state).documentPullDiagnostics.has(normalizedPath)) return;
	dataOf(state).documentPullDiagnosticTimestamps.set(
		normalizedPath,
		answeredAt,
	);
	noteAnswerSerial(state, normalizedPath);
	const evidence = dataOf(state);
	evidence.pullAnswerSerials ??= new Map();
	evidence.pullAnswerSerials.set(
		pullSourceKey(normalizedPath, identifier),
		takeAnswerSerial(),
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
	dataOf(state).diagnosticBindings.delete(normalizedPath);
}

/** #1104/#1667: the `resultId` a source's next pull echoes as
 *  `previousResultId`; `undefined` forgets the basis. */
export function recordPullResultId(
	state: LSPClientState,
	sourceKey: string,
	resultId: string | undefined,
): void {
	if (resultId !== undefined) {
		dataOf(state).pullResultIds.set(sourceKey, resultId);
	} else {
		dataOf(state).pullResultIds.delete(sourceKey);
	}
}

/** #6014: a document pull answered. */
export function notePullAnswered(state: LSPClientState): void {
	dataOf(state).documentPullOutcome = "answered";
}

/** #6014: a document pull failed; an earlier answer still stands. */
export function notePullFailed(state: LSPClientState): void {
	if (dataOf(state).documentPullOutcome !== "answered")
		dataOf(state).documentPullOutcome = "failed";
}

/** #1104: an `unchanged` workspace report renews the cached answer's
 *  `resultId`. */
export function renewWorkspacePullResultId(
	state: LSPClientState,
	normalizedPath: string,
	prior: WorkspacePullResultView,
	resultId: string,
): void {
	dataOf(state).workspacePullResultCache.set(normalizedPath, {
		...prior,
		diagnostics: prior.diagnostics as LSPDiagnostic[],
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
	const results = dataOf(state).workspacePullResultCache;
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
	if (!dataOf(state).expectedPublicationsBeyondSends?.has(normalizedPath)) {
		const ledger = dataOf(state).sendLedgers?.get(normalizedPath);
		if (ledger) {
			ledger.answered = 0;
			ledger.credited = false;
		}
	}
}

/** #3482: the scans this lifetime expected still publish, after the close
 *  (counted as they are dropped) or after a reopen, so the counts span it. */
export function carryExpectedPublicationsAcrossClose(
	state: LSPClientState,
	normalizedPath: string,
): void {
	dataOf(state).expectedPublicationsBeyondSends?.set(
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
// I2. Clean names its basis: an empty answer reads clean only when it is
//     versioned to the current bytes, attributed by the send backlog, or every
//     pull source is current; anything else is unconfirmed with the rule id.
//     No basis covers a pushed finding a clear dropped (#6592).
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
	/** REPUBLISH_ON_CHANGE: a primary that publishes nothing when the result
	 *  equals the last one (a declared deviation). */
	readonly skipsUnchanged?: boolean;
	/** SERVER_CANCELLED_RETRIGGER: a pull cancelled with ServerCancelled
	 *  (-32802) whose data asks for a retrigger (true or absent) is asked
	 *  again once. `false` (a declared deviation): the cancellation stands. */
	readonly serverCancelledRetrigger: boolean;
	/** WORKDONE_PROGRESS_READY: this server announces workspace loading through
	 *  `$/progress` (a declared deviation); a progress begin is not ready and
	 *  its last end is ready again (#6077). Default false. */
	readonly progressAnnouncesLoading: boolean;
	/** MIDWRITE_RECOVERY: the server publishes an empty version-less set for a
	 *  file nobody sent, fixed or not (a declared deviation), so
	 *  {@link unsentClearVerdict} does not let it replace a finding (#6524). */
	readonly clearsUnsentFiles?: boolean;
}

/** The rules of a server that follows the specification and declares no
 *  departure: what a state built without a resolved profile reads. */
export const CONFORMANT_ANSWER_RULES: AnswerRules = {
	publishOrder: "in-order",
	firstPushComplete: false,
	emptyUntilAnalyzed: false,
	serverCancelledRetrigger: true,
	progressAnnouncesLoading: false,
};

export function answerRulesOf(state: LSPClientState): AnswerRules {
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
	const stored = dataOf(state).diagnosticDocVersions?.get(normalizedPath);
	return (
		stored === undefined ||
		dataOf(state).analyzedVersions?.get(normalizedPath) !== stored ||
		dataOf(state).pendingDiagnostics.has(normalizedPath)
	);
}

/** #6114: an empty pull needs a current answer from every live source (#240). */
export function allPullSourcesCurrent(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	const sources =
		dataOf(state).documentPullDiagnosticsBySource?.get(normalizedPath);
	if (!sources?.size) return false;
	return pullDiagnosticSources(state).every((id) => {
		const answer = sources.get(id ?? BARE_PULL_SOURCE);
		return (
			answer !== undefined &&
			emptyAnswerStands(state, dataOf(state).answeredUnder?.get(answer))
		);
	});
}

/** PUBLISH_VERSION on the stored push answer: a version names the bytes (an
 *  older one is not this document's answer); a version-less one carries the
 *  verdict the receipt paired at store time. The send ordinal is the sole
 *  identity: an older paired send is never current. */
function pushBindingOf(
	state: LSPClientState,
	normalizedPath: string,
): PushBinding {
	const stored = dataOf(state).diagnosticDocVersions.get(normalizedPath);
	if (stored !== undefined) {
		const sent = state.documentVersions.get(normalizedPath);
		return sent !== undefined && stored < sent ? "older-version" : "current";
	}
	const stamp = dataOf(state).sendLedgers?.get(normalizedPath)?.storedAnswer;
	if (!stamp || stamp.kind !== "versionless") return "current";
	const sent = publicationCountsForPath(state, normalizedPath).sent;
	return !stamp.unattributed &&
		stamp.pairedSend === sent &&
		Date.now() >= (stamp.countsFrom ?? 0)
		? "current"
		: "unattributed";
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
		dataOf(state).documentPullRequestedPaths?.has(normalizedPath) &&
		state.workspaceDiagnosticsSupport.mode === "pull" &&
		!answerRulesOf(state).firstPushComplete
	)
		return { kind: "unconfirmed", rule: "FIRST_PUBLISH", reason: "pull-due" };
	if (!emptyAnswerStands(state, dataOf(state).answeredUnder?.get(push)))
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
	const evidence = dataOf(state);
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
	// #6592: before any clean basis: the pulls never carried this finding.
	if (pushedFindingMissing(state, normalizedPath))
		return {
			kind: "unconfirmed",
			rule: "REPUBLISH_ON_CHANGE",
			reason: "pushed-finding-missing",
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
