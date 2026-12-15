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
 * Bounds: at most MAX_PENDING_ENTRIES (file, server) pairs, insertion-order
 * eviction of the OLDEST pair when the cap is exceeded (shape 9 discipline —
 * the axis that grows is the pair count, so that is the axis that is capped).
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
import { normalizeEphemeralMapKey } from "../path-utils.js";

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
	const raw = process.env.PI_LENS_LATE_AUX_REARM_TTL_MS;
	if (raw === undefined) return DEFAULT_LATE_AUX_REARM_TTL_MS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < 0)
		return DEFAULT_LATE_AUX_REARM_TTL_MS;
	return parsed;
}

/**
 * #6094: which population a pending pair belongs to. `"auxiliary"` is the
 * #2001 population (the default, so every existing mark keeps its meaning);
 * `"primary"` is a language server whose empty answer was provisional
 * (progress active, or a `workDoneProgress` trait server's clean answer
 * that a later flycheck publish may supersede). Both populations drain
 * through the ONE turn-end loop and are absorbed by the ONE commit-gate
 * absorb for primary pairs; the role only routes delivery wording and
 * whether the findings record a blocker.
 */
export type PendingLateRole = "auxiliary" | "primary";

export interface PendingAuxCoverageEntry {
	/** Original-spelling file path (display form; keys are normalized internally). */
	filePath: string;
	serverId: string;
	/** #6094: absent reads as `"auxiliary"` (every pre-#6094 mark). */
	role?: PendingLateRole;
	/**
	 * #6094 CR: the producing session (pi session id, the form turn-end
	 * snapshots filter by). A primary pair is delivered and recorded for
	 * this session, never for whichever session's turn end drains first.
	 * Absent on pre-fix marks and on auxiliary scans (whose producers pass
	 * none); consumers fall back to their own session then.
	 */
	sessionId?: string;
	/**
	 * Freshness baseline: the marking touch's entry, before its notify went
	 * out (#3482: never the end of the grace wait, or an edit inside the wait
	 * would predate it). The turn-end gate stats the file against
	 * this timestamp; re-arming preserves it so the baseline never drifts
	 * forward past the content the pending findings describe. Only a NEWER
	 * touch (a producer re-mark for a newer revision) advances it (#2027).
	 */
	markedAtMs: number;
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
	lastRearmedAtMs?: number;
	rearmCount?: number;
	/**
	 * #3482: the scanner's backlog for this path at the mark. A version-less
	 * publish cannot say which revision it scanned, so a re-touch that re-marks
	 * while an older scan is in flight would otherwise let that older publish
	 * through both freshness gates. Absent when the client cannot count.
	 */
	backlog?: AuxPublicationBacklog;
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

const pending = new BoundedFifoMap<string, PendingAuxCoverageEntry>(
	MAX_PENDING_AUX_ENTRIES,
);

/**
 * #2168: pairs evicted at the cap have no other retirement record — the
 * drain-time reconciliation in `runtime-turn.ts` never sees them because
 * they are gone before a drain can observe them. Counted here so the
 * consumer can fold them into its per-turn `pairCreated`/retirement sum
 * instead of the pair vanishing uncounted.
 */
let capEvictedCount = 0;

/**
 * #6094 r4 (EHS3J): the identity axis. A primary pair is owned by its
 * producing session, so the key partitions by that session whenever the
 * producer supplies one; two sessions collecting the same file/server
 * before the late answer keep separate entries (own baseline, backlog,
 * and re-arm budget) instead of the later mark overwriting the earlier
 * session's ownership. Auxiliary marks carry no session and keep the
 * legacy empty partition, so their behaviour is unchanged.
 */
function pairKey(
	filePath: string,
	serverId: string,
	sessionId?: string,
): string {
	return `${normalizeEphemeralMapKey(filePath)}\u0000${serverId}\u0000${sessionId ?? ""}`;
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
): void {
	for (const serverId of serverIds) {
		const key = pairKey(filePath, serverId, sessionId);
		const existing = pending.get(key);
		if (existing) {
			// #2027 review: bump the freshness baseline on producer re-mark. A
			// newer touch means the auxiliary is scanning a NEWER revision;
			// keeping the original baseline would make every post-baseline mtime
			// read as stale, permanently dropping current-revision findings.
			// A re-arm form never moves the baseline — only the TTL anchor.
			// #3482: the backlog travels with the baseline.
			pending.delete(key);
			pending.set(
				key,
				rearmedAtMs === undefined
					? {
							filePath,
							serverId,
							markedAtMs,
							...((role ?? existing.role)
								? { role: role ?? existing.role }
								: {}),
							...((sessionId ?? existing.sessionId)
								? { sessionId: sessionId ?? existing.sessionId }
								: {}),
							...(backlog && { backlog }),
						}
					: {
							filePath,
							serverId,
							...(existing.role ? { role: existing.role } : {}),
							...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
							markedAtMs: existing.markedAtMs,
							lastRearmedAtMs: rearmedAtMs,
							rearmCount: rearmCount ?? (existing.rearmCount ?? 0) + 1,
							...(existing.backlog && { backlog: existing.backlog }),
						},
			);
			continue;
		}
		const evicted = pending.set(
			key,
			rearmedAtMs === undefined
				? {
						filePath,
						serverId,
						markedAtMs,
						...(role ? { role } : {}),
						...(sessionId ? { sessionId } : {}),
						...(backlog && { backlog }),
					}
				: {
						filePath,
						serverId,
						...(role ? { role } : {}),
						...(sessionId ? { sessionId } : {}),
						markedAtMs,
						lastRearmedAtMs: rearmedAtMs,
						rearmCount: rearmCount ?? 1,
						...(backlog && { backlog }),
					},
		);
		capEvictedCount += evicted.length;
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
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	// CR ETUrf: same object-identity rule as restore and clear — a producer
	// re-mark during the drain's probe await (or before a #3813 hold settles)
	// created a distinct replacement at this key. Keep the replacement intact
	// instead of charging the drained pair's rearmCount onto it.
	const existing = pending.get(key);
	if (existing !== undefined && existing !== pair) return false;
	const nextCount = (pair.rearmCount ?? 0) + 1;
	// CR: role and producing session travel with the pair across the drain;
	// a drained primary pair re-armed without them read as an auxiliary pair
	// of no session.
	markPendingAuxiliaryCoverage(
		pair.filePath,
		[pair.serverId],
		pair.markedAtMs,
		rearmedAtMs,
		nextCount,
		pair.backlog,
		pair.role,
		pair.sessionId,
	);
	return true;
}

/**
 * #6094 producer form for a primary pair: a language server whose clean
 * answer was provisional (progress active under its `workDoneProgress`
 * trait, or that trait server's clean answer a later check publish may
 * supersede). Same store, same baseline rules as the auxiliary form —
 * only the role differs, so the turn-end drain and the commit-gate absorb
 * read one population.
 */
export function markPendingLatePrimaryCoverage(
	filePath: string,
	serverIds: readonly string[],
	markedAtMs: number = Date.now(),
	backlog?: AuxPublicationBacklog,
	sessionId?: string,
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
	);
}

/** #6094: the pending primary pairs, without draining (the commit-gate absorb peeks; turn end still owns delivery). */
export function peekPendingLatePrimaryCoverage(): PendingAuxCoverageEntry[] {
	return [...pending.values()].filter((pair) => pair.role === "primary");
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
): boolean {
	return pending.has(pairKey(filePath, serverId));
}

/**
 * Remove one pair after its findings were delivered, or whenever the caller
 * knows it is resolved. Unknown pairs are a no-op.
 */
export function clearPendingAuxiliaryCoverage(
	filePath: string,
	serverId: string,
): void {
	pending.delete(pairKey(filePath, serverId));
}

/**
 * CR ETUrL: remove the pair only when the stored entry is still the exact
 * object the caller judged (object identity, matching
 * {@link restorePendingAuxiliaryPair} and {@link rearmPendingAuxiliaryCoverage}).
 * A producer re-mark during the caller's await allocates a new object — even
 * within the same millisecond — so comparing `markedAtMs` by value would
 * delete that newer pair and lose its late answer.
 *
 * @returns whether an entry was removed.
 */
export function clearPendingAuxiliaryPairIfSame(
	pair: PendingAuxCoverageEntry,
): boolean {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	if (pending.get(key) !== pair) return false;
	return pending.delete(key);
}

/**
 * #6094 r4 (EHS3S): put a drained pair back verbatim — same entry, same
 * `rearmCount`, same TTL anchor. This is the foreign turn end's form: it
 * drained the pair only because the drain takes the whole store, and it
 * must neither spend the producing session's re-arm budget nor move its
 * TTL; only the owner's own probes consume those. Retirement stays with
 * the owner's turn end (or the session reset).
 */
export function restorePendingAuxiliaryPair(
	pair: PendingAuxCoverageEntry,
): void {
	const key = pairKey(pair.filePath, pair.serverId, pair.sessionId);
	// CR fn: the producing session may have re-marked a NEWER pair for this
	// key while the draining turn awaited its probe. Restoring the drained
	// snapshot over it would resurrect the old baseline and re-arm count
	// (the same hazard `clearPendingAuxiliaryPairIfSame` guards on the
	// clear path). Restore only when the key holds no replacement.
	const existing = pending.get(key);
	if (existing !== undefined && existing !== pair) return;
	pending.delete(key);
	const evicted = pending.set(key, pair);
	capEvictedCount += evicted.length;
}

/**
 * Drain ALL pending pairs (removing them from the store) and return them in
 * insertion order. The consumer re-arms the still-waiting subset via
 * {@link markPendingAuxiliaryCoverage}'s `rearmedAtMs` form, which preserves
 * each entry's original `markedAtMs` and stamps `lastRearmedAtMs`.
 */
export function drainPendingAuxiliaryCoverage(): PendingAuxCoverageEntry[] {
	const drained = [...pending.values()];
	pending.clear();
	return drained;
}

/** Current pending pair count for bounded reconciliation telemetry. */
export function pendingAuxiliaryCoverageSize(): number {
	return pending.size;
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
 */
export function resetPendingAuxiliaryCoverage(): void {
	pending.clear();
	capEvictedCount = 0;
	napiFallbackCoverage.clear();
}
