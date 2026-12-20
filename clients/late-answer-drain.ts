/** Shared late-answer delivery policy for turn end and final settlement (#6369). */
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { retagAuxiliaryDiagnostics } from "./dispatch/auxiliary-lsp.js";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.js";
import { detectFileRole } from "./file-role.js";
import type { LSPDiagnostic } from "./lsp/client.js";
import {
	type PendingAuxCoverageEntry,
	drainPendingAuxiliaryCoverageAtSettle,
	hasNewerLatePublication,
	isAuxBacklogPublished,
	keepSettledPrimaryPair,
	restoreSettledPendingPairs,
} from "./lsp/pending-aux-coverage.js";
import {
	latePrimaryAnswerUnsettled,
	reconcileLatePrimaryAnswer,
} from "./deferred-runner-blockers.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

import * as fs from "node:fs";
import { bounded, untilAborted } from "./deadline-utils.js";
import { emitBounded } from "./bounded-telemetry.js";
import { getLSPService } from "./lsp/capabilities.js";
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
 * Measured from opengrep lsp_aux_wait_outcome rows (2026-12-20).
 * Raw extraction: tests/fixtures/lsp-ux/late-aux-latency-6369.jsonl.
 * Answered p95 2482 ms, max 2502 ms; 3000 leaves one 250 ms poll plus jitter.
 */
export const LATE_AUX_SETTLE_BOUND_MS = 3000;

