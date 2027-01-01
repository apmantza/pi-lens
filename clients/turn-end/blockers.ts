/**
 * The turn end's blocker rules (#6758): which recorded blockers are still true,
 * how each is said, and what is committed once it was delivered. The composer
 * keeps the order, the caps and the pushes. `recheckBlockersOfChangedImports`
 * and the deferred-runner recording run earlier, with the late answers.
 */

import { sweepInlineBlockerFreshness } from "../blocker-freshness.js";
import type {
	BlockerLedger,
	InlineBlockerRecord,
	ResolvedBlockerFile,
} from "../blocker-ledger.js";
import { sweepInlineBlockerPastEof } from "../blocker-past-eof.js";
import { bounded } from "../deadline-utils.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import {
	formatDeliveryCapNote,
	formatRetirementNote,
} from "../demoted-finding-render.js";
import { hasAnyDispositionMarks } from "../diagnostic-dispositions.js";
import { olderErrorsText } from "../dispatch/late-delta.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import { lateFindingKey } from "../dispatch/utils/lsp-diagnostics.js";
import {
	admitBlockerReplay,
	DEPENDENCY_DRIFT_MAX_DELIVERIES,
} from "../finding-delivery-gate.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import {
	applyInlineBlockerPolicy,
	type InlineBlockerPolicyOutcome,
	type InlineBlockerPolicyTallyEntry,
	summarizeInlineBlockerPolicy,
} from "../inline-blocker-dispositions.js";
import { absorbLatePrimaryBlockers } from "../late-answer-drain.js";
import { logLatency } from "../latency-logger.js";
import { blockerSection } from "../open-blockers.js";
import { RUNTIME_CONFIG } from "../runtime-config.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import { normalizeMapKey, pathsEqual, resolveUnfolded } from "../path-utils.js";
import type { LensToolHost } from "../tool-config.js";
import type { TranscriptView } from "../transcript-delivery.js";
import {
	drainRenderedDependencyDriftFilePaths,
	getWidgetBlockingFilesForSweep,
	incrementWidgetDependencyDriftDelivery,
	markWidgetFileBlockersStale,
	retireWidgetDependencyDriftBlockers,
} from "../widget-state.js";
import { sliceAtCodePointBoundaries } from "./message-cap.js";
import type { BlockerSaid, TurnEndPart } from "./message.js";
import { showPath, toolBaseDir } from "../path-types.js";

type StaleAxis = "dependency-drift" | "self-drift";

/** One replay part of this turn's message. */
export interface ReplayPart {
	/** Its text in full, which is the commit gate's; `replay` says it now. */
	part: TurnEndPart & { replay: BlockerSaid };
	/** A demoted blocker rides the advisory tier. */
	demoted: boolean;
}

/** The fields of the turn end's deps these rules read, each when it needs it. */
export interface BlockerTurnDeps {
	runtime: RuntimeCoordinator;
	sessionId?: string | undefined;
	host?: LensToolHost | undefined;
	transcript?: TranscriptView | undefined;
	signal?: AbortSignal | undefined;
}

export interface RecordedBlockers {
	/** The records still held after the sweeps; the replay is made from them. */
	remaining: InlineBlockerRecord[];
	/** In the order of the records. */
	replay: ReplayPart[];
	/** #4483: the errors a late answer found to be older than the session. */
	older: TurnEndPart[];
	/** #6623: counts the notes this turn end leaves out. */
	commitSilentCounts(): void;
	/** #1944/#1950: demotions retired after their delivery limit, so far. */
	retiredCount(): number;
}

/**
 * #1950/#4990: a demotion's own drift axis, if it has one. `past-eof` retires
 * after its own single delivery (#1944) and has no count, and a record a
 * sibling gate demoted has no axis here.
 */
function driftAxisOf(staleReason: string | undefined): StaleAxis | undefined {
	return staleReason === "dependency-drift" || staleReason === "self-drift"
		? staleReason
		: undefined;
}

