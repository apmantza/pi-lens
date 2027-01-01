/**
 * The turn end's late answers (#6758): which waiting language-server answers
 * are in, what is said of each, and what happens to its pair when the message
 * is delivered or held. `late-answer-drain.ts` judges an answer; the composer
 * keeps the order, the caps and the pushes. The late runner findings are told
 * through the same {@link LateRows}.
 */

import * as fs from "node:fs";
import { queueMissingAnswerLine } from "../agent-nudge.js";
import {
	recordedFindingKey,
	type InlineBlockerRecord,
} from "../blocker-ledger.js";
import { markLateAnswerRows } from "../dispatch/late-delta.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import type { Diagnostic } from "../dispatch/types.js";
import { lateFindingKey } from "../dispatch/utils/lsp-diagnostics.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import {
	deliveredLateAnswer,
	formatLateAnswerPart,
	holdsRecordedRow,
	judgeLateAnswer,
	LATE_CONFIRM_BUDGET_MS,
	type LateAnswerEntry,
	type LateAnswerVerdict,
	readLateAnswers,
	reconcileLateAnswer,
	recordLateAnswerGap,
	recoverLateAnswer,
	startLateReads,
	untoldLateFindings,
} from "../late-answer-drain.js";
import { logLatency } from "../latency-logger.js";
import { getLSPService, isGone } from "../lsp/capabilities.js";
import {
	canRearmPendingAuxiliary,
	type DeliveredLateAnswer,
	type DrainedPairSettlement,
	drainPendingAuxCapEvictedCount,
	drainPendingAuxiliaryCoverage,
	isAuxBacklogPublished,
	isForeignDrainedPair,
	keepCutPair,
	owesAnswer,
	type PendingAuxCoverageEntry,
	pendingAuxiliaryCoverageSize,
	pendingPairGivenUpReason,
	settleDrainedPendingPair,
} from "../lsp/pending-aux-coverage.js";
import { pathsEqual, toDisplayPath } from "../path-utils.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { LineageHandle, SessionScope } from "../session-scope.js";
import {
	noteLateAnswer,
	saidRows,
	settleWarnings,
	splitLateRows,
	type LateFindingsPart,
	type SplitRows,
	type ToldRow,
	type TranscriptView,
} from "../transcript-delivery.js";
import { settleOwedServer } from "../widget-state.js";
import type { TurnEndHold, TurnEndPart } from "./message.js";

/** The late finding rows of one message: what is told, and what was cut. */
export interface LateRows {
	/** #6623: the message's parts with late linter rows, by their text. */
	readonly parts: Map<
		string,
		{ split: SplitRows; render: (shown?: number) => LateFindingsPart }
	>;
	/**
	 * The late findings the message tells, set before the holds settle, with
	 * the transcript's record of each; a counted warning has none. A listed row
	 * counts as told only when its whole text is kept, except the first listed
	 * row of the message, where place and rule are enough.
	 */
	readonly printed: Map<Diagnostic, ToldRow | undefined>;
	/** #6623, #6625: what to say of these rows; nothing for an empty part. */
	split(
		found: readonly Diagnostic[],
		file: string,
		filePath: string,
	): SplitRows;
	/**
	 * The rows the cap cut. A warning among them is remembered
	 * (`noteCutWarnings`); an error needs no record: the transcript lacks it.
	 */
	settle(filePath: string, split: SplitRows): Diagnostic[];
}

export function createLateRows(
	cwd: string,
	transcript: TranscriptView | undefined,
): LateRows {
	const composed = new Map<string, ToldRow>();
	const printed = new Map<Diagnostic, ToldRow | undefined>();
	const isPrinted = (one: Diagnostic) => printed.has(one);
	return {
		parts: new Map(),
		printed,
		split(found, file, filePath) {
			const split = splitLateRows(found, {
				file,
				filePath,
				fileOf: (path) => toDisplayPath(toRunnerDisplayPath(cwd, path)),
				transcript,
				composed,
			});
			for (const row of split.rowOf.values()) composed.set(row.id, row);
			return split;
		},
		settle(filePath, split) {
			settleWarnings(filePath, split, isPrinted);
			return saidRows(split).filter((one) => !isPrinted(one));
		},
	};
}

