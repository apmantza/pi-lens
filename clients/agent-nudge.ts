/**
 * Inline agent nudge for out-of-view file mutations (#485).
 *
 * Autofixes applied DURING a tool call surface in that tool's result — the
 * agent sees those today, and since #1464 the paths whose post-fix bytes
 * actually rode along in that result are dropped from the nudge rather than
 * told to re-read what they already hold (`noteAuthoritativeContentAttachment`
 * below). Everything that lands AFTER the tool result
 * (deferred-cascade autofixes settling at turn_end, quiet-window work (#483),
 * and — later — writes by other extensions once pi-lens consumes bus events)
 * is invisible to the model. This module closes that gap: it subscribes to
 * the `pilens:files:touched` bus event pi-lens itself publishes (#482,
 * clients/bus-publish.ts), accumulates touched paths per turn-gap, filters
 * them down to files the session actually read or edited (the read-guard
 * already tracks this — an untouched file's autoformat is not the agent's
 * business), and injects ONE terse message at the next turn via the same
 * `context`-event channel index.ts already uses for turn-end findings
 * (clients/runtime-context.ts). `context` (`transformContext` in the SDK,
 * dist/core/sdk.js) fires before EVERY provider/LLM call, including the
 * first call of a brand-new `agent_start` run in the same session — not just
 * mid-run turn boundaries. That matters: the primary real-world case this
 * solves is an agent that runs `git status` at the start of a fresh run and
 * finds files it did not knowingly modify, because pi-lens autoformatted
 * them at a PREVIOUS run's turn_end. The accumulator therefore survives
 * across agent_end/agent_settled — it is only ever cleared inside
 * `consumeAgentNudge`, i.e. at actual injection time.
 *
 * Three channels, three audiences (doctrine, see AGENTS.md):
 *   - bus events    -> EXTENSIONS (#482)
 *   - display-only  -> the HUMAN (#484)
 *   - context nudge -> the MODEL (this module, #485)
 * One feed (`pilens:files:touched`), three deliveries.
 *
 * Loop-guard alignment with #482: this subscriber is READ-ONLY on the bus —
 * it never calls `publishFilesTouched` (or anything else that emits on the
 * bus). ingest -> nudge can therefore never become ingest -> write -> publish;
 * there is no write side to this module at all, so the origin flag #482
 * defined for its own future consumers has nothing to trip here.
 *
 * `pi.events.on(channel, handler)` is per pi 1.5.0's host types
 * (`dist/core/event-bus.d.ts`; `pi.events` is typed at
 * `dist/core/extensions/types.d.ts`). Subscription is wrapped in try/catch so
 * a host that removes `.on` simply never wires the subscriber — no throw, no
 * behavior change beyond "no nudges".
 */
import type { FilesTouchedPayload } from "./bus-publish.js";
import { incrementDegradationCount } from "./degradation-ledger.js";
import {
	_resetAgentNudgeEnabledForTests,
	isAgentNudgeEnabled,
} from "./env-utils.js";
import { hashText } from "./finding-identity.js";
import { logLatency } from "./latency-logger.js";
import { normalizeMapKey } from "./path-utils.js";
import { resolveLensToolName } from "./tool-config.js";
import type { ReadGuard } from "./read-guard.js";
import {
	defineSessionStore,
	type LineageHandle,
	type SessionScope,
	scopeCell,
} from "./session-scope.js";

const BUS_FILES_TOUCHED_EVENT = "pilens:files:touched";
const MAX_NAMES_SHOWN = 5;

/**
 * Provenance of an accumulated file (#492).
 *
 * "local" — this process's own in-process bus reported the touch (the
 * original #485 path). "cross-process" — the file was first learned about
 * from the shared `recent-touches.json` record (clients/recent-touches.ts),
 * written by ANOTHER pi-lens instance (a parent or a subagent child).
 *
 * Merge rule when the SAME file is seen via both channels (e.g. a bus event
 * arrives for a file that was already recorded via the cross-process feed,
 * or vice versa): the entry reads as "local", never "cross-process" or a
 * split/dual state. Rationale — once this session's own bus has reported a
 * touch, the session already knows about it firsthand and the local wording
 * ("after your last turn") is the more precise, more actionable framing;
 * "cross-process" framing exists specifically to explain otherwise-
 * unexplained working-tree drift, which no longer applies once the local
 * feed has also seen it. In code: "local" is sticky — once set, a later
 * cross-process report for the same file never downgrades it back.
 */
