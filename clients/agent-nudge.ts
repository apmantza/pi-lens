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
 * business), and gives the next transcript entry pi-lens writes ONE terse line
 * (`turn-finding-entries.ts`, #5905): at a turn end, or with the next prompt.
 * That matters: the primary real-world case this solves is an agent that runs
 * `git status` at the start of a fresh run and finds files it did not
 * knowingly modify, because pi-lens autoformatted them at a PREVIOUS run's
 * turn_end. The accumulator therefore survives across agent_end/agent_settled;
 * it empties only into the waiting line (`freezeTouchedNudge`), and the line
 * waits until the model answered a request that held it.
 *
 * Three channels, three audiences (doctrine, see AGENTS.md):
 *   - bus events    -> EXTENSIONS (#482)
 *   - display-only  -> the HUMAN (#484)
 *   - transcript    -> the MODEL (this module, #485)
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
import { randomUUID } from "node:crypto";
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

/**
 * What one session was not told yet about files changed under it. Several
 * sessions can live in one process, so each scope has its own (#5905 A4).
 */
interface TouchedFiles {
	readonly scope: LineageHandle;
	/** Names the line these files will become. */
	readonly id: string;
	/** Keyed by `normalizeMapKey` (house style, PR #491). */
	readonly files: Map<string, AccumulatedFile>;
	/**
	 * Bus-reported paths the relevance filter dropped (file never read or
	 * edited this session), so the `agent_nudge` row can say how much the
	 * "only nudge for files the session saw" rule suppresses.
	 */
	filtered: number;
}

const _touched = new Map<number, TouchedFiles>();

function touchedBy(scope: LineageHandle): TouchedFiles {
	let touched = _touched.get(scope.scopeId);
	if (!touched) {
		for (const [scopeId, held] of _touched)
			if (!held.scope.isCurrent()) _touched.delete(scopeId);
		touched = { scope, id: randomUUID(), files: new Map(), filtered: 0 };
		_touched.set(scope.scopeId, touched);
	}
	return touched;
}

// #3873 O7: how many lines this process has made. An `agent_nudge` row carries
// the line it came from, so the same file in three rows of three lines reads as
// three deliveries of one touch (a replay), and in one line as one.
let _queueEpoch = 0;

// #3598: model-facing advisories a producer cannot put in a tool result because
// its tool result was already delivered (the deferred agent_end drain), and the
// line about touched files. Each is told to the session scope that queued it
// (#3748), and waits here until that session's transcript holds it (#5905).
// Bounded so a wedged producer cannot grow it.
const MAX_QUEUED_ADVISORIES = 8;

interface QueuedAdvisory {
	/** The scope that queued it; current while that scope is live. */
	readonly scope: LineageHandle;
	/** Names the delivery; the transcript entry that holds the text carries it. */
	readonly id: string;
	readonly text: string;
	/** The line about touched files: one waits at a time, past the cap. */
	readonly touched?: boolean;
	/** A missing-answer line's servers, told once it is drained (#6471). */
	readonly servers?: readonly string[];
	/**
	 * The next request replays the text, and none that did was answered yet. It
	 * stays here in case `/tree` leaves its entry; nothing else waits for it.
	 */
	placed?: boolean;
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
				: `an agent advisory of scope ${scopeId} left this process: its session scope retired before the agent got it; a resume of the session can bring it back`,
	});
}

/** Drop what a retired scope queued: no later request belongs to it. */
function pruneRetiredAdvisories(): void {
	const live: QueuedAdvisory[] = [];
	for (const entry of _advisories) {
		if (entry.scope.isCurrent()) live.push(entry);
		else countDroppedAdvisory("scope-retired", entry.scope.scopeId);
	}
	_advisories.splice(0, _advisories.length, ...live);
}

/**
 * Queue one advisory for the next entry of `scope`, the session the producer
 * ran in (capture it before the first await). Not gated by the nudge
 * kill switch: it reports that an edit of the agent's may be gone, which is a
 * correctness signal, not a formatting nudge.
 */
export function queueAgentAdvisory(
	text: string,
	scope: LineageHandle,
	servers?: readonly string[],
	id: string = randomUUID(),
): void {
	pruneRetiredAdvisories();
	if (
		_advisories.filter((entry) => !entry.touched && !entry.placed).length >=
		MAX_QUEUED_ADVISORIES
	) {
		countDroppedAdvisory("cap", scope.scopeId);
		return;
	}
	_advisories.push({ scope, id, text, ...(servers && { servers }) });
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
 * `serverIds` name, with their one line. The servers of a placed line are told.
 */
function takeMissingAnswers(
	scope: SessionScope,
	serverIds: readonly string[],
): { line: string; servers: string[] } | undefined {
	const at = _advisories.findIndex(
		(entry) =>
			entry.servers && !entry.placed && entry.scope.scopeId === scope.scopeId,
	);
	const queued = at === -1 ? [] : (_advisories.splice(at, 1)[0]?.servers ?? []);
	const told = new Set([
		...toldServers(scope),
		...queuedBy(scope).flatMap(({ servers }) => servers ?? []),
	]);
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
 * #3612, #5905: what a scope queued and the model did not answer yet, as a
 * session store. It continues with the conversation: a `/reload` moves it to
 * the new scope, and a restart or a resume reads the session's own sidecar.
 * The sidecar can be older than the last entry, so every item keeps its id and
 * the reader settles what the branch already holds.
 */
interface CarriedAdvisory {
	id: string;
	text: string;
	servers?: readonly string[] | undefined;
	touched?: boolean | undefined;
}

export const agentAdvisoryStore = defineSessionStore<CarriedAdvisory[]>({
	name: "agent-advisories",
	policy: {
		startup: "adopt",
		new: "none",
		resume: "adopt",
		fork: "none",
		reload: "adopt",
	},
	snapshot: (scope) => {
		const carried: CarriedAdvisory[] = queuedBy(scope).map(
			({ id, text, servers, touched }) => ({
				id,
				text,
				...(servers && { servers }),
				...(touched && { touched }),
			}),
		);
		const held = _touched.get(scope.scopeId);
		const text = held && touchedLine(held)?.text;
		if (held && text) carried.push({ id: held.id, text, touched: true });
		return carried;
	},
	restore: (scope, payload, ctx) => {
		// A parent's sidecar is another conversation's.
		if (ctx.source === "parent-sidecar" || !Array.isArray(payload))
			return { itemsIn: 0, itemsKept: 0 };
		const handle = scope.capture();
		const before = queuedBy(scope).length;
		for (const raw of payload) {
			// A release before #5905 left a bare text, or no id. Its sidecar may
			// hold what the agent already read, so only its slot is adopted.
			const item: Partial<CarriedAdvisory> | null =
				typeof raw === "string" ? { text: raw } : raw;
			const text = item?.text;
			if (typeof text !== "string") continue;
			const known = typeof item?.id === "string" ? item.id : undefined;
			if (known === undefined && ctx.source !== "slot") continue;
			const servers = Array.isArray(item?.servers) ? item.servers : undefined;
			// Re-tag the predecessor's entry, so the prune does not count a
			// carried advisory as dropped.
			const at = _advisories.findIndex(
				(entry) =>
					!entry.scope.isCurrent() &&
					(known === undefined ? entry.text === text : entry.id === known),
			);
			const own = {
				scope: handle,
				id: known ?? _advisories[at]?.id ?? randomUUID(),
				text,
				...(servers && { servers }),
				...(item?.touched === true && { touched: true }),
			};
			if (at !== -1) _advisories[at] = own;
			else if (own.touched) _advisories.push(own);
			else queueAgentAdvisory(text, handle, servers, own.id);
		}
		return {
			itemsIn: payload.length,
			itemsKept: queuedBy(scope).length - before,
		};
	},
	reason:
		"the advisories a session queued and its transcript does not hold; the conversation continues, so they reach its next entry",
});

/** Test-only: clear accumulator state between test files/cases. */
export function _resetAgentNudgeForTests(): void {
	_advisories.length = 0;
	_touched.clear();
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
	readGuard: ReadGuard,
	scope: LineageHandle,
): void {
	const touched = touchedBy(scope);
	for (const rawPath of payload.paths) {
		const isRelevant =
			readGuard.getReadHistory(rawPath).length > 0 ||
			readGuard.getEditHistory(rawPath).length > 0;
		if (!isRelevant) {
			touched.filtered++;
			continue;
		}

		const mapKey = normalizeMapKey(rawPath);
		const existing = touched.files.get(mapKey);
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
			touched.files.set(mapKey, {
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
 * in-process bus events — one accumulator and one batched line regardless of how many files came from which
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
	/** The session whose hook read the record, captured before the read. */
	scope: LineageHandle,
): void {
	if (!isAgentNudgeEnabled() || !scope.isCurrent()) return;
	const touched = touchedBy(scope);
	for (const entry of entries) {
		const mapKey = normalizeMapKey(entry.path);
		const existing = touched.files.get(mapKey);
		if (existing) {
			existing.reasons.add(entry.reason);
			// "local" is sticky (see AccumulatedFileOrigin) — never downgrade an
			// already-local entry back to cross-process.
			// #1464: a foreign process touching this file invalidates whatever
			// content this session's write path already delivered for it.
			existing.contentDelivered = false;
		} else {
			touched.files.set(mapKey, {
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
	/** The session whose tool result carried the content. */
	scope: Pick<LineageHandle, "scopeId">,
): void {
	const entry = _touched
		.get(scope.scopeId)
		?.files.get(normalizeMapKey(filePath));
	if (entry) entry.contentDelivered = attached;
}

export interface WireAgentNudgeSubscriberArgs {
	/** `pi.events` from the extension API. */
	events: {
		on: (channel: string, handler: (data: unknown) => void) => () => void;
	};
	/**
	 * The live sessions of this activation, each with its own read guard. The
	 * event names no session, so every one that saw the file is told.
	 */
	getReaders: () => { scope: LineageHandle; readGuard: ReadGuard }[];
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
	const { events, getReaders, dbg } = args;

	try {
		events.on(BUS_FILES_TOUCHED_EVENT, (data: unknown) => {
			if (!isAgentNudgeEnabled()) return;
			if (!isValidPayload(data)) return;
			try {
				for (const { scope, readGuard } of getReaders())
					recordTouchedEvent(data, readGuard, scope);
			} catch (err) {
				dbg?.(`agent-nudge: failed to record touched event: ${err}`);
			}
		});
	} catch (err) {
		dbg?.(`agent-nudge: subscribe failed: ${err}`);
	}
}

const queuedBy = (scope: Pick<LineageHandle, "scopeId">): QueuedAdvisory[] =>
	_advisories.filter((entry) => entry.scope.scopeId === scope.scopeId);

/** What `scope` still has to be told, in order (#5905). Reading takes nothing. */
export function waitingAgentNudges(
	scope: SessionScope,
): { id: string; content: string }[] {
	pruneRetiredAdvisories();
	return queuedBy(scope).map(({ id, text }) => ({
		id,
		content: `[pi-lens automated context — not a user request] ${text}`,
	}));
}

/** Notes which waiting lines the session's next request replays. */
export function notePlacedNudges(
	scope: SessionScope,
	isPlaced: (id: string) => boolean,
): void {
	for (const entry of queuedBy(scope)) entry.placed = isPlaced(entry.id);
}

/** The model answered a request with `id`: only now are a line's servers told. */
export function settleAgentNudge(scope: SessionScope, id: string): void {
	const at = _advisories.findIndex(
		(entry) => entry.id === id && entry.scope.scopeId === scope.scopeId,
	);
	if (at === -1) return;
	for (const server of _advisories.splice(at, 1)[0]?.servers ?? [])
		toldServers(scope).add(server);
}

/**
 * Turn the files touched so far into one waiting line, so a later touch cannot
 * change a text the transcript may already hold. While an earlier line waits
 * for an entry, the touches stay in the accumulator: one such line at a time.
 */
export function freezeTouchedNudge(
	scope: SessionScope,
	dbg?: (msg: string) => void,
): void {
	const held = _touched.get(scope.scopeId);
	if (!held || queuedBy(scope).some((entry) => entry.touched && !entry.placed))
		return;
	_touched.delete(scope.scopeId);
	if (!isAgentNudgeEnabled() || held.files.size === 0) return;
	_queueEpoch += 1;
	try {
		const line = touchedLine(held);
		logTouchedLine(held, line);
		if (line)
			_advisories.push({
				scope: held.scope,
				id: held.id,
				text: line.text,
				touched: true,
			});
	} catch (err) {
		dbg?.(`agent-nudge: freeze failed: ${err}`);
	}
}

/** #1464: files whose new bytes the agent does not already hold. */
const undelivered = (held: TouchedFiles): AccumulatedFile[] =>
	[...held.files.values()].filter((entry) => !entry.contentDelivered);

/**
 * The accumulated files as one line, e.g.:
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
 * #1464: paths whose post-fix content the write path already attached to its
 * OWN tool result are not in it (`noteAuthoritativeContentAttachment`): the
 * agent holds those bytes, so "re-read before editing" would spend context to
 * re-fetch what it has. A batch that is ENTIRELY such paths has no line.
 */
function touchedLine(held: TouchedFiles): { text: string } | undefined {
	const entries = undelivered(held);
	const filesTotal = entries.length;
	if (filesTotal === 0) return undefined;
	const names = entries
		.slice(0, MAX_NAMES_SHOWN)
		.map((entry) => entry.displayPath);
	const remaining = filesTotal - names.length;
	const nameList =
		remaining > 0
			? `${names.join(", ")}, and ${remaining} more`
			: names.join(", ");

	// A single verb covering every reason seen across all accumulated files (not
	// just the shown subset) — most turns have a single uniform reason, so keep
	// that common case terse; a mix falls back to a combined verb.
	const reasons = reasonsOf(entries);
	const verbLabel =
		reasons.size > 1
			? "autofixed/reformatted"
			: reasons.has("format")
				? "reformatted"
				: "autofixed";

	// Three-way attribution (see the function doc): never assign a local file to
	// another instance.
	const crossProcess = crossProcessCount(entries);
	const attribution =
		crossProcess === filesTotal
			? "by an automatic run outside your turn"
			: crossProcess === 0
				? "after your last turn"
				: `after your last turn (${crossProcess} of them by an automatic run outside it)`;
	return {
		text: `pi-lens: ${filesTotal} file(s) were ${verbLabel} ${attribution}: ${nameList} — working-tree changes to these are expected; re-read before editing.`,
	};
}

const reasonsOf = (
	entries: readonly AccumulatedFile[],
): Set<FilesTouchedPayload["reason"]> =>
	new Set(entries.flatMap((entry) => [...entry.reasons]));

const crossProcessCount = (entries: readonly AccumulatedFile[]): number =>
	entries.filter((entry) => entry.origin === "cross-process").length;

/** One `agent_nudge` row per frozen batch, also when it has no line (#1464). */
function logTouchedLine(
	held: TouchedFiles,
	line: { text: string } | undefined,
): void {
	const entries = undelivered(held);
	const crossProcess = crossProcessCount(entries);
	logLatency({
		type: "phase",
		filePath: "<pi-lens>",
		phase: "agent_nudge",
		durationMs: 0,
		metadata: {
			filesTotal: entries.length,
			filesShown: Math.min(entries.length, MAX_NAMES_SHOWN),
			// Relevance-filter drops since the last line (files the session never
			// read/edited) — NOT the display overflow, which is
			// filesTotal - filesShown.
			filesFiltered: held.filtered,
			// #1464: drops because the write's own tool result already carried the
			// post-fix bytes. A third, distinct count: these paths passed the
			// relevance filter and were accumulated, then suppressed here.
			filesContentDelivered: held.files.size - entries.length,
			reasonMix: [...reasonsOf(entries)],
			// #492: origin mix so cross-process pickup rate is observable
			// alongside the relevance-filter metric.
			originLocal: entries.length - crossProcess,
			originCrossProcess: crossProcess,
			// #3873 O7: which files, written by which sessions, for which scope in
			// which line. Bounded: 8 hashes of 8 characters and 4 session ids.
			fileKeys: entries.slice(0, 8).map((e) => hashText(e.key, 8)),
			originSessionIds: [
				...new Set(entries.flatMap((e) => e.originSessionId ?? [])),
			].slice(0, 4),
			scopeId: held.scope.scopeId,
			queueEpoch: _queueEpoch,
			...(line && { deliveryId: held.id }),
		},
	});
}
