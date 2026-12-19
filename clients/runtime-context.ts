import type { CacheManager } from "./cache-manager.js";
import type { TurnEndFindingsCache } from "./git-guard.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	joinProvenance,
	provenanceStamp,
	validateAdvisoryProvenance,
	type AdvisoryProvenance,
} from "./advisory-provenance.js";
import type { TestRunnerFindingsCache } from "./project-diagnostics/runner-adapters/runner-findings.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	type LineageHandle,
	type SessionScope,
	scopeCell,
	scopeOfSession,
} from "./session-scope.js";
import {
	readDeliverySlot,
	updateDeliverySlot,
	type StagedTurnEnd,
} from "./turn-end-deliveries.js";
import { logLatency } from "./latency-logger.js";
import { commitTestRunRecord } from "./test-run-record.js";
import {
	resolveLensToolName,
	translateGuidanceToolNames,
	type LensToolHost,
} from "./tool-config.js";

// Exported so the Stop-hook bin strips exactly what these bridges prepend.
export const AUTOMATION_FRAMING =
	"[pi-lens automated check — not a user request] ";

type ContextResult = {
	messages: Array<{ role: "user"; content: string }>;
	/**
	 * #5240: each blocker section a repeat speaks for, in full, for the
	 * retained-injection check (#5532: whatever the repeat renders for it).
	 */
	repeatBodies?: string[];
	/**
	 * #6368 B2: the deferred-runner skip-cause keys a peeking reply carries,
	 * captured so a deferred acknowledgement commits them even if the waiting
	 * notice has expired or been replaced by the time the reply is acknowledged.
	 */
	skipCauses?: string[];
};

/**
 * #5240: opens a turn-end message that repeats blockers the model was already
 * told about. "Historical finding" means the workspace changed since capture,
 * so a repeat must not borrow it.
 */
export const BLOCKER_REPEAT_HEADING =
	"Still unresolved (already reported on an earlier turn, not new):";

/**
 * #5240: a repeat message from its capped blocker text. A repeat of collapsed
 * lines alone (#5532) is just those lines: one line per blocker, as capped.
 */
export function blockerRepeatContent(
	blockers: string,
	pointerOnly: boolean,
): string {
	return pointerOnly ? blockers : `${BLOCKER_REPEAT_HEADING}\n\n${blockers}`;
}

/** #5532: how a blocker past its delivery cap reads; `cappedBlockerLine` builds it. */
export const BLOCKER_CAPPED_MARK = "older blocker still open";

/**
 * #5532: the one line that replaces a capped blocker's section. It names the
 * file and the pull that lists every blocker; the full text stays in
 * `lens_diagnostics` and the commit gate.
 */
export function cappedBlockerLine(displayPath: string): string {
	return `${displayPath}: ${BLOCKER_CAPPED_MARK} (already reported, not new). ${blockerRepeatPointer()}`;
}

/**
 * #5240: the last line of a delivered repeat. The staged blocker text is
 * capped (`capTurnEndMessage`), so the repeat names the pull that lists every
 * blocker. Added when the repeat is rendered, never staged: `repeatBodies` must
 * stay exactly the blocker text for the retained-injection check.
 */
function blockerRepeatPointer(): string {
	const tool = resolveLensToolName("lens_diagnostics", "pi");
	return `Every unresolved 🔴 blocker: ${tool} {source: "session", mode: "all", severity: "error"}`;
}

// #1432 review (S3b): a multi-file bash write can carry hundreds of changed
// paths, one `reasons` entry apiece — logging all of them shrinks the
// smells-rollup tail window (a fixed-size ring) to a handful of these
// records. Cap what this decision row carries; the full list is never
// needed for triage, only "how many and roughly what kind".
const MAX_LOGGED_REASONS = 8;

function boundedReasons(reasons: string[]): string[] {
	if (reasons.length <= MAX_LOGGED_REASONS) return reasons;
	return [
		...reasons.slice(0, MAX_LOGGED_REASONS),
		`+${reasons.length - MAX_LOGGED_REASONS} more`,
	];
}

