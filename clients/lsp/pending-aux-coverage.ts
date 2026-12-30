/**
 * #2001/#2002 — collect-later coverage store for slow auxiliary LSP servers.
 *
 * When a `with-auxiliary` touch's aux-grace window expires without a
 * publication from an auxiliary scanner (opengrep on Windows measures ~8s per
 * scan against a 2s grace), that scanner's eventual findings were silently
 * cached inside its LSP client and never surfaced to the agent: the auxiliary
 * contributed ZERO agent-visible coverage on most edits.
 *
 * This module is the bounded hand-off between the two halves of the fix:
 *
 *   - PRODUCER (`clients/lsp/index.ts`'s aux-grace wait): after the outcomes
 *     are decided, every auxiliary with no publication evidence for this
 *     content (`cut_off`, `silent` or `died`, minus #1493's published-this-content
 *     exemption) marks its (filePath, serverId) pair here. DEFERRED servers
 *     are never marked — they never received the content, so their cache
 *     still describes the PREVIOUS revision (#1459).
 *   - CONSUMER (`clients/runtime-turn.ts` at turn_end): drains the store,
 *     probes each pair through the read-only
 *     `LSPService.readCachedDiagnosticsForServers` seam, freshness-gates the
 *     result against `markedAtMs`, and delivers survivors as the registered
 *     `runtime-turn:late-auxiliary-findings` gated surface. A pair whose
 *     client is alive but has STILL published nothing is re-armed until
 *     readLateAuxRearmTtlMs() (env-overridable via
 *     `PI_LENS_LATE_AUX_REARM_TTL_MS`) after the LAST re-arm, so a scan
 *     finishing between two turn ends is not lost and a demonstrably alive
 *     but slow scanner keeps its window open; `markedAtMs` itself never
 *     moves — it stays the immutable freshness baseline the delivery gate
 *     stats against. Past the TTL, or when the client is gone, the entry is
 *     dropped silently (best-effort by design).
 *
 * Bounds: at most MAX_PENDING_ENTRIES (file, server) pairs (shape 9 discipline —
 * the axis that grows is the pair count, so that is the axis that is capped).
 * The cap is shared by auxiliaries and by every primary that missed a wait
 * (#6094 slice 3), by every primary whose answer an edit's touch received
 * (the server may still replace it), and by every dependent file a cascade could
 * not confirm (#6745, {@link oweDependentAnswer}). Past it the oldest pair that
 * owes nothing and told nothing leaves first, then the oldest pair, also when
 * every pair told an error: its commit hold then ends with the next edit's
 * answer. An evicted primary that still owed an answer, or held one nobody was
 * told, is counted as `late-primary-pair-evicted`.
 * Keys fold through `normalizeEphemeralMapKey`: this is a hot single-process
 * index whose keys are produced by this same process's touch path, so the
 * cheap ephemeral normalizer is the lifetime-appropriate choice per the
 * PathKeyedMap guidance — no realpath walk on the per-edit path.
 *
 * #2324 F3/R2-A: this module ALSO hands off in the other direction, for
 * ast-grep specifically. Gate B's napi runner is a second producer of
 * coverage for the same (file, "ast-grep") pair — when it runs as the
 * fallback and actually evaluates rules, it calls
 * {@link recordNapiFallbackCoverage}. The PRODUCER above reads that record
 * (via {@link napiFallbackCoveredSince}) before deciding whether to mark a
 * pair, because napi's Gate-B check settles synchronously while the aux-grace
 * wait's own decision takes up to its full grace budget — by the time the
 * wait is ready to mark, THIS touch's napi run (if any) has already finished,
 * so the wait can reliably see it; a clear issued from napi's side cannot,
 * because the mark it would be racing has not been written yet.
 * {@link clearPendingAuxiliaryCoverage} is still used, but only to drop a
 * LEFTOVER pair from an EARLIER touch once napi has fresh evaluated findings
 * to supersede it.
 */

import { BoundedFifoMap } from "../bounded-cache.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { nonNegativeIntEnv } from "../env-utils.js";
import { freshnessFromMtime } from "../freshness.js";
import { logLatency } from "../latency-logger.js";
import { normalizeEphemeralMapKey } from "../path-utils.js";
import {
	convertLspDiagnostics,
	lateFindingKey,
} from "../dispatch/utils/lsp-diagnostics.js";
import type { LSPDiagnostic } from "./client.js";
import { demoteEnvironmentGapDiagnostics } from "./environment-gap.js";

/** Maximum pending (filePath, serverId) pairs; oldest evicted beyond this. */
export const MAX_PENDING_AUX_ENTRIES = 50;

/**
 * Default for how long a marked pair keeps being re-probed at successive
 * turn ends when the client is alive but has published nothing yet. Covers
 * opengrep's measured ~8s worst case many times over without pinning state
 * forever. Overridable via `PI_LENS_LATE_AUX_REARM_TTL_MS`.
 */
export const DEFAULT_LATE_AUX_REARM_TTL_MS = 5 * 60_000;
export const MAX_LATE_AUX_REARMS = 8;

/**
 * Read the `PI_LENS_LATE_AUX_REARM_TTL_MS` env override at call time (not
 * module load time) so tests and users can tune without a rebuild — same
 * shape as `readEnvAuxGraceMs` in clients/lsp/index.ts. Absent, non-numeric,
 * or negative values fall back to {@link DEFAULT_LATE_AUX_REARM_TTL_MS}.
 */
export function readLateAuxRearmTtlMs(): number {
	return nonNegativeIntEnv(
		"PI_LENS_LATE_AUX_REARM_TTL_MS",
		DEFAULT_LATE_AUX_REARM_TTL_MS,
	);
}

/**
 * #6094: which population a pending pair belongs to. `"auxiliary"` is the
 * #2001 population (the default, so every existing mark keeps its meaning);
 * `"primary"` is a language server: it missed the touch's wait, or its
 * answer may still be replaced. Both populations drain
 * through the ONE turn-end loop and are absorbed by the ONE commit-gate
 * absorb for primary pairs; the role only routes delivery wording and
 * whether the findings record a blocker.
 */
export type PendingLateRole = "auxiliary" | "primary";

/**
 * #6645 r6: what a touch asked a late primary open to pass to notify.open.
 * The two flags travel together; only {@link mergeOpenIntent} combines them.
 */
export interface PendingOpenIntent {
	readonly saved: boolean;
	readonly silent: boolean;
}

/**
 * #6206: entries are frozen when stored and readonly in the type. Only this
 * module writes the store, through the named operations below; a caller
 * holding an entry (a peek, a drain) can read it but not change it.
 */