/** What the drain reads of the turn end, and where its answers go. */
export interface LateTurn {
	runtime: RuntimeCoordinator;
	sessionId: string | undefined;
	signal: AbortSignal | undefined;
	dbg: (message: string) => void;
	cwd: string;
	turnScope: SessionScope;
	/** The coordinator's scope, which fences the pending-pair store. */
	holdScope: LineageHandle;
	isSecondarySession: boolean;
	storedLateOnly: boolean;
	/** #6162: the late absorb and this drain send one request between them. */
	lateRequested: Set<string>;
	/** The recorded blockers the turn's replay already read. */
	unresolvedBlockers: readonly InlineBlockerRecord[];
	rows: LateRows;
	/**
	 * Adds one advisory part into the message, in mid-drain with its hold: a
	 * turn end that throws later in the drain puts the told pairs back from
	 * there (`settleTurn`).
	 */
	tellPart: (part: TurnEndPart, primary: boolean) => void;
}

/** The drain's counts, in the order the `late_auxiliary_findings` row has. */
const newTally = () => ({
	delivered: 0,
	deltaOld: 0,
	deltaUnknown: 0,
	stale: 0,
	missing: 0,
	rearmed: 0,
	// #6206: delivered blockers' pairs kept for their release (the keep and
	// each later turn end's re-keep); never in `rearmed` or `stuckPairs`.
	kept: 0,
	// #3482: informational, like `probeFailed` — the pair still resolves
	// through rearmed/expired/ceilingExhausted.
	backlogPending: 0,
	clientGone: 0,
	probeFailed: 0,
	cleanConfirmed: 0,
	// #6597: an empty publication its server has not confirmed.
	unconfirmed: 0,
	expired: 0,
	ceilingExhausted: 0,
	answered: 0,
	recovered: 0,
	recoveryFailed: 0,
	// #3102: dropped by the shared finding-policy stack (inline `pi-lens-ignore`
	// / stored disposition / `.pi-lens.json` rule policy) and, separately, by the
	// auxiliary profile's OWN native suppression inside `retagAuxiliaryDiagnostics`.
	// Both are reported in the one bounded per-turn record below — a drop is
	// never silent (shape 10).
	dispositionSuppressed: 0,
	auxSuppressed: 0,
	notifyStallDemoted: 0,
});

interface CoverageGap extends Pick<
	PendingAuxCoverageEntry,
	"filePath" | "serverId" | "role" | "markedAtMs"
> {
	kind: "notify-stall" | "ceiling" | "client-gone";
	/** #6645 r4: the pair's own late-open give-up reason. */
	reason?: string;
	unattributed?: boolean | undefined;
}

/** One drain: the turn, and what it has counted so far. */
interface Drain extends LateTurn {
	drainSessionId: string | undefined;
	tally: ReturnType<typeof newTally>;
	/** Files whose recorded blockers the drain changed. */
	reconciled: Set<string>;
	/** #3813: what the turn-end holds did with pairs the cap cut. */
	holdTally: { rearmed: number; kept: number };
	gaps: CoverageGap[];
	gapRows: { detailed: number; dropped: number };
	stuckPairs: Array<{ filePath: string; serverId: string }>;
}

export interface LateDrain {
	/** Files whose recorded blockers the drain changed. */
	readonly reconciled: ReadonlySet<string>;
	/** #6162: only a stored late answer kept this quiet turn going. */
	readonly storedOnly: boolean;
	/** Present when pairs were waiting: reads them and tells the answers. */
	tell?: () => Promise<void>;
	/** After the holds settled: what they did with the pairs the cap cut. */
	logHolds(): void;
}

/**
 * #2001/#2002: collect-later delivery for auxiliary LSP servers whose
 * aux-grace window expired without a publication (opengrep on Windows:
 * ~8s per scan against a 2s grace — the scanner's eventual findings sat
 * in its client cache, agent-invisible). Probe each pending pair through
 * the read-only cache seam (never spawns), freshness-gate the result
 * against when the pair was marked, and deliver survivors as an advisory.
 * A pair whose client is alive but has STILL published nothing re-arms
 * (baseline preserved, TTL anchor advanced) until the re-arm TTL; a dead
 * client drops silently.
 */
