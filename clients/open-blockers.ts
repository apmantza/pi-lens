/**
 * #5905: an inline blocker that is still open stays in front of the agent.
 *
 * Its entry in the transcript (`transcript-delivery.ts`) does that until the
 * entry is no longer replayed: pi compacted it, `/tree` left its branch, or a
 * fork started before it. Then the next prompt brings the blocker back, once,
 * because the reminder is an entry of the same kind. The ledger row itself crosses
 * a fork, a resume and a restart in the session store below.
 *
 * It replaces #5240's repeat, which told the agent again on every prompt.
 */
import { sweepInlineBlockerFreshness } from "./blocker-freshness.js";
import type { BlockerLedger, InlineBlockerRecord } from "./blocker-ledger.js";
import { sweepInlineBlockerPastEof } from "./blocker-past-eof.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import { unconfirmedBlockerNote } from "./finding-delivery-gate.js";
import {
	applyInlineBlockerPolicy,
	type InlineBlockerPolicyOutcome,
} from "./inline-blocker-dispositions.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { toDisplayPath } from "./path-utils.js";
import { blockerReminderContent } from "./runtime-context.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	defineSessionStore,
	scopeCell,
	type SessionScope,
} from "./session-scope.js";
import type { LensToolHost } from "./tool-config.js";
import {
	blockerId,
	type ToldBlocker,
	type TranscriptView,
} from "./transcript-delivery.js";
import { isFields, isListOf, isText } from "./turn-end-deliveries.js";
import { capTurnEndMessage, turnEndKeptChars } from "./turn-end/message-cap.js";

/**
 * #1616 suppressed-bucket rule: a delivery that still has something to say
 * states what a disposition dropped from it, once per delivery. The live and
 * the demoted inline-blocker arms run the same policy stack (#4990), so they
 * share this one wording; `git-guard`'s `TURN_END_BLOCKER_SECTION` parses the
 * live arm's header, which carries it.
 */
export function suppressedByDispositionNote(suppressed: number): string {
	return suppressed > 0
		? ` (suppressed by disposition: ${suppressed} finding(s))`
		: "";
}

/**
 * The one renderer of a live (not demoted) blocker: the turn end's section and
 * the reminder. `told` is what an entry that shows the section records.
 */
export function liveBlockerSection(
	cwd: string,
	blocker: Pick<InlineBlockerRecord, "filePath">,
	policy: InlineBlockerPolicyOutcome & { body: string },
	host: LensToolHost,
): { text: string; told: ToldBlocker } {
	const file = toRunnerDisplayPath(cwd, blocker.filePath);
	const shownPath = toDisplayPath(file);
	// #5784: the gate's sentence for blockers carried without a verdict,
	// indented so `clients/git-guard.ts` parses it as section body. Built from
	// the rows the policy kept (#5788 round 3 R3-3): a row the agent marked is
	// out of the block, so it is out of the note too.
	const note = unconfirmedBlockerNote(policy.keptDiagnostics, shownPath, {
		on: "its latest write",
		host,
	});
	return {
		text: `Unresolved from this turn — ${shownPath}${suppressedByDispositionNote(policy.suppressed)}:\n${policy.body}${note === undefined ? "" : `\n  ${note}`}`,
		told: {
			file,
			id: blockerId(policy.body),
			errors: Math.max(1, policy.kept),
		},
	};
}

/** The session's live blockers, each as the agent would read it now. */
const openSections = (
	runtime: RuntimeCoordinator,
	cwd: string,
	sessionId: string,
) =>
	runtime.blockers
		.getInlineBlockersSnapshot({ sessionId })
		.flatMap((blocker) => {
			if (blocker.stale === true || blocker.policySuppressed === true)
				return [];
			const policy = applyInlineBlockerPolicy(blocker, cwd);
			return policy.body === undefined
				? []
				: [
						liveBlockerSection(
							cwd,
							blocker,
							{ ...policy, body: policy.body },
							"pi",
						),
					];
		});

/**
 * The open blockers of this session that the next request would not replay, as
 * one capped message, or undefined when it replays them all. The sweeps run
 * only when one is missing: a prompt that owes nothing pays the policy pass of
 * the blockers the session holds. A blocker the cap cut is not told: it comes
 * with the next prompt.
 */
export async function openBlockerReminder(args: {
	runtime: RuntimeCoordinator;
	cwd: string;
	sessionId: string;
	transcript: TranscriptView;
	signal: AbortSignal | undefined;
}): Promise<{ content: string; blockers: ToldBlocker[] } | undefined> {
	const { runtime, cwd, sessionId, transcript, signal } = args;
	const missing = () =>
		openSections(runtime, cwd, sessionId).filter(
			({ told }) => !transcript.showsBlocker(told.file, told.id),
		);
	if (missing().length === 0) return undefined;
	sweepInlineBlockerPastEof(runtime, cwd, { sessionId });
	await sweepInlineBlockerFreshness(runtime, cwd, {
		...(signal === undefined ? {} : { signal }),
		sessionId,
	});
	const sections = missing();
	if (sections.length === 0) return undefined;
	const joined = sections.map((section) => section.text).join("\n\n");
	const kept = turnEndKeptChars(joined);
	let end = -"\n\n".length;
	const blockers = sections.flatMap(({ text, told }, index) => {
		end += "\n\n".length + text.length;
		return index === 0 || end <= kept ? [told] : [];
	});
	// @delivery-surface: open-blockers:reminder
	return {
		content: blockerReminderContent(capTurnEndMessage(joined)),
		blockers,
	};
}

