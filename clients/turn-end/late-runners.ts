/**
 * What happens to a late linter run at turn end (#6758): the finished
 * collect-later runs are drained, judged and recorded, and their text goes into
 * the turn-end message.
 */

import { bounded } from "../deadline-utils.js";
import {
	judgeDeferredRunnerFindings,
	recordDeferredRunnerBlockers,
	retireSettledRunnerBlockers,
	type SettledRunnerObservation,
	settledRunnerObservation,
} from "../deferred-runner-blockers.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import {
	decisionRunnerFindings,
	drainPendingRunnerFindings,
	dropStaleRunnerFindings,
	type PendingRunnerFindings,
	requeueRunnerFindings,
} from "../dispatch/pending-runner-findings.js";
import { primaryGroupFor } from "../dispatch/primary-group.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import {
	type Diagnostic,
	findingsResult,
	hasEntries,
	hasUsableResult,
	type RunnerResult,
	SKIP_FAULT_PHRASE,
	SKIP_REASON_PHRASE,
} from "../dispatch/types.js";
import { detectFileKind } from "../file-kinds.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { logLatency } from "../latency-logger.js";
import {
	PRIMARY_UNAVAILABLE_CAUSE,
	TOUCH_INCONCLUSIVE_REASON_PHRASE,
} from "../lsp/diagnostic-binding.js";
import { toDisplayPath } from "../path-utils.js";
import { hasDeferredSkipNoticed } from "../runtime-context.js";
import type { SessionScope } from "../session-scope.js";
import {
	lateFindingsPart,
	noteDroppedRun,
	noteLateAnswer,
	type SplitRows,
	saidRows,
} from "../transcript-delivery.js";
import {
	getWidgetDeferredCoverageOwed,
	recordDeferredRunnerOutcome,
	recordRunner,
} from "../widget-state.js";
import type { TurnEndDeps } from "./deps.js";
import type { LateRows } from "./late-answers.js";
import type { TurnEndHold, TurnEndPart } from "./message.js";

type Verdict = ReturnType<typeof judgeDeferredRunnerFindings>;

/** What one turn end says and counts about the late runs. */
interface RunnerTurn {
	deps: TurnEndDeps;
	cwd: string;
	rows: LateRows;
	/** Adds one advisory part into the message; the composer tags the add. */
	tellPart: (part: TurnEndPart) => void;
	turnScope: SessionScope;
	turnOrder: number;
	/** #6105 F3 / #6145: one skip line per runner and cause per turn at compose; the session mark commits at ack (#6368 T6). */
	noticed: Set<string>;
	/** The counts of the `late_runner_findings` row. */
	tally: ReturnType<typeof newTally>;
}

/** In the order the `late_runner_findings` row has. */
const newTally = () => ({
	delivered: 0,
	alreadyTold: 0,
	stale: 0,
	failed: 0,
	dropped: 0,
	/** #6625: delivered rows delta left out, and rows it could not place. */
	deltaOld: 0,
	deltaUnknown: 0,
	/** #3814: blocking survivors newly entered into the blocker map this turn end. */
	blockersRecorded: 0,
	/** #4484 r2: recorded blockers a settled run of their runner retired. */
	blockersRetired: 0,
	/** #3248: bounded per-turn on this lane's own row, never per finding. */
	dispositionSuppressed: 0,
	deliveredIds: [] as string[],
});

// D-r6y: the one cause sentence both surfaces (widget reason, skip note)
// state for a skipped runner: its stated skip reason, else its fault
// (`faultSkip`, which sets no `skipReason`), else the primary's
// unavailability cause, else the inconclusive touch reason.
const skippedCause = (result: RunnerResult): string | undefined =>
	result.skipReason !== undefined
		? SKIP_REASON_PHRASE[result.skipReason]
		: result.skipFault !== undefined
			? SKIP_FAULT_PHRASE[result.skipFault]
			: result.primaryUnavailableCause !== undefined
				? PRIMARY_UNAVAILABLE_CAUSE[result.primaryUnavailableCause]
				: result.inconclusiveReason !== undefined
					? TOUCH_INCONCLUSIVE_REASON_PHRASE[result.inconclusiveReason]
					: undefined;

/**
 * #6146: what a settled deferred outcome does to the file's widget record. A
 * verdict clears the write's deferred unchecked reason; a no-verdict settle
 * keeps a reason naming the settled cause; a policy skip whose covering lane
 * answers for itself leaves the reason alone.
 */