/**
 * #1950/#4990: a drift demotion is recoverable (its coordinates are still in
 * bounds), so it does not retire after one delivery like the past-EOF case;
 * the delivery gate's cap stops the repeat re-serve of a record that never
 * heals, and this is the note on the delivery that reaches it. The count is a
 * PEEK (fix-round F1): the hold's `onDelivered` commits it only once the
 * content reaches the agent, so a suppressed turn or a part the cap cut never
 * advances it.
 */
function driftCapNote(
	blockers: Pick<BlockerLedger, "peekInlineBlockerStaleDeliveryCount">,
	bPath: string,
	axis: StaleAxis,
): string | undefined {
	const staleDeliveries = blockers.peekInlineBlockerStaleDeliveryCount(bPath);
	return admitBlockerReplay({
		surface: "turn-end-demoted",
		axis,
		staleDeliveries,
	}).shown === "retire-note"
		? formatDeliveryCapNote(staleDeliveries + 1)
		: undefined;
}

/**
 * Bounded by the ledger's own per-kind/subject tally, and the subject keeps the
 * discriminating identity (which store, which file).
 */
function recordRetired(subject: string, reason: string): void {
	incrementDegradationCount({
		kind: "demoted-finding-retired",
		subject,
		reason,
	});
}

/**
 * #2275: widget-footer sibling of #1950's inline-blocker cap, for the widget
 * store's OWN dependency-drift demotion (`markWidgetFileBlockersStale`, driven
 * by the freshness sweep below), a completely separate store from the
 * coordinator's inline-blocker map, with its own delivery count
 * (`WidgetDiagnostic.staleDeliveryCount`). Returns how many it retired.
 *
 * Review F1: the population is what the footer RENDERED since the last turn
 * end, drained here — not every file that merely holds a demoted row. The
 * footer draws one record per pass (`withBlocking[0]`, its top five entries)
 * and may not be drawn at all, so a per-turn walk of the whole store charged
 * deliveries the agent never received. Every `deliveryCount` reported to the
 * ledger is therefore a count of RENDERS.
 *
 * Fix-round 3 (#2275 review F1): the composer calls this BEFORE its
 * `files.length === 0` early return — a read-only turn still repaints the
 * footer, so a cap charged only below that return starved on quiet turns. The
 * drain is a Set.take() plus one map lookup per drained file.
 */
export function retireRenderedWidgetDemotions(cwd: string): number {
	let retired = 0;
	for (const wPath of drainRenderedDependencyDriftFilePaths()) {
		const deliveryCount = incrementWidgetDependencyDriftDelivery(wPath);
		if (deliveryCount < DEPENDENCY_DRIFT_MAX_DELIVERIES) continue;
		if (!retireWidgetDependencyDriftBlockers(wPath)) continue;
		retired += 1;
		recordRetired(
			`widget-blocker:${toRunnerDisplayPath(cwd, wPath)}`,
			`capped after ${deliveryCount} deliveries with no re-run; hidden from the pi-lens footer, still listed by lens_diagnostics mode=all — re-run can still confirm`,
		);
	}
	return retired;
}