type AccumulatedFileOrigin = "local" | "cross-process";

interface AccumulatedFile {
	/** The accumulator key (`normalizeMapKey` form), for the `agent_nudge` row's hash (#3873). */
	key: string;
	/** Original (non-normalized) path, for display. First-seen form wins. */
	displayPath: string;
	/** The pi session that wrote a cross-process touch, when its record named one (#3873). */
	originSessionId?: string;
	reasons: Set<FilesTouchedPayload["reason"]>;
	origin: AccumulatedFileOrigin;
	/**
	 * #1464: the write that produced this touch also handed the agent the full
	 * post-fix bytes in its OWN tool result, so a "re-read before editing"
	 * nudge would be telling the agent to re-fetch what it already holds. Set
	 * by `noteAuthoritativeContentAttachment`; cleared by every later touch of
	 * the same path, because the delivered bytes are stale the moment the file
	 * changes again.
	 */
	contentDelivered: boolean;
}

// Module-level accumulator: one process/session, so a plain map keyed via
// normalizeMapKey (house style — every map/set key in this module MUST go
// through it; a hand-rolled replace() is the exact trap that cost two red CI
// rounds on #458's reconcile tests, PR #491) is sufficient. Cleared ONLY
// inside consumeAgentNudge() (i.e. only at actual injection into a `context`
// call) — deliberately NOT tied to turn_start/agent_end/agent_settled, so
// entries accumulated during run A's turn_end survive until run B's first
// `context` call in the same session (the cross-run `git status` case).
const _touched = new Map<string, AccumulatedFile>();

// Count of bus-reported paths dropped by the relevance filter (file never
// read/edited this session) since the last consume — drained alongside the
// accumulator so the `agent_nudge` phase can report how much the filter
// actually suppresses, which is the metric that validates (or indicts) the
// "only nudge for files the session saw" rule.
let _relevanceFilteredCount = 0;

// #3873 O7: how many non-empty queue drains this process has made. An
// `agent_nudge` row carries the drain it came from, so the same file in three
// rows of three drains reads as three deliveries of one touch (a replay), and
// in one drain as one.
let _queueEpoch = 0;

// #3598: model-facing advisories a producer cannot put in a tool result because
// its tool result was already delivered (the deferred agent_end drain). Same
// `context` channel as `_touched`, but drained per session scope (#3748): the
// queue is process-global while sessions are not, so an untagged advisory was
// delivered to, or drained by, whichever session's `context` call came first.
// Bounded so a wedged producer cannot grow it.
const MAX_QUEUED_ADVISORIES = 8;

interface QueuedAdvisory {
	/** The scope that queued it; current while that scope is live. */
	readonly scope: LineageHandle;
	readonly text: string;
	/** A missing-answer line's servers, told once it is drained (#6471). */
	readonly servers?: readonly string[];
}

const _advisories: QueuedAdvisory[] = [];

/** One counted row per distinct (why, scope) a queued advisory never reached the model. */
function countDroppedAdvisory(
	why: "cap" | "scope-retired",
	scopeId: number,
): void {
	incrementDegradationCount({
		kind: "agent-advisory-dropped",
		subject: `${why}:${scopeId}`,
		reason:
			why === "cap"
				? `an agent advisory of scope ${scopeId} was dropped: ${MAX_QUEUED_ADVISORIES} were already queued`
				: `an agent advisory of scope ${scopeId} was dropped: its session scope retired before its next context call`,
	});
}

/** Drop what a retired scope queued: no later `context` call belongs to it. */
function pruneRetiredAdvisories(): void {
	const live: QueuedAdvisory[] = [];
	for (const entry of _advisories) {
		if (entry.scope.isCurrent()) live.push(entry);
		else countDroppedAdvisory("scope-retired", entry.scope.scopeId);
	}
	_advisories.splice(0, _advisories.length, ...live);
}

/**
 * Queue one advisory for the next `context` call of `scope`, the session the
 * producer ran in (capture it before the first await). Not gated by the nudge
 * kill switch: it reports that an edit of the agent's may be gone, which is a
 * correctness signal, not a formatting nudge.
 */