export function takeLateAnswers(turn: LateTurn): LateDrain {
	const startedAt = Date.now();
	// #2168: cap evictions retire a pair before any drain can observe it — read
	// and reset that count here so it folds into this turn's reconciliation
	// sum instead of the pair vanishing uncounted.
	const take = () => ({
		pairs: drainPendingAuxiliaryCoverage(),
		capEvicted: drainPendingAuxCapEvictedCount(),
	});
	// #4161: both belong to the session current now; a replaced one takes none.
	const taken = turn.isSecondarySession
		? take()
		: (turn.holdScope.guardedWrite("turn-end:late-aux", take) ?? {
				pairs: [],
				capEvicted: 0,
			});
	const drain: Drain = {
		...turn,
		// CR J9 / ETUrf: the draining turn's session is its deps id, else the
		// coordinator's telemetry identity (the form `turnSessionId` uses).
		drainSessionId: turn.sessionId ?? turn.runtime.telemetrySessionId,
		tally: newTally(),
		reconciled: new Set(),
		holdTally: { rearmed: 0, kept: 0 },
		gaps: [],
		gapRows: { detailed: 0, dropped: 0 },
		stuckPairs: [],
	};
	return {
		reconciled: drain.reconciled,
		storedOnly: drain.storedLateOnly,
		...(taken.pairs.length > 0 && {
			tell: async () => {
				await tellAnswers(drain, taken.pairs);
				reraiseGaps(drain);
				logDrain(drain, startedAt, taken.pairs.length, taken.capEvicted);
			},
		}),
		logHolds: () => logHolds(drain),
	};
}

/**
 * #6206: every write back to the store after the probe's await goes through
 * the store's one settle operation, which owns the order (a foreign pair back
 * verbatim, then the budget, then the live-entry check). #4161: the write
 * lands only in this session; a dropped one is the stale-write row's, never a
 * `rearmed` count (#4168 F2). One subject for the store (#4168 F3): the row's
 * count carries how many.
 */
function settlePair(
	drain: Drain,
	pair: PendingAuxCoverageEntry,
	delivered?: DeliveredLateAnswer,
): DrainedPairSettlement {
	const { holdScope } = drain;
	const settled = settleDrainedPendingPair(pair, {
		drainSessionId: drain.drainSessionId,
		delivered,
		holdsRecordedBlocker: holdsRecordedBlocker(drain, pair),
		guard: drain.isSecondarySession
			? undefined
			: (write) => holdScope.guardedWrite("turn-end:late-aux-rearm", write),
	});
	// #6626: the pair is spent, so its file's note stops waiting on it.
	if (settled === "expired" || settled === "ceiling")
		settleOwedServer(pair, "gave up");
	return settled;
}

/** #6471 (F6): the rows the pair's own release can retire. */
const holdsRecordedBlocker =
	(drain: Drain, pair: PendingAuxCoverageEntry) => (): boolean =>
		holdsRecordedRow(drain.runtime, pair, drain.drainSessionId);

/** The drain's own buckets for a settled waiting pair. */
function countSettlement(drain: Drain, settled: DrainedPairSettlement): void {
	const { tally } = drain;
	if (settled === "rearmed") tally.rearmed += 1;
	else if (settled === "kept") tally.kept += 1;
	else if (settled === "expired") tally.expired += 1;
	else if (settled === "ceiling") tally.ceilingExhausted += 1;
}

function noteStuck(drain: Drain, pair: PendingAuxCoverageEntry): void {
	if (drain.stuckPairs.length < 20)
		drain.stuckPairs.push({
			filePath: pair.filePath,
			serverId: pair.serverId,
		});
}

function noteGap(
	drain: Drain,
	pair: PendingAuxCoverageEntry,
	gap: Pick<CoverageGap, "kind" | "reason" | "unattributed">,
): void {
	drain.gaps.push({
		filePath: pair.filePath,
		serverId: pair.serverId,
		...(pair.role !== undefined && { role: pair.role }),
		markedAtMs: pair.markedAtMs,
		...gap,
	});
}

/** One file of the drain: its bytes now, read once and only if needed. */
interface LateFile {
	filePath: string;
	displayPath: string;
	read(): string | undefined;
	/** When the bytes were read. */
	readStamp(): number | undefined;
}