function logProvenanceDecision(
	validation: ReturnType<typeof validateAdvisoryProvenance>,
	provenance: AdvisoryProvenance | undefined,
	advisoryKind: "turn-end" | "test-findings",
	cwd: string,
): void {
	logLatency({
		type: "phase",
		phase: "advisory_provenance_decision",
		filePath: cwd,
		durationMs: 0,
		metadata: {
			decision: validation.status === "current" ? "current" : "historical",
			reasons: boundedReasons(validation.reasons),
			changedPathCount: validation.changedPathCount,
			provenanceStamp: provenanceStamp(provenance),
			advisoryKind,
		},
	});
}

function historicalPrefix(provenance: AdvisoryProvenance | undefined): string {
	return `Historical finding; workspace changed since capture; re-run to confirm. (${provenanceStamp(provenance)})`;
}

function historicalTestContent(
	content: string,
	provenance?: AdvisoryProvenance,
): string {
	return content.startsWith("[from a prior turn")
		? content
		: `${historicalPrefix(provenance)}\n\n${content}`;
}

function turnEndMessage(
	content: string,
	current: boolean,
	provenance?: AdvisoryProvenance,
): { role: "user"; content: string } {
	return {
		role: "user",
		content: current
			? `${AUTOMATION_FRAMING}Address 🔴 blockers before continuing; ℹ️ advisories are informational only.\n\n${content}`
			: `${AUTOMATION_FRAMING}${historicalPrefix(provenance)}\n\n${content}`,
	};
}

/**
 * #4943: the reader the staged turn-end message is for, or undefined when it
 * is this reader's. One comparison per field: `deliverTo` (the composer's
 * address) against the reader's `address`; without it, the owner `sessionId`
 * against the reader's `sessionId`; a record that names neither is anyone's.
 * A pi request passes its session for both. The MCP host passes its one
 * address for every server process (`deliverTo` must outlive a restart) and
 * its coordinator id as the owner, reassigned at each session start (advisory
 * provenance tells a predecessor's findings apart by it). A reader that passes
 * no session takes every message. A skip records one ledger row per addressee.
 */
function addressedElsewhere(
	data: Partial<TurnEndFindingsCache>,
	sessionId: string | undefined,
	address: string | undefined = sessionId,
): string | undefined {
	if (sessionId === undefined) return undefined;
	const addressee =
		data.deliverTo !== undefined
			? data.deliverTo === address
				? undefined
				: data.deliverTo
			: data.sessionId !== undefined && data.sessionId !== sessionId
				? data.sessionId
				: undefined;
	if (addressee === undefined) return undefined;
	// Once per addressee, not per request: every request of the other session
	// skips the same message until its owner reads it.
	recordDegradationOnce({
		kind: "turn-end-delivery-addressed-elsewhere",
		subject: addressee,
		reason:
			"a staged turn-end message is addressed to another session; it waits for that session's next request",
	});
	return addressee;
}

/**
 * `slot` whole, and after it each paragraph of `persisted` that it lacks. What
 * the record adds is news: the message is then no repeat, which would wait for
 * a new prompt and go untold once no blocker is live.
 */
function withRecordNews(
	slot: StagedTurnEnd,
	persisted: StagedTurnEnd,
): StagedTurnEnd {
	const told = new Set(slot.content.split("\n\n"));
	const news = persisted.content
		.split("\n\n")
		.filter((paragraph) => !told.has(paragraph));
	// #6368 B7: a merged message carries both copies' skip causes, in the
	// slot-then-record order, even when the record adds no news paragraph.
	const slotSkipCauses = slot.skipCauses ?? [];
	const mergedSkipCauses = [
		...slotSkipCauses,
		...(persisted.skipCauses ?? []).filter(
			(cause) => !slotSkipCauses.includes(cause),
		),
	];
	const mergeSkipCauses = (message: StagedTurnEnd): StagedTurnEnd =>
		mergedSkipCauses.length === 0
			? message
			: { ...message, skipCauses: mergedSkipCauses };
	if (news.length === 0) return mergeSkipCauses(slot);
	return mergeSkipCauses({
		...slot,
		content: [slot.content, ...news].join("\n\n"),
		provenance: joinProvenance(slot.provenance, persisted.provenance),
		repeat: undefined,
	});
}

/**
 * #5999 S1: the turn-end message waiting for this reader. `persisted` is the
 * project's record while it is addressed to the reader.
 *
 * The reader's own slot owns the message and is told whole. The record, whoever
 * wrote it last, only adds what the slot lacks: a commit-gate rewrite holds the
 * blockers alone, and may rewrite a message older than the slot's. The two
 * copies are not ordered, so a paragraph the slot already dropped can be told
 * once more; a live one is never lost to the other copy. With no waiting slot
 * the record is the message, as in every release before the slots. A reader
 * with no address has no slot.
 */
