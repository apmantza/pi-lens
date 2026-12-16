/**
 * Collect-later runner BLOCKING findings, delivered to the commit gate (#3814).
 *
 * A runner slower than `COLLECT_LATER_THRESHOLD_MS` is deferred off the write
 * path (`dispatcher.ts` -> `deferRunnerFindings`). Its answer reached the agent
 * only as the turn-end late-runner advisory (#3796/#3808) and never entered the
 * state `lens-guard` reads, so a type error a slow runner raised did not stop
 * `git commit` while the same error from a fast runner did.
 *
 * The blocker state the gate reads is `RuntimeCoordinator`'s inline-blocker map
 * (its latch, the turn-end replay, the retire/clear lifecycle). This module only
 * feeds that map from the deferred store; it adds no second store and no second
 * verdict:
 *
 * - {@link judgeDeferredRunnerFindings} is the one freshness-then-policy verdict
 *   on a settled answer. The turn-end late-runner lane (`runtime-turn.ts`) and
 *   the commit gate both call it; an answer is current by the same two shared
 *   seams in the same order: `gateFindingsByPathFreshness` (a later edit makes
 *   it stale) and `applyPushedFindingPolicy` (inline ignore, stored
 *   disposition, rule policy);
 * - the lane runs BEFORE the blocker replay and records the blocking survivors
 *   through {@link recordDeferredRunnerBlockers}, so the replay delivers them as
 *   the one blocker section a finding gets (an advisory copy beside it was r1
 *   M2) and the composer persists them with the rest of the turn's blockers
 *   (r1 M3);
 * - the commit gate (`evaluateGitGuard`) asks {@link absorbSettledRunnerBlockers}
 *   first, because a commit in the turn after the edit sees an answer that has
 *   settled but no turn end has drained yet. It judges quietly: the lane owns
 *   the delivery records, so one answer writes one set (r1 L1).
 *
 * A run still in flight has answered nothing, so it does not gate: refusing every
 * commit while a 5 s+ runner runs would block the agent on nothing it can fix.
 */

import * as fs from "node:fs";
import {
	gateFindingsByPathFreshness,
	type FindingPathFreshness,
} from "./advisory-provenance.js";
import { hashContentBytes } from "./content-stamp.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	isRunnerRecheckQueued,
	peekSettledRunnerFindings,
	type PendingRunnerFindings,
} from "./dispatch/pending-runner-findings.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import { laneCopyStandsFor } from "./dispatch/lane-copies.js";
import { type Diagnostic, reachedNoVerdict } from "./dispatch/types.js";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.js";
import {
	clearPendingAuxiliaryPairIfSame,
	isAuxBacklogPublished,
	peekPendingLatePrimaryCoverage,
	type PendingAuxCoverageEntry,
} from "./lsp/pending-aux-coverage.js";
import { peekOwnedLspService } from "./lsp/service-singleton.js";
import { getStrategy } from "./lsp/wait-policy/index.js";
import { WARNINGS_AS_ERRORS_PROMOTION_NOTE } from "./dispatch/utils/format-utils.js";
import {
	ANY_POSITION,
	foldedFindingIdentity,
	recordedFindingsStillReported,
} from "./finding-identity.js";
import { stampLineHashes } from "./line-alignment.js";
import { logLatency } from "./latency-logger.js";
import { pathsEqual } from "./path-utils.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

/** Runner ids one bounded row names; the counts stay exact. */
const MAX_LOGGED_RUNNER_IDS = 5;

export interface DeferredBlockerRecording {
	/** Findings new to the blocker map (0 = nothing blocking, or a replay). */
	recorded: number;
	/** #4484 r2: recorded blockers a settled run of their runner retired. */
	retired: number;
	/** #4484 r2: the files those retired blockers were recorded on. */
	retiredFiles: string[];
	runnerIds: string[];
	fileCount: number;
}