/**
 * The blockers the late answers of a settling run add. Called before they are
 * read; the returned function names, after, each blocker they changed. A file
 * whose earlier blocker the transcript does not show stays untold: the late
 * text names the new rows only.
 */
export function lateAnswerBlockers(
	runtime: RuntimeCoordinator,
	{
		cwd,
		sessionId,
		transcript,
	}: { cwd: string; sessionId: string; transcript: TranscriptView },
): () => ToldBlocker[] {
	const open = () =>
		new Map(
			openSections(runtime, cwd, sessionId).map(({ told }) => [
				told.file,
				told,
			]),
		);
	const before = open();
	return () =>
		[...open().values()].filter(({ file, id }) => {
			const earlier = before.get(file)?.id;
			return (
				id !== earlier &&
				(earlier === undefined || transcript.showsBlocker(file, earlier))
			);
		});
}

export const BLOCKER_LEDGER_CELL = "blocker-ledger";

/**
 * Files one hand-off restores, the newest. The cap is applied at the restore,
 * where the session that lost the others can record how many.
 */
const MAX_CARRIED_BLOCKERS = 64;

/** A record with the bytes it judged, which the freshness sweep compares. */
type CarriedBlocker = InlineBlockerRecord &
	Required<
		Pick<InlineBlockerRecord, "recordedAtMs" | "recordedSize" | "recordedHash">
	>;

const ledgerOf = (scope: SessionScope): BlockerLedger | undefined =>
	scopeCell<BlockerLedger>(scope, BLOCKER_LEDGER_CELL);

/** `payload` can be a sidecar's JSON: every field the restore reads. */
function isCarried(value: unknown): value is CarriedBlocker {
	const blocker = value as Partial<CarriedBlocker> | null | undefined;
	return (
		typeof blocker?.filePath === "string" &&
		typeof blocker.summary === "string" &&
		typeof blocker.recordedAtMs === "number" &&
		typeof blocker.recordedSize === "number" &&
		typeof blocker.recordedHash === "string" &&
		Array.isArray(blocker.diagnostics) &&
		blocker.diagnostics.every(
			(item: unknown) =>
				isFields(item) && isText(item.filePath) && isText(item.message),
		) &&
		isListOf(blocker.sources, isText) &&
		isListOf(blocker.lines, (line) => typeof line === "number")
	);
}

/**
 * The session's open blockers. Each crosses with the bytes it judged, so a file
 * edited since then reads as it does in the session that recorded it: the
 * freshness sweep retires the blocker, and the commit gate asks for a check.
 */
defineSessionStore<CarriedBlocker[]>({
	name: "open-blockers",
	policy: {
		startup: "adopt",
		new: "reset",
		resume: "adopt",
		fork: "adopt",
		reload: "adopt",
	},
	snapshot: (scope) =>
		ledgerOf(scope)
			?.getInlineBlockersSnapshot({ sessionId: undefined })
			.filter(
				(blocker) =>
					blocker.stale !== true && blocker.policySuppressed !== true,
			)
			.filter(isCarried) ?? [],
	restore: (scope, payload) => {
		const carried = Array.isArray(payload) ? payload : [];
		const ledger = ledgerOf(scope);
		const readable = carried.filter(isCarried);
		if (readable.length < carried.length)
			recordOwnJsonFault(
				"open-blockers hand-off",
				"wrong-shape",
				new TypeError("a carried blocker is damaged"),
				"the damaged blocker is dropped; every other one is restored",
			);
		const omitted = readable.length - MAX_CARRIED_BLOCKERS;
		if (omitted > 0)
			recordDegradationOnce({
				kind: "open-blockers-hand-off-capped",
				subject: "open-blockers",
				reason: `the newest ${MAX_CARRIED_BLOCKERS} open blockers were restored … and ${omitted} more were left out of this session's list; the commit gate keeps its own record`,
			});
		let itemsKept = 0;
		for (const blocker of readable.slice(-MAX_CARRIED_BLOCKERS)) {
			if (!ledger) break;
			ledger.recordInlineBlockers(
				blocker.filePath,
				blocker.summary,
				undefined,
				blocker.sources,
				blocker.lines,
				{ size: blocker.recordedSize, sha256: blocker.recordedHash },
				blocker.diagnostics,
				undefined,
				blocker.recordedAtMs,
			);
			itemsKept += 1;
		}
		return { itemsIn: carried.length, itemsKept };
	},
	reason:
		"the blockers a conversation left open, which the agent is told again where its transcript no longer shows them",
});