export interface PendingAuxCoverageEntry {
	/** Original-spelling file path (display form; keys are normalized internally). */
	readonly filePath: string;
	readonly serverId: string;
	/** #6094: absent reads as `"auxiliary"` (every pre-#6094 mark). */
	readonly role?: PendingLateRole;
	/**
	 * #6094: no answer may ever come: the touch read this primary's silence as
	 * clean (`judgeSilence`), or the server does not publish an unchanged set
	 * again. A later publication is delivered like any other; settle does not
	 * wait for it, and its absence is no gap.
	 */
	readonly noAnswerDue?: boolean;
	/**
	 * #6094: findings the server published for an earlier text and nobody was
	 * told, taken when the next edit's send cleared the client's cache
	 * ({@link carryUntoldFindings}). They stand until the server publishes
	 * anything newer, and are told once, never as a blocker.
	 */
	readonly carried?: readonly LSPDiagnostic[];
	/**
	 * #6094 CR, #6427 C3.1: the producing session (pi session id, the form
	 * turn-end snapshots filter by). A primary or auxiliary pair is delivered
	 * and recorded for this session, never for whichever session's turn end
	 * drains first. Absent on pre-fix marks and on local scans whose producer
	 * passed none; consumers fall back to their own session then.
	 */
	readonly sessionId?: string;
	/**
	 * #6645 r5/r6: what the touch(es) marking this pair asked a deferred open
	 * to pass: saved and silent together. Merged while the document was never
	 * opened; a served pair starts from the new touch alone.
	 */
	readonly intent?: PendingOpenIntent;
	/**
	 * Freshness baseline: the marking touch's entry, before its notify went
	 * out (#3482: never the end of the grace wait, or an edit inside the wait
	 * would predate it). The turn-end gate stats the file against
	 * this timestamp; re-arming preserves it so the baseline never drifts
	 * forward past the content the pending findings describe. Only a NEWER
	 * touch (a producer re-mark for a newer revision) advances it (#2027).
	 */
	readonly markedAtMs: number;
	/**
	 * When the most recent turn-end probe re-armed this pair, if it did.
	 * The re-arm TTL measures from THIS clock, not from `markedAtMs`: every
	 * successful empty probe proves the scanner is alive (just slow), so it
	 * extends the window instead of letting the original mark's TTL retire a
	 * still-working pair. Undefined until the first re-arm, so an untouched
	 * pair's TTL still measures from its mark. Kept deliberately separate
	 * from `markedAtMs` so extending the wait can never weaken the delivery
	 * gate's freshness comparison.
	 */
	readonly lastRearmedAtMs?: number;
	/**
	 * #6745: when a later edit of another file asked the same question about
	 * the same bytes. `markedAtMs` stays. Read through {@link questionAskedAt}.
	 */
	readonly askedAgainAtMs?: number;
	readonly rearmCount?: number;
	/**
	 * #3482: the scanner's backlog for this path at the mark. A version-less
	 * publish cannot say which revision it scanned, so a re-touch that re-marks
	 * while an older scan is in flight would otherwise let that older publish
	 * through both freshness gates. Absent when the client cannot count.
	 */
	readonly backlog?: AuxPublicationBacklog;
	/**
	 * #6206 (Ea6Y_): a pair whose answer delivered a finding is kept after the
	 * settle or drain delivers it, so a later clean publication can release the
	 * gate. Everything published up to this time is settled for this session:
	 * only a publication newer than it is a new answer
	 * ({@link hasNewerLatePublication}). A delivery sets it to its answer's
	 * publication time. A touch with no session that read the answer for a
	 * changed text sets it to the earlier baseline, because the session was not
	 * told; so it is no proof of a delivery ({@link hasDeliveredAnswer}).
	 * An empty answer sets it too, so the
	 * finding that replaces it is a new answer (#6094). An answer read while its
	 * check still ran does not: that check owes the rest (#6471). `markedAtMs`
	 * stays the freshness baseline.
	 */
	readonly deliveredAnswerAtMs?: number;
	/**
	 * #6471: `lateFindingKey` of every finding this pair has told the agent.
	 * The watermark says which finished answer was told, this says what was told:
	 * a check publishes in parts, so a later read tells only the rest. A pair
	 * that has it is never a missing answer. A producer re-mark (new content)
	 * starts with what its touch returned inline, empty for a clean (#6094).
	 */
	readonly toldKeys?: ReadonlySet<string>;
}

/** One delivered answer: the findings it held, and its publication time. */
export interface DeliveredLateAnswer {
	/** Undefined while the check that published it still runs. */
	readonly publishedAtMs: number | undefined;
	readonly keys: readonly string[];
	/** #6745: the server took back what it had said, so the same finding in a
	 * later answer is news again. */
	readonly clean?: boolean;
}

/**
 * #6645 r4/r5/r9: one held-status record per pair object, kept off the frozen
 * stored entry so a status-only update never replaces the object a drain or
 * settle claim holds. `served` and `givenUpReason` travel together; a new
 * touch allocates a fresh object with no record.
 */
interface PendingPairHeld {
	readonly givenUpReason?: string;
	readonly served?: boolean;
}
let pairHeld = new WeakMap<PendingAuxCoverageEntry, PendingPairHeld>();

function updatePairHeld(
	pair: PendingAuxCoverageEntry,
	patch: PendingPairHeld,
): void {
	pairHeld.set(pair, { ...pairHeld.get(pair), ...patch });
}

/** #6645 r4: the reason a late primary open gave this pair up, if any. */
export function pendingPairGivenUpReason(
	pair: PendingAuxCoverageEntry,
): string | undefined {
	return pairHeld.get(pair)?.givenUpReason;
}

/** #6645 r6/r9: the late open sent this pair's document to its live server. */
export function pendingPairServed(pair: PendingAuxCoverageEntry): boolean {
	return pairHeld.get(pair)?.served === true;
}

/**
 * #6645 r6: the one place that combines two open intentions. Saved is
 * requested by either touch; silent survives only when both were silent.
 */
function mergeOpenIntent(
	existing: PendingOpenIntent | undefined,
	next: PendingOpenIntent | undefined,
): PendingOpenIntent | undefined {
	if (!existing) return next;
	if (!next) return existing;
	return {
		saved: existing.saved || next.saved,
		silent: existing.silent && next.silent,
	};
}

/**
 * #6645 r6: a later touch merging into a pair whose document was never opened
 * combines intents; a served pair (or a touch that already opened it) starts
 * from the new touch alone; a re-arm with no new touch keeps the old intent.
 */
function intentForPair(
	existing: PendingAuxCoverageEntry | undefined,
	next: PendingOpenIntent | undefined,
	servedNow = false,
): PendingOpenIntent | undefined {
	if (!next) return existing?.intent;
	if (!existing || pendingPairServed(existing) || servedNow) return next;
	return mergeOpenIntent(existing.intent, next);
}

/** #6645 r6: the one intent one late-open send uses for the pairs owed now. */
export function owedOpenIntent(
	pairs: readonly PendingAuxCoverageEntry[],
): PendingOpenIntent {
	let merged: PendingOpenIntent | undefined;
	for (const pair of pairs) merged = mergeOpenIntent(merged, pair.intent);
	return merged ?? { saved: false, silent: false };
}

/**
 * #6645 r5: clone a pair for the same pending state (re-arm, keep, mark
 * update) with its give-up mark copied. A new touch builds a fresh object and
 * deliberately does not call this. The one place a clone keeps the reason.
 */
function clonePendingPair(
	source: PendingAuxCoverageEntry,
	build: () => PendingAuxCoverageEntry,
): PendingAuxCoverageEntry {
	const clone = build();
	const held = pairHeld.get(source);
	if (held !== undefined) pairHeld.set(clone, { ...held });
	return clone;
}