export interface DeferredRunnerVerdict {
	/**
	 * #6146 r6 (F9): the freshness gate's verdict on the pending (edited)
	 * file itself, probed through `gateFindingsByPathFreshness` with a
	 * synthetic citation, so "missing" (deleted) and "stale" both read as
	 * not-live even when the answer carries no finding on that file for the
	 * gate to stat. `unknown` fails open to `"live"`, as the gate's own
	 * partition does.
	 */
	editedFileFreshness: FindingPathFreshness;
	/** Findings the freshness gate called stale: the answer is about older bytes. */
	stale: readonly Diagnostic[];
	/** Findings the freshness gate called current. */
	live: number;
	/** Current findings that survived the finding policy: what the agent is shown. */
	kept: Diagnostic[];
	/** Current findings the finding policy dropped. */
	suppressed: number;
	/** The file's bytes the policy read; `undefined` when unreadable. */
	bytes: Buffer | undefined;
}

/**
 * The one verdict on a settled collect-later answer: freshness, then policy.
 * `quiet` skips the delivery records (see `gateFindingsByPathFreshness`); a
 * caller that only peeks passes it.
 */
export function judgeDeferredRunnerFindings(
	pending: PendingRunnerFindings,
	cwd: string,
	options: { quiet?: boolean } = {},
): DeferredRunnerVerdict {
	// #4130: the run's fault reaches the agent once, as turn end's failure note.
	const findings = (pending.result?.diagnostics ?? []).flatMap((d) =>
		d.runnerFault === true ? [] : [d],
	);
	const editedFileFreshness = probeEditedFileFreshness(pending, cwd);
	if (findings.length === 0) {
		return {
			editedFileFreshness,
			stale: [],
			live: 0,
			kept: [],
			suppressed: 0,
			bytes: undefined,
		};
	}
	const { "late-runner-findings": gate } = gateFindingsByPathFreshness({
		cwd,
		sources: {
			"late-runner-findings": {
				findings,
				scannedAt: pending.markedAtMs,
				citedPath: (finding: Diagnostic) => finding.filePath,
			},
		},
		...(options.quiet === true ? { quiet: true } : {}),
	});
	if (gate.live.length === 0) {
		return {
			editedFileFreshness,
			stale: gate.stale,
			live: 0,
			kept: [],
			suppressed: 0,
			bytes: undefined,
		};
	}
	const bytes = readBytes(pending.filePath);
	const { kept, suppressed } = applyPushedFindingPolicy(gate.live, {
		cwd,
		filePath: pending.filePath,
		content: bytes?.toString("utf-8"),
	});
	return {
		editedFileFreshness,
		stale: gate.stale,
		live: gate.live.length,
		kept,
		suppressed,
		bytes,
	};
}

/**
 * The gate's verdict on the pending file alone: a synthetic finding citing
 * it, judged quietly (the real findings' gate above owns the records; this
 * probe only reads the partition). A dropped probe is a deleted file.
 */
function probeEditedFileFreshness(
	pending: PendingRunnerFindings,
	cwd: string,
): FindingPathFreshness {
	const probe = { filePath: pending.filePath } as Diagnostic;
	const { probe: gate } = gateFindingsByPathFreshness({
		cwd,
		quiet: true,
		sources: {
			probe: {
				findings: [probe],
				scannedAt: pending.markedAtMs,
				citedPath: (finding: Diagnostic) => finding.filePath,
			},
		},
	});
	if (gate.live.length > 0) return "live";
	if (gate.stale.length > 0) return "stale";
	return "missing";
}

/**
 * Record the blocking findings of one settled deferred answer, after the caller
 * applied the freshness gate and the finding policy to it.
 *
 * `bytes` are the file's bytes the policy read: they become the record's
 * content baseline, which is true because the freshness gate just called the
 * answer current.
 */