/** One turn's policy pass over its records, then its one gate verdict. */
function policyPass(
	runtime: RuntimeCoordinator,
	cwd: string,
	sessionId: string | undefined,
) {
	/** #3246: one bounded record per TURN for the pass, never per finding. */
	const entries: InlineBlockerPolicyTallyEntry[] = [];
	/**
	 * #3248: files whose EVERY blocker this pass suppressed — the post-policy
	 * survivor set, emptied per file.
	 */
	const suppressedPaths: string[] = [];
	const startedAt = Date.now();
	return {
		/** The record's surviving blockers, or undefined when all are marked. */
		judge(
			blocker: InlineBlockerRecord,
		): (InlineBlockerPolicyOutcome & { body: string }) | undefined {
			const policy = applyInlineBlockerPolicy(blocker, cwd);
			entries.push({
				displayPath: toRunnerDisplayPath(cwd, blocker.filePath),
				sources: blocker.sources,
				stale: blocker.stale === true,
				outcome: policy,
			});
			if (policy.body !== undefined) return { ...policy, body: policy.body };
			// Every blocker on this file was suppressed. This is a PUSH surface:
			// silence after a mark is the mark working, not a clean verdict, so the
			// count rides the bounded per-turn record.
			suppressedPaths.push(blocker.filePath);
			return undefined;
		},
		/**
		 * #3248: the survivor set per file is FINAL here. The commit gate counts
		 * a record only while the policy has not suppressed it whole, so a file
		 * whose every blocker was just suppressed must carry that verdict before
		 * the gate next asks; it reads the store then (#5999). The persisted
		 * record is rewritten or cleared by the writer that already owns it.
		 */
		close(): void {
			const guardLatchBefore = runtime.gitGuardHasBlockers;
			runtime.blockers.applyInlineBlockerPolicyVerdicts(suppressedPaths, {
				sessionId,
			});
			if (entries.length === 0) return;
			// One phase literal for both turn shapes, so a reader of `latency.log`
			// explains a latch flip without finding out which branch wrote the row.
			// #3248: one row per TURN for the gate outcome, never per finding.
			logLatency({
				type: "phase",
				toolName: "turn_end",
				filePath: cwd,
				phase: "inline_blocker_policy",
				durationMs: Date.now() - startedAt,
				metadata: {
					...summarizeInlineBlockerPolicy(entries),
					guardFilesSuppressed: suppressedPaths.length,
					guardLatchCleared: guardLatchBefore && !runtime.gitGuardHasBlockers,
				},
			});
		},
	};
}

/**
 * #4698: the commit-gate latch's own re-judge on a turn that wrote no file.
 *
 * The latch is reconciled with the turn-end disposition policy where a file's
 * post-policy survivor set is final, and the edit turn's pass sits BELOW the
 * composer's `files.length === 0` early return: a `lens_diagnostic_mark` made
 * on a turn that wrote nothing took effect on the PULL surfaces
 * (`lens_diagnostics`, the widget footer) while the latch kept counting the
 * marked record, so `--lens-guard` refused the next `git commit` and quoted the
 * marked finding back. The turn-end banner is not evidence either way:
 * `consumeTurnEndFindings` is a one-shot delivery (probe B1 on #4701). This is
 * the gate's half of that disagreement, taken on the turn that made the mark.
 *
 * What it reads, and what it deliberately does not:
 * - `record.stale` is the freshness sweep's OWN demotion. Since #4990 the edit
 *   turn's policy pass judges it exactly like a live record (the mark is the
 *   agent's decision about the finding, not a claim that the bytes are clean),
 *   and so does this pass. A file whose bytes moved OUTSIDE dispatch is still
 *   caught by the gate's own content check, which keeps demote-not-open.
 * - Bytes that move OUTSIDE dispatch after a suppression verdict are the
 *   commit gate's own check (`firstExpiredSuppressionVerdict`, #3248 round 2),
 *   the one place a verdict may OPEN a commit. This pass re-derives the
 *   verdict; it never re-confirms content.
 *
 * Cost: one flag read and one boolean on every turn that writes no file, plus
 * one disposition-store probe (`hasAnyDispositionMarks`, measured 5.5 µs warm,
 * answered per project, #4701 F1) while the gate is closed. The policy pass
 * needs BOTH a closed gate and a mark, the only thing a file-less turn can
 * change. That is load-bearing on cost: `applyInlineBlockerPolicy` pays
 * `loadProjectRulePolicy` per record (measured 1.39 ms p50).
 */