export function waitingTurnEnd(
	cacheManager: CacheManager,
	cwd: string,
	sessionId: string | undefined,
	address: string | undefined = sessionId,
):
	| { message: StagedTurnEnd; persisted?: Partial<TurnEndFindingsCache> }
	| undefined {
	const stored = cacheManager.readCache<Partial<TurnEndFindingsCache>>(
		"turn-end-findings",
		cwd,
	);
	const staged =
		address === undefined ? undefined : readDeliverySlot(cwd, address).staged;
	const persisted = stored?.data;
	if (
		!persisted?.content ||
		persisted.consumed === true ||
		addressedElsewhere(persisted, sessionId, address) !== undefined
	)
		return staged && { message: staged };
	const recorded = { ...persisted, content: persisted.content };
	return {
		message: staged ? withRecordNews(staged, recorded) : recorded,
		persisted,
	};
}

const DEFERRED_SKIP_NOTICED = "deferred-runner-skip-noticed";

/**
 * #6145 / #6368 T6: deferred-runner skip lines this session's reading request
 * acknowledged, keyed by runner and cause. Committed from a staged record's
 * `skipCauses` at delivery acknowledgement (`settleWaiting`), never at compose;
 * bounded by the closed runner and cause vocabularies.
 */
export function deferredSkipNoticedOf(scope: SessionScope): Set<string> {
	return scopeCell(
		scope,
		DEFERRED_SKIP_NOTICED,
		() => new Set<string>(),
	) as Set<string>;
}

/** Read the acknowledged skip-cause cell without creating it. */
export function hasDeferredSkipNoticed(
	scope: SessionScope,
	key: string,
): boolean {
	return (
		scopeCell<Set<string>>(scope, DEFERRED_SKIP_NOTICED)?.has(key) === true
	);
}

/**
 * Commit acknowledged skip-cause keys through the scope's own fence. A caller
 * holding a handle captured at staging passes it as `fence`. A retired scope
 * is refused even when the fence was captured after retirement and records
 * one generation-guard stale-write row (#6368 R8-F2).
 */
export function commitDeferredSkipCauses(
	scope: SessionScope,
	keys: readonly string[],
	subject: string,
	fence: LineageHandle = scope.capture(),
): void {
	if (keys.length === 0) return;
	if (!scope.isLive()) {
		// A handle captured after retirement is still current, so the guard's own
		// fence cannot refuse it; record the same bounded stale-write row here.
		recordDegradationOnce({
			kind: "generation-guard-stale-write",
			subject: `runtime-session:${subject}`,
			reason: "write dropped: the session scope is no longer live",
		});
		return;
	}
	fence.guardedWrite(subject, () => {
		const noticed = deferredSkipNoticedOf(scope);
		for (const key of keys)
			if (typeof key === "string" && key.length > 0) noticed.add(key);
	});
}

function addresseeScope(
	runtime: RuntimeCoordinator | undefined,
	sessionId: string | undefined,
	address: string | undefined,
): SessionScope | undefined {
	const key = address ?? sessionId;
	const direct = key === undefined ? undefined : scopeOfSession(key);
	if (direct) return direct;
	if (sessionId !== undefined && sessionId !== address) {
		const bySession = scopeOfSession(sessionId);
		if (bySession) return bySession;
	}
	// The coordinator's own scope owns the primary turn end, the MCP route and
	// a host with no stable session id (the scope's lookup key is role-scoped).
	if (
		runtime &&
		(sessionId === undefined || sessionId === runtime.telemetrySessionId)
	)
		return runtime.sessionScope;
	return undefined;
}

/** Commit acknowledged skip-cause keys through the addressee's scope fence. */
function commitAckSkipCauses(
	skipCauses: readonly string[] | undefined,
	runtime: RuntimeCoordinator | undefined,
	sessionId: string | undefined,
	addressee: string | undefined,
): void {
	if (!skipCauses || skipCauses.length === 0) return;
	const scope = addresseeScope(runtime, sessionId, addressee);
	if (scope)
		commitDeferredSkipCauses(
			scope,
			skipCauses,
			`turn-end:deferred-skip-cause-ack:${addressee ?? sessionId ?? "own"}`,
		);
}