export function recordDeferredRunnerBlockers(
	runtime: RuntimeCoordinator,
	pending: PendingRunnerFindings,
	survivors: readonly Diagnostic[],
	bytes: Buffer | undefined,
): number {
	// #4484 r2: stamped with the runner, as the dispatcher stamps its own, so
	// the next write carries the blocker while this runner is in flight again.
	// Round 5: and with its line's text in the settled bytes, as the pipeline
	// stamps its record (`stampLineHashes`).
	const blocking = stampLineHashes(
		withoutLaneCopies(
			pending,
			runtime.getInlineBlockerDiagnostics(pending.filePath) ?? [],
			survivors,
		).flatMap((d) =>
			d.semantic === "blocking"
				? [{ ...d, runnerId: d.runnerId ?? pending.runnerId }]
				: [],
		),
		bytes?.toString("utf-8"),
		(d) => !d.filePath || pathsEqual(d.filePath, pending.filePath),
	);
	if (blocking.length === 0) return 0;
	const recorded = runtime.recordDeferredInlineBlockers(
		pending.filePath,
		blocking,
		{
			recordedAtMs: pending.markedAtMs,
			...(bytes
				? {
						contentBaseline: {
							size: bytes.byteLength,
							sha256: hashContentBytes(bytes),
						},
					}
				: {}),
		},
		// #4943: the producing write's session, stamped by the dispatch.
		pending.sessionId,
	);
	// Same recompute every recording seam does: the latch re-derives from the map.
	if (recorded > 0) runtime.updateGitGuardStatus(false, "");
	return recorded;
}

/**
 * What one settled run observes, derived once for the gate retire and the
 * widget fold. Pure over (pending, verdict, recorded rows); callers keep
 * only their own writes. `unconfirmedServerIds` is the gate's verbatim
 * scope; `incompleteServerIds` the widget's (unconfirmed + deferred).
 */
/** One recorded/observed promoted-warning match (r6/F5). */
export interface StillPromotedMatch {
	recordedKey: string;
	observedKey: string;
}

export interface SettledRunnerObservation {
	mayRetire: boolean;
	reachedNoVerdict: boolean;
	replaceRunnerRows: boolean;
	observed: readonly Diagnostic[];
	answeredServerIds: readonly string[] | undefined;
	unconfirmedServerIds: readonly string[] | undefined;
	incompleteServerIds: readonly string[];
	/** Servers the run marked for late delivery (a subset of unconfirmed). */
	deferredServerIds: readonly string[];
	/** Unconfirmed servers with no late delivery queued: silent, not deferred. */
	silentServerIds: readonly string[];
	/**
	 * Full matches (`{recordedKey, observedKey}`, each a folded identity
	 * `foldedFindingIdentity@line`) of recorded promoted warnings this run
	 * still reports at the advisory tier: the recorded row's key and the
	 * observed copy's key, which differ when the recorded coordinate was
	 * stale and the warning moved. The widget fold keeps one blocking row at
	 * the observed line instead of storing the raw warning.
	 */
	stillPromotedMatches: readonly StillPromotedMatch[];
	/**
	 * #6146 r6 (F6): whether a re-check for this file and runner is still
	 * queued after this settle drained — read from the pending queue that
	 * owns it, so the widget never trusts its stored `recheckRunning` copy.
	 */
	recheckStillQueued: boolean;
	outOfEditScope: readonly Diagnostic[];
}

