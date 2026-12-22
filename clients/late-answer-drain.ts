/** Shared late-answer delivery policy for turn end and final settlement (#6369). */
import { classifyAnalysisRoot } from "./analysis-root.js";
import type { CacheManager } from "./cache-manager.js";
import { checkoutInScopeAt, resyncGitGuardAfterRetire } from "./git-guard.js";
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { retagAuxiliaryDiagnostics } from "./dispatch/auxiliary-lsp.js";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.js";
import { detectFileRole } from "./file-role.js";
import type { LSPDiagnostic } from "./lsp/client.js";
import {
	type PendingAuxCoverageEntry,
	consumeSettledPendingPair,
	hasNewerLatePublication,
	isStoredPendingAuxiliaryPair,
	isAuxBacklogPublished,
	keepSettledPrimaryPair,
	releaseClaimedSettledPairs,
	withPendingPairClaimsAtSettle,
} from "./lsp/pending-aux-coverage.js";
import {
	latePrimaryAnswerUnsettled,
	reconcileLatePrimaryAnswer,
} from "./deferred-runner-blockers.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

import * as fs from "node:fs";
import { bounded, deadlineAfter, sleep } from "./deadline-utils.js";
import { emitBounded } from "./bounded-telemetry.js";
import { getLSPService } from "./lsp/capabilities.js";
import {
	AUX_ANSWER_ALLOWANCE_MS,
	auxiliaryAnswerDeadline,
} from "./lsp/wait-policy/index.js";
import { claimPhaseOncePerSession, logLatency } from "./latency-logger.js";
import { toDisplayPath } from "./path-utils.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import { incrementDegradationCount } from "./degradation-ledger.js";

/** The post-publication half of the drain; pair ownership stays with its caller. */
export function drainLateAnswer(args: {
	pair: PendingAuxCoverageEntry;
	diags: LSPDiagnostic[];
	cwd: string;
	readContent: () => string | undefined;
}) {
	const { pair, diags: rawDiags, cwd, readContent } = args;
	const isPrimaryPair = pair.role === "primary";
	// Conversion drops entries without a line, so partition before native retagging.
	const anchored = rawDiags.filter((d) => d.range?.start?.line !== undefined);
	if (anchored.length === 0)
		return {
			kind: "empty" as const,
			missing: rawDiags.length,
			stale: 0,
			auxSuppressed: 0,
			suppressed: 0,
			kept: [],
		};
	const content = readContent();
	const converted = convertLspDiagnostics(
		anchored,
		pair.filePath,
		isPrimaryPair ? undefined : { tool: pair.serverId },
	);
	const retained = isPrimaryPair
		? converted
		: retagAuxiliaryDiagnostics(converted, anchored, content ?? "", {
				cwd,
				fileRole: detectFileRole(pair.filePath, content),
			});
	const auxSuppressed = converted.length - retained.length;
	if (retained.length === 0)
		return {
			kind: "empty" as const,
			missing: 0,
			stale: 0,
			auxSuppressed,
			suppressed: 0,
			kept: [],
		};
	const gate = isPrimaryPair
		? gateFindingsByPathFreshness({
				cwd,
				sources: {
					"late-primary-findings": {
						findings: retained,
						scannedAt: pair.markedAtMs,
						citedPath: () => pair.filePath,
					},
				},
			})["late-primary-findings"]
		: gateFindingsByPathFreshness({
				cwd,
				sources: {
					"late-auxiliary-findings": {
						findings: retained,
						scannedAt: pair.markedAtMs,
						citedPath: () => pair.filePath,
					},
				},
			})["late-auxiliary-findings"];
	const missing = retained.length - gate.live.length - gate.stale.length;
	if (gate.live.length === 0)
		return {
			kind: gate.stale.length > 0 ? ("stale" as const) : ("empty" as const),
			missing,
			stale: gate.stale.length,
			auxSuppressed,
			suppressed: 0,
			kept: [],
		};
	const { kept, suppressed } = applyPushedFindingPolicy(gate.live, {
		cwd,
		filePath: pair.filePath,
		content,
	});
	return {
		kind: "answered" as const,
		kept,
		suppressed,
		auxSuppressed,
		missing,
		stale: gate.stale.length,
		content,
	};
}

