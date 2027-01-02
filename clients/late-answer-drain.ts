/**
 * The one judgement of a late language-server answer (#6369, #6471), read by
 * turn end, final settlement and the commit gate ({@link judgeLateAnswer}).
 * Each reader keeps its own store writes; those differ on purpose.
 */
import {
	lateFindingsPart,
	type LateFindingsPart,
	noteLateAnswer,
	type SplitRows,
	settleWarnings,
	splitLateRows,
	type ToldRow,
	type TranscriptView,
} from "./transcript-delivery.js";
import { classifyAnalysisRoot } from "./analysis-root.js";
import type { CacheManager } from "./cache-manager.js";
import {
	forgetCascadePendingNeighbor,
	PRIMARY_SERVER_SOURCES,
} from "./cascade-format.js";
import { checkoutInScopeAt, resyncGitGuardAfterRetire } from "./git-guard.js";
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { retagAuxiliaryDiagnostics } from "./dispatch/auxiliary-lsp.js";
import {
	convertLspDiagnostics,
	lateFindingKey,
} from "./dispatch/utils/lsp-diagnostics.js";
import { testGateRole } from "./file-role.js";
import type { LSPDiagnostic } from "./lsp/client.js";
import { demoteEnvironmentGapDiagnostics } from "./lsp/environment-gap.js";
import {
	type DeliveredLateAnswer,
	type PendingAuxCoverageEntry,
	consumeSettledPendingPair,
	hasDeliveredAnswer,
	hasNewerLatePublication,
	isForeignDrainedPair,
	questionAskedAt,
	peekLatePrimaryPairsToSettle,
	isStoredPendingAuxiliaryPair,
	isAuxBacklogPublished,
	keepSettledPrimaryPair,
	lateRequestKey,
	lateRequestsSent,
	owesAnswer,
	pendingPairGivenUpReason,
	releaseClaimedSettledPairs,
	setLateRequestsSent,
	withPendingPairClaimsAtSettle,
} from "./lsp/pending-aux-coverage.js";
import type { DeferredBlockerRecording } from "./deferred-runner-blockers.js";
import { hashContentBytes } from "./content-stamp.js";
import {
	changedLinesFor,
	markLateAnswerRows,
	startsRequest,
} from "./dispatch/late-delta.js";
import { type Diagnostic, isOutsideEditScope } from "./dispatch/types.js";
import { releaseUnowedRestatements } from "./owed-restatement.js";
import { peekOwnedLspService } from "./lsp/service-singleton.js";
import { stampLineHashes } from "./line-alignment.js";
import { normalizeMapKey, pathsEqual } from "./path-utils.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

import * as fs from "node:fs";
import { bounded, deadlineAfter, sleep } from "./deadline-utils.js";
import { emitBounded } from "./bounded-telemetry.js";
import {
	claimMissingAnswerLine,
	queueMissingAnswerLine,
} from "./agent-nudge.js";
import { getLSPService, isGone } from "./lsp/capabilities.js";
import {
	AUX_ANSWER_ALLOWANCE_MS,
	auxiliaryAnswerDeadline,
	getStrategy,
} from "./lsp/wait-policy/index.js";
import { claimPhaseOncePerSession, logLatency } from "./latency-logger.js";
import type { SessionScope } from "./session-scope.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { ownsRow, speaksFor } from "./blocker-ledger.js";
import {
	recordDeferredRunnerOutcome,
	recordLateServerAnswer,
	settleOwedServer,
} from "./widget-state.js";
import { showPath, toolBaseDir } from "./path-types.js";

/** What one reader's probe of a pair's client cache returned. */
export interface LateAnswerEntry {
	diags: LSPDiagnostic[];
	publishedAt?: number | undefined;
	/** Answered while the server's deferred check was still running. */
	progressActive?: boolean;
	/** #6094 r13 (Db3): a newer publish waits in the client's quiet window. */
	publishPending?: boolean;
	/** #6506: the scan ended with nothing to say; a later publish clears it. */
	notCovered?: boolean;
	answerRecoveryOwed?: boolean;
	unattributed?: boolean;
	/** #6417: the hash of the bytes the answer is proven to be about. */
	aboutHash?: string | undefined;
	/** #6417: the server can be asked for that proof. */
	confirmable?: boolean;
	/** #6162: the server can be requested for its answer, about the bytes it
	 *  holds with this hash. */
	requestableHash?: string | undefined;
	/** #6162: which answer about the file was the server's latest. */
	answerSerial?: number | undefined;
	/** #6417: it was asked and gave none, so its answer concludes nothing. */
	unconfirmed?: boolean;
	sentAtMs?: number | undefined;
	/** #6094: false until the server first publishes, answers a pull or reports progress. */
	hasSpoken?: boolean;
	/** The client was removed by notify-stall teardown and may be replaced. */
	notifyStallDemoted?: boolean;
	demotedAt?: number;
}

/**
 * `gone`: no live client will answer. `demoted`: the client was torn down for
 * a notify stall after the mark and may be replaced. `recover`: one fresh send
 * is owed. `waiting`: nothing settles the pair yet. `clean`: an empty answer.
 * No reader drops a primary pair on it: the server may replace it (#6094).
 * `unconfirmed` (#6597): an empty publication of a server that can be asked and
 * has not said it is about these bytes. It retires nothing and nobody waits on
 * it: the pair stays for the publication that may replace it.
 * `stale`: the file changed since the mark. `answered`: see the counts;
 * `live` is the current findings on a line, before the finding policy.
 * `partial` (#6471): findings of a primary whose check still owes the rest, or
 * whose proof for a recorded blocker is still to be asked for (#6417). A
 * partial answer tells its findings and concludes nothing: it retires no
 * blocker, sets no delivered watermark, and is no missing answer.
 */
export type LateAnswerVerdict =
	| { kind: "gone" }
	| { kind: "demoted" }
	| { kind: "recover" }
	| { kind: "waiting"; partial: boolean }
	| {
			kind: "clean";
			aboutHash?: string | undefined;
			publishedAt?: number | undefined;
	  }
	| { kind: "unconfirmed" }
	| LateAnswerJudged;

type LateAnswerJudged = { kind: "stale" | "answered" } & LateAnswerFindings;

interface LateAnswerFindings {
	live: number;
	kept: Diagnostic[];
	suppressed: number;
	auxSuppressed: number;
	/** Entries no reader can deliver: without a line, or on a deleted file. */
	missing: number;
	stale: number;
	partial: boolean;
	aboutHash?: string | undefined;
	publishedAt?: number | undefined;
	/** #6094: found before the last edit, with nothing published since. */
	carried?: boolean;
	/**
	 * #3897: blockers the edit-scope rule withheld. `kept` holds them as
	 * advisory errors; here they are still observed, so a recorded one stays.
	 */
	outOfEditScope?: Diagnostic[];
}

/**
 * `entry` undefined means the probe answered and holds nothing for the pair.
 * #6626: a reader that delivers also records the accepted answer for the panel
 * and `lens_diagnostics` ({@link recordJudgedAnswer}).
 */
export function judgeLateAnswer(
	args: Parameters<typeof judgeAnswer>[0] & {
		/** False once the reader's session was replaced: the record is not its. */
		recordable?: boolean;
	},
): LateAnswerVerdict {
	const verdict = judgeAnswer(args);
	if (args.quiet !== true && args.recordable !== false)
		recordJudgedAnswer(args.pair, args.entry, verdict);
	return verdict;
}

/**
 * #6626: findings an edit carried are older than the widget record, so they are
 * not recorded. Only an answer {@link mayRetireRecorded} would let retire a
 * blocker removes a row there, so the two never disagree; every other
 * publication only adds. A scan that covered nothing names no bytes.
 */