export function resyncCommitGateForReadOnlyTurn(args: {
	runtime: RuntimeCoordinator;
	cwd: string;
	lensGuardEnabled: boolean;
	/** #4921: the turn's session; its pass judges only its own records. */
	sessionId: string | undefined;
}): void {
	const { runtime, cwd, sessionId } = args;
	if (!args.lensGuardEnabled) return;
	if (!runtime.gitGuardHasBlockers) return;
	if (!hasAnyDispositionMarks(cwd)) return;
	const remaining = runtime.blockers.getInlineBlockersSnapshot({ sessionId });
	// No live record is a population this pass has no verdict about (#3248's
	// scope pin): a latch set by a dispatch whose record the map has since
	// reconciled away is not this pass's to move.
	if (remaining.length === 0) return;
	const policy = policyPass(runtime, cwd, sessionId);
	for (const blocker of remaining) policy.judge(blocker);
	policy.close();
}

/** Retires and demotes what is no longer true, before anything is replayed. */
export async function sweepRecordedBlockers(args: {
	deps: BlockerTurnDeps;
	cwd: string;
	/** #6162: the absorb and the composer's drain send one request between them. */
	lateRequested: Set<string>;
	storedLateOnly: boolean;
}): Promise<ReadonlyMap<string, readonly number[]>> {
	const { deps, cwd } = args;
	const { runtime, sessionId } = deps;
	const logSweep = (
		phase: string,
		startedAt: number,
		metadata: Record<string, unknown>,
	): void =>
		logLatency({
			type: "phase",
			toolName: "turn_end",
			filePath: cwd,
			phase,
			durationMs: Date.now() - startedAt,
			metadata,
		});

	// #5020: a row of a record that names a file since deleted has nothing left
	// to fix and no dispatch will re-take it. The gate reads the store, and the
	// persisted record is rewritten by the composer from the survivors, as for
	// every other retire. Only this turn session's records: the composer
	// persists this session's survivors into this cwd, so another session's row
	// is its own turn end's to retire, against its own cwd (#4921; PR #5033
	// round 3 F1).
	runtime.blockers.retireForeignRowsOfMissingFiles({ sessionId });

	// #1641: past-EOF gate. Runs BEFORE the dependency-drift sweep below — a
	// cheap statSync per cited file is worth paying first so the pricier
	// import-parsing sweep can skip anything already taken out of the
	// authoritative channel this turn (see blocker-past-eof.ts's module doc
	// for the full composition rule with #1631's gate).
	const pastEofStart = Date.now();
	// #4921: this turn session's records only; another session's are swept
	// at its own turn end, against its own cwd.
	const pastEof = sweepInlineBlockerPastEof(runtime, cwd, { sessionId });
	// #1944 review F3: `healed` is gone. Retirement makes the falling edge
	// unreachable on this store — see `BlockerPastEofCounts`.
	logSweep("blocker_past_eof_sweep", pastEofStart, {
		total: pastEof.total,
		checked: pastEof.checked,
		demoted: pastEof.demoted,
	});

	// #1631: freshness gate. A cached blocker is a verdict about the file AND
	// everything it imports; before re-serving it, sweep for out-of-band drift of
	// the file or its forward imports and demote drifted entries to a
	// `[stale — re-run to confirm]` advisory instead of re-asserting them at full
	// authority (#1419 demote-not-drop).
	const freshnessStart = Date.now();
	// #1790: widen the sweep's population with widget-store rows a cache-served
	// replay populated without ever touching RuntimeCoordinator's inline-blocker
	// map — see blocker-freshness.ts's `WidgetSweepBlockerEntry` doc for why this
	// is injected here rather than imported by blocker-freshness.ts itself.
	const freshness = await sweepInlineBlockerFreshness(runtime, cwd, {
		// #2982: the hook's own signal, so the self axis's filesystem work is
		// bounded by the same abort everything else in the turn end honours.
		...(deps.signal === undefined ? {} : { signal: deps.signal }),
		sessionId,
		additionalEntries: getWidgetBlockingFilesForSweep().map((row) => ({
			filePath: row.filePath,
			recordedAtMs: row.recordedAtMs,
			demote: () =>
				markWidgetFileBlockersStale(row.filePath, "dependency-drift"),
		})),
	});
	logSweep("blocker_freshness_sweep", freshnessStart, {
		total: freshness.total,
		kept: freshness.kept,
		revalidated: freshness.revalidated,
		alreadyStale: freshness.alreadyStale,
		truncatedImports: freshness.truncatedImports,
		selfHealed: freshness.selfHealed,
		selfUnverifiable: freshness.selfUnverifiable,
		hashBudgetExhausted: freshness.hashBudgetExhausted,
	});

	// CR J3: absorb AFTER the sweep (it would demote), BEFORE the held records are read.
	const latePrimaryAbsorb = absorbLatePrimaryBlockers(
		runtime,
		cwd,
		sessionId,
		args.lateRequested,
		args.storedLateOnly,
	);
	const absorbSignal = deps.signal;
	await bounded(latePrimaryAbsorb, {
		ms: HOOK_WALL_BUDGET_MS.turn_end,
		signal: absorbSignal,
		hook: "turn_end",
		label: "late-primary-absorb",
	});
	return pastEof.deadLinesByPath;
}