/** The publication/backlog admission read by both drain callers. */
export function lateAuxAnswerPending(
	pair: PendingAuxCoverageEntry,
	publishedAt: number | undefined,
): boolean {
	return (
		!hasNewerLatePublication(pair, publishedAt) || !isAuxBacklogPublished(pair)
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
		return {
			recovered: recovered === true,
			failed: false,
			// #6369: a new send of the content issues a new allowance.
			answerDeadlineAtMs:
				recovered === true ? auxiliaryAnswerDeadline(Date.now()) : undefined,
		};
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
 * The settle wall: primaries, and auxiliary pairs with no send time. A clocked
 * auxiliary stops earlier, at its own send's deadline (#6369).
 */
export const LATE_AUX_SETTLE_BOUND_MS = AUX_ANSWER_ALLOWANCE_MS;

interface SettledLateProbeEntry {
	diags: LSPDiagnostic[];
	publishedAt?: number;
	progressActive?: boolean;
	publishPending?: boolean;
	answerRecoveryOwed: boolean;
	unattributed?: boolean;
}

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
	/** The live delivery switches; a toggle off during the wait stops probing and delivery, and records the interrupt once per session. */
	isDeliveryEnabled?: () => boolean;
}): Promise<string | undefined> {
	const started = Date.now();
	const deadline = deadlineAfter(LATE_AUX_SETTLE_BOUND_MS);
	const deliveryEnabled = () => args.isDeliveryEnabled?.() !== false;
	if (!deliveryEnabled()) return undefined;
	// #6430 interface A: read in place, consume on hand-off. An auxiliary pair
	// leaves the store only when its part reaches the host or it settles clean;
	// a primary pair is never consumed here (#6430 r9 G1), only watermarked
	// when its answer delivered a finding (#6430 r10 B1), so the commit absorb
	// and turn end still see every newer publication and a clean judgement
	// leaves the pair visible and unwatermarked. The owner releases this
	// call's claim on every exit, so nothing is lost to another pair's abort,
	// the git-guard absorb still sees every pair during the probe await, and
	// settle never spends the re-arm budget.
	return withPendingPairClaimsAtSettle(args.sessionId, async (claimed) => {
		let waiting = claimed;
		if (waiting.length === 0) return undefined;
		const parts: string[] = [];
		let auxParts = 0;
		let deliveredPrimaryParts = 0;
		let auxGaps = 0;
		let primaryGaps = 0;
		const lastUnattributed = new Map<PendingAuxCoverageEntry, boolean>();
		// #6369: unanswered pairs whose time ran out leave the polling population.
		const expired: PendingAuxCoverageEntry[] = [];
		const resent = new Map<PendingAuxCoverageEntry, number>();
		// Primaries carry no send deadline (the store refuses one), so they
		// always resolve to the settle wall.
		const deadlineFor = (pair: PendingAuxCoverageEntry): number =>
			Math.min(
				deadline,
				resent.get(pair) ?? pair.answerDeadlineAtMs ?? deadline,
			);
		const processed: Array<{
			pair: PendingAuxCoverageEntry;
			answer: ReturnType<typeof drainLateAnswer>;
			publishedAt: number;
			isPrimary: boolean;
		}> = [];
		const emitCoverageGaps = (
			pairs: readonly PendingAuxCoverageEntry[],
		): void => {
			for (const pair of pairs) {
				const isPrimaryPair = pair.role === "primary";
				// #6430 F3: a kept pair already delivered its blocker and owes no
				// coverage; it is never reported as a missing-answer gap.
				if (isPrimaryPair && pair.deliveredAnswerAtMs !== undefined) continue;
				const allowanceSpent =
					deadlineFor(pair) < deadline && Date.now() >= deadlineFor(pair);
				const reason = isPrimaryPair
					? "late-primary-answer-never-published-at-settle-bound"
					: lastUnattributed.get(pair)
						? "late-auxiliary-unattributed-publication-at-settle-bound"
						: allowanceSpent
							? "late-auxiliary-send-allowance-spent-at-settle"
							: "late-auxiliary-no-current-answer-at-settle-bound";
				if (isPrimaryPair) primaryGaps += 1;
				else auxGaps += 1;
				emitBounded(
					"lsp_scanner_coverage_gap",
					`settle:${pair.serverId}:${args.sessionId}`,
					{
						filePath: pair.filePath,
						durationMs: 0,
						metadata: {
							source: isPrimaryPair ? "late-primary" : "late-auxiliary",
							serverIds: [pair.serverId],
							reason,
						},
					},
					{
						ledgerKind: "lsp-scanner-coverage-gap",
						reason,
						risingEdgePer: "identity",
					},
				);
			}
		};
		const stoppedForDelivery = (
			inHand: readonly PendingAuxCoverageEntry[],
		): undefined => {
			const restored = releaseClaimedSettledPairs(inHand, Date.now(), resent);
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
		const stoppedForAbort = (
			unanswered: readonly PendingAuxCoverageEntry[],
		): undefined => {
			emitCoverageGaps(unanswered);
			releaseClaimedSettledPairs(
				[...processed.map((item) => item.pair), ...unanswered],
				Date.now(),
				resent,
			);
			return undefined;
		};
		const service = getLSPService();
		while (waiting.length > 0) {
			if (!deliveryEnabled())
				return stoppedForDelivery([
					...processed.map((item) => item.pair),
					...expired,
					...waiting,
				]);
			const next: PendingAuxCoverageEntry[] = [];
			// One LSP service owns these reads and recovery sends; preserve their order.
			for (const [index, pair] of waiting.entries()) {
				const inHand = (rest: readonly PendingAuxCoverageEntry[]) => [
					...processed.map((item) => item.pair),
					...expired,
					...rest,
				];
				if (!deliveryEnabled())
					return stoppedForDelivery(inHand([...next, ...waiting.slice(index)]));
				if (Date.now() >= deadline) {
					next.push(...waiting.slice(index));
					break;
				}
				let probe: ReadonlyMap<string, SettledLateProbeEntry> | undefined;
				try {
					probe = await bounded(
						service.readCachedDiagnosticsForServers(
							pair.filePath,
							new Set([pair.serverId]),
						),
						{
							ms: Math.max(1, deadline - Date.now()),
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
				// #6430 r7 F1: a clean absorb or producer re-mark during the probe
				// replaced this exact object; the saved answer has no store authority.
				if (!isStoredPendingAuxiliaryPair(pair)) continue;
				const entry = probe?.get(pair.serverId);
				lastUnattributed.set(pair, entry?.unattributed === true);
				if (args.signal?.aborted)
					return stoppedForAbort([
						...expired,
						...next,
						...waiting.slice(index),
					]);
				const readContent = (): string | undefined => {
					try {
						return fs.readFileSync(pair.filePath, "utf-8");
					} catch {
						// none: unreadable content stays undefined; freshness still decides delivery.
						return undefined;
					}
				};
				const isPrimaryPair = pair.role === "primary";
				if (
					isPrimaryPair &&
					pair.deliveredAnswerAtMs !== undefined &&
					(!entry || !hasNewerLatePublication(pair, entry.publishedAt))
				) {
					// #6430 C5.1/F3: a kept pair owes no answer, so it is not polled,
					// raises no gap, and stays kept as it is.
					continue;
				}
				if (entry?.answerRecoveryOwed === true) {
					const readStamp = performance.now();
					const latest = readContent();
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
						if (recovery.answerDeadlineAtMs !== undefined)
							resent.set(pair, recovery.answerDeadlineAtMs);
					}
					if (!deliveryEnabled())
						return stoppedForDelivery(
							inHand([...next, ...waiting.slice(index)]),
						);
					if (!args.isCurrent()) return undefined;
					if (args.signal?.aborted)
						return stoppedForAbort([
							...expired,
							...next,
							...waiting.slice(index),
						]);
					next.push(pair);
					continue;
				}
				if (
					!entry ||
					entry.publishedAt === undefined ||
					lateAuxAnswerPending(pair, entry.publishedAt) ||
					(isPrimaryPair && latePrimaryAnswerUnsettled(pair, entry))
				) {
					next.push(pair);
					continue;
				}
				const answer = drainLateAnswer({
					pair,
					diags: entry.diags,
					cwd: args.cwd,
					readContent,
				});
				if (answer.kind === "stale") {
					next.push(pair);
					continue;
				}
				const bytes =
					answer.kind === "answered"
						? answer.content !== undefined
							? Buffer.from(answer.content)
							: undefined
						: (() => {
								const latest = readContent();
								return latest !== undefined ? Buffer.from(latest) : undefined;
							})();
				// Reconcile before another await can absorb a newer clean answer.
				if (isPrimaryPair) {
					const kept = answer.kind === "answered" ? answer.kept : [];
					const ownerBefore = args.runtime.blockers.inlineBlockerOwner(
						pair.filePath,
					);
					const outcome = reconcileLatePrimaryAnswer(
						args.runtime,
						pair.filePath,
						pair.serverId,
						kept,
						pair.markedAtMs,
						bytes,
						pair.sessionId ?? args.sessionId,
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
						});
					}
				}
				processed.push({
					pair,
					answer,
					publishedAt: entry.publishedAt,
					isPrimary: isPrimaryPair,
				});
				// #6430 F1/C6.1: a kept pair already delivered its answer; a newer
				// publication reconciles and updates the watermark without a second part.
				const alreadyDelivered = pair.deliveredAnswerAtMs !== undefined;
				if (
					!alreadyDelivered &&
					answer.kind === "answered" &&
					answer.kept.length > 0
				) {
					const displayPath = toDisplayPath(
						toRunnerDisplayPath(args.cwd, pair.filePath),
					);
					const note =
						answer.suppressed > 0
							? `; suppressed by disposition: ${answer.suppressed} finding(s)`
							: "";
					if (isPrimaryPair) {
						parts.push(
							`🕐 Late primary diagnostics (${pair.serverId} answered after its touch verdict${note}):\n${answer.kept.map((f) => `  ${displayPath}:${f.line}:${f.column} [${f.rule}] ${f.message}`).join("\n")}`,
						);
						deliveredPrimaryParts += 1;
					} else {
						parts.push(
							`🕐 Late auxiliary diagnostics (${pair.serverId} answered after its grace window${note}):\n${answer.kept.map((f) => `  ${displayPath}:${f.line}:${f.column} [${f.rule}] ${f.message}`).join("\n")}`,
						);
						auxParts += 1;
					}
				}
			}
			const now = Date.now();
			const unexpired: PendingAuxCoverageEntry[] = [];
			for (const pair of next)
				(now >= deadlineFor(pair) ? expired : unexpired).push(pair);
			waiting = unexpired;
			if (!deliveryEnabled())
				return stoppedForDelivery([
					...processed.map((item) => item.pair),
					...expired,
					...waiting,
				]);
			if (waiting.length === 0 || now >= deadline) break;
			const slept = await sleep(
				Math.min(250, ...waiting.map((pair) => deadlineFor(pair) - now)),
				args.signal,
			);
			// none: cancellation of the poll is the normal aborted-run transition.
			if (!slept) {
				if (!args.isCurrent()) return undefined;
				return stoppedForAbort([...expired, ...waiting]);
			}
		}
		// A newer mark over an expired auxiliary owns the coverage from here.
		const unanswered = [
			...expired.filter(
				(pair) => pair.role === "primary" || isStoredPendingAuxiliaryPair(pair),
			),
			...waiting,
		];
		if (!deliveryEnabled())
			return stoppedForDelivery([
				...processed.map((item) => item.pair),
				...unanswered,
			]);
		if (!args.isCurrent()) return undefined;
		if (args.signal?.aborted) return stoppedForAbort(unanswered);
		emitCoverageGaps(unanswered);
		const restored = releaseClaimedSettledPairs(unanswered, Date.now(), resent);
		for (const item of processed) {
			const { pair, answer, publishedAt, isPrimary } = item;
			if (!isPrimary) {
				consumeSettledPendingPair(pair);
				continue;
			}
			// #6430 r9 G1: settle never consumes a primary pair; primary
			// consumption belongs to the commit absorb (a newer clean answer
			// clears the pair) and turn end. #6430 r10 B1: only an answer that
			// delivered a finding sets the delivered watermark; a clean or empty
			// judgement leaves the pair visible and unwatermarked so a newer
			// warning is delivered.
			if (answer.kind === "answered" && answer.kept.length > 0) {
				keepSettledPrimaryPair(pair, publishedAt);
			}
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
			},
		});
		if (parts.length === 0) return undefined;
		let text = parts.join("\n\n");
		if (unanswered.length > 0) {
			const servers = [
				...new Set(unanswered.map((pair) => pair.serverId)),
			].join(", ");
			text += `\n\nAuxiliary coverage remains incomplete: ${servers}. No current answer arrived before the final wait ended.`;
		}
		return text;
	});
}