function recordJudgedAnswer(
	pair: PendingAuxCoverageEntry,
	entry: LateAnswerEntry | undefined,
	verdict: LateAnswerVerdict,
): void {
	const published =
		verdict.kind === "answered"
			? !verdict.carried
			: verdict.kind === "clean" ||
				verdict.kind === "stale" ||
				verdict.kind === "unconfirmed" ||
				entry?.unconfirmed === true;
	if (!published) return;
	const bytes = readBytes(pair.filePath);
	const answer =
		verdict.kind === "clean"
			? { partial: false, aboutHash: verdict.aboutHash }
			: verdict.kind === "answered" && verdict.missing === 0
				? verdict
				: undefined;
	const diskHash = bytes && hashContentBytes(bytes);
	// Findings that name another text are not this file's.
	const aboutOther =
		verdict.kind === "answered" && aboutOtherText(verdict.aboutHash, diskHash);
	recordLateServerAnswer(
		pair.filePath,
		pair.serverId,
		verdict.kind === "answered" && !aboutOther ? verdict.kept : [],
		{
			readAtMs: questionAskedAt(pair, entry?.publishedAt),
			proven:
				diskHash !== undefined &&
				answer !== undefined &&
				mayRetireRecorded(answer, diskHash),
		},
	);
}

function judgeAnswer(args: {
	pair: PendingAuxCoverageEntry;
	entry: LateAnswerEntry | undefined;
	cwd: string;
	readContent: () => string | undefined;
	/** A reader that only peeks: it writes no freshness record and consumes no pair. */
	quiet?: boolean;
	/** #6471: the last read a reader makes of this pair, so a primary's findings are judged as the commit gate judges them. */
	final?: boolean;
	/** The file's recorded blockers, which the gate and the replay tell (#6094). */
	recordedBlockers?: () => readonly Diagnostic[] | undefined;
}): LateAnswerVerdict {
	const { pair, entry } = args;
	// #6645 r4: a late open that gave the pair up has no answer to wait for.
	if (pendingPairGivenUpReason(pair) !== undefined) return { kind: "gone" };
	if (!entry) return { kind: "gone" };
	const isPrimaryPair = pair.role === "primary";
	if (entry.notifyStallDemoted) {
		// #2356: transient only for an auxiliary marked before the teardown. A
		// later mark belongs to the missing generation.
		return !isPrimaryPair &&
			entry.demotedAt !== undefined &&
			questionAskedAt(pair) <= entry.demotedAt
			? { kind: "demoted" }
			: { kind: "gone" };
	}
	if (entry.notCovered === true) return { kind: "clean" };
	if (entry.answerRecoveryOwed === true) return { kind: "recover" };
	// #6206: newer than the mark, and than the answer a kept pair delivered.
	if (!hasNewerLatePublication(pair, entry.publishedAt))
		return judgeCarriedFindings(args) ?? { kind: "waiting", partial: false };
	// #3482: and past the scans a scanner still owed at the mark. A primary
	// publishes less often than it is sent to (#6471): see below.
	const unsettled = isPrimaryPair
		? latePrimaryAnswerUnsettled(pair, entry)
		: !isAuxBacklogPublished(pair);
	const partial = isPrimaryPair && unsettled && entry.diags.length > 0;
	const takesPart =
		partial &&
		entry.publishPending !== true &&
		(args.quiet === true || args.final === true);
	if (unsettled && !takesPart) return { kind: "waiting", partial };
	if (entry.diags.length === 0)
		return entry.confirmable === true && entry.aboutHash === undefined
			? { kind: "unconfirmed" }
			: {
					kind: "clean",
					aboutHash: entry.aboutHash,
					publishedAt: entry.publishedAt,
				};
	return {
		...judgeLateFindings({
			...args,
			diags: entry.diags,
			publishedAt: entry.publishedAt,
			partial: partial || entry.unconfirmed === true,
		}),
		aboutHash: entry.aboutHash,
		publishedAt: entry.publishedAt,
	};
}

/**
 * #6094: the findings an edit took from an untold answer
 * ({@link PendingAuxCoverageEntry.carried}). Told when no newer answer is due,
 * or at the reader's last read: until then the server may still withdraw them.
 * None is a blocker, so the commit gate records nothing for them, because
 * nothing says they hold for the new text. One that is a recorded blocker was
 * told by the gate that read it, and is not told again. They are older than the
 * last edit by definition, and the part says so, so the file's time is not
 * compared with the mark: that could only drop them. A deleted file still drops
 * them. `undefined`: nothing to tell now.
 */
function judgeCarriedFindings(
	args: Parameters<typeof judgeAnswer>[0],
): LateAnswerVerdict | undefined {
	const { pair } = args;
	const { carried } = pair;
	if (!carried) return undefined;
	if (!pair.noAnswerDue && args.final !== true) return undefined;
	const verdict = judgeLateFindings({
		...args,
		pair: { ...pair, markedAtMs: Date.now() },
		diags: [...carried],
		partial: true,
	});
	if (verdict.kind !== "answered") return undefined;
	const recorded = new Set(args.recordedBlockers?.()?.map(lateFindingKey));
	const kept = verdict.kept.flatMap((d) =>
		recorded.has(lateFindingKey(d))
			? []
			: [{ ...d, semantic: "warning" as const }],
	);
	return kept.length > 0 ? { ...verdict, kept, carried: true } : undefined;
}

/**
 * #6094 r13: a primary's published answer does not settle the pair while a
 * newer publish waits in the client's quiet window (Db3), its server's check is
 * running (CR Jh) or that check may still begin (r3). Turn end and settle wait
 * with findings in hand too (#6471): the check may add to them, and one message
 * is better than two. The commit gate only peeks, and a last read (settle at
 * its wall, turn end when the pair is past its re-arm bound) has no later one,
 * so these take what is published.
 * The publication backlog holds only an empty answer of a server that checks
 * under progress (EHS3F): its native empty set comes before its check. Any other
 * server may publish less often than it is sent to (on change only, or once for
 * two sends), so its backlog may never close, and holding the empty answer kept
 * a fixed error blocking for good (#6094).
 */
function latePrimaryAnswerUnsettled(
	pair: PendingAuxCoverageEntry,
	entry: LateAnswerEntry,
): boolean {
	if (entry.publishPending === true || entry.progressActive === true)
		return true;
	const { progressBeginGraceMs: grace, workDoneProgress } = getStrategy(
		pair.serverId,
	);
	if (grace !== undefined && Date.now() - questionAskedAt(pair) < grace)
		return true;
	return (
		workDoneProgress === true &&
		entry.diags.length === 0 &&
		!isAuxBacklogPublished(pair)
	);
}

/** Freshness, then policy, on an admitted answer that holds findings. */
function judgeLateFindings(args: {
	pair: PendingAuxCoverageEntry;
	diags: LSPDiagnostic[];
	publishedAt?: number | undefined;
	cwd: string;
	readContent: () => string | undefined;
	quiet?: boolean;
	partial: boolean;
}): LateAnswerJudged {
	const { pair, cwd, readContent, partial } = args;
	const isPrimaryPair = pair.role === "primary";
	// #4532: a missing install blocks no more here than in time.
	const rawDiags = isPrimaryPair
		? demoteEnvironmentGapDiagnostics(args.diags, { filePath: pair.filePath })
		: args.diags;
	const nothing = (missing: number, stale: number, auxSuppressed: number) => ({
		kind: stale > 0 ? ("stale" as const) : ("answered" as const),
		live: 0,
		kept: [],
		suppressed: 0,
		auxSuppressed,
		missing,
		stale,
		partial,
	});
	// Conversion drops entries without a line, so partition before native retagging.
	const anchored = rawDiags.filter((d) => d.range?.start?.line !== undefined);
	if (anchored.length === 0) return nothing(rawDiags.length, 0, 0);
	const content = readContent();
	const converted = convertLspDiagnostics(
		anchored,
		normalizeMapKey(pair.filePath),
		isPrimaryPair ? undefined : { tool: pair.serverId },
	);
	// Conversion maps 1:1, and the re-tag keeps the objects.
	const rangeOf = new Map(converted.map((d, i) => [d, anchored[i]?.range]));
	const retained = isPrimaryPair
		? converted
		: retagAuxiliaryDiagnostics(converted, anchored, content ?? "", {
				cwd,
				fileRole: testGateRole(pair.filePath),
			});
	const auxSuppressed = converted.length - retained.length;
	if (retained.length === 0) return nothing(0, 0, auxSuppressed);
	const source = isPrimaryPair
		? "late-primary-findings"
		: "late-auxiliary-findings";
	const gate = gateFindingsByPathFreshness({
		cwd,
		quiet: args.quiet === true,
		sources: {
			[source]: {
				findings: retained,
				scannedAt: questionAskedAt(pair, args.publishedAt),
				citedPath: () => pair.filePath,
			},
		},
	})[source]!;
	const missing = retained.length - gate.live.length - gate.stale.length;
	if (gate.live.length === 0)
		return nothing(missing, gate.stale.length, auxSuppressed);
	const { kept, suppressed } = applyPushedFindingPolicy(gate.live, {
		cwd,
		filePath: pair.filePath,
		content,
	});
	const changedLines = changedLinesFor(pair.filePath, content ?? "");
	const outOfEditScope = kept.filter((d) =>
		isOutsideEditScope(d, rangeOf.get(d), changedLines),
	);
	return {
		kind: "answered",
		live: gate.live.length,
		kept: kept.map((d) =>
			outOfEditScope.includes(d)
				? {
						...d,
						semantic: "warning" as const,
						severity: "warning" as const,
						reportedSeverity: "error" as const,
					}
				: d,
		),
		...(outOfEditScope.length > 0 && { outOfEditScope }),
		suppressed,
		auxSuppressed,
		missing,
		stale: gate.stale.length,
		partial,
	};
}