export function queueAgentAdvisory(
	text: string,
	scope: LineageHandle,
	servers?: readonly string[],
): void {
	pruneRetiredAdvisories();
	if (_advisories.length >= MAX_QUEUED_ADVISORIES) {
		countDroppedAdvisory("cap", scope.scopeId);
		return;
	}
	_advisories.push({ scope, text, ...(servers && { servers }) });
}

const TOLD_CELL = "late-answer-missing-told";

const toldServers = (scope: SessionScope): Set<string> =>
	scopeCell(scope, TOLD_CELL, () => new Set<string>()) as Set<string>;

/** The delivered ids only: a line still queued or lost leaves them untold. */
defineSessionStore<string[]>({
	name: TOLD_CELL,
	policy: {
		startup: "adopt",
		new: "none",
		resume: "adopt",
		fork: "none",
		reload: "adopt",
	},
	snapshot: (scope) => [...toldServers(scope)],
	restore: (scope, payload, ctx) => {
		// A parent's sidecar is another conversation's.
		if (ctx.source === "parent-sidecar" || !Array.isArray(payload))
			return { itemsIn: 0, itemsKept: 0 };
		const told = toldServers(scope);
		const before = told.size;
		for (const serverId of payload)
			if (typeof serverId === "string") told.add(serverId);
		return { itemsIn: payload.length, itemsKept: told.size - before };
	},
	reason:
		"the servers whose missing answer the agent was already told about, so each is named once",
});

/**
 * Take the scope's queued line, if any, and return the untold servers it and
 * `serverIds` name, with their one line.
 */
function takeMissingAnswers(
	scope: SessionScope,
	serverIds: readonly string[],
): { line: string; servers: string[] } | undefined {
	const at = _advisories.findIndex(
		(entry) => entry.servers && entry.scope.scopeId === scope.scopeId,
	);
	const queued = at === -1 ? [] : (_advisories.splice(at, 1)[0]?.servers ?? []);
	const told = toldServers(scope);
	const servers = [...new Set([...queued, ...serverIds])].filter(
		(id) => !told.has(id),
	);
	if (servers.length === 0) return undefined;
	const line = `No current answer from ${servers.join(", ")}: diagnostics coverage of the latest edits is incomplete, not clean.`;
	return { line, servers };
}

/** The line for a delivery the caller makes now, so its servers count as told. */
export function claimMissingAnswerLine(
	scope: SessionScope,
	serverIds: readonly string[],
): string | undefined {
	const missing = takeMissingAnswers(scope, serverIds);
	for (const id of missing?.servers ?? []) toldServers(scope).add(id);
	return missing?.line;
}

/** Carry the line on the next message the session gets; never a turn of its own. */
export function queueMissingAnswerLine(
	scope: SessionScope,
	serverIds: readonly string[],
): void {
	const missing = takeMissingAnswers(scope, serverIds);
	if (missing)
		queueAgentAdvisory(missing.line, scope.capture(), missing.servers);
}

/**
 * #5108: the advisory for a check that outlived the wait for it and withheld
 * blockers (`PipelineResult.withheldBlockerLine`). One template for both
 * writers: the host-bound continuation in `index.ts` and the inner-bound one in
 * `handleToolResult`. At most five lines; the rest are counted.
 */
export type WithheldAdvisoryBound = "host-deadline" | "inner-analysis-bound";

export function buildWithheldAdvisory(
	toolName: string | undefined,
	budgetMs: number,
	notices: readonly string[],
	bound: WithheldAdvisoryBound,
): string {
	const displayToolName =
		(toolName === undefined
			? undefined
			: resolveLensToolName(toolName, "pi")) ?? "tool";
	const more = notices.length > 5 ? `\n+${notices.length - 5} more` : "";
	const fired =
		bound === "host-deadline"
			? `the host stopped waiting (${budgetMs}ms)`
			: `the inner ${budgetMs}ms analysis bound fired`;
	return `pi-lens's check of this ${displayToolName} call was still running when ${fired} and was abandoned, so its tool result showed none of this:\n${notices.slice(0, 5).join("\n")}${more}`;
}

/**
 * #3612: a scope's undelivered advisories, as a session store. A `/reload`
 * continues the conversation under a new scope, so they move to it; every
 * other start leaves them to the session that queued them (#3748).
 */