/**
 * Settle a message the reader takes, in the record and in its slot. Both hold
 * for this process even when the slot's file cannot be written
 * (`updateDeliverySlot`), so the reader may deliver it. Taking the message is
 * the acknowledgement that commits any deferred-runner skip causes it carried
 * (`#6368 T6`); a peek and an unread expiry commit nothing. The commit runs
 * only after the record and slot settle, so a throwing write leaves the causes
 * unacknowledged for the retry (#6368 B3).
 */
function settleWaiting(
	cacheManager: CacheManager,
	cwd: string,
	persisted: Partial<TurnEndFindingsCache> | undefined,
	address: string | undefined,
	ack?: {
		skipCauses?: readonly string[] | undefined;
		runtime?: RuntimeCoordinator | undefined;
		sessionId?: string | undefined;
		addressee?: string | undefined;
	},
): void {
	if (persisted) settleStagedTurnEnd(cacheManager, cwd, persisted);
	// A reader that names no session takes any record: the addressee's copy goes.
	const addressee = persisted?.deliverTo ?? address;
	if (addressee !== undefined)
		updateDeliverySlot(cwd, addressee, { staged: undefined });
	commitAckSkipCauses(
		ack?.skipCauses,
		ack?.runtime,
		ack?.sessionId,
		ack?.addressee ?? address,
	);
}

/**
 * Read a turn-end finding without changing its durable delivery state.
 * `sessionId` and `address` name the reader (`addressedElsewhere`).
 */
export function peekTurnEndFindings(
	cacheManager: CacheManager,
	cwd: string,
	runtime?: RuntimeCoordinator,
	logDelivery = false,
	sessionId?: string,
	address?: string,
): ContextResult | undefined {
	const waiting = waitingTurnEnd(cacheManager, cwd, sessionId, address);
	if (!waiting) return;
	const { content, provenance } = waiting.message;
	const validation = validateAdvisoryProvenance(waiting.message, cwd, runtime);
	if (logDelivery)
		logProvenanceDecision(validation, provenance, "turn-end", cwd);
	if (validation.allFilesDeleted) return;
	const skipCauses = waiting.message.skipCauses;
	return {
		messages: [
			turnEndMessage(content, validation.status === "current", provenance),
		],
		...(skipCauses && skipCauses.length > 0
			? { skipCauses: [...skipCauses] }
			: {}),
	};
}

/**
 * #4943: `sessionId` is the reading request's session, and `address` the
 * address a message for it carries (`addressedElsewhere`). A message another
 * session's turn end composed (`deliverTo`), or the blocker text of a record
 * another session owns, is that session's: the read leaves it untouched for
 * that session's next request, and takes this reader's own slot instead
 * (`waitingTurnEnd`, #5999 S1).
 */