/**
 * What an answer adds to the findings its pair already told (#6471). Turn end
 * and settle both deliver through this, so a check's later part is told and a
 * republished finding is not told twice, whichever reader told the first part.
 */
export function untoldLateFindings(
	pair: PendingAuxCoverageEntry,
	kept: readonly Diagnostic[],
): Diagnostic[] {
	return kept.filter((d) => !pair.toldKeys?.has(lateFindingKey(d)));
}

/** A verdict a reader records as read: it told, cleared or confirmed nothing. */
type ReadLateAnswer = Exclude<
	LateAnswerVerdict,
	{ kind: "gone" | "demoted" | "recover" | "waiting" }
>;

/**
 * The record of a delivered answer, for every reader: what it told
 * ({@link untoldLateFindings}) and, apart from that, whether the pair is done
 * with this publication. A check that still runs (#6471) and an answer about
 * other text than the disk's (#6094) are not: the text may come back, and then
 * this answer can still clear a recorded error.
 */
export function deliveredLateAnswer(
	filePath: string,
	publishedAtMs: number | undefined,
	answer: ReadLateAnswer,
): DeliveredLateAnswer {
	const bytes = readBytes(filePath);
	const open =
		(answer.kind === "answered" && answer.partial) ||
		(answer.kind !== "unconfirmed" &&
			aboutOtherText(answer.aboutHash, bytes && hashContentBytes(bytes)));
	return {
		publishedAtMs: open ? undefined : publishedAtMs,
		keys: answer.kind === "answered" ? answer.kept.map(lateFindingKey) : [],
		clean: answer.kind === "clean",
	};
}

/** Does the answer name other bytes than the disk's? An unnamed one does not. */
function aboutOtherText(
	aboutHash: string | undefined,
	diskHash: string | undefined,
): boolean {
	return (
		diskHash !== undefined && aboutHash !== undefined && aboutHash !== diskHash
	);
}

/** The one wording of a late answer's findings (#6471). */
export const formatLateAnswerPart = (args: {
	serverId: string;
	displayPath: string;
	split: SplitRows;
	suppressed: number;
	carried?: boolean | undefined;
	shown?: number | undefined;
}): LateFindingsPart =>
	lateFindingsPart({
		tool: args.serverId,
		file: args.displayPath,
		split: args.split,
		suppressed: args.suppressed,
		carried: args.carried,
		shown: args.shown,
	});

const LATE_GAP_DETAIL_CAP_PER_TURN = 20;

/**
 * The one record of a missing answer (#6471), written by turn end and settle:
 * one detail row per session, server and file.
 */
export function recordLateAnswerGap(args: {
	pair: Pick<
		PendingAuxCoverageEntry,
		"filePath" | "serverId" | "role" | "markedAtMs"
	>;
	reason: string;
	turnIndex: number;
	sessionId: string;
	/** #2356: the re-raise of a gap recorded at a notify-stall teardown. */
	reRaised?: boolean;
}): boolean {
	settleOwedServer(args.pair, "gave up");
	const { pair, reason } = args;
	const filePath = normalizeMapKey(pair.filePath);
	return emitBounded(
		"lsp_scanner_coverage_gap",
		`${pair.serverId}:${filePath}:${args.sessionId}`,
		{
			filePath,
			durationMs: 0,
			metadata: {
				source: pair.role === "primary" ? "late-primary" : "late-auxiliary",
				serverIds: [pair.serverId],
				reason,
				...(args.reRaised && { reRaised: true }),
			},
		},
		{
			ledgerKind: "lsp-scanner-coverage-gap",
			reason,
			risingEdgePer: "identity",
			capPerTurn: {
				limit: LATE_GAP_DETAIL_CAP_PER_TURN,
				turnIndex: args.turnIndex,
			},
		},
	);
}

/** Recovery shares the notify owner, deadline and failure record across both callers. */
export async function recoverLateAnswer(args: {
	service: Pick<ReturnType<typeof getLSPService>, "recoverUnattributedAnswer">;
	filePath: string;
	serverId: string;
	content: string;
	readStamp: number;
	deadline: number;
	signal: AbortSignal | undefined;
	hook: "turn_end" | "agent_before_settle";
}) {
	try {
		const recovered = await bounded(
			args.service.recoverUnattributedAnswer(
				args.filePath,
				args.serverId,
				args.content,
				args.readStamp,
			),
			{
				ms: Math.max(1, args.deadline - Date.now()),
				signal: args.signal,
				hook: args.hook,
				label: "recoverUnattributedAnswer",
			},
		);
		return { recovered: recovered === true, failed: false };
	} catch (error) {
		incrementDegradationCount({
			kind: "late-auxiliary-recovery-failed",
			subject: `late-auxiliary:${args.serverId}`,
			reason:
				args.hook === "turn_end"
					? "recovery notify send rejected; pair settled on its re-arm path"
					: "recovery notify send rejected; pair recorded as a settle bound gap",
		});
		return { recovered: false, failed: true, error };
	}
}

/**
 * #6094, #3897: record the blocking survivors of one late answer, of a primary
 * or an auxiliary server. The ONE recording seam: every reader reaches it
 * through {@link reconcileLateAnswer}, so the blocker map holds one record per
 * finding. Stamped with the server as `runnerId`, as
 * {@link recordDeferredRunnerBlockers} stamps a runner, so a later fixed
 * publication retires exactly these rows.
 */
export function recordLateAnswerBlockers(
	runtime: RuntimeCoordinator,
	filePath: string,
	serverId: string,
	survivors: readonly Diagnostic[],
	markedAtMs: number,
	bytes: Buffer | undefined,
	sessionId?: string,
): number {
	// CR: cached LSP diagnostics carry no serverId, so stamp the publishing
	// server beside runnerId. Without it the dispatcher's inconclusive
	// (runner, server) pair matches neither field and the carried row can
	// vanish without a clean observation retiring it.
	const blocking = stampLineHashes(
		survivors.flatMap((d) =>
			d.semantic === "blocking"
				? [
						{
							...d,
							runnerId: d.runnerId ?? serverId,
							serverId: d.serverId ?? serverId,
						},
					]
				: [],
		),
		bytes?.toString("utf-8"),
		(d) => !d.filePath || pathsEqual(d.filePath, filePath),
	);
	if (blocking.length === 0) return 0;
	const recorded = runtime.blockers.recordDeferredInlineBlockers(
		filePath,
		blocking,
		{
			recordedAtMs: markedAtMs,
			...(bytes
				? {
						contentBaseline: {
							size: bytes.byteLength,
							sha256: hashContentBytes(bytes),
						},
					}
				: {}),
		},
		sessionId,
	);
	return recorded;
}

/** Does the ledger hold a blocker on the file that this pair's server recorded,
 *  or holds for another tool? */
