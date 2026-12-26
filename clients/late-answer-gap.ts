/**
 * #6471, #6645: the one record of a missing answer, written by turn end,
 * settle and a late primary open that cannot sync its reread text.
 */
import { emitBounded } from "./bounded-telemetry.js";
import type { PendingAuxCoverageEntry } from "./lsp/pending-aux-coverage.js";
import { normalizeMapKey } from "./path-utils.js";
import { settleOwedServer } from "./widget-state.js";

export const LATE_GAP_DETAIL_CAP_PER_TURN = 20;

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