type CarriedAdvisory = string | { text: string; servers: readonly string[] };

export const agentAdvisoryStore = defineSessionStore<CarriedAdvisory[]>({
	name: "agent-advisories",
	policy: {
		startup: "none",
		new: "none",
		resume: "none",
		fork: "none",
		reload: "adopt",
	},
	snapshot: (scope) => {
		const carried: CarriedAdvisory[] = [];
		for (const { scope: owner, text, servers } of _advisories)
			if (owner.scopeId === scope.scopeId)
				carried.push(servers ? { text, servers } : text);
		return carried;
	},
	restore: (scope, payload, ctx) => {
		// Only the slot is the queue as the predecessor's shutdown left it; a
		// sidecar is a past turn's, whose advisories may have been delivered.
		if (ctx.source !== "slot" || !Array.isArray(payload))
			return { itemsIn: 0, itemsKept: 0 };
		const handle = scope.capture();
		const ownCount = () => {
			let count = 0;
			for (const entry of _advisories)
				if (entry.scope.scopeId === scope.scopeId) count += 1;
			return count;
		};
		const before = ownCount();
		for (const item of payload) {
			const text = typeof item === "string" ? item : item?.text;
			if (typeof text !== "string") continue;
			const servers = Array.isArray(item?.servers) ? item.servers : undefined;
			// Re-tag the predecessor's entry, so the prune does not count a
			// carried advisory as dropped.
			const at = _advisories.findIndex(
				(entry) => !entry.scope.isCurrent() && entry.text === text,
			);
			if (at === -1) queueAgentAdvisory(text, handle, servers);
			else
				_advisories[at] = {
					scope: handle,
					text,
					...(servers && { servers }),
				};
		}
		return { itemsIn: payload.length, itemsKept: ownCount() - before };
	},
	reason:
		"the advisories a session queued and has not seen; a reload keeps the conversation, so they reach its next context call",
});

/** Test-only: clear accumulator state between test files/cases. */
export function _resetAgentNudgeForTests(): void {
	_advisories.length = 0;
	_touched.clear();
	_relevanceFilteredCount = 0;
	_queueEpoch = 0;
	_resetAgentNudgeEnabledForTests();
}

// --- Kill switch: `isAgentNudgeEnabled` in env-utils.ts, shared with recent-touches.ts (#6166) ---

function isValidPayload(data: unknown): data is FilesTouchedPayload {
	if (!data || typeof data !== "object") return false;
	const p = data as Partial<FilesTouchedPayload>;
	return (
		p.v === 1 &&
		p.source === "pi-lens" &&
		(p.reason === "autofix" || p.reason === "format") &&
		Array.isArray(p.paths)
	);
}

/**
 * Record a `pilens:files:touched` event into the accumulator, filtered to
 * files the session has actually read or edited (read-guard is the source of
 * truth — `getReadHistory`/`getEditHistory` both key internally via
 * `normalizeFilePath`, so either separator form on the incoming bus payload
 * or the guard's stored records resolves to the same record regardless of
 * which form was recorded first).
 */
function recordTouchedEvent(
	payload: FilesTouchedPayload,
	getReadGuard: () => ReadGuard | undefined,
): void {
	const readGuard = getReadGuard();
	if (!readGuard) return;

	for (const rawPath of payload.paths) {
		const isRelevant =
			readGuard.getReadHistory(rawPath).length > 0 ||
			readGuard.getEditHistory(rawPath).length > 0;
		if (!isRelevant) {
			_relevanceFilteredCount++;
			continue;
		}

		const mapKey = normalizeMapKey(rawPath);
		const existing = _touched.get(mapKey);
		if (existing) {
			existing.reasons.add(payload.reason);
			// "local" is sticky — see AccumulatedFileOrigin doc. A file already
			// recorded via the cross-process feed, now also reported by this
			// session's own bus, upgrades to "local".
			existing.origin = "local";
			// #1464: a fresh touch invalidates any content already delivered for
			// this path (the default deferred format at agent_end, a cascade
			// autofix) — those bytes no longer describe the file.
			existing.contentDelivered = false;
		} else {
			_touched.set(mapKey, {
				key: mapKey,
				displayPath: rawPath,
				reasons: new Set([payload.reason]),
				origin: "local",
				contentDelivered: false,
			});
		}
	}
}