function withDelivered(
	pair: PendingAuxCoverageEntry,
	answer: DeliveredLateAnswer | undefined,
): PendingAuxCoverageEntry {
	if (!answer) return pair;
	// Whatever was delivered is newer than the carried findings, or is them.
	const { carried: _told, ...rest } = pair;
	return clonePendingPair(pair, () => ({
		...rest,
		...(answer.publishedAtMs !== undefined && {
			deliveredAnswerAtMs: answer.publishedAtMs,
		}),
		toldKeys: new Set([
			...(answer.clean ? [] : (pair.toldKeys ?? [])),
			...answer.keys,
		]),
	}));
}

/**
 * #3482: bind a mark to the scanner's backlog. `unpublished` sends were still
 * waiting for a publication at the mark, so the drain delivers only after that
 * many further publications (`readPublished() - publishedAtMark`). Assumes the
 * scanner publishes once per scan, in order. That is an assumption, not a
 * guarantee: opengrep runs scans on a thread pool and can publish out of
 * order. One that skips a superseded scan only makes the drain wait, and a
 * superseded answer the client drops is still counted. The client caps its count at the
 * publications it expects, which absorbs a surplus publish while nothing is
 * outstanding, takes one back per `semgrep/rulesRefreshed` for the refresh
 * republish (#3490), expects one more per didSave to a scanner that rescans
 * on save, and keeps both counts across a close and reopen (a scan the closed
 * lifetime was owed counts, dropped or stored). A refresh republish for a
 * path that had received no publication yet when the refresh was notified
 * still counts toward a send (accepted: not observable). A republish that
 * lands after the answer to a later send is waited for, and its (possibly
 * older) content is what the drain then reads (residual, #3490 r1).
 */
export interface AuxPublicationBacklog {
	unpublished: number;
	publishedAtMark: number;
	/**
	 * The notified client's per-path publication count, read at drain;
	 * `undefined` once that client is dead or collected — its backlog no longer
	 * describes the live client, so the binding no longer applies.
	 */
	readPublished: () => number | undefined;
}

type BacklogClient = {
	isAlive?(): boolean;
	getPublicationCountsForPath?(filePath: string): {
		sent: number;
		published: number;
	};
};

/** Capture the backlog from the client the touch notified, at mark time. */
export function captureAuxPublicationBacklog(
	client: BacklogClient | undefined,
	filePath: string,
): AuxPublicationBacklog | undefined {
	const counts = client?.getPublicationCountsForPath?.(filePath);
	if (!client || !counts) return undefined;
	// Weak, so a pending pair never pins a respawned-away client's state.
	const notified = new WeakRef(client);
	return {
		unpublished: Math.max(0, counts.sent - counts.published),
		publishedAtMark: counts.published,
		readPublished: () => {
			const live = notified.deref();
			if (!live || live.isAlive?.() === false) return undefined;
			return live.getPublicationCountsForPath?.(filePath)?.published;
		},
	};
}

/** Has the scanner published past the backlog the pair was marked with? */
export function isAuxBacklogPublished(pair: PendingAuxCoverageEntry): boolean {
	const backlog = pair.backlog;
	if (!backlog) return true;
	const published = backlog.readPublished();
	if (published === undefined) return true;
	return published - backlog.publishedAtMark >= backlog.unpublished;
}

/**
 * Whether a pending pair is past its re-arm TTL and should be retired at the
 * next drain. The TTL anchors on {@link PendingAuxCoverageEntry.lastRearmedAtMs}
 * when present (each successful probe extends the window), else on
 * `markedAtMs`. `nowMs` is injectable so tests are deterministic.
 */
export function isPendingAuxiliaryPastRearmTtl(
	pair: PendingAuxCoverageEntry,
	nowMs: number = Date.now(),
): boolean {
	const anchor = pair.lastRearmedAtMs ?? pair.markedAtMs;
	return nowMs - anchor >= readLateAuxRearmTtlMs();
}

/**
 * Whether a pair may be re-armed again: inside its re-arm TTL and below the
 * re-arm ceiling. The one statement of the bound, shared by every drain branch
 * and by the turn-end hold that re-arms a part the cap cut (#3813).
 */
export function canRearmPendingAuxiliary(
	pair: PendingAuxCoverageEntry,
	nowMs: number = Date.now(),
): boolean {
	return (
		!isPendingAuxiliaryPastRearmTtl(pair, nowMs) &&
		(pair.rearmCount ?? 0) < MAX_LATE_AUX_REARMS
	);
}

/**
 * #6471 (F6): a primary pair is the only thing that can release the blocker its
 * server recorded on the file, because a partial answer retires none. While one
 * is recorded, neither the re-arm count nor the TTL retires the pair. It leaves
 * when an answer concludes, a new mark replaces it, its client is gone, the
 * store evicts it or the session resets.
 */
function isHeldByBlocker(
	pair: PendingAuxCoverageEntry,
	holdsRecordedBlocker: (() => boolean) | undefined,
): boolean {
	return pair.role === "primary" && holdsRecordedBlocker?.() === true;
}

const pending = new BoundedFifoMap<string, PendingAuxCoverageEntry>(
	MAX_PENDING_AUX_ENTRIES,
);

/**
 * #6430: primary and auxiliary pairs a settle drain claimed and is still
 * probing. The pair stays in `pending` (every reader, including the git-guard
 * absorb, still sees it); only a second claim or a turn-end drain skips it.
 * Weak membership has no independent cap and retains no evicted or replaced
 * objects. The call owns its bounded snapshot; every exit clears its claims.
 */
let claimedPairs = new WeakSet<PendingAuxCoverageEntry>();

/**
 * #2168: pairs evicted at the cap have no other retirement record — the
 * drain-time reconciliation in `runtime-turn.ts` never sees them because
 * they are gone before a drain can observe them. Counted here so the
 * consumer can fold them into its per-turn `pairCreated`/retirement sum
 * instead of the pair vanishing uncounted.
 */
let capEvictedCount = 0;

/**
 * #6162: how many late requests a file's server was sent about the held bytes
 * with this hash. Kept per file and server, not on a pair: every session's pair
 * asks the same question. `requestOwedAnswers` (late-answer-drain.ts) is the
 * one writer. Other bytes start at none, and so does a session reset or a server
 * that has answered since (`answerSerial`).
 */
const lateRequests = new BoundedFifoMap<
	string,
	{
		readonly hash: string;
		readonly count: number;
		/** The server's latest answer when the request was counted. */
		readonly answerSerial: number;
	}
>(MAX_PENDING_AUX_ENTRIES);

/** The identity of a late request: the file and server, whichever session waits. */
export function lateRequestKey(filePath: string, serverId: string): string {
	return pairKey(filePath, serverId);
}

/**
 * The requests with no answer about these bytes. Any answer the server gave
 * since the last one ends its silence, whichever session or reader looks. By
 * serial, not by time: an answer and a request can share a millisecond, and a
 * later send clears the answer's time.
 */
export function lateRequestsSent(
	key: string,
	hash: string,
	answerSerial = 0,
): number {
	const sent = lateRequests.get(key);
	if (sent?.hash !== hash) return 0;
	return answerSerial > sent.answerSerial ? 0 : sent.count;
}