function lateFile(cwd: string, filePath: string): LateFile {
	// #3102: the file's CURRENT bytes, for the two content-bound halves
	// of the policy stack (inline `pi-lens-ignore` and the STRICT
	// `false-positive` anchor) and for the auxiliary profile's own
	// native suppression. Read at most ONCE per file per drain, lazily:
	// a turn that drains nothing, finds no live client, re-arms, or
	// confirms clean pays no I/O at all, and a file with several pending
	// servers pays one read for all of them. Measured cost on the one
	// file that does publish: 0.10-0.20 ms typical, 4.0 ms worst case
	// (a 180 KB file, 5 findings, a populated disposition store) against
	// the 3000 ms `HOOK_WALL_BUDGET_MS.turn_end`. A read failure yields
	// `undefined`: the content-free half still applies and nothing is
	// hidden on an I/O error (shape 48).
	let contentRead = false;
	let content: string | undefined;
	let stamp: number | undefined;
	return {
		filePath,
		displayPath: toDisplayPath(toRunnerDisplayPath(cwd, filePath)),
		read() {
			if (!contentRead) {
				contentRead = true;
				stamp = performance.now();
				try {
					content = fs.readFileSync(filePath, "utf-8");
				} catch {
					content = undefined;
				}
			}
			return content;
		},
		readStamp: () => stamp,
	};
}

/** Reads every file's answers at once, then tells them file by file. */
async function tellAnswers(
	drain: Drain,
	drainedPairs: readonly PendingAuxCoverageEntry[],
): Promise<void> {
	const { runtime, signal, storedLateOnly, dbg } = drain;
	const lateObserverDeadline = Date.now() + HOOK_WALL_BUDGET_MS.turn_end;
	const lateConfirmBy = Date.now() + LATE_CONFIRM_BUDGET_MS;
	const byFile = new Map<string, PendingAuxCoverageEntry[]>();
	for (const pair of drainedPairs) {
		const list = byFile.get(pair.filePath);
		if (list) list.push(pair);
		else byFile.set(pair.filePath, [pair]);
	}
	try {
		const service = getLSPService();
		const reads = startLateReads(byFile, (filePath, filePairs) =>
			readLateAnswers({
				service,
				runtime,
				filePath,
				pairs: filePairs,
				sessionId: drain.drainSessionId,
				confirmBy: lateConfirmBy,
				signal,
				requested: drain.lateRequested,
				storedOnly: storedLateOnly,
			}),
		);
		for (const [filePath, pairs] of byFile) {
			let cached: Map<string, LateAnswerEntry>;
			try {
				cached = await (reads.get(filePath) as Promise<typeof cached>);
			} catch {
				// #2027 round-1 P3-2 / #2167 R2-2: a transient probe rejection
				// tells us nothing about the pair's content, so treat it like the
				// "still scanning" branch below — re-arm under the SAME
				// ceiling/TTL bound rather than dropping the coverage outright.
				// `probeFailed` stays an honest per-turn failure count; it is
				// informational (like `stale`/`missing`), not a terminal bucket,
				// since the pair itself still resolves through rearmed/
				// ceilingExhausted/expired below.
				drain.tally.probeFailed += pairs.length;
				// CR ETUrf / EHS3S: the settle restores a foreign pair
				// verbatim even when the probe rejects.
				for (const pair of pairs)
					countSettlement(drain, settlePair(drain, pair));
				continue;
			}
			const file = lateFile(drain.cwd, filePath);
			for (const pair of pairs) {
				const judged = judgePair(drain, file, pair, cached.get(pair.serverId));
				if (judged === undefined) continue;
				// #6230: every receipt of an ambiguous version-less burst has
				// arrived, so waiting cannot repair attribution. Owe one fresh
				// send of the latest content through the service's notify seam;
				// the content-read failure skips the send and the pair stays on
				// its existing re-arm/expiry path.
				if (judged.verdict.kind === "recover") {
					const content = file.read();
					const readStamp = file.readStamp();
					if (
						!storedLateOnly &&
						content !== undefined &&
						readStamp !== undefined
					) {
						const recovery = await recoverLateAnswer({
							service,
							filePath,
							serverId: pair.serverId,
							content,
							readStamp,
							deadline: lateObserverDeadline,
							signal,
							hook: "turn_end",
						});
						if (recovery.recovered) drain.tally.recovered += 1;
						if (recovery.failed) {
							drain.tally.recoveryFailed += 1;
							dbg(
								`turn_end: late-auxiliary recovery failed: ${recovery.error}`,
							);
							const settled = settlePair(drain, pair);
							countSettlement(drain, settled);
							if (settled === "rearmed") noteStuck(drain, pair);
							continue;
						}
					}
				}
				if (
					judged.verdict.kind === "waiting" ||
					judged.verdict.kind === "recover"
				) {
					keepWaiting(drain, pair, judged.cachedEntry, () => {
						void service.reconcilePendingPrimaryOpen(filePath, pair.serverId);
					});
				} else if (
					judged.verdict.kind === "clean" ||
					judged.verdict.kind === "unconfirmed"
				) {
					tellClean(drain, filePath, pair, judged.cachedEntry, judged.verdict);
				} else {
					tellFindings(drain, file, pair, judged.cachedEntry, judged.verdict);
				}
			}
		}
	} catch (err) {
		dbg(`turn_end: late-auxiliary probe failed: ${err}`);
	}
}