function widgetCoverageOutcome(
	pending: PendingRunnerFindings,
	result: RunnerResult,
	observation: SettledRunnerObservation,
	noLsp: boolean,
): {
	unchecked: { reason: string } | "clear" | "keep";
	/** A usable answer that left servers unconfirmed or deferred. */
	incomplete: boolean;
} {
	const settledUsable = hasUsableResult(result) && result.inconclusive !== true;
	// Round 3 (F2/state table): owed coverage is data on the record
	// (`deferredCoverageOwed`), never the displayed text — a no-verdict
	// rename must not lose it. A usable settle clears only when this
	// runner establishes the owed coverage (primary group for in-flight,
	// `lsp` for deferred-servers) AND the run carries no incomplete
	// servers (D4r7-, the dispatcher's own unchecked shape). A verdict
	// skip keeps the reason; a no-verdict settle renames it iff owed.
	const owed = getWidgetDeferredCoverageOwed(pending.filePath);
	const incomplete =
		settledUsable && observation.incompleteServerIds.length > 0;
	const inPrimaryGroup = ((): boolean => {
		if (owed !== "in-flight") return false;
		const group = primaryGroupFor(
			pending.filePath,
			detectFileKind(pending.filePath),
			!noLsp,
		);
		return group?.runnerIds.includes(pending.runnerId) ?? false;
	})();
	// F13: the settling runner owns the owed coverage — the same
	// predicate a clear uses, minus its usability terms. An unrelated
	// runner's no-verdict settle must not rename the reason the file is
	// still waiting on.
	const owedOwnership =
		owed !== undefined &&
		(owed === "in-flight" ? inPrimaryGroup : pending.runnerId === "lsp");
	if (settledUsable && !incomplete && owedOwnership)
		return { unchecked: "clear", incomplete };
	// D-r65: deferred and silent are different sets (the dispatcher's own
	// partition, carried by the shared observation): only servers a late
	// delivery was queued for read "deferred".
	const incompleteParts: string[] = [];
	if (observation.deferredServerIds.length > 0)
		incompleteParts.push(
			`${observation.deferredServerIds.join(", ")} deferred`,
		);
	if (observation.silentServerIds.length > 0)
		incompleteParts.push(`${observation.silentServerIds.join(", ")} silent`);
	const incompleteReason = `${incompleteParts.join(", ")} (diagnostics are incomplete)`;
	if (incomplete)
		return { unchecked: { reason: incompleteReason }, incomplete };
	// D-r6-: a verdict skip by the owed primary itself settles what the
	// record was waiting for (it checked and matched nothing), so the
	// reason names that cause instead of claiming the check still runs.
	// It stays a reason, never a clean verdict.
	const verdictSkip =
		result.status === "skipped" && !observation.reachedNoVerdict;
	const renames =
		(verdictSkip && inPrimaryGroup) ||
		(!verdictSkip && !settledUsable && owedOwnership);
	if (!renames) return { unchecked: "keep", incomplete };
	const cause =
		result.status === "skipped"
			? skippedCause(result)
			: result.inconclusiveReason !== undefined
				? TOUCH_INCONCLUSIVE_REASON_PHRASE[result.inconclusiveReason]
				: undefined;
	const settledReason =
		result.status === "failed"
			? `${pending.runnerId} failed (${result.failureKind ?? "unknown"})${result.failureMessage ? `: ${result.failureMessage}` : ""}`
			: result.status === "skipped"
				? `${pending.runnerId} skipped${cause ? `: ${cause}` : ""}`
				: `${pending.runnerId} reached no verdict${cause ? `: ${cause}` : ""}`;
	// F10: a no-verdict settle names the deferred/silent partition too.
	const reason =
		observation.reachedNoVerdict && incompleteParts.length > 0
			? `${settledReason}: ${incompleteReason}`
			: settledReason;
	return { unchecked: { reason }, incomplete };
}

/**
 * #6146: fold one settled deferred outcome into the file's widget record and
 * publish the kept findings. A wholly stale answer touches nothing, because a
 * newer write owns that record.
 */