export function settledRunnerObservation(
	pending: PendingRunnerFindings,
	verdict: Pick<DeferredRunnerVerdict, "kept" | "stale">,
	recordedRows: readonly Diagnostic[],
): SettledRunnerObservation {
	const result = pending.result;
	const reachedNoVerdictFlag = result ? reachedNoVerdict(result) : false;
	// #4484 round 7: a covered-by-primary skip retires nothing (#4509: a
	// covered run read the bytes itself, so it retires as any run).
	const coveredByPrimary =
		result?.coveredBy !== undefined &&
		result.skipReason === "covered-by-primary";
	const mayRetire =
		result !== undefined &&
		!(reachedNoVerdictFlag && !result.answeredServerIds?.length) &&
		!coveredByPrimary;
	const outOfEditScope = result?.outOfEditScope ?? [];
	// #4484 r3 + #5998: out-of-edit-scope findings and same-file stale
	// findings are still observed; another file's stale finding is not.
	const reported = [
		...withoutLaneCopies(pending, recordedRows, [
			...verdict.kept,
			...verdict.stale.flatMap((d) =>
				pathsEqual(d.filePath, pending.filePath) ? [d] : [],
			),
		]),
		...outOfEditScope,
	];
	// #5910/G1: a promoted warning's runner copy still observes its row,
	// counted only at the row's own line.
	const promoted = recordedRows.flatMap((d) =>
		d.promotionNote === WARNINGS_AS_ERRORS_PROMOTION_NOTE ? [d] : [],
	);
	const stillPromotedPairs = recordedFindingsStillReported(promoted, reported, {
		positionOf: (d) => (d.positionStale ? ANY_POSITION : d.line),
	});
	const stillPromoted = stillPromotedPairs.map(({ recorded }) => recorded);
	return {
		mayRetire,
		reachedNoVerdict: reachedNoVerdictFlag,
		replaceRunnerRows: mayRetire && !reachedNoVerdictFlag,
		observed: [
			...reported.flatMap((d) => (d.semantic === "blocking" ? [d] : [])),
			...stillPromoted,
		],
		answeredServerIds:
			reachedNoVerdictFlag || coveredByPrimary
				? result?.answeredServerIds
				: undefined,
		unconfirmedServerIds: result?.unconfirmedServerIds,
		incompleteServerIds: [
			...new Set([
				...(result?.unconfirmedServerIds ?? []),
				...(result?.deferredServerIds ?? []),
			]),
		],
		deferredServerIds: [...new Set(result?.deferredServerIds ?? [])],
		silentServerIds: [
			...new Set(
				(result?.unconfirmedServerIds ?? []).flatMap((id) =>
					(result?.deferredServerIds ?? []).includes(id) ? [] : [id],
				),
			),
		],
		stillPromotedMatches: stillPromotedPairs.map(({ recorded, observed }) => ({
			recordedKey: `${foldedFindingIdentity({
				...recorded,
				message: recorded.message ?? "",
			})}@${recorded.line ?? "?"}`,
			observedKey: `${foldedFindingIdentity({
				...observed,
				message: observed.message ?? "",
			})}@${observed.line ?? "?"}`,
		})),
		recheckStillQueued: isRunnerRecheckQueued(
			pending.filePath,
			pending.runnerId,
		),
		outOfEditScope,
	};
}

/**
 * #4484 r2: retire blockers a settled run of their runner no longer
 * observes, per {@link settledRunnerObservation}. The coordinator also
 * requires the run to be about the recorded bytes.
 */
export function retireSettledRunnerBlockers(
	runtime: RuntimeCoordinator,
	pending: PendingRunnerFindings,
	verdict: Pick<DeferredRunnerVerdict, "kept" | "stale">,
	observation?: SettledRunnerObservation,
): number {
	const obs =
		observation ??
		settledRunnerObservation(
			pending,
			verdict,
			runtime.getInlineBlockerDiagnostics(pending.filePath) ?? [],
		);
	if (!obs.mayRetire) return 0;
	const bytes = readBytes(pending.filePath);
	const retired = runtime.retireUnobservedRunnerBlockers(pending.filePath, {
		runnerId: pending.runnerId,
		observed: obs.observed,
		markedAtMs: pending.markedAtMs,
		sha256: bytes ? hashContentBytes(bytes) : undefined,
		...(obs.answeredServerIds !== undefined && {
			answeredServerIds: obs.answeredServerIds,
		}),
		...(obs.unconfirmedServerIds !== undefined && {
			unconfirmedServerIds: obs.unconfirmedServerIds,
		}),
	});
	if (retired > 0) runtime.updateGitGuardStatus(false, "");
	return retired;
}