type OpenVerdict = Exclude<LateAnswerVerdict, { kind: "gone" | "demoted" }>;

/**
 * Judges one pair. A pair this turn cannot say anything of (foreign, its
 * client gone, demoted) is settled here and returns nothing.
 */
function judgePair(
	drain: Drain,
	file: LateFile,
	pair: PendingAuxCoverageEntry,
	cachedEntry: LateAnswerEntry | undefined,
): { cachedEntry: LateAnswerEntry; verdict: OpenVerdict } | undefined {
	const { runtime, holdScope, tally } = drain;
	// CR J9 / #6427 C3.1: another session's pair (primary or
	// auxiliary) is not this turn's to consume — restore it verbatim
	// for its producing session's turn end.
	if (isForeignDrainedPair(pair, drain.drainSessionId)) {
		// EHS3S: restore verbatim, at any count/TTL — retirement is
		// the producing session's turn end (or the session reset),
		// never a bystander's drain.
		settlePair(drain, pair);
		return undefined;
	}
	// #6626: the session may be replaced while the read above waits.
	const verdict = judgeLateAnswer({
		recordable: runtime.isCurrentSession(holdScope.scopeId),
		pair,
		entry: cachedEntry,
		cwd: drain.cwd,
		readContent: file.read,
		// #6471: past its re-arm bound the pair leaves with this read.
		final: !canRearmPendingAuxiliary(pair),
		recordedBlockers: () =>
			runtime.blockers.getInlineBlockerDiagnostics(pair.filePath),
	});
	if (cachedEntry === undefined || verdict.kind === "gone") {
		tally.clientGone += 1;
		settleOwedServer(pair, "gave up");
		// #6644: a primary pair whose spawn failed (or client vanished)
		// ends as a recorded gap, never as a clean answer.
		if (pair.role === "primary" && owesAnswer(pair) && !isGone(pair.filePath)) {
			const reason = pendingPairGivenUpReason(pair);
			noteGap(drain, pair, {
				kind: "client-gone",
				...(reason !== undefined && { reason }),
			});
		}
		return undefined;
	}
	if (verdict.kind === "demoted") {
		// #2356: notify-stall teardown is a transient absence while the
		// breaker cools down, but only for a pair marked before teardown.
		tally.notifyStallDemoted += 1;
		const settled = settlePair(drain, pair);
		countSettlement(drain, settled);
		if (settled === "rearmed") noteStuck(drain, pair);
		else if (settled === "expired" || settled === "ceiling")
			noteGap(drain, pair, { kind: "notify-stall" });
		return undefined;
	}
	return { cachedEntry, verdict };
}

type FoundVerdict = Exclude<
	OpenVerdict,
	{ kind: "waiting" | "recover" | "clean" | "unconfirmed" }
>;