function recordSettledWidgetOutcome(
	deps: TurnEndDeps,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	verdict: Verdict,
	observation: SettledRunnerObservation,
): void {
	if (verdict.stale.length > 0 && verdict.live === 0) return;
	// Thread 1/D-r6s/r6-F9: the verdict owner's freshness answer for the
	// pending file alone; stale/missing folds nothing (B still delivers).
	if (verdict.editedFileFreshness !== "live") return;
	const { unchecked, incomplete } = widgetCoverageOutcome(
		pending,
		result,
		observation,
		Boolean(deps.getFlag("no-lsp")),
	);
	recordDeferredRunnerOutcome(
		pending.filePath,
		pending.runnerId,
		verdict.kept,
		pending.writeIndex,
		unchecked,
		{
			// Thread 4: row replacement follows the shared observation.
			replaceRunnerRows: observation.replaceRunnerRows,
			answeredServerIds: observation.answeredServerIds,
			unconfirmedServerIds: observation.incompleteServerIds,
			outOfEditScope: observation.outOfEditScope,
			promotedMatches: observation.stillPromotedMatches,
			recheckStillQueued: observation.recheckStillQueued,
			...(incomplete && { owedCoverage: "deferred-servers" as const }),
			finishSnapshot: observation.replaceRunnerRows && !incomplete,
		},
	);
}

// #6368 T3/T5: one hold predicate for both fileless notes. A held note is
// replayed only when a later turn can deliver it: this activation's scope is
// live and the pending entry's session handle, when it has one, is current.
const canHoldPendingNote = (
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
): boolean =>
	turn.turnScope.isLive() &&
	(pending.session === undefined || pending.session.isCurrent());

/**
 * #6523 r11: what a cap-held runner entry carries into the next turn. Both
 * requeue sites (a held note and cut late rows) build the replay here: the
 * result keeps every verdict fact — status, failureKind, failureMessage,
 * timeoutRetry, inconclusive — and only its diagnostics become the rows this
 * hold carries; a held retry closing line travels in `retryNote` so the
 * replay does not re-derive it from an emptied payload.
 */
function requeueHeldEntry(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	diagnostics: readonly Diagnostic[],
	retryNote?: string,
	retryClosed?: boolean,
): void {
	const { retryNote: _prior, ...rest } = pending;
	requeueRunnerFindings({
		...rest,
		result: { ...result, diagnostics },
		...(retryNote !== undefined && { retryNote }),
		...(retryClosed === true && { retryClosed: true as const }),
		carriedFromTurnKey: turn.turnOrder,
		deliveryReplay: true,
	});
}

/**
 * #3813: the drain removed this settled entry for good. If the cap cuts its
 * findings part, hand back only the NON-blocking half that advisory carried;
 * the blocking survivors live in the blocker map (#3814), which the replay
 * persists for the next turn.
 */
function latePartRequeue(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	runnerKept: readonly Diagnostic[],
) {
	const {
		failureKind: _kind,
		failureMessage: _message,
		...findingsOnly
	} = result;
	// #6523 r12: a conclusive retry whose outcome this message already
	// delivered (a blocking row kept, or a row printed below) is closed by
	// its rows; the requeued rows must not later compute a closing line. A
	// part the cap cut before any row printed stays open, so the line it
	// never said stays owed.
	const retryClosed =
		pending.retryClosed === true ||
		runnerKept.some((finding) => finding.semantic === "blocking");
	return (diagnostics: readonly Diagnostic[], showed: boolean): void => {
		if (!hasEntries(diagnostics)) return;
		if (result.timeoutRetry) {
			requeueHeldEntry(
				turn,
				pending,
				result,
				diagnostics,
				undefined,
				retryClosed || showed,
			);
			return;
		}
		requeueRunnerFindings({
			...pending,
			result: findingsResult(diagnostics, findingsOnly),
			deliveryReplay: true,
		});
	};
}

// #3813: a note the cap cuts goes back for the next turn end, which stamps
// it carried (#4617, #6368 T4). #6368 T6: the session cause mark rides the
// staged record to acknowledgement.
function cutNoteHold(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	cause: string,
	label: "failed" | "skipped",
	retryNote?: string,
): TurnEndHold {
	return {
		canHold: () => canHoldPendingNote(turn, pending),
		onHeldSelfFenced: true,
		onHeld: () => {
			if (!canHoldPendingNote(turn, pending)) return;
			if (retryNote !== undefined) {
				requeueHeldEntry(turn, pending, result, result.diagnostics, retryNote);
				return;
			}
			requeueRunnerFindings({
				...pending,
				result,
				carriedFromTurnKey: turn.turnOrder,
				deliveryReplay: true,
			});
		},
		onDropped: () => {
			incrementDegradationCount({
				kind: "deferred-runner-note-dropped",
				subject: `${pending.runnerId}:${cause}`,
				reason: `the cap cut a deferred runner ${label} note for ${pending.runnerId}${cause ? `: ${cause}` : ""} and its owner can no longer replay it`,
			});
		},
	};
}

