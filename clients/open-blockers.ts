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
import type { CacheManager } from "./cache-manager.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { degradeDemotedFindingBody } from "./demoted-finding-render.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import type { Diagnostic } from "./dispatch/types.js";
import { formatDiagnostics } from "./dispatch/utils/format-utils.js";
import { unconfirmedBlockerNote } from "./finding-delivery-gate.js";
import { hashText } from "./finding-identity.js";
import { recordedBlockerText } from "./git-guard.js";
import {
	applyInlineBlockerPolicy,
	type InlineBlockerPolicyOutcome,
} from "./inline-blocker-dispositions.js";
import { stillUnfixedLine } from "./inline-blocker-fields.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { blockerReminderContent } from "./runtime-context.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	defineSessionStore,
	scopeCell,
	type SessionScope,
} from "./session-scope.js";
import { STALE_LINE_MARKER } from "./stale-marker.js";
import type { LensToolHost } from "./tool-config.js";
import {
	openFindings,
	sectionId,
	splitTold,
	type ToldBlocker,
	toldBlocker,
	type TranscriptView,
} from "./transcript-delivery.js";
import { isFields, isListOf, isText } from "./turn-end-deliveries.js";
import {
	capTurnEndMessage,
	turnEndKeptChars,
	withoutCapMarker,
} from "./turn-end/message-cap.js";
import { showPath, toolBaseDir } from "./path-types.js";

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

/** One file's blockers as one message says them now. */
export interface BlockerSection {
	/** All of them in full: the commit gate's text. */
	whole: string;
	/** The ones the transcript does not show in full, and one line for the rest. */
	text: string;
	/** Some of them are in no replayed text. */
	untold: boolean;
	/** One the short line names is at another line than the agent last read. */
	moved: boolean;
	/** The transcript shows each at its line now, and none that is over. */
	known: boolean;
	/** It carries a note on their status, which no entry's ids record. */
	noted: boolean;
	/** What `sent`, the part of `text` the message cap kept, tells of them. */
	told(sent: string): ToldBlocker;
}

/**
 * The one renderer of a blocker, for the turn end and the reminder. A demoted
 * one comes with its `deadLines`. Without a transcript nothing counts as told.
 */
export function blockerSection(
	cwd: string,
	blocker: Pick<InlineBlockerRecord, "filePath">,
	policy: InlineBlockerPolicyOutcome & { body: string },
	host: LensToolHost,
	transcript: TranscriptView | undefined,
	deadLines?: readonly number[],
): BlockerSection {
	const file = toRunnerDisplayPath(cwd, blocker.filePath);
	const shownPath = showPath(toolBaseDir(cwd), blocker.filePath).toString();
	const owner = { editedFile: blocker.filePath, root: cwd };
	// #5784: the gate's sentence for blockers carried without a verdict,
	// indented so `clients/git-guard.ts` parses it as section body. Built from
	// the rows the policy kept (#5788 round 3 R3-3): a row the agent marked is
	// out of the block, so it is out of the note too.
	const noteOn = (rows: readonly Diagnostic[]) =>
		unconfirmedBlockerNote(rows, shownPath, {
			on: "its latest write",
			host,
		});
	const render = (body: string, rows: readonly Diagnostic[]): string => {
		if (deadLines)
			return demotedBlockerSection(
				cwd,
				blocker,
				{ ...policy, body },
				deadLines,
			);
		// #4483: `body` already says below its rows why nobody knows an age.
		const note = noteOn(rows.map(({ originUnknown: _said, ...d }) => d));
		return `Unresolved from this turn — ${shownPath}${suppressedByDispositionNote(policy.suppressed)}:\n${body}${note === undefined ? "" : `\n  ${note}`}`;
	};
	const { keptDiagnostics } = policy;
	const whole = render(policy.body, keptDiagnostics);
	const noted =
		noteOn(keptDiagnostics.map(({ originUnknown: _said, ...d }) => d)) !==
		undefined;
	const stale = deadLines !== undefined;
	const shown = transcript?.shownFindings(file, stale) ?? [];
	if (keptDiagnostics.length === 0) {
		// A record without rows is one finding, whatever words say it.
		const only = { id: hashText(policy.body), line: "", rows: [""] };
		const { fresh, still, known } = splitTold([only], shown);
		return {
			whole,
			text: known
				? stillUnfixedLine([], blocker.filePath, undefined, ` in ${shownPath}`)
				: whole,
			untold: !known,
			moved: false,
			known,
			noted,
			told: () => toldBlocker("", { file, fresh, still, cut: true, stale }),
		};
	}
	const { fresh, still, known } = splitTold(
		openFindings(keptDiagnostics, owner),
		shown,
	);
	const rowsOf = (findings: readonly { row: Diagnostic }[]) =>
		findings.map(({ row }) => row);
	// #6599: what a message says of the ones the transcript shows in full. Not
	// for a demoted blocker, whose lines are from older bytes.
	const stillLine =
		still.length > 0 && !deadLines
			? stillUnfixedLine(
					rowsOf(still),
					blocker.filePath,
					noteOn(rowsOf(still)),
					` in ${shownPath}`,
				)
			: undefined;
	const text = (): string => {
		if (still.length === 0) return whole;
		if (stillLine !== undefined && fresh.length === 0) return stillLine;
		const body = formatDiagnostics(
			rowsOf(fresh),
			"blocking",
			undefined,
			owner,
		).trim();
		const section = render(body, rowsOf(fresh));
		return stillLine === undefined ? section : `${section}\n${stillLine}`;
	};
	const full = text();
	// The short line names the moved ones first. An entry from before #6599
	// names no line, so none of its findings reads as moved.
	const moved =
		stillLine !== undefined &&
		still.some(({ line, was }) => was !== undefined && was !== line);
	return {
		whole,
		text: full,
		untold: fresh.length > 0,
		moved,
		known,
		noted,
		told: (sent) =>
			toldBlocker(sent, {
				file,
				fresh,
				still,
				stillLine,
				cut: sent.length < full.length,
				stale,
			}),
	};
}