export function holdsRecordedRow(
	runtime: RuntimeCoordinator,
	pair: PendingAuxCoverageEntry,
	sessionId: string | undefined,
): boolean {
	return runtime.blockers
		.getInlineBlockersSnapshot({ sessionId: pair.sessionId ?? sessionId })
		.some(
			(entry) =>
				pathsEqual(entry.filePath, pair.filePath) &&
				entry.diagnostics?.some(
					(row) =>
						ownsRow({ serverId: pair.serverId }, row) ||
						row.heldBy?.some((h) =>
							speaksFor({ serverId: pair.serverId }, h, row),
						),
				),
		);
}

/**
 * #6417: may this late answer retire a recorded blocker? Only a whole answer
 * about the bytes on disk now. An answer about older bytes, or about bytes the
 * client cannot name, keeps the row: the file may be broken again. The ledger
 * keeps the rows of a file nobody could read. The three readers (commit gate,
 * turn end, settle) all ask here.
 */
function mayRetireRecorded(
	answer: Pick<LateAnswerFindings, "partial" | "aboutHash">,
	diskHash: string | undefined,
): boolean {
	return !answer.partial && answer.aboutHash === diskHash;
}

/**
 * #6094 r13 (Ez): reconcile one settled late answer with the blocker map:
 * record its blocking survivors and, when {@link mayRetireRecorded}
 * allows, retire every row this server recorded that the answer no longer
 * reports. An empty `kept` retires them all (a clean settle). The one write
 * every reader makes, so a warning-only answer retires the error in each.
 * #3897: a primary and an auxiliary alike; the auxiliary's profile has already
 * set which of its findings block ({@link retagAuxiliaryDiagnostics}).
 * It reads the disk itself, so no caller can judge the proof by bytes it read
 * before an await.
 */
export function reconcileLateAnswer(
	runtime: RuntimeCoordinator,
	pair: PendingAuxCoverageEntry,
	answer: Pick<
		LateAnswerFindings,
		"kept" | "partial" | "aboutHash" | "publishedAt" | "outOfEditScope"
	>,
	sessionId?: string,
): { recorded: number; retired: number } {
	const { filePath, serverId } = pair;
	const markedAtMs = questionAskedAt(pair, answer.publishedAt);
	const { kept } = answer;
	const bytes = readBytes(filePath);
	const diskHash = bytes ? hashContentBytes(bytes) : undefined;
	const recorded = recordLateAnswerBlockers(
		runtime,
		filePath,
		serverId,
		kept,
		markedAtMs,
		// An answer about other text takes no baseline from these bytes.
		aboutOtherText(answer.aboutHash, diskHash) ? undefined : bytes,
		pair.sessionId ?? sessionId,
	);
	if (!mayRetireRecorded(answer, diskHash)) return { recorded, retired: 0 };
	// #6745: it retires the error an earlier cascade told of this file too.
	// One it reports again is on the blocker record now.
	if (pair.role === "primary")
		forgetCascadePendingNeighbor(
			filePath,
			answer.publishedAt,
			PRIMARY_SERVER_SOURCES,
		);
	// CR: a conclusive current answer reconciles every row this server
	// recorded — a warning-only repair retires errors it no longer reports
	// instead of leaving them latched forever.
	const writeOrder = runtime.blockers
		.getInlineBlockersSnapshot()
		.find((entry) => pathsEqual(entry.filePath, filePath))?.writeOrder;
	const retired = runtime.blockers.retireUnobservedRunnerBlockers(filePath, {
		serverId,
		observed: [
			...kept.filter((d) => d.semantic === "blocking"),
			...(answer.outOfEditScope ?? []),
		].map((d) => ({
			...d,
			runnerId: d.runnerId ?? serverId,
			serverId: d.serverId ?? serverId,
		})),
		markedAtMs,
		sha256: diskHash,
		reported: kept.map((d) => ({ ...d, serverId: d.serverId ?? serverId })),
	});
	// #6417: `lens_diagnostics mode=all` lists the widget's rows, so the same
	// answer replaces this server's rows there, as a write of the edit whose
	// record it narrowed: a later scan or neighbor check stands. A record a late
	// answer started has no order, and never reached the widget.
	const withheld = new Set(answer.outOfEditScope?.map(lateFindingKey));
	if (retired > 0 && writeOrder !== undefined)
		recordDeferredRunnerOutcome(
			filePath,
			"lsp",
			// As on time: a withheld blocker is no incoming row, only observed.
			kept
				.filter((d) => !withheld.has(lateFindingKey(d)))
				.map((d) => ({ ...d, runnerId: "lsp", serverId })),
			writeOrder,
			"keep",
			{
				replaceRunnerRows: false,
				answeredServerIds: [serverId],
				outOfEditScope: answer.outOfEditScope,
				finishSnapshot: false,
				observedAt: markedAtMs,
			},
		);
	return { recorded, retired };
}

interface LateAnswerService {
	readCachedDiagnosticsForServers(
		filePath: string,
		serverIds: ReadonlySet<string>,
	): Promise<Map<string, LateAnswerEntry>>;
	confirmCachedAnswer(
		filePath: string,
		serverId: string,
		deadlineAt: number,
		abortSignal?: AbortSignal,
	): Promise<
		{ diags: LSPDiagnostic[]; aboutHash: string } | "requested" | undefined
	>;
}

/** What one reader's pass may spend asking servers for a proof. The commit
 *  gate gives its whole absorb 1 s, so the ask ends inside it. */
export const LATE_CONFIRM_BUDGET_MS = 750;
/** #6162: the requests with no answer a server gets about the same held bytes:
 *  one for a turn's or a commit's read, one for the longer settle read. */
const MAX_UNANSWERED_LATE_REQUESTS = 2;

/**
 * The one read of a file's late answers. #6417: a new answer that proves
 * nothing about a recorded row is confirmed by its server where it can be, and
 * the reply takes its place. One left unconfirmed keeps the row, and the next
 * reader asks again: an empty one reads as no answer yet, and one with findings
 * tells them as a partial answer, which moves no delivered mark.
 *
 * #6162: a primary that answers only on request has nothing to push, so a pair
 * still owed an answer is requested here first ({@link requestOwedAnswers}).
 */
export async function readLateAnswers(args: {
	service: LateAnswerService;
	runtime: RuntimeCoordinator;
	filePath: string;
	pairs: readonly PendingAuxCoverageEntry[];
	sessionId: string | undefined;
	confirmBy: number;
	signal?: AbortSignal | undefined;
	/** #6162: a reader that reads a file more than once shares this across its
	 *  reads, so it sends each file and server one request. */
	requested?: Set<string>;
	/** #6094: settle adds no wait for a server that never said anything. */
	spokenOnly?: boolean;
	/** #6162: a turn that edited nothing reads what is stored and sends nothing. */
	storedOnly?: boolean;
}): Promise<Map<string, LateAnswerEntry>> {
	const { service, filePath, pairs } = args;
	const read = () =>
		service.readCachedDiagnosticsForServers(
			filePath,
			new Set(pairs.map((pair) => pair.serverId)),
		);
	const first = await read();
	const needsProof = (
		pair: PendingAuxCoverageEntry,
		entry: LateAnswerEntry | undefined,
	): entry is LateAnswerEntry =>
		entry?.confirmable === true &&
		hasNewerLatePublication(pair, entry.publishedAt) &&
		holdsRecordedRow(args.runtime, pair, args.sessionId);
	const requested = args.storedOnly
		? []
		: await requestOwedAnswers(args, first);
	const proofs = new Map<
		string,
		Awaited<ReturnType<LateAnswerService["confirmCachedAnswer"]>>
	>();
	for (const pair of pairs) {
		// A stored-only read sends nothing, so its answer stays unconfirmed.
		if (args.storedOnly || !needsProof(pair, first.get(pair.serverId)))
			continue;
		proofs.set(
			pair.serverId,
			await service.confirmCachedAnswer(
				filePath,
				pair.serverId,
				args.confirmBy,
				args.signal,
			),
		);
	}
	// #6094: a question takes time, and any server may answer in it, so every
	// pair is read again once after the last one.
	const answers =
		requested.length > 0 || proofs.size > 0
			? new Map([...first, ...(await read())])
			: first;
	for (const pair of pairs) {
		const proof = proofs.get(pair.serverId);
		const asked = first.get(pair.serverId);
		if (proof && proof !== "requested" && asked) {
			answers.set(pair.serverId, { ...asked, ...proof });
			continue;
		}
		// #6597: the reply may have shown that there is nothing to ask this
		// server for. Its publication then decides, as in every later read.
		const entry = answers.get(pair.serverId);
		if (!needsProof(pair, entry)) continue;
		if (proofs.has(pair.serverId))
			recordDegradationOnce({
				kind: "late-answer-unconfirmed",
				subject: `${pair.serverId}:${normalizeMapKey(filePath)}`,
				reason:
					"the server gave no proof in time for the text it holds, so the recorded error stays",
			});
		answers.set(pair.serverId, {
			...entry,
			unconfirmed: true,
			...(entry.diags.length === 0 && { publishedAt: undefined }),
		});
	}
	for (const { serverId, hash } of requested)
		if (
			lateRequestsSent(
				lateRequestKey(filePath, serverId),
				hash,
				answers.get(serverId)?.answerSerial,
			) >= MAX_UNANSWERED_LATE_REQUESTS
		)
			recordDegradationOnce({
				kind: "late-answer-unconfirmed",
				subject: `${serverId}:${normalizeMapKey(filePath)}`,
				reason:
					"the server answered none of the requests for its late answer, so the file stays unanswered until it changes",
			});
	return answers;
}