export function setLateRequestsSent(
	key: string,
	hash: string,
	count: number,
	answerSerial = 0,
): void {
	lateRequests.set(key, { hash, count, answerSerial });
}

/**
 * #6206: the one place an entry enters the map. Frozen, so a caller holding
 * a peeked or drained entry cannot change the stored record; a write moves
 * the key to the newest position and counts what the cap evicted.
 */
function storeEntry(key: string, entry: PendingAuxCoverageEntry): void {
	pending.delete(key);
	if (pending.size >= MAX_PENDING_AUX_ENTRIES) evictOnePair();
	pending.set(key, Object.freeze(entry));
}

/**
 * Is a missing answer from this pair a gap? Not once it told a finding, and
 * not when no answer may ever come (#6094).
 */
export function owesAnswer(pair: PendingAuxCoverageEntry): boolean {
	return pair.toldKeys === undefined && !pair.noAnswerDue;
}

/**
 * Was a finished answer of this pair delivered? It is not polled again. Both
 * fields: a part told while its check runs has no time, and a changed text read
 * by a touch with no session has a time and nothing told.
 */
export function hasDeliveredAnswer(pair: PendingAuxCoverageEntry): boolean {
	return pair.deliveredAnswerAtMs !== undefined && pair.toldKeys !== undefined;
}

/**
 * #6745: when the question a publication answers was asked: the latest one
 * asked before it, or the latest of all when no publication is named. Every
 * reader that compares a time with the pair's question asks here. `markedAtMs`
 * alone is the baseline of what was told ({@link hasNewerLatePublication}): an
 * untold answer to the first of two questions must still be told. A mark newer
 * than `askedAgainAtMs` is a later question, about newer text.
 */
export function questionAskedAt(
	pair: PendingAuxCoverageEntry,
	publishedAt = Number.POSITIVE_INFINITY,
): number {
	const again = pair.askedAgainAtMs ?? 0;
	return again > pair.markedAtMs && publishedAt > again
		? again
		: pair.markedAtMs;
}

/**
 * #6745: ask the pair's question again at `askedAtMs`. The one writer of the
 * question's time, and the wait's limit starts again with it. A question not
 * later than the pair's own returns the same pair: checks run side by side and
 * the older one can end last. After a clock set back, the pair keeps its later
 * time, so an answer reads as not given yet and is never taken for a newer one.
 */
function askAgain(
	pair: PendingAuxCoverageEntry,
	askedAtMs: number,
): PendingAuxCoverageEntry {
	if (askedAtMs <= questionAskedAt(pair)) return pair;
	return clonePendingPair(pair, () => ({
		...pair,
		askedAgainAtMs: askedAtMs,
		lastRearmedAtMs: Math.max(pair.lastRearmedAtMs ?? 0, askedAtMs),
	}));
}

/** #6094: the keys of the rows a language server's answer tells the agent. */
export function primaryFindingKeys(
	diags: readonly LSPDiagnostic[],
	filePath: string,
): string[] {
	return convertLspDiagnostics(
		demoteEnvironmentGapDiagnostics([...diags], { filePath }),
		filePath,
	).map(lateFindingKey);
}

/** The one eviction at the cap; see the file's "Bounds". */
function evictOnePair(): void {
	const pairs = [...pending.values()];
	const pair =
		pairs.find(
			(candidate) =>
				!candidate.carried &&
				!candidate.toldKeys?.size &&
				(candidate.noAnswerDue || candidate.toldKeys),
		) ?? pairs[0];
	if (!pair) return;
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	pending.delete(key);
	capEvictedCount += 1;
	if (pair.role !== "primary" || !(owesAnswer(pair) || pair.carried)) return;
	incrementDegradationCount({
		kind: "late-primary-pair-evicted",
		subject: `late-primary:${pair.serverId}`,
		reason:
			"the pair cap evicted a primary with an answer still owed or untold",
	});
}

/**
 * #6094 r4 (EHS3J), #6427 C3.1: the identity axis. A pair is owned by its
 * producing session, so the key partitions by that session whenever the
 * producer supplies one; two sessions collecting the same file/server
 * before the late answer keep separate entries (own baseline, backlog,
 * and re-arm budget) instead of the later mark overwriting the earlier
 * session's ownership. A pair marked with no session has the empty partition,
 * and exists only while no session holds the file ({@link heldBySessions}).
 */
function pairKey(
	filePath: string,
	serverId: string,
	sessionId?: string,
): string {
	return `${normalizeEphemeralMapKey(filePath)}\u0000${serverId}\u0000${sessionId ?? ""}`;
}

/**
 * #6094: the pairs of this file and server that name a session. A touch with
 * no session id (a cascade neighbour, a sweep, a sync-only send) speaks for no
 * conversation: nobody is recorded as told by it. While a session holds the
 * file it moves that session's pair and makes none of its own, so one finding
 * has one pair per conversation. With none held it leaves one pair without an
 * owner; the first session that marks the file takes it over, and until then
 * the first session to read it is told.
 */
function heldBySessions(
	filePath: string,
	serverId: string,
): [string, PendingAuxCoverageEntry][] {
	const prefix = pairKey(filePath, serverId);
	return [...pending].filter(
		([key]) => key !== prefix && key.startsWith(prefix),
	);
}

/**
 * Mark (or re-arm) one file's pending auxiliary coverage for `serverIds`.
 * An existing pair keeps its ORIGINAL `markedAtMs`; only genuinely new pairs
 * stamp the current time. Insertion order updates on re-mark so a re-armed
 * pair is not the next one evicted at the cap.
 *
 * `rearmedAtMs` is the turn-end consumer's re-arm form: it stamps
 * `lastRearmedAtMs` (the TTL anchor) WITHOUT moving the freshness baseline,
 * so each successful probe extends the wait window while the delivery gate
 * keeps comparing mtimes against the original mark. The producer form (no
 * `rearmedAtMs`) marks a NEWER revision, so it resets any prior re-arm stamp
 * along with the baseline — the new pair's TTL starts from its own mark.
 */
