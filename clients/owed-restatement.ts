/**
 * #6603: who still owes an answer that may restate a recorded blocker whose own
 * tool went silent. The rule table says who could (`mayRestate`); the stores of
 * unanswered servers and collect-later runners say who still owes, so the wait
 * ends when theirs does: an answer, the pair's re-arm bound, or a run with no
 * verdict.
 */
import { speaksFor } from "./blocker-ledger.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	isRunnerRecheckQueued,
	peekSettledRunnerFindings,
} from "./dispatch/pending-runner-findings.js";
import { mayRestate } from "./dispatch/rule-id-normalize.js";
import type { BlockerHolder, Diagnostic } from "./dispatch/types.js";
import {
	canRearmPendingAuxiliary,
	hasDeliveredAnswer,
	type PendingAuxCoverageEntry,
	peekLatePrimaryPairsToSettle,
} from "./lsp/pending-aux-coverage.js";
import { normalizeMapKey, pathsEqual } from "./path-utils.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

/** The servers of these pairs that may still answer about the file. */
function owingServers(
	pairs: readonly PendingAuxCoverageEntry[],
	filePath: string,
): string[] {
	return pairs.flatMap((pair) =>
		!pair.noAnswerDue &&
		canRearmPendingAuxiliary(pair) &&
		pathsEqual(pair.filePath, filePath)
			? [pair.serverId]
			: [],
	);
}

/** Who owes this write's answer on `row`. */
export function owedRestaters(
	row: Diagnostic,
	filePath: string,
	/** The runners this write left to finish on their own. */
	runnerIds: readonly string[],
): BlockerHolder[] {
	const servers = owingServers(
		peekLatePrimaryPairsToSettle().filter((pair) => !hasDeliveredAnswer(pair)),
		filePath,
	);
	return [
		...runnerIds.map((runnerId) => ({ runnerId, serverId: undefined })),
		...servers.map((serverId) => ({ runnerId: "lsp", serverId })),
	].flatMap(({ runnerId, serverId }) =>
		mayRestate(row, serverId ?? runnerId)
			? [{ runnerId, ...(serverId && { serverId }), owes: true as const }]
			: [],
	);
}

/**
 * Release the blockers whose awaited answer will not come. A settled run no
 * reader has judged still owes: the gate and turn end judge it next. Recorded:
 * the commit gate opens here without an answer.
 */
export function releaseUnowedRestatements(
	runtime: RuntimeCoordinator,
): { filePath: string; retired: number }[] {
	const pairs = peekLatePrimaryPairsToSettle();
	const settled = peekSettledRunnerFindings();
	const released = runtime.blockers.releaseUnowed(
		(filePath, row, by) =>
			(by.runnerId !== undefined &&
				by.serverId === undefined &&
				(isRunnerRecheckQueued(filePath, by.runnerId) ||
					settled.some(
						(run) =>
							run.runnerId === by.runnerId &&
							pathsEqual(run.filePath, filePath),
					))) ||
			owingServers(pairs, filePath).some((serverId) =>
				speaksFor({ serverId }, by, row),
			),
	);
	for (const { filePath, retired } of released)
		if (retired > 0)
			recordDegradationOnce({
				kind: "late-answer-unconfirmed",
				subject: `released:${normalizeMapKey(filePath)}`,
				reason:
					"no tool that could still report the blocker answered, so it no longer holds the commit",
			});
	return released;
}