export function consumeTurnEndFindings(
	cacheManager: CacheManager,
	cwd: string,
	runtime?: RuntimeCoordinator,
	sessionId?: string,
	address?: string,
	// #5240: a repeat record waits for a request that opens a prompt, and is
	// dropped once the reader's session holds no live blocker; every other
	// reader takes it as any message. pi's context hook says which.
	repeat: { atPromptTail: boolean; blockersLive: boolean } = {
		atPromptTail: true,
		blockersLive: true,
	},
): ContextResult | undefined {
	const waiting = waitingTurnEnd(cacheManager, cwd, sessionId, address);
	if (!waiting) return;
	const { message, persisted } = waiting;
	if (message.repeat === true && !repeat.atPromptTail) return;
	const validation = validateAdvisoryProvenance(message, cwd, runtime);
	logProvenanceDecision(validation, message.provenance, "turn-end", cwd);
	// #6368 B4: a message discarded because every stamped file is gone settles
	// its record and slot without committing the skip causes the model never saw.
	if (validation.allFilesDeleted) {
		settleWaiting(cacheManager, cwd, persisted, address ?? sessionId);
		return;
	}
	settleWaiting(cacheManager, cwd, persisted, address ?? sessionId, {
		skipCauses: message.skipCauses,
		runtime,
		sessionId,
		addressee: address ?? sessionId,
	});
	// Marked, fixed or retired since it was staged: nothing is left to repeat.
	// #5999 S1: not when the coordinator took a new session since (a primary's
	// `/new` empties its blocker store, a live subagent's records included): an
	// emptied store says nothing about the blocker, and the message reads as
	// historical.
	if (
		message.repeat === true &&
		!repeat.blockersLive &&
		!validation.reasons.includes("session-mismatch")
	)
		return;
	const staged = message.content;
	const current = validation.status === "current";
	// #5532: a message of collapsed lines alone is just those lines.
	const onlyCappedLines = staged
		.split("\n\n")
		.every((paragraph) => paragraph.includes(BLOCKER_CAPPED_MARK));
	const lines = (content: string): ContextResult["messages"] => [
		{ role: "user", content: `${AUTOMATION_FRAMING}${content}` },
	];
	// #5532: the one count site. The message reaches the model now, so each
	// blocker it renders within the cap counts: in full toward the cap, as its
	// pointer line toward the cap's one row. A record from before #5532, or an
	// MCP turn end's, lists none.
	if (Array.isArray(message.blockerDeliveries))
		for (const delivery of message.blockerDeliveries)
			runtime?.blockers.recordBlockerDelivery(
				delivery.filePath,
				delivery.shown,
				delivery.displayPath,
			);
	if (message.repeat !== true)
		return {
			messages: onlyCappedLines
				? lines(staged)
				: [turnEndMessage(staged, current, message.provenance)],
		};
	const repeatBodies = Array.isArray(message.repeatBodies)
		? { repeatBodies: message.repeatBodies }
		: {};
	return {
		messages: onlyCappedLines
			? lines(staged)
			: [
					turnEndMessage(
						staged.includes(BLOCKER_CAPPED_MARK)
							? staged
							: `${staged}\n\n${blockerRepeatPointer()}`,
						current,
						message.provenance,
					),
				],
		...repeatBodies,
	};
}

/**
 * A blocker record is also the opt-in commit gate's durable state. Mark the
 * context message consumed without deleting the record; clean/advisory-only
 * records retain the historical consume-and-clear behavior.
 */
function settleStagedTurnEnd(
	cacheManager: CacheManager,
	cwd: string,
	data: Partial<TurnEndFindingsCache>,
): void {
	if (data.hasBlockers === true && typeof data.sessionId === "string") {
		cacheManager.writeCache(
			"turn-end-findings",
			{ ...data, consumed: true },
			cwd,
		);
	} else {
		cacheManager.clearCache("turn-end-findings", cwd);
	}
}

/** Read test findings without consuming them; used by acknowledged IPC delivery. */
export function peekTestFindings(
	cacheManager: CacheManager,
	cwd: string,
	runtime?: RuntimeCoordinator,
	logDelivery = false,
): ContextResult | undefined {
	const findings = cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	);
	if (!findings?.data?.content) return;
	const validation = validateAdvisoryProvenance(findings.data, cwd, runtime);
	if (logDelivery)
		logProvenanceDecision(
			validation,
			findings.data.provenance,
			"test-findings",
			cwd,
		);
	if (validation.allFilesDeleted) return;
	const current = validation.status === "current";
	return {
		messages: [
			{
				role: "user",
				content: current
					? `${AUTOMATION_FRAMING}${testFindingsCurrentPrefix(findings.data.runnerErrorOnly)}\n\n${findings.data.content}`
					: `${AUTOMATION_FRAMING}${historicalTestContent(findings.data.content, findings.data.provenance)}`,
			},
		],
	};
}

/**
 * #2522: a batch made entirely of RUNNER errors (timeout, missing
 * provider/binary — see `TestRunnerFindingsCache.runnerErrorOnly`) is not a
 * failure the agent introduced, so it must not read as a blocker the way a
 * genuine failing test does.
 */
function testFindingsCurrentPrefix(
	runnerErrorOnly: boolean | undefined,
): string {
	return runnerErrorOnly
		? "Test runner could not complete last turn (advisory — not a failure introduced this turn):"
		: "Test failures detected last turn — fix before continuing:";
}

export function consumeTestFindings(
	cacheManager: CacheManager,
	cwd: string,
	runtime?: RuntimeCoordinator,
): ContextResult | undefined {
	const record = cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	);
	if (!record?.data?.content) return;
	const findings = peekTestFindings(cacheManager, cwd, runtime, true);
	if (!findings) return;
	commitTestRunRecord(cacheManager, cwd, { kind: "retire" });
	return findings;
}

