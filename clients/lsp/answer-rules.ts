/**
 * #6230: the rules the diagnostic evidence reading applies for one client
 * (`AnswerRules` in clients/lsp/diagnostic-evidence.ts), resolved once when
 * the client is created, so that module reads no server id and no strategy
 * row (I4). PUBLISH_VERSION comes from the server's declared deviation
 * (absent: it answers version-less publishes in send order); FIRST_PUBLISH
 * and DOCUMENT_ANALYZED still come from its strategy row's measured flags
 * until those move onto deviations (#6247).
 */
import type { AnswerRules } from "./diagnostic-evidence.js";
import {
	isAuxiliary,
	type LspLaunchVariant,
	type LspServerRole,
} from "./server-traits.js";
import { deviationFor, type ServerDeviations } from "./spec-contract.js";
import { getStrategy } from "./wait-policy/strategies.js";

export function answerRulesFor(
	serverId: string,
	launchVariant: LspLaunchVariant | undefined,
	deviations: ServerDeviations | undefined,
	role: LspServerRole | undefined,
): AnswerRules {
	const strategy = getStrategy(serverId, launchVariant);
	const inOrder = deviationFor({ deviations }, "PUBLISH_VERSION") === undefined;
	// #6230 round 3: an in-order primary's owed send lapses after the wait
	// budget only when the server declares that it skips a republish whose
	// answer equals its last push (REPUBLISH_ON_CHANGE). LSP 3.18 obliges a
	// conformant server to push after every change, so for it an owed send is
	// a slow answer, and crediting it lost let that late answer confirm a
	// later dirty send (real tinymist: slow dirty, slow clean, dirty read
	// "confirmed clean"). Without the deviation the owner falls back to the
	// late-aux re-arm TTL, as for an auxiliary or an out-of-order server.
	const lapses =
		inOrder &&
		!isAuxiliary({ role }) &&
		deviationFor({ deviations }, "REPUBLISH_ON_CHANGE") !== undefined;
	return {
		publishOrder: inOrder ? "in-order" : "out-of-order",
		firstPushComplete: strategy.seedFirstPush,
		emptyUntilAnalyzed: strategy.emptyUntilAnalyzed !== undefined,
		// A declared skipper's count of owed sends never returns to zero by
		// itself (marksman publishes nothing for an edit that keeps its
		// finding, and once for a burst), so its owed sends lapse after the
		// wait budget a touch gives it. The lapse marks the path, and
		// publications under the mark stay unattributed until a send finds
		// nothing owed (diagnostic-evidence.ts `noteAnswerableSend`).
		...(lapses && { owedLapsesAfterMs: strategy.aggregateWaitMs }),
	};
}