/**
 * A live (not demoted) blocker's part: for the replay below, and for the
 * composer when a late answer changes a record after it (#6094 r13 E8).
 */
export function liveReplayPart(
	cwd: string,
	blocker: InlineBlockerRecord,
	policy: InlineBlockerPolicyOutcome & { body: string },
	host: LensToolHost,
	transcript: TranscriptView | undefined,
): ReplayPart {
	const section = blockerSection(cwd, blocker, policy, host, transcript);
	return {
		part: {
			text: section.whole,
			// #4617: the part is about this file, which a no-write turn did not edit.
			speaksFor: { cites: [blocker.filePath] },
			replay: { filePath: blocker.filePath, ...section },
		},
		demoted: false,
	};
}

/**
 * #6815: the blocker parts a message that says other things still carries; the
 * gate decides each live one. A line with a note (not re-checked, re-check
 * running) is always said: a status the transcript's ids cannot show as told.
 * Not the turn end's worklist for "written": a live
 * blocker keeps that across turns.
 */
export function blockerPartsToSay(
	runtime: RuntimeCoordinator,
	parts: readonly string[],
	replayed: ReadonlyMap<string, BlockerSaid>,
): string[] {
	const written = new Set(
		runtime.getFilesChangedSince(runtime.turnStartProjectSeq),
	);
	return parts.filter((raw) => {
		const said = replayed.get(raw);
		return (
			said === undefined ||
			admitBlockerReplay({
				surface: "turn-end",
				filePath: said.filePath,
				written: written.has(normalizeMapKey(resolveUnfolded(said.filePath))),
				known: said.known && !said.noted,
			}).shown === "deliver"
		);
	});
}

/**
 * One file's replay part from the record as it now stands, without the findings
 * `shown` names; nothing when no record of it is left to say.
 */
export function currentReplayPart(args: {
	deps: BlockerTurnDeps;
	cwd: string;
	host: LensToolHost;
	filePath: string;
	/** A part of this file is replayed, so a record now stale still counts. */
	keepStale: boolean;
	shown?: ReadonlySet<string> | undefined;
}): ReplayPart | undefined {
	const { deps, cwd, filePath, shown } = args;
	const held = deps.runtime.blockers
		.getInlineBlockersSnapshot({ sessionId: deps.sessionId })
		.find(
			(r) => (!r.stale || args.keepStale) && pathsEqual(r.filePath, filePath),
		);
	const rest = held?.diagnostics?.filter((d) => !shown?.has(lateFindingKey(d)));
	if (!held || rest?.length === 0) return undefined;
	const policy = applyInlineBlockerPolicy(
		{ ...held, ...(rest && { diagnostics: rest }) },
		cwd,
	);
	if (policy.body === undefined) return undefined;
	return liveReplayPart(
		cwd,
		held,
		{ ...policy, body: policy.body },
		args.host,
		deps.transcript,
	);
}

/**
 * The turn end's recorded blockers: swept, then each said as it now stands.
 * Only this turn session's (#4921): a concurrent in-process session shares the
 * coordinator's map, and its blockers are its own turn end's to say.
 */