function tellFindings(
	drain: Drain,
	file: LateFile,
	pair: PendingAuxCoverageEntry,
	cachedEntry: LateAnswerEntry,
	verdict: FoundVerdict,
): void {
	const { runtime, holdScope, tally, drainSessionId } = drain;
	const { filePath } = file;
	const isPrimaryPair = pair.role === "primary";
	tally.auxSuppressed += verdict.auxSuppressed;
	tally.stale += verdict.stale;
	tally.missing += verdict.missing;
	if (verdict.kind === "stale") {
		countSettlement(drain, settlePair(drain, pair));
		return;
	}
	// #6645 r5: a partial answer holds only part of the error set; it
	// cannot establish that an earlier error is gone, for either role.
	if (!verdict.partial) noteLateAnswer(filePath, pair.serverId, verdict.kept);
	if (verdict.live === 0) {
		// #6471: a partial answer concludes nothing, a held pair stays.
		// #6094: a finished one of a primary may still be replaced.
		const read =
			isPrimaryPair && !verdict.partial
				? deliveredLateAnswer(cachedEntry.publishedAt, verdict)
				: undefined;
		if ((verdict.partial || read) && settlePair(drain, pair, read) === "kept")
			tally.kept += 1;
		else tally.answered += 1;
		return;
	}
	tally.dispositionSuppressed += verdict.suppressed;
	/**
	 * #6206 (Ea6Y_), #6471: delivering a primary answer keeps the pair,
	 * watermarked with this publication, as settle does; a later
	 * publish then has a pair to tell the rest or release the gate.
	 */
	const delivered = isPrimaryPair
		? deliveredLateAnswer(cachedEntry.publishedAt, verdict)
		: undefined;
	if (runtime.isCurrentSession(holdScope.scopeId)) {
		// #6094 r13 (Ez, E8): the same reconcile the commit gate's
		// absorb calls — record the blocking survivors and retire the
		// rows this server no longer reports (a warning-only or fully
		// suppressed answer retires the error) — then the composer re-renders
		// this file's replay part, which was rendered before this probe, so
		// this turn's message carries what the gate now holds.
		const outcome = reconcileLateAnswer(runtime, pair, verdict, drainSessionId);
		if (outcome.recorded > 0 || outcome.retired > 0)
			drain.reconciled.add(filePath);
	}
	const split = drain.rows.split(
		markLateAnswerRows(filePath, notReplayed(drain, filePath, pair, verdict)),
		file.displayPath,
		filePath,
	);
	tally.deltaOld += split.old;
	tally.deltaUnknown += split.unknown.length;
	const said = saidRows(split);
	if (said.length === 0) {
		// Nothing new, or every finding was suppressed. This is a PUSH
		// surface: silence after a mark is the mark working, not a clean
		// verdict, so the count rides the bounded per-turn record below
		// instead of re-announcing the suppression every single turn.
		tally.answered += 1;
		if (delivered) countSettlement(drain, settlePair(drain, pair, delivered));
		return;
	}
	tally.delivered += split.listed.length;
	tally.answered += 1;
	// #1616 suppressed-bucket rule: a delivery that still has
	// something to say states what it dropped, once per delivery.
	const renderPart = (shown?: number) =>
		formatLateAnswerPart({
			serverId: pair.serverId,
			displayPath: file.displayPath,
			split,
			suppressed: verdict.suppressed,
			carried: verdict.carried,
			shown,
		});
	const part = renderPart().text;
	drain.rows.parts.set(part, { split, render: renderPart });
	drain.tellPart(
		{
			text: part,
			// #4617: the part is about its file, which a no-write turn did not edit.
			speaksFor: { cites: [filePath] },
			hold: pairHold(drain, { pair, filePath, split, verdict, delivered }),
		},
		isPrimaryPair,
	);
}

/**
 * Still scanning (or published nothing yet) — keep waiting so a scan finishing
 * before the NEXT turn end still delivers. Two clocks, deliberately
 * decoupled: the freshness baseline (`markedAtMs`) NEVER moves — it is what
 * the delivery gate stats against — while the re-arm TTL is anchored on
 * `lastRearmedAtMs`, advanced by every successful empty probe: the scanner is
 * demonstrably alive, just slow.
 */