export function markPendingAuxiliaryCoverage(
	filePath: string,
	serverIds: readonly string[],
	markedAtMs: number = Date.now(),
	rearmedAtMs?: number,
	rearmCount?: number,
	backlog?: AuxPublicationBacklog,
	role?: PendingLateRole,
	sessionId?: string,
	noAnswerDue?: boolean,
	told?: DeliveredLateAnswer,
	/** When the text the server holds last changed. */
	textChangedAtMs?: number,
	/** #6645 r6: the touching caller's saved and silent intent. */
	intent?: PendingOpenIntent,
	/** #6645 r6: this touch already opened the document on the server. */
	served?: boolean,
): void {
	for (const serverId of serverIds) {
		const key = pairKey(filePath, serverId, sessionId);
		const held = sessionId ? [] : heldBySessions(filePath, serverId);
		if (held.length > 0) {
			for (const [heldKey, pair] of held) {
				const owedSince = pair.deliveredAnswerAtMs ?? pair.markedAtMs;
				// What was told before the text changed is not told for this text.
				const textChanged =
					textChangedAtMs !== undefined && textChangedAtMs > owedSince;
				// An answer it received changes nothing for them: the server's
				// publication is still untold there.
				if (told && !textChanged) continue;
				// An older send than the one that session marked moves nothing.
				if (markedAtMs <= pair.markedAtMs) continue;
				const {
					backlog: _backlog,
					noAnswerDue: _due,
					lastRearmedAtMs: _rearmed,
					rearmCount: _count,
					deliveredAnswerAtMs: _delivered,
					intent: _intent,
					toldKeys,
					...rest
				} = pair;
				const mergedIntent = intentForPair(pair, intent, served === true);
				const entry: PendingAuxCoverageEntry = {
					...rest,
					...(toldKeys && !textChanged && { toldKeys }),
					markedAtMs,
					// The mark passes the changed file's time, and what this touch
					// read is still untold there (#6528 V1).
					...(told && { deliveredAnswerAtMs: owedSince }),
					...(mergedIntent && { intent: mergedIntent }),
					...(backlog && { backlog }),
					...(noAnswerDue && { noAnswerDue }),
				};
				if (served === true) updatePairHeld(entry, { served: true });
				storeEntry(heldKey, entry);
			}
			continue;
		}
		const unowned = sessionId
			? pending.get(pairKey(filePath, serverId))
			: undefined;
		if (unowned) pending.delete(pairKey(filePath, serverId));
		const existing = pending.get(key) ?? unowned;
		if (existing) {
			// #2027 review: bump the freshness baseline on producer re-mark. A
			// newer touch means the auxiliary is scanning a NEWER revision;
			// keeping the original baseline would make every post-baseline mtime
			// read as stale, permanently dropping current-revision findings.
			// A re-arm form never moves the baseline — only the TTL anchor.
			// #3482: the backlog travels with the baseline.
			const mergedIntent = intentForPair(existing, intent, served === true);
			const nowServed = rearmedAtMs === undefined && served === true;
			const entry =
				rearmedAtMs === undefined
					? askAgain(
							withDelivered(
								{
									filePath,
									serverId,
									markedAtMs,
									...((role ?? existing.role)
										? { role: role ?? existing.role }
										: {}),
									...((sessionId ?? existing.sessionId)
										? { sessionId: sessionId ?? existing.sessionId }
										: {}),
									...(mergedIntent && { intent: mergedIntent }),
									...(backlog && { backlog }),
									...(noAnswerDue && { noAnswerDue }),
									...(existing.carried && { carried: existing.carried }),
								},
								told,
							),
							questionAskedAt(existing),
						)
					: clonePendingPair(existing, () => ({
							filePath,
							serverId,
							...(existing.role ? { role: existing.role } : {}),
							...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
							...(mergedIntent && { intent: mergedIntent }),
							markedAtMs: existing.markedAtMs,
							lastRearmedAtMs: rearmedAtMs,
							rearmCount: rearmCount ?? (existing.rearmCount ?? 0) + 1,
							...(existing.noAnswerDue && { noAnswerDue: true }),
							...(existing.backlog && { backlog: existing.backlog }),
						}));
			if (nowServed) updatePairHeld(entry, { served: true });
			storeEntry(key, entry);
			continue;
		}
		const entry =
			rearmedAtMs === undefined
				? withDelivered(
						{
							filePath,
							serverId,
							markedAtMs,
							...(role ? { role } : {}),
							...(sessionId ? { sessionId } : {}),
							...(intent && { intent }),
							...(backlog && { backlog }),
							...(noAnswerDue && { noAnswerDue }),
						},
						told,
					)
				: {
						filePath,
						serverId,
						...(role ? { role } : {}),
						...(sessionId ? { sessionId } : {}),
						...(intent && { intent }),
						markedAtMs,
						lastRearmedAtMs: rearmedAtMs,
						rearmCount: rearmCount ?? 1,
						...(backlog && { backlog }),
					};
		if (served === true) updatePairHeld(entry, { served: true });
		storeEntry(key, entry);
	}
}

/**
 * Re-arm a drained pair while carrying its ceiling count and backlog across
 * the drain. The baseline never moves here, a stale verdict included (#3482:
 * a refreshed baseline absorbed an external edit, so an older queued scan
 * that published later passed both gates). Only a producer re-mark moves it.
 */
export function rearmPendingAuxiliaryCoverage(
	pair: PendingAuxCoverageEntry,
	rearmedAtMs: number = Date.now(),
): boolean {
	return rearmEntry(pair, rearmedAtMs);
}

/**
 * The re-arm write. CR ETUrf: same object-identity rule as restore and
 * clear. A producer re-mark during the drain's probe await (or before a
 * #3813 hold settles) created a distinct replacement at this key; keep it
 * intact instead of charging the drained pair's rearmCount onto it. Role,
 * producing session, baseline and backlog travel with the pair (CR: a
 * drained primary pair re-armed without them read as an auxiliary pair of
 * no session); `delivered` moves the #6206 watermark.
 */
function rearmEntry(
	pair: PendingAuxCoverageEntry,
	rearmedAtMs: number,
	delivered?: DeliveredLateAnswer,
): boolean {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	const existing = pending.get(key);
	if (existing !== undefined && existing !== pair) return false;
	const base = withDelivered(pair, delivered);
	storeEntry(
		key,
		clonePendingPair(base, () => ({
			...base,
			lastRearmedAtMs: rearmedAtMs,
			rearmCount: (pair.rearmCount ?? 0) + 1,
		})),
	);
	return true;
}

/**
 * #6512 V5: a scan that ended with nothing published owes no answer, but its
 * publish can still be on the way (our event loop was busy past the settle
 * wait). Kept so that publish is delivered; the empty `toldKeys` keeps it from
 * ever being told as a missing answer. The receipt is counted already, so no
 * backlog travels with it.
 */
export function markUnpublishedScan(
	filePath: string,
	serverId: string,
	markedAtMs: number,
	sessionId: string | undefined,
): void {
	storeEntry(pairKey(filePath, serverId, sessionId), {
		filePath,
		serverId,
		markedAtMs,
		...(sessionId && { sessionId }),
		noAnswerDue: true,
	});
}

/**
 * #6094 producer form for a primary pair. Same store, same baseline rules as
 * the auxiliary form; only the role differs, so the turn-end drain and the
 * commit-gate absorb read one population.
 */
export function markPendingLatePrimaryCoverage(
	filePath: string,
	serverIds: readonly string[],
	markedAtMs: number = Date.now(),
	backlog?: AuxPublicationBacklog,
	sessionId?: string,
	noAnswerDue?: boolean,
	told?: DeliveredLateAnswer,
	textChangedAtMs?: number,
	intent?: PendingOpenIntent,
	served?: boolean,
): void {
	markPendingAuxiliaryCoverage(
		filePath,
		serverIds,
		markedAtMs,
		undefined,
		undefined,
		backlog,
		"primary",
		sessionId,
		noAnswerDue,
		told,
		textChangedAtMs,
		intent,
		served,
	);
}

/**
 * #6745: another file's edit asked this server about `filePath`, and the
 * cascade ended without an answer that is newer than the edit. The bytes of
 * `filePath` did not change, so the question is the one a pair already there
 * waits on: that pair keeps its baseline, or an error published between the
 * two questions, and told to nobody, would be lost. Only its time limit starts
 * again. `textChangedAtMs` past its mark means the pair is about other bytes,
 * and a new one replaces it.
 *
 * No answer is due: the run said "not covered", and a dependent the edit did
 * not affect is often never published again.
 */