/**
 * #6162: request the answer of every file and server that owes a primary pair
 * one, all inside the reader's one deadline. One request serves every session's
 * pair: a second would make the first reply stale. The reply lands in the
 * client's cache, which the caller reads again. A server that gave no answer to
 * {@link MAX_UNANSWERED_LATE_REQUESTS} requests about the same bytes is not
 * asked again until they change; the pair stays owed. Nothing is asked about
 * other bytes than the disk's: an empty reply would read as clean.
 */
async function requestOwedAnswers(
	args: Parameters<typeof readLateAnswers>[0],
	answers: Map<string, LateAnswerEntry>,
): Promise<{ serverId: string; hash: string }[]> {
	const { service, filePath } = args;
	const requested: { serverId: string; hash: string }[] = [];
	const owed = new Set(
		args.pairs
			.filter(
				(pair) =>
					pair.role === "primary" &&
					owesAnswer(pair) &&
					!hasNewerLatePublication(
						pair,
						answers.get(pair.serverId)?.publishedAt,
					),
			)
			.map((pair) => pair.serverId),
	);
	await Promise.all(
		[...owed].map(async (serverId) => {
			const entry = answers.get(serverId);
			const hash = entry?.requestableHash;
			const key = lateRequestKey(filePath, serverId);
			const unanswered = () =>
				hash === undefined
					? 0
					: lateRequestsSent(key, hash, entry?.answerSerial);
			if (
				hash === undefined ||
				args.requested?.has(key) ||
				(args.spokenOnly && entry?.hasSpoken === false) ||
				unanswered() >= MAX_UNANSWERED_LATE_REQUESTS
			)
				return;
			const bytes = readBytes(filePath);
			if (!bytes || hashContentBytes(bytes) !== hash) return;
			// Counted before the send, so a concurrent reader sees it.
			setLateRequestsSent(key, hash, unanswered() + 1, entry?.answerSerial);
			const sent = await service.confirmCachedAnswer(
				filePath,
				serverId,
				args.confirmBy,
				args.signal,
			);
			if (sent !== "requested") {
				setLateRequestsSent(key, hash, unanswered() - 1, entry?.answerSerial);
				return;
			}
			args.requested?.add(key);
			requested.push({ serverId, hash });
		}),
	);
	return requested;
}

/**
 * #6094: the commit gate's absorb for late answers. Peeks (never
 * drains — turn end still owns delivery) every pair a newer answer
 * can settle, including (#6206) a delivered blocker's kept pair, and (#3897)
 * every auxiliary pair, probes its client cache (an auxiliary is asked
 * nothing), and records the blocking survivors of a publication newer
 * than the pair's mark and its delivered answer, under the same freshness-then-
 * policy verdict the turn-end drain applies (`quiet`: this peek writes no
 * delivery record). A newer EMPTY publication about the bytes on disk means
 * the error was fixed: its recorded blockers retire (#6417), and the pair
 * stays, watermarked. A pair with
 * no newer publication has answered nothing yet and gates nothing — the
 * same rule as a still-running deferred runner.
 */
export async function absorbLatePrimaryBlockers(
	runtime: RuntimeCoordinator,
	cwd: string,
	/** The absorbing session; a pair's producing session wins per pair. */
	sessionId?: string,
	/** #6162: a turn end shares this with its drain. */
	requested?: Set<string>,
	storedOnly?: boolean,
): Promise<
	Pick<DeferredBlockerRecording, "recorded" | "retired"> & {
		retiredFiles: string[];
	}
> {
	let recorded = 0;
	let retired = 0;
	const retiredFiles: string[] = [];
	const noteRetired = (filePath: string, count: number) => {
		if (count <= 0) return;
		retired += count;
		if (!retiredFiles.includes(filePath)) retiredFiles.push(filePath);
	};
	const sessionGeneration = runtime.sessionGeneration;
	// #6603: a wait ends after the stored answers are read, so none is lost.
	const finish = () => {
		if (runtime.isCurrentSession(sessionGeneration))
			for (const released of releaseUnowedRestatements(runtime))
				noteRetired(released.filePath, released.retired);
		return { recorded, retired, retiredFiles };
	};
	const pairs = peekLatePrimaryPairsToSettle(true);
	const service = peekOwnedLspService<LateAnswerService>();
	if (pairs.length === 0 || !service) return finish();
	const confirmBy = deadlineAfter(LATE_CONFIRM_BUDGET_MS);
	const byFile = new Map<string, typeof pairs>();
	for (const pair of pairs) {
		const list = byFile.get(pair.filePath);
		if (list) list.push(pair);
		else byFile.set(pair.filePath, [pair]);
	}
	// #6162: every file's read starts now, so their requests share the deadline.
	const reads = startLateReads(byFile, (filePath, filePairs) =>
		readLateAnswers({
			service,
			runtime,
			filePath,
			pairs: filePairs,
			sessionId,
			confirmBy,
			requested,
			storedOnly,
		}),
	);
	for (const [filePath, filePairs] of byFile) {
		let cached: Map<string, LateAnswerEntry>;
		try {
			cached = await (reads.get(filePath) as Promise<typeof cached>);
		} catch (failure) {
			// #6174 r14 (R14-F4): the pair stays pending (this probe answered
			// nothing), and the failure is recorded once per file and session,
			// not per commit attempt. Without the row, a commit gate that could
			// not read the server read the same as a pair with no answer yet,
			// and the drain's own `probeFailed` count only sees the drain's
			// probe, which may succeed.
			recordDegradationOnce({
				kind: "late-primary-probe-failed",
				subject: `absorb:${toRunnerDisplayPath(cwd, filePath)}`,
				reason: `the commit-gate absorb could not read the server's cached diagnostics: ${
					failure instanceof Error ? failure.message : String(failure)
				}`,
			});
			continue;
		}
		// CR ETUqz (shape 22): a session reset mid-probe retired the scope we
		// started in; bail before recording, retiring, or clearing into the new
		// session.
		if (!runtime.isCurrentSession(sessionGeneration)) break;
		for (const pair of filePairs) {
			const verdict = judgeLateAnswer({
				pair,
				entry: cached.get(pair.serverId),
				cwd,
				readContent: () => readBytes(filePath)?.toString("utf-8"),
				quiet: true,
			});
			// Only a settling answer writes: gone, demoted, recover, waiting,
			// unconfirmed and stale keep the pair for the reader that can act on it. So does an
			// answer with no live finding on a line: it names nothing the agent
			// can locate, so it neither blocks a commit nor retires a blocker.
			if (verdict.kind !== "clean" && verdict.kind !== "answered") continue;
			if (verdict.kind === "answered" && verdict.live === 0) continue;
			const outcome = reconcileLateAnswer(
				runtime,
				pair,
				verdict.kind === "answered"
					? verdict
					: { kept: [], partial: false, ...verdict },
				sessionId,
			);
			recorded += outcome.recorded;
			noteRetired(filePath, outcome.retired);
			// #6094: an empty answer keeps the pair, for the finding that may
			// replace it. CR ETUrL: only the exact snapshot object judged; a pair
			// re-marked during the probe await keeps its newer object even within
			// the same millisecond. A pair with findings stays as it is for the
			// turn-end drain, which delivers them, and an auxiliary pair is turn
			// end's to consume.
			// #6626: no later reader judges an answer this watermark covers, so
			// the panel's record is written here.
			const entry = cached.get(pair.serverId);
			if (
				pair.role === "primary" &&
				verdict.kind === "clean" &&
				keepSettledPrimaryPair(
					pair,
					deliveredLateAnswer(filePath, entry?.publishedAt, verdict),
				)
			) {
				// #6645 r5: a clean primary answer is a finished boundary for its
				// errors, as the settle and turn-end drains record it.
				noteLateAnswer(pair.filePath, pair.serverId, []);
				recordJudgedAnswer(pair, entry, verdict);
			}
		}
	}
	return finish();
}