/**
 * #4529 review R3: a settled covered run's findings, less those its lane's
 * recorded copies stand for (`laneCopyStandsFor`), as the dispatcher drops
 * them from a run it waited for. Such a finding is neither recorded nor
 * observed, so the run's own entry for it retires and the lane's copy stands.
 */
function withoutLaneCopies(
	pending: PendingRunnerFindings,
	recordedRows: readonly Diagnostic[],
	findings: readonly Diagnostic[],
): readonly Diagnostic[] {
	const lane = pending.result?.coveredBy;
	if (lane === undefined) return findings;
	const standsFor = laneCopyStandsFor(
		recordedRows.flatMap((d) =>
			d.runnerId === lane.runnerId &&
			(lane.serverId === undefined || d.serverId === lane.serverId)
				? [d]
				: [],
		),
	);
	return findings.flatMap((d) => (standsFor(d) ? [] : [d]));
}

/**
 * #6094: record the blocking survivors of one late PRIMARY answer (a
 * language server's publish that landed after its clean verdict). The ONE
 * recording seam for that population: the turn-end drain and the
 * commit-gate absorb both ask it, so the blocker map holds one record per
 * finding either way. Stamped with the server as `runnerId`, as
 * {@link recordDeferredRunnerBlockers} stamps a runner, so a later fixed
 * publication retires exactly these rows.
 */