export function oweDependentAnswer(
	filePath: string,
	serverId: string,
	askedAtMs: number,
	sessionId: string | undefined,
	textChangedAtMs?: number,
): void {
	// A session's own pair already stands for a question that names none.
	if (!sessionId && heldBySessions(filePath, serverId).length > 0) return;
	const key = pairKey(filePath, serverId, sessionId);
	const unowned = pairKey(filePath, serverId);
	const existing = pending.get(key) ?? pending.get(unowned);
	pending.delete(unowned);
	const fresh: PendingAuxCoverageEntry = {
		filePath,
		serverId,
		role: "primary",
		markedAtMs: askedAtMs,
		...(sessionId && { sessionId }),
		noAnswerDue: true,
	};
	if (existing === undefined) {
		storeEntry(key, fresh);
		return;
	}
	const textChanged =
		freshnessFromMtime({
			mtimeMs: textChangedAtMs,
			referenceMs: existing.markedAtMs,
		}).verdict === "stale";
	const asked = askAgain(existing, askedAtMs);
	storeEntry(
		key,
		textChanged
			? askAgain(fresh, questionAskedAt(existing))
			: clonePendingPair(asked, () => ({
					...asked,
					...(sessionId && { sessionId }),
					...(asked !== existing && { rearmCount: 0 }),
				})),
	);
}

/**
 * #6745: an edit asked about `filePath` again, and its cascade told the answer
 * in time. A pair an earlier edit left keeps waiting for the answer that
 * releases its blocker; without the new time, the error the cascade just told
 * reads as older than this edit. No pair, nothing owed.
 */
export function dependentAnswered(
	filePath: string,
	askedAtMs: number,
	sessionId: string | undefined,
): void {
	const file = normalizeEphemeralMapKey(filePath);
	// Collected first: storing a pair again puts it last in the map.
	const asked = [...pending].filter(
		([, pair]) =>
			pair.role === "primary" &&
			(pair.sessionId ?? sessionId) === sessionId &&
			normalizeEphemeralMapKey(pair.filePath) === file,
	);
	for (const [key, pair] of asked) storeEntry(key, askAgain(pair, askedAtMs));
}

/**
 * #6094: the client is about to clear its answer for this file, because new
 * text goes out. Keep what it published and nobody was told on the pair: a
 * server that does not publish an unchanged set again never repeats it. Every
 * session's pair is read, because a sync-only send names no session. With
 * nothing newer published, findings kept from an earlier edit stay.
 */
export function carryUntoldFindings(
	filePath: string,
	serverId: string,
	diags: readonly LSPDiagnostic[],
	publishedAt: number | undefined,
): void {
	const file = normalizeEphemeralMapKey(filePath);
	const pairs = [...pending].filter(
		([, pair]) =>
			pair.role === "primary" &&
			pair.serverId === serverId &&
			normalizeEphemeralMapKey(pair.filePath) === file &&
			hasNewerLatePublication(pair, publishedAt),
	);
	for (const [key, pair] of pairs) {
		const { carried: _older, ...rest } = pair;
		const untold = diags.filter((d) =>
			primaryFindingKeys([d], filePath).some((key) => !pair.toldKeys?.has(key)),
		);
		storeEntry(
			key,
			clonePendingPair(pair, () => ({
				...rest,
				...(untold.length > 0 && { carried: untold }),
			})),
		);
	}
}

/**
 * #6094: the primary pairs whose answer is still owed (none delivered yet),
 * without draining. A delivered blocker's kept pair (#6206) is not pending:
 * it waits only for the answer that releases it. Test seam: production
 * reads {@link peekLatePrimaryPairsToSettle}.
 */
export function peekPendingLatePrimaryCoverage(): PendingAuxCoverageEntry[] {
	return [...pending.values()].filter(
		(pair) => pair.role === "primary" && !hasDeliveredAnswer(pair),
	);
}

/**
 * Every primary pair a newer answer can settle, without draining: the
 * pending ones and (#6206) the delivered blockers kept for their release.
 * With `includeAuxiliary` (#3897, the
 * commit-gate absorb) every auxiliary pair too. Turn end still owns delivery.
 */
export function peekLatePrimaryPairsToSettle(
	includeAuxiliary = false,
): PendingAuxCoverageEntry[] {
	return [...pending.values()].filter(
		(pair) => includeAuxiliary || pair.role === "primary",
	);
}

/**
 * Read-only check: is this (file, server) pair currently pending late
 * delivery? #2324 F2: Gate B's "has this server EVER published for this
 * file" answer goes stale the moment a later touch's aux-grace wait finds
 * the server silent for the CURRENT content — a pending pair is exactly
 * that signal, so a caller deciding whether to skip a fallback runner can
 * tell "published, still current" from "published once, silent now" without
 * draining or mutating the store.
 */
export function hasPendingAuxiliaryCoverage(
	filePath: string,
	serverId: string,
	sessionId?: string,
): boolean {
	return (
		pending.has(pairKey(filePath, serverId, sessionId)) ||
		(!sessionId && heldBySessions(filePath, serverId).length > 0)
	);
}

/**
 * #6430 r7 F1: is this exact pair object still the stored entry? A clean
 * absorb may clear the key and a producer may re-mark the same key during the
 * settle probe await, so a saved answer has authority only while its claimed
 * object is still stored.
 */
export function isStoredPendingAuxiliaryPair(
	pair: PendingAuxCoverageEntry,
): boolean {
	return (
		pending.get(pairKey(pair.filePath, pair.serverId, pair.sessionId)) === pair
	);
}

/**
 * Remove one pair after its findings were delivered, or whenever the caller
 * knows it is resolved. Unknown pairs are a no-op.
 */
export function clearPendingAuxiliaryCoverage(
	filePath: string,
	serverId: string,
	sessionId?: string,
): void {
	pending.delete(pairKey(filePath, serverId, sessionId));
}

/**
 * #6094 r4 (EHS3S): put a drained pair back verbatim: same entry, same
 * `rearmCount`, same TTL anchor. This is the foreign turn end's form: it
 * drained the pair only because the drain takes the whole store, and it
 * must neither spend the producing session's re-arm budget nor move its
 * TTL; only the owner's own probes consume those. Retirement stays with
 * the owner's turn end (or the session reset). CR fn: a NEWER pair the
 * producing session marked during the drain's await stays; restoring the
 * drained snapshot over it would resurrect the old baseline and count.
 *
 * @returns whether the pair went back.
 */
function restoreEntry(
	pair: PendingAuxCoverageEntry,
	delivered?: DeliveredLateAnswer,
): boolean {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	const existing = pending.get(key);
	if (existing !== undefined && existing !== pair) return false;
	storeEntry(key, withDelivered(pair, delivered));
	return true;
}

/**
 * #6623: the size cap cut rows from this drained pair's answer. The pair goes
 * back with the answer's rows that are told, so the next reader judges the same
 * answer again and tells the rest. No budget is spent, because the answer is here, and
 * it ends because the rows run out. No watermark moves, and carried findings
 * stay: they are not all told.
 *
 * @returns whether the pair went back.
 */