/** Start one read per file at once; the caller awaits each, in its own order,
 *  and handles that file's failure there. */
export function startLateReads<P>(
	byFile: ReadonlyMap<string, P>,
	read: (filePath: string, pairs: P) => Promise<Map<string, LateAnswerEntry>>,
): Map<string, Promise<Map<string, LateAnswerEntry>>> {
	const reads = new Map<string, Promise<Map<string, LateAnswerEntry>>>();
	for (const [filePath, pairs] of byFile) {
		const started = read(filePath, pairs);
		// An early rejection is not unhandled while an earlier file is awaited.
		void Promise.allSettled([started]);
		reads.set(filePath, started);
	}
	return reads;
}

function readBytes(filePath: string): Buffer | undefined {
	try {
		return fs.readFileSync(filePath);
	} catch {
		// none: unreadable content stays undefined; freshness still decides delivery.
		return undefined;
	}
}

/**
 * The settle wall: primaries, and auxiliary pairs with no send time. A clocked
 * auxiliary stops earlier, at its own send's deadline (#6369).
 */
export const LATE_AUX_SETTLE_BOUND_MS = AUX_ANSWER_ALLOWANCE_MS;
/** A cached read resolves a root first, so the read at the wall needs this long. */
const SETTLE_READ_FLOOR_MS = 100;