/**
 * Adds a note that names no file, so no file stamp can vouch for it (#4617
 * population B). One this turn's drain settled is this turn's evidence; one
 * the cap held last turn is not, and reads historical.
 */
function sayNote(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	text: string,
	hold: TurnEndHold,
	skipKey?: string,
): void {
	const carried =
		(pending.carriedFromTurnKey ?? turn.turnOrder) < turn.turnOrder;
	turn.tellPart({
		text,
		speaksFor: { noFile: carried ? "carried" : "this-turn" },
		// The key goes with the staged message and counts once it is read (#6368 T6).
		skipKey,
		hold,
	});
}

/** The note of a broken runner. */
function sayFailure(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
): void {
	// #3796: a runner whose findings fail its check reports `failed` with
	// `blocking_diagnostics`; that goes through the freshness gate and
	// delivery like a success. Any other failed result (a fault kind, or
	// none) is a broken runner, whatever it carries: the note is kept and
	// any partial findings still deliver. `hasUsableResult` owns the rule.
	if (result.status !== "failed" || hasUsableResult(result)) return;
	turn.tally.failed += 1;
	if (result.timeoutRetry) return;
	const detail = result.failureMessage ? `: ${result.failureMessage}` : "";
	// #3813: the drain removed this settled entry for good. If the cap cuts
	// the note, hand back the failure alone (the findings, if any, are judged
	// on their own part).
	sayNote(
		turn,
		pending,
		`❌ Deferred runner ${pending.runnerId} failed (${result.failureKind ?? "unknown"})${detail}`,
		cutNoteHold(
			turn,
			pending,
			{ ...result, diagnostics: [] },
			result.failureKind ?? "unknown",
			"failed",
		),
	);
}

/** The refused-config line and the skip line, each once per turn. */
function saySkip(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
): void {
	const noticed = (key: string): boolean =>
		turn.noticed.has(key) || hasDeferredSkipNoticed(turn.turnScope, key);
	// #6735: a deferred run tells a refused config as an inline one does.
	const refused = result.rejectedNotice;
	if (refused && !refused.said() && !noticed(refused.key)) {
		turn.noticed.add(refused.key);
		const kept = { ...result, diagnostics: [] };
		const cause = result.skipReason ?? "";
		sayNote(
			turn,
			pending,
			refused.line,
			cutNoteHold(turn, pending, kept, cause, "skipped"),
			refused.key,
		);
	}
	// #6105 F3: a deferred runner that settled skipped names itself and its
	// cause once per turn (the edit promised a report); a causeless skip still
	// renders. A skipped result reaches no verdict.
	if (result.status !== "skipped") return;
	const skipCause = skippedCause(result);
	const skipKey = `${pending.runnerId}\0${skipCause ?? ""}`;
	if (noticed(skipKey)) return;
	turn.noticed.add(skipKey);
	sayNote(
		turn,
		pending,
		`⏭️ Deferred runner ${pending.runnerId} skipped${skipCause ? `: ${skipCause}` : ""}`,
		cutNoteHold(turn, pending, result, skipCause ?? "", "skipped"),
		skipKey,
	);
}