export function recordLatePrimaryBlockers(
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
	const recorded = runtime.recordDeferredInlineBlockers(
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
	if (recorded > 0) runtime.updateGitGuardStatus(false, "");
	return recorded;
}

/**
 * #6094 r13: does a late primary pair's cached answer NOT settle it yet?
 * The one predicate the commit-gate absorb and the turn-end drain both
 * read (state table P5-P6d), so the two consumers cannot disagree about
 * when a pair may be consumed. The caller has already required a
 * publication newer than the pair's mark. Unsettled when:
 *  - a newer publish waits in the client's quiet window (Db3): the stored
 *    answer is about to be replaced, whatever it holds;
 *  - the answer is empty and the server's check is still running
 *    (`progressActive`, CR Jh), inside the trait's begin window since the
 *    mark (r3), or the publication the pair was marked with is still
 *    outstanding (EHS3F).
 */
export function latePrimaryAnswerUnsettled(
	pair: PendingAuxCoverageEntry,
	entry: Pick<
		LatePrimaryProbeResult,
		"diags" | "progressActive" | "publishPending"
	>,
	nowMs: number = Date.now(),
): boolean {
	if (entry.publishPending === true) return true;
	if (entry.diags.length > 0) return false;
	if (entry.progressActive === true) return true;
	const grace = getStrategy(pair.serverId).progressBeginGraceMs;
	if (grace !== undefined && nowMs - pair.markedAtMs < grace) return true;
	return !isAuxBacklogPublished(pair);
}

/**
 * #6094 r13 (Ez): reconcile one settled late primary answer with the
 * blocker map: record its blocking survivors and retire every row this
 * server recorded that the answer no longer reports. An empty `kept`
 * retires them all (a clean settle). The one write the absorb and the drain
 * both make, so a warning-only answer retires the error in either reader.
 */
export function reconcileLatePrimaryAnswer(
	runtime: RuntimeCoordinator,
	filePath: string,
	serverId: string,
	kept: readonly Diagnostic[],
	markedAtMs: number,
	bytes: Buffer | undefined,
	sessionId?: string,
): { recorded: number; retired: number } {
	const recorded = recordLatePrimaryBlockers(
		runtime,
		filePath,
		serverId,
		kept,
		markedAtMs,
		bytes,
		sessionId,
	);
	// CR: a conclusive current answer reconciles every row this server
	// recorded — a warning-only repair retires errors it no longer reports
	// instead of leaving them latched forever.
	const retired = runtime.retireUnobservedRunnerBlockers(filePath, {
		runnerId: serverId,
		observed: kept.flatMap((d) =>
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
		markedAtMs,
		sha256: bytes ? hashContentBytes(bytes) : undefined,
	});
	// CR: retirement must refresh the gate latch, as
	// `retireSettledRunnerBlockers` does, or the memo keeps refusing.
	if (retired > 0) runtime.updateGitGuardStatus(false, "");
	return { recorded, retired };
}

interface LatePrimaryProbeResult {
	diags: { range?: { start?: { line?: number } } }[];
	publishedAt?: number;
	/**
	 * CR: the cached empty answer was given while the server's deferred
	 * check was still running (its `$/progress` token active), so it is
	 * provisional and retires nothing.
	 */
	progressActive?: boolean;
	/** #6094 r13 (Db3): a newer publish waits in the client's quiet window. */
	publishPending?: boolean;
}
interface LatePrimaryProbeService {
	readCachedDiagnosticsForServers(
		filePath: string,
		serverIds: ReadonlySet<string>,
	): Promise<Map<string, LatePrimaryProbeResult>>;
}

/**
 * #6094: the commit gate's absorb for late primary answers. Peeks (never
 * drains — turn end still owns delivery) every pending primary pair,
 * probes its client cache, and records the blocking survivors of a
 * publication newer than the pair's mark, under the same freshness-then-
 * policy verdict the turn-end drain applies (`quiet`: this peek writes no
 * delivery record). A newer EMPTY publication means the error was fixed:
 * the pair retires and its recorded blockers retire with it. A pair with
 * no newer publication has answered nothing yet and gates nothing — the
 * same rule as a still-running deferred runner.
 */
export async function absorbLatePrimaryBlockers(
	runtime: RuntimeCoordinator,
	cwd: string,
	/** The absorbing session; a pair's producing session wins per pair. */
	sessionId?: string,
): Promise<
	Pick<DeferredBlockerRecording, "recorded" | "retired"> & {
		retiredFiles: string[];
	}
> {
	const pairs = peekPendingLatePrimaryCoverage();
	if (pairs.length === 0) return { recorded: 0, retired: 0, retiredFiles: [] };
	const service = peekOwnedLspService<LatePrimaryProbeService>();
	if (!service) return { recorded: 0, retired: 0, retiredFiles: [] };
	const sessionGeneration = runtime.sessionGeneration;
	let recorded = 0;
	let retired = 0;
	const retiredFiles: string[] = [];
	const noteRetired = (filePath: string, count: number) => {
		if (count <= 0) return;
		retired += count;
		if (!retiredFiles.includes(filePath)) retiredFiles.push(filePath);
	};
	const byFile = new Map<string, typeof pairs>();
	for (const pair of pairs) {
		const list = byFile.get(pair.filePath);
		if (list) list.push(pair);
		else byFile.set(pair.filePath, [pair]);
	}
	for (const [filePath, filePairs] of byFile) {
		let cached: Map<string, LatePrimaryProbeResult>;
		try {
			cached = await service.readCachedDiagnosticsForServers(
				filePath,
				new Set(filePairs.map((p) => p.serverId)),
			);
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
				reason: `the commit-gate absorb could not read the primary's cached diagnostics: ${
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
			const entry = cached.get(pair.serverId);
			if (!entry || entry.publishedAt === undefined) continue;
			if (entry.publishedAt <= pair.markedAtMs) continue;
			// CR Jh / r3 / EHS3F / r13 Db3: an answer that does not settle the
			// pair yet retires nothing and keeps the pair for the real publish.
			if (latePrimaryAnswerUnsettled(pair, entry)) continue;
			const bytes = readBytes(filePath);
			let kept: Diagnostic[] = [];
			if (entry.diags.length > 0) {
				// CR ETUq4: primary language-server findings use the primary tool
				// convention (`"lsp"`, the default), matching
				// `coveredSourcesForCheck`, while the reconcile stamps
				// `runnerId`/`serverId` for per-server reconciliation.
				const converted = convertLspDiagnostics(
					entry.diags as Parameters<typeof convertLspDiagnostics>[0],
					filePath,
				);
				const { "late-primary-findings": gate } = gateFindingsByPathFreshness({
					cwd,
					quiet: true,
					sources: {
						"late-primary-findings": {
							findings: converted,
							scannedAt: pair.markedAtMs,
							citedPath: (finding: Diagnostic) => finding.filePath,
						},
					},
				});
				if (gate.live.length === 0) continue;
				kept = applyPushedFindingPolicy(gate.live, {
					cwd,
					filePath,
					content: bytes?.toString("utf-8"),
				}).kept;
			}
			const outcome = reconcileLatePrimaryAnswer(
				runtime,
				filePath,
				pair.serverId,
				kept,
				pair.markedAtMs,
				bytes,
				pair.sessionId ?? sessionId,
			);
			recorded += outcome.recorded;
			noteRetired(filePath, outcome.retired);
			// CR ETUrL: a clean settle consumes the pair, clearing only the exact
			// snapshot object judged; a pair re-marked during the probe await
			// keeps its newer object even within the same millisecond. A pair
			// with findings stays for the turn-end drain, which delivers them.
			if (entry.diags.length === 0) clearPendingAuxiliaryPairIfSame(pair);
		}
	}
	return { recorded, retired, retiredFiles };
}

function readBytes(filePath: string): Buffer | undefined {
	try {
		return fs.readFileSync(filePath);
	} catch {
		return undefined;
	}
}

/**
 * Judge every settled deferred answer for the commit gate and record the
 * blocking survivors. Synchronous and non-draining: the turn-end drain still
 * delivers every answer, including the non-blocking ones. The store keeps no
 * per-entry state for this, so every attempt judges every settled answer again;
 * a replay records nothing (the recorder is idempotent) and, judging quietly,
 * writes no freshness record.
 */
export function absorbSettledRunnerBlockers(
	runtime: RuntimeCoordinator,
	cwd: string,
): DeferredBlockerRecording {
	const total: DeferredBlockerRecording = {
		recorded: 0,
		retired: 0,
		retiredFiles: [],
		runnerIds: [],
		fileCount: 0,
	};
	const files = new Set<string>();
	for (const pending of peekSettledRunnerFindings()) {
		const verdict = judgeDeferredRunnerFindings(pending, cwd, { quiet: true });
		const recorded = recordDeferredRunnerBlockers(
			runtime,
			pending,
			verdict.kept,
			verdict.bytes,
		);
		const retired = retireSettledRunnerBlockers(runtime, pending, verdict);
		if (recorded === 0 && retired === 0) continue;
		total.recorded += recorded;
		total.retired += retired;
		if (retired > 0 && !total.retiredFiles.includes(pending.filePath)) {
			total.retiredFiles.push(pending.filePath);
		}
		files.add(pending.filePath);
		if (
			!total.runnerIds.includes(pending.runnerId) &&
			total.runnerIds.length < MAX_LOGGED_RUNNER_IDS
		) {
			total.runnerIds.push(pending.runnerId);
		}
	}
	total.fileCount = files.size;
	if (total.recorded > 0 || total.retired > 0) {
		// One row per gate consult that recorded or retired something; a repeat
		// consult finds every finding recorded and nothing left to retire.
		logLatency({
			type: "phase",
			toolName: "git-guard",
			filePath: cwd,
			phase: "deferred_runner_blockers",
			durationMs: 0,
			metadata: {
				site: "commit_gate",
				recorded: total.recorded,
				retired: total.retired,
				runnerIds: total.runnerIds,
				fileCount: total.fileCount,
			},
		});
	}
	return total;
}