export function settleRecordedBlockers(args: {
	deps: BlockerTurnDeps;
	cwd: string;
	/** The files this turn wrote, one key: a count repeats only when it moves. */
	writtenFileSet: string;
	/** From `sweepRecordedBlockers`: the lines each shrunk file no longer has. */
	deadLinesByPath: ReadonlyMap<string, readonly number[]>;
}): RecordedBlockers {
	const { deps, cwd, writtenFileSet, deadLinesByPath } = args;
	const { runtime, sessionId, host = "pi" } = deps;
	let retired = 0;
	/**
	 * What a demoted record says after its body, and what delivering it commits.
	 * The past-EOF retire is #1944's "after this ONE delivery"; the drift count
	 * is the cap for the demotion's own axis (#1950's
	 * `DEPENDENCY_DRIFT_MAX_DELIVERIES`, #4990's `SELF_DRIFT_MAX_DELIVERIES`).
	 */
	const demotionOf = (
		blocker: InlineBlockerRecord,
		deadLines: readonly number[],
	) => {
		const bPath = blocker.filePath;
		const subject = `inline-blocker:${toRunnerDisplayPath(cwd, bPath)}`;
		const retire = (done: boolean, reason: string): void => {
			if (!done) return;
			retired += 1;
			recordRetired(subject, reason);
		};
		// #3813: asked, not retired. The retire runs once the cap has let the
		// part through (its hold); a cut part leaves it pending.
		const retires = runtime.blockers.wouldRetireDemotedPastEofBlocker(
			bPath,
			deadLines,
		);
		const axis = driftAxisOf(blocker.staleReason);
		const countDelivery =
			axis &&
			((): void => {
				const deliveryCount =
					runtime.blockers.incrementInlineBlockerStaleDelivery(
						bPath,
						writtenFileSet,
					);
				// The gate's rule, asked about the delivery just counted.
				if (
					admitBlockerReplay({
						surface: "turn-end-demoted",
						axis,
						staleDeliveries: deliveryCount - 1,
					}).shown !== "retire-note"
				)
					return;
				retire(
					runtime.blockers.retireDemotedDriftBlocker(bPath, axis),
					`capped after ${deliveryCount} deliveries of a ${axis} advisory with no re-run; re-run can still confirm`,
				);
			});
		if (retires)
			return {
				countDelivery,
				note: formatRetirementNote(deadLines),
				hold: {
					onDelivered: (): void =>
						retire(
							runtime.blockers.retireDemotedPastEofBlocker(bPath, deadLines),
							`file shrank past cited line(s) ${deadLines.join(", ")}; retired after one degraded delivery`,
						),
				},
			};
		return {
			countDelivery,
			note: axis && driftCapNote(runtime.blockers, bPath, axis),
			hold: countDelivery && {
				onDelivered: countDelivery,
				skipOnSuppressed: true,
			},
		};
	};

	// Re-surface inline blockers from this turn that the agent didn't fix. These
	// were shown inline during write/edit but the agent moved on.
	const remaining = runtime.blockers.getInlineBlockersSnapshot({ sessionId });
	const replay: ReplayPart[] = [];
	const silentCounts: (() => void)[] = [];
	const policyRun = policyPass(runtime, cwd, sessionId);
	for (const blocker of remaining) {
		// #3246: the agent may have marked one of these blockers `false-positive`
		// AFTER the record was written, via `lens_diagnostic_mark` — which every
		// other findings surface honors. The body is re-derived from the record's
		// structured diagnostics through the shared `dispatch/finding-policy.ts`
		// stack against the file's CURRENT bytes. #4990 gap 2: a demoted record
		// runs the same stack, so a mark silences it too.
		const policy = policyRun.judge(blocker);
		if (policy === undefined) continue;
		if (!blocker.stale) {
			replay.push(liveReplayPart(cwd, blocker, policy, host, deps.transcript));
			continue;
		}
		// #1631: demoted — out of the authoritative blocker channel and into the
		// advisory channel with a stale marker, so the agent is told to re-run
		// rather than pressured by a verdict that may already be resolved.
		//
		// #1944: the CHANNEL change is not enough. An advisory that embedded the
		// blocker body verbatim still read "🔴 STOP — 11 issue(s) must be fixed"
		// with dead line numbers under a hedge line the agent ignored. Degrade the
		// body itself, and — when the file shrank past the cited lines, so no
		// re-run can ever confirm it — retire the record after this ONE delivery.
		const bPath = blocker.filePath;
		const deadLines = deadLinesByPath.get(bPath) ?? [];
		const { countDelivery, note, hold } = demotionOf(blocker, deadLines);
		const section = blockerSection(
			cwd,
			blocker,
			policy,
			host,
			deps.transcript,
			deadLines,
		);
		// #6623: the transcript shows the note, so the agent is not told again.
		// The turn still counts towards the cap that ends the record, unless it
		// wrote the files of the last one counted: such a repeat never did. A
		// past-EOF note is always composed: that is what ends its record.
		if (!section.untold && countDelivery) {
			if (blocker.staleCountedFiles !== writtenFileSet)
				silentCounts.push(countDelivery);
			continue;
		}
		const text =
			(countDelivery ? section.text : section.whole) +
			(note ? `\n${note}` : "");
		replay.push({
			part: {
				text,
				speaksFor: { cites: [bPath] },
				replay: { filePath: bPath, ...section },
				...(hold && { hold }),
			},
			demoted: true,
		});
	}
	policyRun.close();
	const older = runtime.blockers
		.errorsOlderThanSession(sessionId)
		.flatMap(({ filePath, older: found, told }) => {
			const { keptDiagnostics: rows } = applyInlineBlockerPolicy(found, cwd);
			if (rows.length === 0) {
				told();
				return [];
			}
			const file = showPath(toolBaseDir(cwd), filePath).toString();
			const owner = { editedFile: filePath, root: cwd };
			const part: TurnEndPart = {
				text: olderErrorsText(rows, file, owner),
				speaksFor: { cites: [filePath] },
				hold: { onDelivered: told },
			};
			return [part];
		});

	return {
		remaining,
		replay,
		older,
		commitSilentCounts: () => {
			for (const count of silentCounts) count();
		},
		retiredCount: () => retired,
	};
}