/**
 * The one renderer of a demoted blocker, for the same two callers: the text
 * drops the live wording, and names the lines the file no longer has.
 */
function demotedBlockerSection(
	cwd: string,
	blocker: Pick<InlineBlockerRecord, "filePath">,
	policy: InlineBlockerPolicyOutcome & { body: string },
	deadLines: readonly number[],
): string {
	const file = showPath(toolBaseDir(cwd), blocker.filePath).toString();
	const { body } = degradeDemotedFindingBody(policy.body, { deadLines });
	return `${STALE_LINE_MARKER} ${file}${suppressedByDispositionNote(policy.suppressed)}:\n${body}`;
}

/**
 * The session's blockers, each as the agent would read it now. A demoted one
 * is among them: the commit gate refuses for it too.
 */
const openSections = (
	runtime: RuntimeCoordinator,
	cwd: string,
	sessionId: string,
	transcript?: TranscriptView,
	deadLinesByPath?: ReadonlyMap<string, readonly number[]>,
): BlockerSection[] =>
	runtime.blockers
		.getInlineBlockersSnapshot({ sessionId })
		.flatMap((blocker) => {
			if (blocker.policySuppressed === true) return [];
			const outcome = applyInlineBlockerPolicy(blocker, cwd);
			if (outcome.body === undefined) return [];
			return [
				blockerSection(
					cwd,
					blocker,
					{ ...outcome, body: outcome.body },
					"pi",
					transcript,
					blocker.stale === true
						? (deadLinesByPath?.get(blocker.filePath) ?? [])
						: undefined,
				),
			];
		});

/** What the commit gate's record holds past the inline blockers, one id each. */
export const recordSections = (
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	{ cwd, sessionId }: { cwd: string; sessionId: string },
): { text: string; id: string }[] =>
	recordedBlockerText(
		cacheManager,
		cwd,
		sessionId,
		[
			...runtime.blockers.getInlineBlockersSnapshot({ sessionId }),
			...runtime.blockers.errorsOlderThanSession(sessionId),
		].map((blocker) => blocker.filePath),
	).map((paragraph) => {
		const text = withoutCapMarker(paragraph);
		return { text, id: sectionId(text) };
	});

