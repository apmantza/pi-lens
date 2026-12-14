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
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
import { hashContentBytes } from "./content-stamp.js";
import {
	peekSettledRunnerFindings,
	type PendingRunnerFindings,
} from "./dispatch/pending-runner-findings.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { laneCopyStandsFor } from "./dispatch/lane-copies.js";
import { type Diagnostic, reachedNoVerdict } from "./dispatch/types.js";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.js";
import {
	clearPendingAuxiliaryPairIfMarkedAt,
	isAuxBacklogPublished,
	peekPendingLatePrimaryCoverage,
} from "./lsp/pending-aux-coverage.js";
import { peekOwnedLspService } from "./lsp/service-singleton.js";
import { getStrategy } from "./lsp/wait-policy/index.js";
import { WARNINGS_AS_ERRORS_PROMOTION_NOTE } from "./dispatch/utils/format-utils.js";
import {
	ANY_POSITION,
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
	if (findings.length === 0) {
		return { stale: [], live: 0, kept: [], suppressed: 0, bytes: undefined };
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
		stale: gate.stale,
		live: gate.live.length,
		kept,
		suppressed,
		bytes,
	};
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
		withoutLaneCopies(runtime, pending, survivors).flatMap((d) =>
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
 * #4484 round 2: retire the blockers a settled run of their own runner no
 * longer observes. `kept` is the run's policy survivors from
 * {@link judgeDeferredRunnerFindings}. A run that reached no verdict retires
 * only rows of independently answered servers. The coordinator requires the
 * run to be about the recorded bytes (read time and content hash), which also
 * refuses an answer about older bytes.
 *
 * @returns how many recorded blockers the run retired.
 */
export function retireSettledRunnerBlockers(
	runtime: RuntimeCoordinator,
	pending: PendingRunnerFindings,
	verdict: Pick<DeferredRunnerVerdict, "kept" | "stale">,
): number {
	const result = pending.result;
	// #4484 round 7: a settled skip that defers to a covering lane retires
	// nothing. That lane's answer for these bytes is not known here, and its
	// evidence may cover only the edit; the next inline write judges.
	// #4509: a covered run read the bytes itself, so it retires as any run.
	if (
		!result ||
		(reachedNoVerdict(result) && !result.answeredServerIds?.length) ||
		(result.coveredBy !== undefined &&
			result.skipReason === "covered-by-primary")
	)
		return 0;
	const bytes = readBytes(pending.filePath);
	// #4484 round 3: what the run's edit-range gate withheld is still
	// observed, at its own line.
	// #5998: so is a "stale" finding of this file. The freshness gate reads the
	// mtime, the coordinator the bytes: the recorded bytes were only written
	// again. One that cites another file says nothing about this file's blockers.
	const reported = [
		...withoutLaneCopies(runtime, pending, [
			...verdict.kept,
			...verdict.stale.flatMap((d) =>
				pathsEqual(d.filePath, pending.filePath) ? [d] : [],
			),
		]),
		...(result.outOfEditScope ?? []),
	];
	// #5910 review (AU5wx): a warning `--lens-warnings-as-errors` promoted is
	// recorded as a blocker, but its runner re-checks it at its own advisory
	// tier. That copy still observes the recorded row, which stays as it was.
	// G1 (PR #5909 verify): the run is about the recorded bytes, so the copy
	// counts only at the row's own line, as the retire below places it.
	const stillPromoted = recordedFindingsStillReported(
		(runtime.getInlineBlockerDiagnostics(pending.filePath) ?? []).flatMap((d) =>
			d.promotionNote === WARNINGS_AS_ERRORS_PROMOTION_NOTE ? [d] : [],
		),
		reported,
		{ positionOf: (d) => (d.positionStale ? ANY_POSITION : d.line) },
	).map(({ recorded }) => recorded);
	const retired = runtime.retireUnobservedRunnerBlockers(pending.filePath, {
		runnerId: pending.runnerId,
		observed: [
			...reported.flatMap((d) => (d.semantic === "blocking" ? [d] : [])),
			...stillPromoted,
		],
		markedAtMs: pending.markedAtMs,
		sha256: bytes ? hashContentBytes(bytes) : undefined,
		...(reachedNoVerdict(result) && {
			answeredServerIds: result.answeredServerIds,
		}),
		...(result.unconfirmedServerIds !== undefined && {
			unconfirmedServerIds: result.unconfirmedServerIds,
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
	runtime: RuntimeCoordinator,
	pending: PendingRunnerFindings,
	findings: readonly Diagnostic[],
): readonly Diagnostic[] {
	const lane = pending.result?.coveredBy;
	if (lane === undefined) return findings;
	const standsFor = laneCopyStandsFor(
		(runtime.getInlineBlockerDiagnostics(pending.filePath) ?? []).flatMap((d) =>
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

interface LatePrimaryProbeResult {
	diags: { range?: { start?: { line?: number } } }[];
	publishedAt?: number;
	/**
	 * CR: the cached empty answer was given while the server's deferred
	 * check was still running (its `$/progress` token active), so it is
	 * provisional and retires nothing.
	 */
	progressActive?: boolean;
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
	let recorded = 0;
	let retired = 0;
	const retiredFiles: string[] = [];
	const noteRetired = (filePath: string, count: number) => {
		if (count <= 0) return;
		retired += count;
		// CR: retirement must refresh the gate latch, as
		// `retireSettledRunnerBlockers` does, or the memo keeps refusing.
		runtime.updateGitGuardStatus(false, "");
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
		} catch {
			continue;
		}
		for (const pair of filePairs) {
			const entry = cached.get(pair.serverId);
			if (!entry || entry.publishedAt === undefined) continue;
			if (entry.publishedAt <= pair.markedAtMs) continue;
			const bytes = readBytes(filePath);
			// CR: an empty answer given under active progress is the
			// provisional native pull, not the deferred check's completion.
			// It retires nothing and keeps the pair for the real publish.
			// #6094 r3: the same for an empty answer inside the trait's
			// begin window since the pair's mark — the work may not have
			// begun yet, so no completed cycle settles it either.
			if (entry.diags.length === 0 && entry.progressActive === true) continue;
			if (entry.diags.length === 0) {
				const grace = getStrategy(pair.serverId).progressBeginGraceMs;
				if (grace !== undefined && Date.now() - pair.markedAtMs < grace)
					continue;
				// EHS3F: an empty answer newer than the mark is still the
				// provisional pull while the publication this pair was marked
				// with is outstanding — the turn-end drain already keeps the
				// pair on that evidence; the absorb must not retire or clear
				// it ahead of the deferred publish.
				if (!isAuxBacklogPublished(pair)) continue;
			}
			if (entry.diags.length === 0) {
				noteRetired(
					filePath,
					runtime.retireUnobservedRunnerBlockers(filePath, {
						runnerId: pair.serverId,
						observed: [],
						markedAtMs: pair.markedAtMs,
						sha256: bytes ? hashContentBytes(bytes) : undefined,
					}),
				);
				// CR: clear only the snapshot judged; a pair re-marked during
				// the probe await keeps its newer baseline.
				clearPendingAuxiliaryPairIfMarkedAt(
					filePath,
					pair.serverId,
					pair.markedAtMs,
					pair.sessionId,
				);
				continue;
			}
			const converted = convertLspDiagnostics(
				entry.diags as Parameters<typeof convertLspDiagnostics>[0],
				filePath,
				{ tool: pair.serverId },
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
			const { kept } = applyPushedFindingPolicy(gate.live, {
				cwd,
				filePath,
				content: bytes?.toString("utf-8"),
			});
			recorded += recordLatePrimaryBlockers(
				runtime,
				filePath,
				pair.serverId,
				kept,
				pair.markedAtMs,
				bytes,
				pair.sessionId ?? sessionId,
			);
			// CR: a conclusive current answer reconciles every row this server
			// recorded — a warning-only repair retires errors it no longer
			// reports instead of leaving them latched forever.
			noteRetired(
				filePath,
				runtime.retireUnobservedRunnerBlockers(filePath, {
					runnerId: pair.serverId,
					observed: kept.flatMap((d) =>
						d.semantic === "blocking"
							? [
									{
										...d,
										runnerId: d.runnerId ?? pair.serverId,
										serverId: d.serverId ?? pair.serverId,
									},
								]
							: [],
					),
					markedAtMs: pair.markedAtMs,
					sha256: bytes ? hashContentBytes(bytes) : undefined,
				}),
			);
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