export function keepCutPair(
	pair: PendingAuxCoverageEntry,
	toldKeys: readonly string[],
): boolean {
	return restoreEntry(
		clonePendingPair(pair, () => ({ ...pair, toldKeys: new Set(toldKeys) })),
	);
}

/**
 * Is this drained pair another session's pair (primary or auxiliary)? The
 * drain takes the whole store, so it holds pairs it may not settle (CR J9,
 * #6427 C3.1: an incumbent's turn end must not deliver a peer's late
 * auxiliary finding to its own agent).
 */
export function isForeignDrainedPair(
	pair: PendingAuxCoverageEntry,
	drainSessionId: string | undefined,
): boolean {
	return (
		pair.sessionId !== undefined &&
		drainSessionId !== undefined &&
		pair.sessionId !== drainSessionId
	);
}

/**
 * #6206: is `publishedAt` an answer this pair has not consumed yet? Newer
 * than the mark, and newer than the answer a kept pair already delivered.
 * The one rule the commit-gate absorb and the turn-end drain both read.
 */
export function hasNewerLatePublication(
	pair: PendingAuxCoverageEntry,
	publishedAt: number | undefined,
): publishedAt is number {
	return (
		publishedAt !== undefined &&
		publishedAt > (pair.deliveredAnswerAtMs ?? pair.markedAtMs)
	);
}

/**
 * What {@link settleDrainedPendingPair} did. `superseded`: a distinct
 * replacement holds the key and was left alone. `stale-scope`: the caller's
 * guard refused the write (the session it drained for was replaced).
 */
export type DrainedPairSettlement =
	| "restored"
	| "rearmed"
	| "kept"
	| "superseded"
	| "expired"
	| "ceiling"
	| "stale-scope";

/**
 * #6206: the one write for a pair the turn-end drain took, after its probe
 * await. It owns the order every drain branch used to repeat (the r7 ETUrf
 * catch branch was a copy that skipped the first step):
 *  1. another session's pair (primary or auxiliary) goes back verbatim,
 *     whatever the probe said: no budget spent, no TTL moved;
 *  2. past the TTL or at the ceiling, nothing is written, unless a recorded
 *     blocker holds a primary pair ({@link isHeldByBlocker}): it is written
 *     with no budget spent and no TTL moved;
 *  3. otherwise the pair is re-armed (no settling answer yet: the probe
 *     failed, nothing newer, unsettled, stale) or, given
 *     `delivered` or an earlier told set, kept with it (#6206, Ea6Y_,
 *     #6471: a primary answer was delivered, so a later publication can tell
 *     the rest or release the gate).
 * Every write decides against the live entry at the key, so a distinct
 * replacement is never overwritten or charged. `guard` wraps only the
 * write, so a refused write reads apart from an expired pair.
 */
export function settleDrainedPendingPair(
	pair: PendingAuxCoverageEntry,
	scope: {
		drainSessionId: string | undefined;
		guard?: ((write: () => boolean) => boolean | undefined) | undefined;
		/** The primary answer this drain delivered. */
		delivered?: DeliveredLateAnswer | undefined;
		nowMs?: number | undefined;
		/**
		 * #6471: does this pair's server have a recorded blocker on this file,
		 * in this pair's session? Asked at the write, after the probe's await.
		 */
		holdsRecordedBlocker?: (() => boolean) | undefined;
	},
): DrainedPairSettlement {
	const guard = scope.guard ?? ((write: () => boolean) => write());
	if (isForeignDrainedPair(pair, scope.drainSessionId)) {
		const restored = guard(() => restoreEntry(pair));
		if (restored === undefined) return "stale-scope";
		return restored ? "restored" : "superseded";
	}
	const nowMs = scope.nowMs ?? Date.now();
	const spent = !canRearmPendingAuxiliary(pair, nowMs);
	if (spent && !isHeldByBlocker(pair, scope.holdsRecordedBlocker)) {
		return isPendingAuxiliaryPastRearmTtl(pair, nowMs) ? "expired" : "ceiling";
	}
	const landed = guard(() =>
		spent
			? restoreEntry(pair, scope.delivered)
			: rearmEntry(pair, nowMs, scope.delivered),
	);
	if (landed === undefined) return "stale-scope";
	if (!landed) return "superseded";
	// A delivered pair stays kept on every later turn end: it owes no
	// answer, so it is never counted as a scanner still scanning.
	return scope.delivered === undefined && pair.toldKeys === undefined
		? "rearmed"
		: "kept";
}

/**
 * #6430: clear the in-flight mark from this call's claimed pairs. The pair
 * stays in the store verbatim; a newer producer mark at the same key was
 * never marked in flight and is untouched. Called once by
 * {@link withPendingPairClaimsAtSettle}'s finally, so every exit releases the
 * same set idempotently.
 */
function releasePendingPairClaims(
	pairs: readonly PendingAuxCoverageEntry[],
): void {
	for (const pair of pairs) claimedPairs.delete(pair);
}

/** Run one settle call's claim lifecycle; the finally releases this call's claims on every exit. */
export function withPendingPairClaimsAtSettle<T>(
	sessionId: string | undefined,
	run: (claimed: readonly PendingAuxCoverageEntry[]) => Promise<T>,
): Promise<T> {
	const claimed = claimPendingAuxiliaryCoverageAtSettle(sessionId);
	return run(claimed).finally(() => releasePendingPairClaims(claimed));
}

/**
 * #6430: apply the settle exit's store order to claimed pairs. Primary pairs
 * stay verbatim (no re-arm budget, no TTL/ceiling check; DESIGN_6094 §3.2)
 * while auxiliary pairs keep #6420's post-drain order through
 * {@link settleDrainedPendingPair}, including retiring a spent pair. Returns
 * how many pairs the store still holds.
 */
export function releaseClaimedSettledPairs(
	pairs: readonly PendingAuxCoverageEntry[],
	nowMs: number = Date.now(),
): { restored: number; restoredPrimary: number } {
	let restored = 0;
	let restoredPrimary = 0;
	for (const pair of pairs) {
		if (
			pending.get(pairKey(pair.filePath, pair.serverId, pair.sessionId)) !==
			pair
		)
			continue;
		if (pair.role === "primary") {
			restored += 1;
			restoredPrimary += 1;
			continue;
		}
		const settled = settleDrainedPendingPair(pair, {
			drainSessionId: undefined,
			nowMs,
		});
		if (settled === "rearmed" || settled === "kept" || settled === "restored") {
			restored += 1;
			continue;
		}
		if (settled === "expired" || settled === "ceiling") {
			pending.delete(pairKey(pair.filePath, pair.serverId, pair.sessionId));
		}
	}
	return { restored, restoredPrimary };
}

/**
 * #6430: auxiliary hand-off consumes the exact settled pair object. A producer
 * re-mark during the probe await allocated a new object at this key and
 * stays. Primary pairs are never consumed at settle (#6430 r9 G1); they are
 * kept watermarked through {@link keepSettledPrimaryPair} when their answer
 * delivered a finding.
 */
export function consumeSettledPendingPair(
	pair: PendingAuxCoverageEntry,
): boolean {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	if (pending.get(key) !== pair) return false;
	return pending.delete(key);
}