function keepWaiting(
	drain: Drain,
	pair: PendingAuxCoverageEntry,
	cachedEntry: LateAnswerEntry,
	reconcileOpen: () => void,
): void {
	// #3482: a publish inside the backlog is counted beside the
	// verdict that keeps the pair waiting.
	if (!isAuxBacklogPublished(pair)) drain.tally.backlogPending += 1;
	const settled = settlePair(drain, pair);
	countSettlement(drain, settled);
	const isPrimaryPair = pair.role === "primary";
	if (
		!drain.storedLateOnly &&
		isPrimaryPair &&
		(settled === "rearmed" || settled === "kept")
	)
		reconcileOpen();
	// Ahead of the two records below: a throw here ends the drain without them.
	if (settled === "rearmed") noteStuck(drain, pair);
	// #6471: a primary's cache can hold an older publication, or
	// one still held back, so any drop without a delivery counts.
	// A primary that leaves by its TTL is as unanswered as one at
	// the ceiling; an auxiliary's TTL expiry records none.
	if (
		(settled === "ceiling" || (isPrimaryPair && settled === "expired")) &&
		owesAnswer(pair) &&
		(isPrimaryPair || cachedEntry.publishedAt === undefined)
	)
		noteGap(drain, pair, {
			kind: "ceiling",
			unattributed: cachedEntry.unattributed,
		});
}

function tellClean(
	drain: Drain,
	filePath: string,
	pair: PendingAuxCoverageEntry,
	cachedEntry: LateAnswerEntry,
	verdict: Extract<OpenVerdict, { kind: "clean" | "unconfirmed" }>,
): void {
	const { runtime, holdScope, drainSessionId } = drain;
	const isPrimaryPair = pair.role === "primary";
	if (verdict.kind === "clean") noteLateAnswer(filePath, pair.serverId, []);
	// #6417: an auxiliary's clean answer retires its rows too; the
	// file is read only when it has some.
	if (
		verdict.kind === "clean" &&
		runtime.isCurrentSession(holdScope.scopeId) &&
		(isPrimaryPair || holdsRecordedRow(runtime, pair, drainSessionId))
	) {
		// CR R7-T3: the absorb ran before the drain, so a clean settle
		// that landed in between retires the recorded rows through the
		// one reconcile the absorb calls, before the pair is consumed.
		const outcome = reconcileLateAnswer(
			runtime,
			pair,
			{ kept: [], partial: false, ...verdict },
			drainSessionId,
		);
		if (outcome.retired > 0) drain.reconciled.add(filePath);
	}
	if (verdict.kind === "clean") drain.tally.cleanConfirmed += 1;
	else drain.tally.unconfirmed += 1;
	// #6094: the server may still replace an empty answer, so the
	// pair stays for the finding, watermarked with this one.
	if (isPrimaryPair)
		countSettlement(
			drain,
			settlePair(drain, pair, {
				publishedAtMs: cachedEntry.publishedAt,
				keys: [],
				clean: verdict.kind === "clean",
			}),
		);
}

/**
 * CR J3: the replay delivers blocking survivors; the advisory carries only the
 * rest. #6734: a file whose entry is stale has no live replay, so only what
 * the turn's replay already read stays out. #6206 (6249 F1), #6471: of a kept
 * pair's newer publication, only what is new.
 */
function notReplayed(
	drain: Drain,
	filePath: string,
	pair: PendingAuxCoverageEntry,
	verdict: { kept: Diagnostic[] },
): Diagnostic[] {
	const { runtime, holdScope, sessionId } = drain;
	const onFile = (row: { filePath: string }): boolean =>
		pathsEqual(row.filePath, filePath);
	const liveReplay = runtime.blockers
		.getInlineBlockersSnapshot({ sessionId })
		.some((row) => !row.stale && onFile(row));
	const replayed = new Set(
		drain.unresolvedBlockers
			.filter(onFile)
			.flatMap((row) => row.diagnostics ?? [])
			.map(recordedFindingKey),
	);
	// A replaced session records nothing, so it replays nothing.
	const current = runtime.isCurrentSession(holdScope.scopeId);
	return untoldLateFindings(pair, verdict.kept).filter(
		(f) =>
			f.semantic !== "blocking" ||
			(current && !liveReplay && !replayed.has(recordedFindingKey(f))),
	);
}