/**
 * #3218 criterion 2: "1st", "2nd", "3rd", "4th" … for a retiring write's
 * index in the "Resolved this turn" line. A bare `${n}th` reads as "1th".
 */
export function formatWriteOrdinal(n: number): string {
	const mod100 = n % 100;
	if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
	switch (n % 10) {
		case 1:
			return `${n}st`;
		case 2:
			return `${n}nd`; // spellchecker:disable-line
		case 3:
			return `${n}rd`;
		default:
			return `${n}th`;
	}
}

/**
 * #3218 criterion 2: the turn-end "Resolved" section's share of the message
 * cap. It rides first (the cap must never cut a consumed line) but is never
 * the whole cap: a cleanup report must not crowd the live blockers out
 * (review-3776-r3 W1). At most 40% of the chars and 5 lines, one of them kept
 * for the "… and N more" tail.
 */
const RESOLVED_SHARE_OF_CHARS = 0.4;
const RESOLVED_MAX_LINES = 5;

const formatResolvedTail = (dropped: number) => `… and ${dropped} more`;

/**
 * #3218 criterion 2: the lines for the files whose inline blocker a fresh clean
 * verdict retired, consumed from the ledger. A file this message still lists (a
 * stale blocker's note, which no refresh rewrites) is HELD for the next
 * turn_end, not dropped: the retire is real, and discarding it leaves the agent
 * with a note for a file that is clean.
 */