/**
 * Feed entries read from the cross-process `recent-touches.json` record
 * (#492, clients/recent-touches.ts) into the SAME accumulator #485 uses for
 * in-process bus events — one accumulator, one `consumeAgentNudge` call, one
 * batched context message regardless of how many files came from which
 * channel.
 *
 * Relevance filtering differs by call site (#492 point 6) and is therefore
 * the CALLER's responsibility, not this function's:
 *   - parent at turn_start: read-guard history FIRST (a parent usually has
 *     one), falling back to recency-only for files it hasn't read (a parent
 *     about to `git commit` needs attribution even for unread files);
 *   - child at session_start: recency + file-existence only (no read
 *     history exists yet this early).
 * `readCrossProcessTouchesForTurnStart` / `...ForSessionStart` in
 * recent-touches.ts already apply their own recency/existence/self-pid
 * filtering before entries reach here — this function does not re-derive
 * relevance, it only merges into the accumulator and marks provenance.
 *
 * Self-exclusion (an entry this process itself published never nudges
 * itself) and path+ts dedup across repeated reads of the record are both
 * handled upstream in recent-touches.ts (pid filter + last-consumed cursor),
 * so entries reaching this function are already the "new, foreign" set.
 */
export function recordCrossProcessTouches(
	entries: Array<{
		path: string;
		reason: FilesTouchedPayload["reason"];
		sessionId?: string;
	}>,
): void {
	if (!isAgentNudgeEnabled()) return;
	for (const entry of entries) {
		const mapKey = normalizeMapKey(entry.path);
		const existing = _touched.get(mapKey);
		if (existing) {
			existing.reasons.add(entry.reason);
			// "local" is sticky (see AccumulatedFileOrigin) — never downgrade an
			// already-local entry back to cross-process.
			// #1464: a foreign process touching this file invalidates whatever
			// content this session's write path already delivered for it.
			existing.contentDelivered = false;
		} else {
			_touched.set(mapKey, {
				key: mapKey,
				displayPath: entry.path,
				...(entry.sessionId !== undefined && {
					originSessionId: entry.sessionId,
				}),
				reasons: new Set([entry.reason]),
				origin: "cross-process",
				contentDelivered: false,
			});
		}
	}
}

/**
 * Record the write path's authoritative-content attachment outcome for one
 * path (#1464).
 *
 * `attached` is the SAME boolean that drove the attachment in
 * `handleToolResult` (clients/runtime-tool-result.ts) — this module never
 * re-derives it from config, byte counts, or the aggregate budget. `true`
 * means the post-fix bytes went out in the write's own tool result and the
 * agent already holds them, so "re-read before editing" is noise. `false` is
 * the size cap and the per-command aggregate budget degrading an attachment
 * to a re-read warning: there the nudge is the whole signal, and calling this
 * with `false` re-arms a path an earlier per-file decision had suppressed
 * (the bash multi-file case, where the outer budget loop overrides the inner
 * per-file "attached").
 *
 * Marks an EXISTING accumulator entry only. `publishFilesTouched` fires
 * synchronously inside the `runPipeline` call this decision belongs to (pi's
 * event bus is a plain `EventEmitter`), so the entry is already there for any
 * path the relevance filter admitted; a path with no entry has nothing to
 * suppress. Deferred-edit autofix at `agent_end` never reaches here — it
 * attaches nothing, so it keeps nudging.
 */
export function noteAuthoritativeContentAttachment(
	filePath: string,
	attached: boolean,
): void {
	const entry = _touched.get(normalizeMapKey(filePath));
	if (entry) entry.contentDelivered = attached;
}

export interface WireAgentNudgeSubscriberArgs {
	/** `pi.events` from the extension API. */
	events: {
		on: (channel: string, handler: (data: unknown) => void) => () => void;
	};
	/** Resolve the live ReadGuard lazily (session-scoped, created on first use). */
	getReadGuard: () => ReadGuard | undefined;
	dbg?: (msg: string) => void;
}

/**
 * Subscribe to `pilens:files:touched` on pi's shared event bus. Called once
 * at extension factory time from index.ts, mirroring `wireBusEmitter`'s
 * placement (clients/bus-publish.ts). Never throws.
 */