/** What delivering or holding one told answer does with its pair. */
function pairHold(
	drain: Drain,
	told: {
		pair: PendingAuxCoverageEntry;
		filePath: string;
		split: SplitRows;
		verdict: { kept: Diagnostic[] };
		delivered: DeliveredLateAnswer | undefined;
	},
): TurnEndHold {
	const { pair, filePath, split, verdict, delivered } = told;
	const { rows, holdTally, drainSessionId } = drain;
	const said = saidRows(split);
	// #3813, #6623: the drain cleared the pair. The rows the cap cut put
	// it back, with its baseline unmoved, so the next reader judges the
	// same answer again and tells the rest. The answer is here, so that
	// spends no re-arm budget and has no time limit: it ends when the
	// rows are told or the file changes.
	const keepUntold = (untold: readonly Diagnostic[]) => {
		const left = new Set(untold.map(lateFindingKey));
		const toldKeys = verdict.kept
			.map(lateFindingKey)
			.filter((key) => !left.has(key));
		if (keepCutPair(pair, toldKeys)) holdTally.rearmed += 1;
	};
	return {
		onDelivered: () => {
			// A part that leads the message and cannot fit counts as
			// delivered, though the cap cut some of its rows. With no row
			// of it printed, the pair is not restored: keeping it would
			// lead every message the same way and starve later answers.
			const cut = rows.settle(filePath, split);
			if (cut.length > 0 && cut.length < said.length) {
				keepUntold(cut);
				return;
			}
			// #6206: a delivered primary part keeps the pair, as the
			// branch above does.
			if (!delivered) return;
			const settled = settleDrainedPendingPair(pair, {
				drainSessionId,
				delivered,
				holdsRecordedBlocker: holdsRecordedBlocker(drain, pair),
			});
			if (settled === "kept") holdTally.kept += 1;
		},
		// Every row, printed or not: the entry may not reach the
		// transcript, and the transcript leaves out the ones it shows.
		onHeld: () => {
			rows.settle(filePath, split);
			keepUntold(said);
		},
	};
}

/**
 * #2356: a demoted scanner that never gets replaced remains a coverage gap.
 * Re-raise it once when the existing bounded late-pair window closes,
 * preserving the server/file identity in both the ledger and latency row.
 */
function reraiseGaps(drain: Drain): void {
	for (const pair of drain.gaps) {
		const isNotifyStall = pair.kind === "notify-stall";
		const emitted = recordLateAnswerGap({
			pair,
			reason:
				pair.kind === "client-gone"
					? (pair.reason ?? "late-primary-client-gone")
					: isNotifyStall
						? "notify-stall-replacement-unavailable"
						: pair.role === "primary"
							? "late-primary-no-settled-answer-at-rearm-ceiling"
							: pair.unattributed
								? "late-auxiliary-unattributed-publication-at-rearm-ceiling"
								: "late-auxiliary-never-published-at-rearm-ceiling",
			turnIndex: drain.runtime.turnIndex,
			sessionId: drain.drainSessionId ?? "",
			reRaised: isNotifyStall,
		});
		drain.gapRows[emitted ? "detailed" : "dropped"] += 1;
	}
	queueMissingAnswerLine(
		drain.turnScope,
		drain.gaps.map((pair) => pair.serverId),
	);
}

function logDrain(
	drain: Drain,
	startedAt: number,
	pending: number,
	capEvicted: number,
): void {
	const gapsOf = (kind: CoverageGap["kind"]) =>
		drain.gaps.filter((pair) => pair.kind === kind).length;
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: drain.cwd,
		phase: "late_auxiliary_findings",
		durationMs: Date.now() - startedAt,
		metadata: {
			pending,
			pairCreated: pending + capEvicted,
			pendingAfter: pendingAuxiliaryCoverageSize(),
			...drain.tally,
			coverageGapReRaised: gapsOf("notify-stall"),
			coverageGapAtCeiling: gapsOf("ceiling"),
			coverageGapReRaisedDetailed: drain.gapRows.detailed,
			coverageGapReRaisedDropped: drain.gapRows.dropped,
			capEvicted,
			stuckPairs: drain.stuckPairs,
		},
	});
}

/**
 * One row per turn: the `late_auxiliary_findings` row was logged before the cap
 * ran, so a hold's re-arm (or loss) is only here.
 */
function logHolds({ holdTally, cwd }: Drain): void {
	if (holdTally.rearmed + holdTally.kept === 0) return;
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: cwd,
		phase: "late_auxiliary_holds",
		durationMs: 0,
		metadata: {
			...holdTally,
			pendingAfter: pendingAuxiliaryCoverageSize(),
		},
	});
}