/** Final caller of the same publication, freshness, and disposition drain. */
export async function collectSettledLateAnswers(args: {
	cwd: string;
	sessionId: string;
	signal: AbortSignal | undefined;
	isCurrent: () => boolean;
	/** The live coordinator whose blocker ledger a primary answer reconciles. */
	runtime: RuntimeCoordinator;
	/** The git-guard store owner a primary retirement must resync. */
	cacheManager: CacheManager;
	/** The live lens-guard switch: a settle retirement resyncs only when on. */
	lensGuardEnabled: boolean;
	/** The settling session's scope; the coordinator's own when absent. */
	scope?: SessionScope | undefined;
	/** The live delivery switches; a toggle off during the wait stops probing and delivery, and records the interrupt once per session. */
	isDeliveryEnabled?: () => boolean;
	/** #6623: what the session's transcript already shows. */
	transcript?:
		| Pick<
				TranscriptView,
				"showsRow" | "shownInFull" | "toldBefore" | "startedRequest"
		  >
		| undefined;
	/** #6623: filled with the rows the returned text prints. */
	rows?: ToldRow[] | undefined;
}): Promise<string | undefined> {
	const started = Date.now();
	const deadline = deadlineAfter(LATE_AUX_SETTLE_BOUND_MS);
	const deliveryEnabled = () => args.isDeliveryEnabled?.() !== false;
	if (!deliveryEnabled()) return undefined;
	// #6430 interface A: read in place, consume on hand-off. An auxiliary pair
	// leaves the store only when its part reaches the host or it settles clean
	// ("not covered" is not final, #6506); a primary pair is never consumed
	// here (#6430 r9 G1), only watermarked with the answer read, so the commit
	// absorb and turn end still see every newer publication. The owner releases this
	// call's claim on every exit, so nothing is lost to another pair's abort,
	// the git-guard absorb still sees every pair during the probe await, and
	// settle never spends the re-arm budget.
	return withPendingPairClaimsAtSettle(args.sessionId, async (claimed) => {
		let waiting = claimed;
		if (waiting.length === 0) return undefined;
		const parts: string[] = [];
		const composed = new Map<string, ToldRow>();
		// The pairs whose untold rows this message carries.
		const telling = new Map<PendingAuxCoverageEntry, SplitRows>();
		let auxParts = 0;
		let deliveredPrimaryParts = 0;
		let auxGaps = 0;
		let primaryGaps = 0;
		const gapServers: string[] = [];
		// Whether a pair's last read held findings of a check still running.
		const heldPart = new Map<PendingAuxCoverageEntry, boolean>();
		const lastUnattributed = new Map<PendingAuxCoverageEntry, boolean>();
		// #6369: the send time each pair's last read found on the client's
		// sent-content record. None, and every primary, gets the settle wall.
		const sentAt = new Map<PendingAuxCoverageEntry, number | undefined>();
		const deadlineFor = (pair: PendingAuxCoverageEntry): number => {
			const sent = pair.role === "primary" ? undefined : sentAt.get(pair);
			return sent === undefined
				? deadline
				: Math.min(deadline, auxiliaryAnswerDeadline(sent));
		};
		const processed: Array<{
			pair: PendingAuxCoverageEntry;
			answer: ReadLateAnswer;
			publishedAt: number | undefined;
			isPrimary: boolean;
			notCovered: boolean;
			/** #6625: rows that start no request; the next turn end tells them. */
			held: boolean;
		}> = [];
		// Pairs no poll can answer (gone or demoted): read once, gapped, released.
		const unreachable = new Map<PendingAuxCoverageEntry, "gone" | "demoted">();
		const emitCoverageGaps = (
			pairs: readonly PendingAuxCoverageEntry[],
		): void => {
			for (const pair of pairs) {
				const isPrimaryPair = pair.role === "primary";
				// #6430 F3, #6471: nor is one that holds a finding the wall cut.
				if (!owesAnswer(pair) || heldPart.get(pair)) continue;
				const allowanceSpent =
					deadlineFor(pair) < deadline && Date.now() >= deadlineFor(pair);
				const lost = unreachable.get(pair);
				const reason = isPrimaryPair
					? lost
						? (pendingPairGivenUpReason(pair) ??
							"late-primary-client-gone-at-settle")
						: "late-primary-answer-never-published-at-settle-bound"
					: lost === "gone"
						? "late-auxiliary-client-gone-at-settle"
						: lost === "demoted"
							? "late-auxiliary-notify-stall-demoted-at-settle"
							: lastUnattributed.get(pair)
								? "late-auxiliary-unattributed-publication-at-settle-bound"
								: allowanceSpent
									? "late-auxiliary-send-allowance-spent-at-settle"
									: "late-auxiliary-no-current-answer-at-settle-bound";
				if (isPrimaryPair) primaryGaps += 1;
				else auxGaps += 1;
				gapServers.push(pair.serverId);
				recordLateAnswerGap({
					pair,
					reason,
					turnIndex: args.runtime.turnIndex,
					sessionId: args.sessionId,
				});
			}
		};
		const stoppedForDelivery = (
			inHand: readonly PendingAuxCoverageEntry[],
		): undefined => {
			const restored = releaseClaimedSettledPairs([
				...new Set([...inHand, ...unreachable.keys()]),
			]);
			if (
				claimPhaseOncePerSession(
					"late_auxiliary_settle:delivery-disabled",
					args.sessionId,
				)
			) {
				logLatency({
					type: "phase",
					toolName: "agent_before_settle",
					phase: "late_auxiliary_settle",
					filePath: args.cwd,
					durationMs: Math.max(0, Date.now() - started),
					metadata: {
						outcome: "delivery-disabled",
						restoredPairs: restored.restored - restored.restoredPrimary,
						restoredPrimaryPairs: restored.restoredPrimary,
					},
				});
			}
			return undefined;
		};
		// #6645 r4: a given-up primary ended for good; once its gap is recorded
		// and the line queued, drop it so the next reader does not record again.
		const releaseRecordedUnanswered = (
			pairs: readonly PendingAuxCoverageEntry[],
		) => {
			for (const pair of pairs)
				if (pendingPairGivenUpReason(pair) !== undefined)
					consumeSettledPendingPair(pair);
			return releaseClaimedSettledPairs(pairs);
		};
		const stoppedForAbort = (
			unanswered: readonly PendingAuxCoverageEntry[],
		): undefined => {
			const owed = [...new Set([...unreachable.keys(), ...unanswered])];
			emitCoverageGaps(owed);
			queueMissingAnswerLine(
				args.scope ?? args.runtime.sessionScope,
				gapServers,
			);
			releaseRecordedUnanswered([
				...processed.map((item) => item.pair),
				...owed,
			]);
			return undefined;
		};
		const service = getLSPService();
		// #6162: one request per file and server, however often settle polls.
		const requested = new Set<string>();
		while (waiting.length > 0) {
			if (!deliveryEnabled())
				return stoppedForDelivery([
					...processed.map((item) => item.pair),
					...waiting,
				]);
			const next: PendingAuxCoverageEntry[] = [];
			// The pass after the last sleep starts at the wall and still reads each
			// pair once: an answer that landed inside that sleep is delivered
			// (#6460). A pass the wall cuts into goes straight to that last pass.
			// That last pass has one floor for all its reads, so the host's hook
			// limit holds however many pairs are left; an unread pair stays.
			const readsAtWall = Date.now() >= deadline;
			const passEnd = readsAtWall
				? Date.now() + SETTLE_READ_FLOOR_MS
				: deadline;
			let readStuck = false;
			// One LSP service owns these reads and recovery sends; preserve their order.
			for (const [index, pair] of waiting.entries()) {
				const inHand = (rest: readonly PendingAuxCoverageEntry[]) => [
					...processed.map((item) => item.pair),
					...rest,
				];
				if (!deliveryEnabled())
					return stoppedForDelivery(inHand([...next, ...waiting.slice(index)]));
				if (!readsAtWall && Date.now() >= deadline) {
					next.push(...waiting.slice(index));
					break;
				}
				let probe: ReadonlyMap<string, LateAnswerEntry> | undefined;
				try {
					probe = await bounded(
						readLateAnswers({
							service,
							runtime: args.runtime,
							filePath: pair.filePath,
							pairs: [pair],
							sessionId: args.sessionId,
							confirmBy: Math.min(
								passEnd,
								deadlineAfter(LATE_CONFIRM_BUDGET_MS),
							),
							signal: args.signal,
							requested,
							spokenOnly: true,
						}),
						{
							ms: readsAtWall
								? passEnd - Date.now()
								: Math.max(SETTLE_READ_FLOOR_MS, deadline - Date.now()),
							signal: args.signal,
							hook: "agent_before_settle",
							label: "settledLateAuxiliaryProbe",
						},
					);
				} catch {
					// none: the failed probe retains the pair for the bound coverage-gap record.
				}
				if (!deliveryEnabled())
					return stoppedForDelivery(inHand([...next, ...waiting.slice(index)]));
				if (!args.isCurrent()) return undefined;
				if (!probe && Date.now() >= deadline) readStuck = true;
				// #6430 r7 F1: a clean absorb or producer re-mark during the probe
				// replaced this exact object; the saved answer has no store authority.
				if (!isStoredPendingAuxiliaryPair(pair)) continue;
				const entry = probe?.get(pair.serverId);
				lastUnattributed.set(pair, entry?.unattributed === true);
				sentAt.set(pair, entry?.sentAtMs);
				if (args.signal?.aborted)
					return stoppedForAbort([...next, ...waiting.slice(index)]);
				const readContent = (): string | undefined =>
					readBytes(pair.filePath)?.toString("utf-8");
				const isPrimaryPair = pair.role === "primary";
				if (
					isPrimaryPair &&
					hasDeliveredAnswer(pair) &&
					!pair.carried &&
					(!entry || !hasNewerLatePublication(pair, entry.publishedAt))
				) {
					// #6430 C5.1/F3: a kept pair owes no answer, so it is not polled,
					// raises no gap, and stays kept as it is. A pair told a part of a
					// running check has no watermark (#6471), so it is polled. So is
					// one with a finding an edit carried and nobody was told (#6094).
					continue;
				}
				// A failed probe says nothing about the pair; keep polling it.
				if (!probe) {
					if (!pair.noAnswerDue) next.push(pair);
					continue;
				}
				const verdict = judgeLateAnswer({
					pair,
					entry,
					cwd: args.cwd,
					readContent,
					final: readsAtWall,
					recordedBlockers: () =>
						args.runtime.blockers.getInlineBlockerDiagnostics(pair.filePath),
				});
				// #6094: settle adds no wait for a file that read clean, nor for a
				// server that never said anything: it may never answer, and pi
				// cannot quit while this hook waits. The pair stays for turn end and
				// the commit gate.
				if (
					(pair.noAnswerDue &&
						verdict.kind !== "clean" &&
						verdict.kind !== "answered") ||
					(isPrimaryPair &&
						verdict.kind === "waiting" &&
						entry?.hasSpoken === false)
				)
					continue;
				heldPart.set(pair, verdict.kind === "waiting" && verdict.partial);
				if (verdict.kind === "gone" && isGone(pair.filePath)) {
					consumeSettledPendingPair(pair);
					continue;
				}
				if (verdict.kind === "gone" || verdict.kind === "demoted") {
					unreachable.set(pair, verdict.kind);
					continue;
				}
				if (verdict.kind === "recover") {
					const readStamp = performance.now();
					// At the wall there is no time left for a new send to answer.
					const latest = Date.now() < deadline ? readContent() : undefined;
					if (latest !== undefined) {
						const recovery = await recoverLateAnswer({
							service,
							filePath: pair.filePath,
							serverId: pair.serverId,
							content: latest,
							readStamp,
							deadline,
							signal: args.signal,
							hook: "agent_before_settle",
						});
						// The send time read above is the one this re-send replaced.
						if (recovery.recovered) sentAt.set(pair, undefined);
					}
					if (!deliveryEnabled())
						return stoppedForDelivery(
							inHand([...next, ...waiting.slice(index)]),
						);
					if (!args.isCurrent()) return undefined;
					if (args.signal?.aborted)
						return stoppedForAbort([...next, ...waiting.slice(index)]);
					next.push(pair);
					continue;
				}
				if (verdict.kind === "waiting" || verdict.kind === "stale") {
					next.push(pair);
					continue;
				}
				const answer = verdict;
				const kept = answer.kind === "answered" ? answer.kept : [];
				if (
					answer.kind === "clean" ||
					(answer.kind === "answered" && !answer.partial)
				)
					noteLateAnswer(pair.filePath, pair.serverId, kept);
				// Reconcile before another await can absorb a newer clean answer. An
				// answer with no live finding on a line retires nothing, as at turn
				// end and the commit gate.
				if (
					answer.kind === "clean" ||
					(answer.kind === "answered" && answer.live > 0)
				) {
					const ownerBefore = args.runtime.blockers.inlineBlockerOwner(
						pair.filePath,
					);
					const outcome = reconcileLateAnswer(
						args.runtime,
						pair,
						answer.kind === "answered"
							? answer
							: { kept, partial: false, ...answer },
						args.sessionId,
					);

					// #6430 r9 G2: a settle-recorded blocker must reach the persisted
					// git-guard record too, or a fresh process after restart lets the
					// commit through; the same checkout-scoped resync as a retirement.
					if (
						args.lensGuardEnabled &&
						(outcome.recorded > 0 || outcome.retired > 0)
					) {
						// A blocker recorded into an empty ledger has no owner before
						// the reconcile; a fully retired one has none after it.
						const owner =
							args.runtime.blockers.inlineBlockerOwner(pair.filePath) ??
							ownerBefore;
						const inCheckout = checkoutInScopeAt(args.cwd);
						resyncGitGuardAfterRetire({
							runtime: args.runtime,
							cacheManager: args.cacheManager,
							cwd: args.cwd,
							filePath: pair.filePath,
							owner,
							lensGuardEnabled: args.lensGuardEnabled,
							analysisRootMode: classifyAnalysisRoot(pair.filePath, args.cwd)
								.mode,
							inCheckout,
							// #6722: this drain's own message tells them.
							stagesNoMessage: true,
						});
					}
				}
				const item = {
					pair,
					answer,
					publishedAt: entry?.publishedAt,
					isPrimary: isPrimaryPair,
					notCovered: entry?.notCovered === true,
					held: false,
				};
				processed.push(item);
				const displayPath = showPath(
					toolBaseDir(args.cwd),
					pair.filePath,
				).toString();
				const untold = untoldLateFindings(pair, kept);
				// #6623: a row the transcript shows, or this message carries, is
				// not told again. #6625: an old or unplaced warning starts no
				// request, and neither does an error the agent still has before it.
				const split = splitLateRows(markLateAnswerRows(pair.filePath, untold), {
					file: displayPath,
					filePath: pair.filePath,
					transcript: args.transcript,
					composed,
				});
				const starts = split.listed.length > 0 && startsRequest(split.listed);
				item.held =
					!starts &&
					split.listed.length + split.repeated.length + split.unknown.length >
						0;
				if (starts) {
					telling.set(pair, split);
					for (const row of split.rowOf.values()) composed.set(row.id, row);
					parts.push(
						formatLateAnswerPart({
							serverId: pair.serverId,
							displayPath,
							split,
							suppressed: answer.kind === "answered" ? answer.suppressed : 0,
							carried: answer.kind === "answered" && answer.carried,
						}).text,
					);
					if (isPrimaryPair) deliveredPrimaryParts += 1;
					else auxParts += 1;
				}
			}
			waiting = next;
			if (!deliveryEnabled())
				return stoppedForDelivery([
					...processed.map((item) => item.pair),
					...waiting,
				]);
			// #6369: a spent pair adds no sleep and no wall. It is still read on
			// each poll another pair's remaining time pays for.
			const now = Date.now();
			const remainingMs = waiting
				.map((pair) => deadlineFor(pair) - now)
				.filter((ms) => ms > 0);
			if (remainingMs.length === 0) {
				// A pass that began before the wall was not judged as the last read,
				// or was cut before it read at all, so make that read now (#6471),
				// unless a read that never returned used up the time: so would this one.
				if (readsAtWall || readStuck || now < deadline) break;
				continue;
			}
			const slept = await sleep(Math.min(250, ...remainingMs), args.signal);
			// none: cancellation of the poll is the normal aborted-run transition.
			if (!slept) {
				if (!args.isCurrent()) return undefined;
				return stoppedForAbort(waiting);
			}
		}
		// A pair replaced after its last read owes no gap: the newer send does.
		// Primary gaps do not depend on the stored object.
		const unanswered = [...unreachable.keys(), ...waiting].filter(
			(pair) => pair.role === "primary" || isStoredPendingAuxiliaryPair(pair),
		);
		if (!deliveryEnabled())
			return stoppedForDelivery([
				...processed.map((item) => item.pair),
				...unanswered,
			]);
		if (!args.isCurrent()) return undefined;
		if (args.signal?.aborted) return stoppedForAbort(unanswered);
		emitCoverageGaps(unanswered);
		const restored = releaseRecordedUnanswered(unanswered);
		// #6623: this message starts a request, and one finding starts at most one
		// for each prompt of the user. With no other finding to tell, nothing is
		// sent: the pairs stay as they are for the next turn end or prompt.
		const rows = [...composed.values()];
		const withheld =
			rows.length > 0 && args.transcript?.startedRequest(rows) === true;
		if (withheld) {
			parts.length = 0;
			auxParts = 0;
			deliveredPrimaryParts = 0;
		} else {
			args.rows?.push(...rows);
			for (const [{ filePath }, split] of telling)
				settleWarnings(filePath, split, () => true);
		}
		for (const item of processed) {
			const { pair, answer, publishedAt, isPrimary, notCovered, held } = item;
			// The pair stays as it is. A release here would count as an unanswered
			// read, and at the re-arm limit drop the pair with its rows untold.
			if (held || (withheld && telling.has(pair))) continue;
			if (!isPrimary) {
				// #6506: "not covered" is not final, a later publish clears it.
				if (notCovered) releaseClaimedSettledPairs([pair]);
				else consumeSettledPendingPair(pair);
				continue;
			}
			// #6430 r9 G1: settle never consumes a primary pair. It records the
			// answer it read, an empty one too, so only a newer publication is
			// told (#6094).
			if (answer.kind !== "answered" || answer.kept.length > 0)
				keepSettledPrimaryPair(
					pair,
					deliveredLateAnswer(pair.filePath, publishedAt, answer),
				);
		}
		logLatency({
			type: "phase",
			toolName: "agent_before_settle",
			phase: "late_auxiliary_settle",
			filePath: args.cwd,
			durationMs: Date.now() - started,
			metadata: {
				deliveredParts: auxParts,
				gaps: auxGaps,
				deliveredPrimaryParts,
				restoredPrimaryPairs: restored.restoredPrimary,
				primaryGaps,
				withheldRows: withheld ? rows.length : 0,
			},
		});
		// #6471: nothing to say but "no answer" starts no model turn; that line
		// rides the next message the session gets anyway.
		const scope = args.scope ?? args.runtime.sessionScope;
		if (parts.length === 0) {
			queueMissingAnswerLine(scope, gapServers);
			return undefined;
		}
		const missing = claimMissingAnswerLine(scope, gapServers);
		return [...parts, ...(missing ? [missing] : [])].join("\n\n");
	});
}