export function takeResolvedBlockerLines(args: {
	runtime: RuntimeCoordinator;
	cwd: string;
	sessionId: string | undefined;
	/** The message's blocker parts, which ride after these lines. */
	blockers: readonly string[];
	replays: ReadonlyMap<string, BlockerSaid>;
}): { lines: string[]; files: string[]; dropped: number } {
	const { runtime, cwd, sessionId, blockers } = args;
	const unresolvedKeys = new Set<string>();
	for (const { filePath } of args.replays.values())
		unresolvedKeys.add(normalizeMapKey(resolveUnfolded(filePath)));
	const resolvedTailMax = formatResolvedTail(Number.MAX_SAFE_INTEGER).length;
	const resolvedShareChars =
		Math.floor(RUNTIME_CONFIG.turnEnd.maxChars * RESOLVED_SHARE_OF_CHARS) -
		resolvedTailMax;
	const formatResolvedLine = (entry: ResolvedBlockerFile): string => {
		const clause = entry.confirmedClean
			? " confirmed clean"
			: entry.writeIndex === undefined
				? ""
				: ` cleared by the ${formatWriteOrdinal(entry.writeIndex)} write`;
		// "This turn" only for a retire from this turn; an entry a turn_end
		// that delivered nothing left behind is "since the last report".
		const label =
			entry.turnIndex === runtime.turnIndex
				? "Resolved this turn"
				: "Resolved since the last report";
		const head = `${label}: `;
		const tail = ` (${entry.blockerCount} blocker(s)${clause})`;
		let display = showPath(toolBaseDir(cwd), entry.filePath).toString();
		// review-3776-r3 W2: no line is wider than the share, so the one line
		// the floor below always takes can never be the part the cap cuts. The
		// path loses its middle; both ends (root and file name) stay.
		const room = resolvedShareChars - 1 - head.length - tail.length;
		if (display.length > room) {
			const keepHead = Math.ceil((room - 1) / 2);
			display = `${sliceAtCodePointBoundaries(display, 0, keepHead)}…${sliceAtCodePointBoundaries(display, display.length - (room - 1 - keepHead), display.length)}`;
		}
		return `${head}${display}${tail}`;
	};
	// review-3776-verify V1 + review-3776-r3 W1: the section rides FIRST in
	// the message and is sized BEFORE anything is consumed, on both of
	// `capTurnEndMessage`'s axes, to what the live blockers after it leave
	// (their text plus the `\n\n` joining them), never past its share. Room
	// for the widest tail is kept on both axes. So the cap cuts neither a
	// consumed line nor a blocker. A line that does not fit is HELD for the
	// next turn_end; the first is always taken, so the held list drains.
	const blockerText = blockers.join("\n\n");
	const blockerChars = blockers.length > 0 ? blockerText.length + 2 : 0;
	const blockerLines =
		blockers.length > 0 ? blockerText.split("\n").length + 1 : 0;
	const resolvedCharBudget = Math.min(
		resolvedShareChars,
		RUNTIME_CONFIG.turnEnd.maxChars - blockerChars - resolvedTailMax,
	);
	const resolvedLineBudget =
		Math.min(
			RESOLVED_MAX_LINES,
			RUNTIME_CONFIG.turnEnd.maxLines - blockerLines,
		) - 1;
	let resolvedChars = 0;
	let resolvedCount = 0;
	const { files, dropped } = runtime.blockers.consumeResolvedBlockerFiles(
		(entry) => {
			if (unresolvedKeys.has(normalizeMapKey(resolveUnfolded(entry.filePath))))
				return true;
			const cost = formatResolvedLine(entry).length + 1;
			if (
				resolvedCount > 0 &&
				(resolvedCount >= resolvedLineBudget ||
					resolvedChars + cost > resolvedCharBudget)
			)
				return true;
			resolvedChars += cost;
			resolvedCount += 1;
			return false;
		},
		{ sessionId },
	);
	const lines = files.map(formatResolvedLine);
	if (dropped > 0) lines.push(formatResolvedTail(dropped));
	// ONE section, `\n`-joined: ten separate `\n\n`-separated sections would
	// spend 19 of the turn-end message's 20-line budget on blank separators
	// and let `capTurnEndMessage` truncate the overflow line away.
	return { lines, files: files.map((entry) => entry.filePath), dropped };
}