/**
 * The open blockers of this session that the next request would not replay, or
 * would replay at an old line, as one capped message, or undefined when there
 * are none: the inline
 * blockers, then the rest of what the commit gate refuses for. `alreadyTold`
 * is the text the same prompt delivers anyway. The sweeps run only when an
 * inline blocker is missing: a prompt that owes nothing pays the policy pass of
 * the blockers the session holds. A blocker the cap cut is not told: it comes
 * with the next prompt.
 */
export async function openBlockerReminder(args: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	cwd: string;
	sessionId: string;
	scope: SessionScope | undefined;
	transcript: TranscriptView;
	alreadyTold: string;
	signal: AbortSignal | undefined;
}): Promise<
	{ content: string; blockers: ToldBlocker[]; sections: string[] } | undefined
> {
	const { runtime, cacheManager, cwd, sessionId, transcript, signal } = args;
	const missing = (deadLines?: ReadonlyMap<string, readonly number[]>) =>
		openSections(runtime, cwd, sessionId, transcript, deadLines).filter(
			({ untold, moved }) => untold || moved,
		);
	let inline = missing();
	if (inline.length > 0) {
		const { deadLinesByPath } = sweepInlineBlockerPastEof(runtime, cwd, {
			sessionId,
		});
		await sweepInlineBlockerFreshness(runtime, cwd, {
			...(signal === undefined ? {} : { signal }),
			sessionId,
		});
		inline = missing(deadLinesByPath);
	}
	const due: (Pick<BlockerSection, "text"> & {
		told?: BlockerSection["told"];
		section?: string;
	})[] = [
		...inline,
		...recordSections(runtime, cacheManager, args)
			.filter(
				({ text, id }) =>
					!transcript.showsSection(id) && !args.alreadyTold.includes(text),
			)
			.map(({ text, id }) => ({ text, section: id })),
	];
	if (due.length === 0) return undefined;
	const joined = due.map(({ text }) => text).join("\n\n");
	const kept = turnEndKeptChars(joined);
	let start = 0;
	const reached = due.flatMap(({ text, told, section }) => {
		const from = start;
		start += text.length + "\n\n".length;
		// The first counts even when the cap cut it: it could never fit.
		if (from > 0 && from + text.length > kept) return [];
		return [{ blocker: told?.(text.slice(0, kept - from)), section }];
	});
	const omitted = args.scope && scopeCell<number>(args.scope, OMITTED_CELL);
	// @delivery-surface: open-blockers:reminder
	return {
		content: blockerReminderContent(
			omitted
				? `${capTurnEndMessage(joined)}\n\n${omitted} older blocker(s) were left out of this session's list when it was restored.`
				: capTurnEndMessage(joined),
		),
		blockers: reached.flatMap(({ blocker }) => blocker ?? []),
		sections: reached.flatMap(({ section }) => section ?? []),
	};
}

/**
 * The blockers the late answers of a settling run add. Called before they are
 * read; the returned function names, after, each blocker they changed and `sent` prints. A file
 * with an open blocker before the late answers stays untold. The late text
 * names the new rows only, and a compaction can drop the entry that showed the
 * earlier blocker, so the next prompt repeats the full section.
 */
export function lateAnswerBlockers(
	runtime: RuntimeCoordinator,
	{ cwd, sessionId }: { cwd: string; sessionId: string },
): (sent: string) => ToldBlocker[] {
	const open = (sent: string) =>
		openSections(runtime, cwd, sessionId).map(({ told }) => told(sent));
	const before = new Set(open("").map(({ file }) => file));
	return (sent) =>
		open(sent).filter(({ file, id }) => id !== "" && !before.has(file));
}

export const BLOCKER_LEDGER_CELL = "blocker-ledger";
/** How many blockers the restore left out, for the reminder's one line. */
const OMITTED_CELL = "open-blockers-omitted";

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
		if (omitted > 0) {
			scopeCell(scope, OMITTED_CELL, () => omitted);
			recordDegradationOnce({
				kind: "open-blockers-hand-off-capped",
				subject: "open-blockers",
				reason: `the newest ${MAX_CARRIED_BLOCKERS} open blockers were restored … and ${omitted} more were left out of this session's list; the commit gate keeps its own record`,
			});
		}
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