/** What the first drain of a run records; a replay carries rows only (#6523 r13). */
function recordRun(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	verdict: Verdict,
): void {
	const { runtime } = turn.deps;
	const { tally } = turn;
	if (hasUsableResult(result) && result.inconclusive !== true)
		noteLateAnswer(pending.filePath, pending.runnerId, result.diagnostics);
	tally.stale += verdict.stale.length;
	if (verdict.stale.length > 0) {
		// The runner answered for older bytes; only a new query restores
		// coverage for the refreshed bytes. Its new warnings are old or
		// unplaced to that query, and nobody read them.
		noteDroppedRun(pending.filePath, {
			...result,
			diagnostics: verdict.stale,
		});
		dropStaleRunnerFindings(pending);
		tally.dropped += 1;
	}
	// One shared observation; the gate retire and widget fold consume it.
	const observation = settledRunnerObservation(
		pending,
		verdict,
		runtime.blockers.getInlineBlockerDiagnostics(pending.filePath) ?? [],
	);
	// #4484 r2: a settled run of a recorded blocker's own runner that no
	// longer observes it retires it, before the blocker replay reads the map.
	tally.blockersRetired += retireSettledRunnerBlockers(
		runtime,
		pending,
		verdict,
		observation,
	);
	// D4r7x/r6-F9: stamp the runner only for a live edited file.
	if (verdict.editedFileFreshness === "live")
		recordRunner(
			pending.filePath,
			pending.runnerId,
			result.status,
			result.diagnostics.length,
			Date.now() - pending.markedAtMs,
			pending.writeIndex,
		);
	recordSettledWidgetOutcome(turn.deps, pending, result, verdict, observation);
	if (verdict.live > 0 && verdict.kept.length > 0)
		// #3814: blocking survivors enter the blocker map for the gate/replay.
		tally.blockersRecorded += recordDeferredRunnerBlockers(
			runtime,
			pending,
			verdict.kept,
			verdict.bytes,
		);
}

// #6520/#6523: one closing line for an announced retry, decided after the
// policy, delta and told filters from what they left.
function retryOutcomeNote(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	path: string,
	verdict: Verdict,
	split: SplitRows | undefined,
	rowsShown: boolean,
): { note: string; hold: TurnEndHold } | undefined {
	if (!result.timeoutRetry) return undefined;
	const changed =
		verdict.editedFileFreshness !== "live" || verdict.stale.length > 0;
	const onlyOld = split?.old ?? 0;
	const told = split?.alreadyTold ?? 0;
	if (result.timeoutRetry === true && rowsShown) return undefined;
	const carried = pending.retryNote;
	// A rows-only replay of a partial retry: its closing line was delivered or
	// held on its own entry, so this entry carries rows only. A conclusive
	// retry whose rows were shown is closed by them (retryClosed): never
	// compute a second closing line, while a replay whose rows the cap held
	// whole still owes the line it never said.
	if (
		pending.deliveryReplay === true &&
		carried === undefined &&
		(result.timeoutRetry !== true || pending.retryClosed === true)
	)
		return undefined;
	const computed = `Deferred runner ${pending.runnerId} retry, ${
		result.timeoutRetry !== true
			? result.failureMessage
			: `${path}: ${
					changed
						? "the file changed, so it is not checked"
						: verdict.suppressed > 0
							? `checked; ${verdict.suppressed} finding${verdict.suppressed === 1 ? "" : "s"} suppressed by your marks`
							: onlyOld > 0 || told > 0
								? "no new findings"
								: "checked clean"
				}`
	}`;
	const note =
		carried !== undefined && !(result.timeoutRetry === true && changed)
			? carried
			: computed;
	const replayResult =
		result.timeoutRetry !== true ? { ...result, diagnostics: [] } : result;
	return {
		note,
		hold: cutNoteHold(turn, pending, replayResult, "retry", "skipped", note),
	};
}