/**
 * #6645 r6: the late open sent this document; the pairs it served now start
 * from a later touch's intent alone. Exact stored identity only, so a newer
 * replacement marked during the send keeps its own state.
 */
export function markPendingLatePrimaryServed(
	pairs: readonly PendingAuxCoverageEntry[],
): void {
	for (const pair of pairs) {
		const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
		if (pending.get(key) !== pair || pendingPairServed(pair)) continue;
		updatePairHeld(pair, { served: true });
	}
}

/**
 * #6645 r4/r5: give up an owed primary pair the late open cannot sync, keeping
 * it for turn end or settle to record its gap and tell the agent once. The
 * reason sits on the pair object itself in the weak map; the stored entry is
 * never replaced, so a drain or settle claim holding the exact object still
 * owns it, and a newer touch allocates a fresh pair with no reason.
 */
export function giveUpPendingLatePrimaryPair(
	pair: PendingAuxCoverageEntry,
	reason: string,
): void {
	updatePairHeld(pair, { givenUpReason: reason });
}

/**
 * #6094/#6430: keep a primary pair that settle or the commit gate read,
 * watermarked with the answer it read, without spending the re-arm budget
 * (rearmCount and lastRearmedAtMs stay exactly). An empty answer is kept the
 * same way: the server may still replace it (#6094). Only the exact stored
 * object is updated; a newer producer mark wins by identity.
 */
export function keepSettledPrimaryPair(
	pair: PendingAuxCoverageEntry,
	delivered: DeliveredLateAnswer,
): boolean {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	if (pending.get(key) !== pair) return false;
	storeEntry(key, withDelivered(pair, delivered));
	return true;
}

/**
 * Drain ALL pending pairs (removing them from the store) and return them in
 * insertion order. A pair a settle drain claimed is in flight and stays for
 * that drain's hand-off or release. After its probe await, the consumer writes
 * each pair it does not consume back through {@link settleDrainedPendingPair},
 * which preserves the entry's original `markedAtMs` and stamps
 * `lastRearmedAtMs`.
 */
export function drainPendingAuxiliaryCoverage(): PendingAuxCoverageEntry[] {
	const drained = [...pending.values()].filter(
		(pair) => !claimedPairs.has(pair),
	);
	for (const pair of drained)
		pending.delete(pairKey(pair.filePath, pair.serverId, pair.sessionId));
	return drained;
}

/**
 * #6094/#6430: settlement reads the settling session's pairs (a session-less
 * mark reads as the settling session's) in place and marks them in flight;
 * a foreign session's pair stays for its owner. Nothing leaves the store here:
 * the hand-off consumes an auxiliary pair only after its part reaches the host
 * or it settles clean, while a primary pair stays in place, watermarked with
 * the answer it read.
 */
function claimPendingAuxiliaryCoverageAtSettle(
	sessionId?: string,
): PendingAuxCoverageEntry[] {
	const claimed = [...pending.values()].filter(
		(pair) =>
			!claimedPairs.has(pair) &&
			(pair.sessionId === undefined || pair.sessionId === sessionId),
	);
	for (const pair of claimed) claimedPairs.add(pair);
	return claimed;
}

/** Current pending pair count for bounded reconciliation telemetry. */
export function pendingAuxiliaryCoverageSize(): number {
	return pending.size;
}

/** Test seam: how many pairs one live settle call currently holds in flight. */
export function pendingAuxiliaryCoverageClaimCountForTests(): number {
	return [...pending.values()].filter((pair) => claimedPairs.has(pair)).length;
}

/**
 * Drain (read and reset) the cap-eviction count accumulated since the last
 * drain. Mirrors {@link drainPendingAuxiliaryCoverage}'s consume-once shape
 * so the turn-end consumer can fold evictions that happened between two
 * turn ends into its reconciliation sum exactly once, never accumulating
 * across turns.
 */
export function drainPendingAuxCapEvictedCount(): number {
	const count = capEvictedCount;
	capEvictedCount = 0;
	return count;
}

/**
 * #2324 R2-A: (file) -> the timestamp of the LAST time the ast-grep napi
 * fallback actually evaluated rules for it, as Gate B's runner
 * (`clients/dispatch/runners/ast-grep-napi.ts`). This is the cross-module
 * hand-off the aux-grace wait (`clients/lsp/index.ts`) needs to avoid
 * marking a pending late-auxiliary pair for a file napi ALREADY delivered
 * for on THIS touch.
 *
 * Ordering is why a synchronous clear-on-napi-run cannot do this job: the
 * wait that decides whether to mark a pair runs for up to ~1800ms (its own
 * grace budget) AFTER napi's Gate-B check, which is a single map lookup.
 * Clearing at napi's run start (or end) races the mark and reliably loses —
 * the mark, if any, has not been written yet. The wait itself is the only
 * place that knows the outcome, so it is the one that must consult this
 * store and skip marking, not the runner that must guess at the wait's
 * future decision.
 *
 * Bounded like the pending-pair store itself; oldest evicted first.
 */
export const MAX_NAPI_COVERAGE_ENTRIES = 50;
const napiFallbackCoverage = new BoundedFifoMap<string, number>(
	MAX_NAPI_COVERAGE_ENTRIES,
);

/** Record that napi actually evaluated rules for `filePath` at `atMs`. */
export function recordNapiFallbackCoverage(
	filePath: string,
	atMs: number = Date.now(),
): void {
	const key = normalizeEphemeralMapKey(filePath);
	napiFallbackCoverage.delete(key);
	napiFallbackCoverage.set(key, atMs);
}

/**
 * Did napi cover `filePath` at or after `sinceMs`? The aux-grace wait passes
 * its own `waitStartedAt` baseline so a STALE coverage record from an
 * earlier touch (napi ran for a PREVIOUS revision) cannot suppress marking a
 * pair this touch's silent server genuinely needs delivered later.
 */
export function napiFallbackCoveredSince(
	filePath: string,
	sinceMs: number,
): boolean {
	const ts = napiFallbackCoverage.get(normalizeEphemeralMapKey(filePath));
	return ts !== undefined && ts >= sinceMs;
}

/** Test-only reset for the napi-coverage hand-off. */
export function resetNapiFallbackCoverageForTests(): void {
	napiFallbackCoverage.clear();
}

/**
 * Session-boundary clear (#1635): pending baselines are unreachable after
 * reset (the generation-stamped keys no longer match any active session).
 * #6745: a resumed session is not told what these pairs waited for, so the
 * reset says how many primaries had answered nothing, or nothing told.
 */
export function resetPendingAuxiliaryCoverage(): void {
	const unanswered = [...pending.values()].filter(
		(pair) =>
			pair.role === "primary" &&
			(pair.carried !== undefined ||
				(pair.toldKeys === undefined &&
					pair.deliveredAnswerAtMs === undefined)),
	).length;
	if (unanswered > 0)
		logLatency({
			type: "phase",
			toolName: "session_start",
			phase: "late_primary_pairs_dropped",
			filePath: "",
			durationMs: 0,
			metadata: { count: unanswered },
		});
	pending.clear();
	claimedPairs = new WeakSet();
	pairHeld = new WeakMap();
	capEvictedCount = 0;
	napiFallbackCoverage.clear();
	lateRequests.clear();
}