/**
 * Complete an acknowledged MCP delivery without re-validating or re-rendering
 * it. #4943: only a message still addressed to the reader that peeked it; one
 * a pi turn end staged since is left for its session.
 */
export function acknowledgeTurnEndFindings(
	cacheManager: CacheManager,
	cwd: string,
	sessionId?: string,
	address?: string,
	runtime?: RuntimeCoordinator,
	capturedSkipCauses?: readonly string[],
): void {
	const waiting = waitingTurnEnd(cacheManager, cwd, sessionId, address);
	if (!waiting) {
		// #6368 B2: the reply already carried these causes; a waiting notice
		// that expired or was replaced before ack must not lose them.
		commitAckSkipCauses(
			capturedSkipCauses,
			runtime,
			sessionId,
			address ?? sessionId,
		);
		return;
	}
	settleWaiting(cacheManager, cwd, waiting.persisted, address ?? sessionId, {
		skipCauses: capturedSkipCauses ?? waiting.message.skipCauses,
		runtime,
		sessionId,
		addressee: address ?? sessionId,
	});
}

export function acknowledgeTestFindings(
	cacheManager: CacheManager,
	cwd: string,
): void {
	const findings = cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	);
	if (!findings?.data?.content) return;
	commitTestRunRecord(cacheManager, cwd, { kind: "retire" });
}

/**
 * #5792: the per-project `session-start-guidance` record. `sessionId` is the
 * session whose full `session_start` wrote it (the coordinator's telemetry
 * id, the same id its requests read as). Absent on every record written
 * before #5792: such a record is the coordinator's (see
 * `consumeSessionStartGuidance`).
 */
export interface SessionStartGuidanceRecord {
	content: string;
	sessionId?: string | undefined;
}

/**
 * Take the guidance the reading session's own `session_start` wrote. `reader`
 * names the request's session (`sessionId`) and the process coordinator's id
 * (`coordinatorId`, the writer's identity): only a declined concurrent
 * secondary reads as a different id, and it never writes guidance. A record
 * stamped for another session is left untouched for that session and
 * recorded once per owner. A record with no stamp (written before #5792) is
 * the coordinator's, since the only writer was its full start; a secondary
 * cannot prove it wrote one. The 30-minute `readCache` age bound refuses a
 * record no session has taken, and a session end or next full start replaces
 * the one record per project, so nothing accumulates (#4943's slot rule).
 */
export function consumeSessionStartGuidance(
	cacheManager: CacheManager,
	cwd: string,
	reader: { sessionId: string; coordinatorId: string },
	host: LensToolHost = "pi",
): ContextResult | undefined {
	const guidance = cacheManager.readCache<SessionStartGuidanceRecord>(
		"session-start-guidance",
		cwd,
	);
	if (!guidance?.data?.content) return;
	const owner = guidance.data.sessionId;
	if (
		owner === undefined
			? reader.sessionId !== reader.coordinatorId
			: owner !== reader.sessionId
	) {
		// Once per owner, not per request: every request of the other session
		// skips the same record until its owner reads it.
		recordDegradationOnce({
			kind: "session-start-guidance-addressed-elsewhere",
			subject: owner ?? "unstamped",
			reason:
				"the staged session-start guidance belongs to another session; it waits for that session's next request",
		});
		return;
	}

	// Consume by writing empty guidance, not by casting `null` into the entry's
	// own type. `writeCache` infers its type parameter from `data`, so the cast
	// bought nothing and claimed the file held a `{ content: string }` when it
	// held JSON `null`. The producer (`runtime-session.ts`) always writes
	// `{ content, sessionId }`, and this reader gates on `data?.content` being
	// non-empty, so an empty string is the same "already consumed" signal with
	// the type the entry actually has. Same idiom as `acknowledgeTestFindings`
	// above.
	cacheManager.writeCache("session-start-guidance", { content: "" }, cwd);

	return {
		messages: [
			{
				role: "user",
				// #2535: the stored guidance names pi tools; MCP agents receive
				// the registry-translated rendering. The stored record keeps
				// its shape — resolution happens here, at delivery.
				content: `[pi-lens automated context — not a user request]\n\n${translateGuidanceToolNames(guidance.data.content, host)}`,
			},
		],
	};
}