/** Unref'd poll delay raced through the shared abort owner; false on abort. */
async function settlePollDelay(
	ms: number,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const wait = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
	const aborted = Symbol("settle-poll-aborted");
	try {
		return (await untilAborted(wait, signal, aborted)) !== aborted;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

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
	/** The live delivery switches; a toggle off during the wait stops probing and delivery, and records the interrupt once per session. */
	isDeliveryEnabled?: () => boolean;
}): Promise<string | undefined> {
	const started = Date.now();
	const deadline = started + LATE_AUX_SETTLE_BOUND_MS;
	const deliveryEnabled = () => args.isDeliveryEnabled?.() !== false;
	if (!deliveryEnabled()) return undefined;
	let waiting = drainPendingAuxiliaryCoverageAtSettle(args.sessionId);
	const parts: string[] = [];
	let auxParts = 0;
	let deliveredPrimaryParts = 0;
	let auxGaps = 0;
	let primaryGaps = 0;
	const lastUnattributed = new Map<PendingAuxCoverageEntry, boolean>();
	if (waiting.length === 0) return undefined;
	// A pair leaves the store only when its answer is delivered or settled
	// clean: every exit that delivers nothing puts the pairs still in hand back
	// through the store owner's bounded settle order, keeping a newer producer
	// mark by object identity (#6420 C3.1).
	const restorePending = (
		pairs: readonly PendingAuxCoverageEntry[],
	): { restored: number; restoredPrimary: number } =>
		restoreSettledPendingPairs(pairs);
	const emitCoverageGaps = (
		pairs: readonly PendingAuxCoverageEntry[],
	): void => {
		for (const pair of pairs) {
			const isPrimaryPair = pair.role === "primary";
			const reason = isPrimaryPair
				? "late-primary-answer-never-published-at-settle-bound"
				: lastUnattributed.get(pair)
					? "late-auxiliary-unattributed-publication-at-settle-bound"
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
		pendingPairs: readonly PendingAuxCoverageEntry[],
	): undefined => {
		const restored = restorePending(pendingPairs);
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
		pendingPairs: readonly PendingAuxCoverageEntry[],
	): undefined => {
		emitCoverageGaps(pendingPairs);
		restorePending(pendingPairs);
		return undefined;
	};
	const service = getLSPService();
	while (waiting.length > 0) {
		if (!deliveryEnabled()) return stoppedForDelivery(waiting);
		const next: PendingAuxCoverageEntry[] = [];
		// One LSP service owns these reads and recovery sends; preserve their order.
		for (const [index, pair] of waiting.entries()) {
			if (!deliveryEnabled())
				return stoppedForDelivery([...next, ...waiting.slice(index)]);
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
				return stoppedForDelivery([...next, ...waiting.slice(index)]);
			if (!args.isCurrent()) return undefined;
			const entry = probe?.get(pair.serverId);
			lastUnattributed.set(pair, entry?.unattributed === true);
			if (args.signal?.aborted)
				return stoppedForAbort([...next, ...waiting.slice(index)]);
			const readContent = (): string | undefined => {
				try {
					return fs.readFileSync(pair.filePath, "utf-8");
				} catch {
					// none: unreadable content stays undefined; freshness still decides delivery.
					return undefined;
				}
			};
			if (entry?.answerRecoveryOwed === true) {
				const readStamp = performance.now();
				const latest = readContent();
				if (latest !== undefined) {
					await recoverLateAnswer({
						service,
						filePath: pair.filePath,
						serverId: pair.serverId,
						content: latest,
						readStamp,
						deadline,
						signal: args.signal,
						hook: "agent_before_settle",
					});
				}
				if (!deliveryEnabled())
					return stoppedForDelivery([...next, ...waiting.slice(index)]);
				if (!args.isCurrent()) return undefined;
				if (args.signal?.aborted)
					return stoppedForAbort([...next, ...waiting.slice(index)]);
				next.push(pair);
				continue;
			}
			if (
				!entry ||
				entry.publishedAt === undefined ||
				lateAuxAnswerPending(pair, entry.publishedAt) ||
				(pair.role === "primary" && latePrimaryAnswerUnsettled(pair, entry))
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
			const isPrimaryPair = pair.role === "primary";
			if (isPrimaryPair) {
				const kept = answer.kind === "answered" ? answer.kept : [];
				const bytes =
					answer.kind === "answered"
						? answer.content !== undefined
							? Buffer.from(answer.content)
							: undefined
						: (() => {
								const latest = readContent();
								return latest !== undefined ? Buffer.from(latest) : undefined;
							})();
				reconcileLatePrimaryAnswer(
					args.runtime,
					pair.filePath,
					pair.serverId,
					kept,
					pair.markedAtMs,
					bytes,
					pair.sessionId ?? args.sessionId,
				);
			}
			const deliveredBlockerAtMs =
				isPrimaryPair &&
				answer.kind === "answered" &&
				answer.kept.some((f) => f.semantic === "blocking")
					? entry.publishedAt
					: undefined;
			if (answer.kind === "answered" && answer.kept.length > 0) {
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
			if (isPrimaryPair && deliveredBlockerAtMs !== undefined) {
				keepSettledPrimaryPair(pair, deliveredBlockerAtMs, args.sessionId);
			}
		}
		waiting = next;
		if (!deliveryEnabled()) return stoppedForDelivery(waiting);
		if (waiting.length === 0 || Date.now() >= deadline) break;
		const slept = await settlePollDelay(
			Math.min(250, deadline - Date.now()),
			args.signal,
		);
		// none: cancellation of the poll is the normal aborted-run transition.
		if (!slept) {
			if (!args.isCurrent()) return undefined;
			return stoppedForAbort(waiting);
		}
	}
	if (!deliveryEnabled()) return stoppedForDelivery(waiting);
	if (!args.isCurrent()) return undefined;
	if (args.signal?.aborted) return stoppedForAbort(waiting);
	emitCoverageGaps(waiting);
	const restored = restorePending(waiting);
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
	const remainingAux = waiting.filter((pair) => pair.role !== "primary");
	if (remainingAux.length > 0) {
		const servers = [
			...new Set(remainingAux.map((pair) => pair.serverId)),
		].join(", ");
		text += `\n\nAuxiliary coverage remains incomplete: ${servers}. No current answer arrived before the final wait ended.`;
	}
	return text;
}