/** The run's finding rows and its retry's closing line. */
function tellRows(
	turn: RunnerTurn,
	pending: PendingRunnerFindings,
	result: RunnerResult,
	verdict: Verdict,
): void {
	const { rows, tally } = turn;
	const path = toRunnerDisplayPath(turn.cwd, pending.filePath);
	const runnerKept = verdict.kept;
	let splitRows: SplitRows | undefined;
	let said: Diagnostic[] = [];
	let rowsShown = false;
	tally.dispositionSuppressed += verdict.suppressed;
	if (runnerKept.length > 0) {
		// The replay delivers the blocking survivors; the advisory carries the rest.
		const advisoryKept = runnerKept.flatMap((finding) =>
			finding.semantic === "blocking" ? [] : [finding],
		);
		rowsShown = runnerKept.length > advisoryKept.length;
		if (advisoryKept.length > 0) {
			splitRows = rows.split(
				advisoryKept,
				toDisplayPath(path),
				pending.filePath,
			);
			tally.deltaOld += splitRows.old;
			tally.deltaUnknown += splitRows.unknown.length;
			tally.alreadyTold += splitRows.alreadyTold;
			said = saidRows(splitRows);
			rowsShown ||= hasEntries(said);
		}
	}
	const retry = retryOutcomeNote(
		turn,
		pending,
		result,
		path,
		verdict,
		splitRows,
		rowsShown,
	);
	if (retry) {
		turn.tellPart({
			text: retry.note,
			speaksFor: { cites: [pending.filePath] },
			hold: retry.hold,
		});
	}
	if (splitRows && hasEntries(said)) {
		const renderPart = (shown?: number) =>
			lateFindingsPart({
				file: toDisplayPath(path),
				split: splitRows,
				suppressed: verdict.suppressed,
				shown,
			});
		const lateRunnerPart = renderPart().text;
		rows.parts.set(lateRunnerPart, {
			split: splitRows,
			render: renderPart,
		});
		const requeue = latePartRequeue(turn, pending, result, runnerKept);
		turn.tellPart({
			text: lateRunnerPart,
			// #4617: the part is about these files, which a no-write turn did not
			// edit. A kept advisory can name a file other than the deferred one
			// (the freshness gate reads each finding's own `filePath`), so cite
			// each file the part names, not only `pending.filePath`.
			speaksFor: {
				cites: [
					...new Set(
						said.map((finding) => finding.filePath ?? pending.filePath),
					),
				],
			},
			hold: {
				// #6623: a part that leads the message and cannot fit counts as
				// delivered; the rows the cap cut wait. With no whole row there is
				// nothing to advance past, so it is not offered again.
				onDelivered: () => {
					const cut = rows.settle(pending.filePath, splitRows);
					// Reaching here with cut rows means some row was printed.
					if (cut.length < said.length) requeue(cut, true);
				},
				onHeld: () => {
					const cut = rows.settle(pending.filePath, splitRows);
					// A part the cap cut part-way can still have printed a row; one
					// cut before its first row printed nothing.
					requeue(said, cut.length < said.length);
				},
			},
		});
	}
	tally.delivered += runnerKept.length;
	for (const finding of runnerKept) {
		if (tally.deliveredIds.length < 50) tally.deliveredIds.push(finding.id);
	}
}

/**
 * Collect-later CLI runners continue off the write path. Their completed
 * answers go through ONE freshness-then-policy verdict
 * (`judgeDeferredRunnerFindings`, shared with the commit gate), like late
 * auxiliary findings.
 */
export async function tellLateRunners(
	deps: TurnEndDeps,
	at: {
		cwd: string;
		rows: LateRows;
		tellPart: (part: TurnEndPart) => void;
		turnScope: SessionScope;
		sessionId: string;
		/** #6368 T4: the turn boundary a held or waiting run is stamped with. */
		turnOrder: number;
		/** When the turn end began on the late runs, for the row's duration. */
		startedAt: number;
	},
): Promise<void> {
	const turn: RunnerTurn = {
		deps,
		cwd: at.cwd,
		rows: at.rows,
		tellPart: at.tellPart,
		turnScope: at.turnScope,
		turnOrder: at.turnOrder,
		noticed: new Set(),
		tally: newTally(),
	};
	const runnerDrainSignal = deps.signal;
	// Turn-end delivery is deliberately non-blocking. Collect already-settled
	// results and requeue the rest; the edit path already paid the deferral
	// decision, so another 2s wait would charge every turn while a runner is
	// still in flight (#2122 F5).
	const drained =
		(await bounded(
			drainPendingRunnerFindings(
				0,
				deps.runtime.sessionScope.capture(),
				at.sessionId,
				// #4617 review F2 / #6368 T4: the monotone boundary that leaves a run
				// waiting, so the note a later turn renders reads carried, not this-turn.
				at.turnOrder,
			),
			{
				ms: HOOK_WALL_BUDGET_MS.turn_end,
				signal: runnerDrainSignal,
				hook: "turn_end",
				label: "drainPendingRunnerFindings",
			},
		)) ?? [];
	const deciding = new Set(decisionRunnerFindings(drained));
	for (const pending of drained) {
		const result = pending.result;
		if (!result) continue;
		sayFailure(turn, pending, result);
		// The survivors take the same freshness-then-policy stack as the late
		// auxiliary drain (#3248); an unreadable file fails open inside it.
		const verdict = judgeDeferredRunnerFindings(pending, at.cwd);
		if (deciding.has(pending)) recordRun(turn, pending, result, verdict);
		saySkip(turn, pending, result);
		tellRows(turn, pending, result, verdict);
	}
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: at.cwd,
		phase: "late_runner_findings",
		durationMs: Date.now() - at.startedAt,
		metadata: { pending: drained.length, ...turn.tally },
	});
}