/** One file and the server that was asked about it. */
export const dependentKey = (serverId: string, filePath: string): string =>
	JSON.stringify([serverId, normalizeMapKey(filePath)]);

/**
 * #6745: the files, by {@link dependentKey}, whose server has answered since
 * it was last asked. Only a whole answer about the bytes on disk counts, by the
 * rule that lets one retire a blocker.
 * A reader that took the answer already does not hide it.
 */
export async function dependentsAnsweredSince(
	cwd: string,
	sessionId: string | undefined,
): Promise<Set<string>> {
	const answered = new Set<string>();
	const service = peekOwnedLspService<LateAnswerService>();
	if (!service) return answered;
	await Promise.all(
		peekLatePrimaryPairsToSettle().map(async (pair) => {
			if ((pair.sessionId ?? sessionId) !== sessionId) return;
			const entry = (
				await service.readCachedDiagnosticsForServers(
					pair.filePath,
					new Set([pair.serverId]),
				)
			).get(pair.serverId);
			if (!((entry?.publishedAt ?? 0) > questionAskedAt(pair))) return;
			const bytes = readBytes(pair.filePath);
			const { deliveredAnswerAtMs: _told, ...untold } = pair;
			const verdict = judgeAnswer({
				pair: untold,
				entry,
				cwd,
				readContent: () => bytes?.toString("utf-8"),
				quiet: true,
			});
			if (
				(verdict.kind === "clean" || verdict.kind === "answered") &&
				mayRetireRecorded(
					{ partial: false, ...verdict },
					bytes && hashContentBytes(bytes),
				)
			)
				answered.add(dependentKey(pair.serverId, pair.filePath));
		}),
	);
	return answered;
}

/**
 * #6162, #6745: is a stored answer waiting that this session could tell? A turn
 * that edited nothing returns early unless one is. Reads the client's cache
 * only; with no pair it costs one map walk.
 */
export async function hasStoredLateAnswer(
	sessionId: string | undefined,
): Promise<boolean> {
	const pairs = peekLatePrimaryPairsToSettle().filter(
		(pair) => !isForeignDrainedPair(pair, sessionId),
	);
	if (pairs.length === 0) return false;
	const service = peekOwnedLspService<LateAnswerService>();
	if (!service) return false;
	const read = await Promise.all(
		pairs.map(async (pair) => {
			const answers = await service.readCachedDiagnosticsForServers(
				pair.filePath,
				new Set([pair.serverId]),
			);
			const at = answers.get(pair.serverId)?.publishedAt;
			return hasNewerLatePublication(pair, at);
		}),
	);
	return read.includes(true);
}