export function wireAgentNudgeSubscriber(
	args: WireAgentNudgeSubscriberArgs,
): void {
	const { events, getReadGuard, dbg } = args;

	try {
		events.on(BUS_FILES_TOUCHED_EVENT, (data: unknown) => {
			if (!isAgentNudgeEnabled()) return;
			if (!isValidPayload(data)) return;
			try {
				recordTouchedEvent(data, getReadGuard);
			} catch (err) {
				dbg?.(`agent-nudge: failed to record touched event: ${err}`);
			}
		});
	} catch (err) {
		dbg?.(`agent-nudge: subscribe failed: ${err}`);
	}
}

/**
 * Consume the accumulated touched-file set and produce (at most) one context
 * message, e.g.:
 *   "pi-lens: 2 file(s) were autoformatted after your last turn: a.ts, b.ts —
 *    working-tree changes to these are expected; re-read before editing."
 * The provenance framing ("pi-lens ... expected") matters: the primary pain
 * case is an agent running `git status` (often at the START of a brand-new
 * run/session, not just mid-run) and burning turns investigating diffs it
 * did not knowingly make. Naming pi-lens as the source lets the agent act
 * (re-read, proceed) instead of investigating.
 *
 * #492: attribution is three-way by the batch's origin mix (see
 * AccumulatedFileOrigin) — still ONE message total (never split local vs.
 * cross-process into two separate injections; the agent gets one coherent
 * picture of everything unexplained in the working tree), but the wording
 * must never assign a LOCAL file to another instance:
 *   - all local         → "after your last turn" (the original #485 wording,
 *                         unchanged — verified by the pre-existing #485
 *                         tests);
 *   - all cross-process → "by an automatic run outside your turn";
 *   - mixed             → "after your last turn (N of them by an automatic
 *                         run outside it)" — the base framing stays local
 *                         and the cross-process portion is counted out
 *                         precisely, so no local file is ever misattributed.
 *
 * The cross-process wording names the ACTION, not the process identity. It
 * used to read "by another pi-lens instance (e.g. a subagent's)", which sent
 * agents investigating what other instance was running — the exact behavior
 * this nudge exists to prevent. Which process formatted the file is an
 * implementation detail the reading agent cannot act on; that it was an
 * automatic run outside their turn is the whole actionable content. The
 * origin split stays exact in the telemetry for human debugging.
 *
 * Clears the accumulator ONLY here, on actual injection — never on
 * agent_end/agent_settled/turn_start. Files formatted at the last turn_end of
 * a PREVIOUS run must still nudge at the first turn of the NEXT run in the
 * same session: this function is invoked from the `context` extension event
 * (index.ts), which fires before every provider/LLM call — including the
 * very first call of a fresh `agent_start` — so the accumulator surviving
 * across run boundaries is exactly what makes that cross-run delivery work.
 * Empty accumulator ⇒ returns undefined ⇒ zero bytes injected.
 *
 * #1464: paths whose post-fix content the write path already attached to its
 * OWN tool result are dropped from the batch here (see
 * `noteAuthoritativeContentAttachment`) — the agent holds those bytes, so
 * "re-read before editing" would spend context to re-fetch what it has. A
 * batch that is ENTIRELY such paths injects nothing.
 */
export function consumeAgentNudge(
	dbg?: (msg: string) => void,
	/** The session scope of this `context` call; none drains no advisory. */
	scope?: SessionScope,
): { messages: Array<{ role: "user"; content: string }> } | undefined {
	const touched = consumeTouchedNudge(dbg, scope?.scopeId);
	pruneRetiredAdvisories();
	const own: QueuedAdvisory[] = [];
	const others: QueuedAdvisory[] = [];
	for (const entry of _advisories) {
		(scope && entry.scope.scopeId === scope.scopeId ? own : others).push(entry);
	}
	_advisories.splice(0, _advisories.length, ...others);
	// Handed to the agent here: only now are a line's servers told.
	if (scope)
		for (const entry of own)
			for (const id of entry.servers ?? []) toldServers(scope).add(id);
	const advisories = own.map((entry) => ({
		role: "user" as const,
		content: `[pi-lens automated context — not a user request] ${entry.text}`,
	}));
	const messages = [...(touched?.messages ?? []), ...advisories];
	return messages.length > 0 ? { messages } : undefined;
}

function consumeTouchedNudge(
	dbg?: (msg: string) => void,
	scopeId?: number,
): { messages: Array<{ role: "user"; content: string }> } | undefined {
	const drained = Array.from(_touched.values());
	_touched.clear();
	const filesFiltered = _relevanceFilteredCount;
	_relevanceFilteredCount = 0;

	if (!isAgentNudgeEnabled()) return undefined;
	if (drained.length === 0) return undefined;
	_queueEpoch += 1;

	try {
		// #1464: a write whose post-fix bytes were attached to its own tool
		// result already told the agent everything this nudge would. Drop those
		// paths from the message but keep counting them, so over-suppression is
		// visible in telemetry instead of only in the absence of complaints.
		const entries = drained.filter((e) => !e.contentDelivered);
		const filesContentDelivered = drained.length - entries.length;
		const filesTotal = entries.length;
		const shown = entries.slice(0, MAX_NAMES_SHOWN);
		const remaining = filesTotal - shown.length;

		// Determine a single verb covering every reason seen across all
		// accumulated files (not just the shown subset) — most turns will have
		// a single uniform reason, so keep that common case terse; a mix of
		// autofix + format across the batch falls back to a combined verb.
		const allReasons = new Set<FilesTouchedPayload["reason"]>();
		for (const e of entries) {
			for (const r of e.reasons) allReasons.add(r);
		}
		const verbLabel =
			allReasons.size > 1
				? "autofixed/reformatted"
				: allReasons.has("format")
					? "reformatted"
					: "autofixed";

		const names = shown.map((e) => e.displayPath);
		const nameList =
			remaining > 0
				? `${names.join(", ")}, and ${remaining} more`
				: names.join(", ");

		const crossProcessCount = entries.filter(
			(e) => e.origin === "cross-process",
		).length;
		const localCount = filesTotal - crossProcessCount;

		logLatency({
			type: "phase",
			filePath: "<pi-lens>",
			phase: "agent_nudge",
			durationMs: 0,
			metadata: {
				filesTotal,
				filesShown: shown.length,
				// Relevance-filter drops since the last consume (files the session
				// never read/edited) — NOT the display overflow, which is
				// filesTotal - filesShown.
				filesFiltered,
				// #1464: drops because the write's own tool result already carried
				// the post-fix bytes. A third, distinct count: these paths passed
				// the relevance filter and were accumulated, then suppressed here.
				filesContentDelivered,
				reasonMix: Array.from(allReasons),
				// #492: origin mix so cross-process pickup rate is observable
				// alongside the existing relevance-filter metric.
				originLocal: localCount,
				originCrossProcess: crossProcessCount,
				// #3873 O7: which files, written by which sessions, drained for
				// which scope in which drain. Bounded: 8 hashes of 8 characters
				// and 4 session ids per row.
				fileKeys: entries.slice(0, 8).map((e) => hashText(e.key, 8)),
				originSessionIds: [
					...new Set(
						entries.flatMap((e) =>
							e.originSessionId === undefined ? [] : [e.originSessionId],
						),
					),
				].slice(0, 4),
				scopeId,
				queueEpoch: _queueEpoch,
			},
		});

		// Everything drained was delivered in a write's own tool result — the
		// row above records that it happened, and zero bytes get injected.
		if (filesTotal === 0) return undefined;

		// Three-way attribution (see the function doc): never assign a local
		// file to another instance — a mixed batch keeps the local base framing
		// and calls out the cross-process portion by exact count.
		const attribution =
			localCount === 0
				? "by an automatic run outside your turn"
				: crossProcessCount === 0
					? "after your last turn"
					: `after your last turn (${crossProcessCount} of them by an automatic run outside it)`;
		const message = `pi-lens: ${filesTotal} file(s) were ${verbLabel} ${attribution}: ${nameList} — working-tree changes to these are expected; re-read before editing.`;

		return {
			messages: [
				{
					role: "user",
					content: `[pi-lens automated context — not a user request] ${message}`,
				},
			],
		};
	} catch (err) {
		dbg?.(`agent-nudge: consume failed: ${err}`);
		return undefined;
	}
}
