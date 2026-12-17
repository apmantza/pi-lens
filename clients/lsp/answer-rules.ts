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
	const lapses = inOrder && !isAuxiliary({ role });
	return {
		publishOrder: inOrder ? "in-order" : "out-of-order",
		firstPushComplete: strategy.seedFirstPush,
		emptyUntilAnalyzed: strategy.emptyUntilAnalyzed !== undefined,
		// An in-order primary's owed send lapses after the wait budget a touch
		// gives it: measured, yaml-language-server 2.0.0 and intelephense
		// publish once for a burst of two sends, and typescript-language-server
		// 5.3.0 publishes nothing for a clean-to-clean change, so the count of
		// owed sends never returns to zero by itself. A lapse leaves later
		// publications unattributed until a send finds nothing owed (#6230
		// slice 2: tinymist answers a 2.3 s compile after a 1.5 s wait, and
		// marksman skips an unchanged finding). An auxiliary
		// keeps the late-aux TTL (#6041): its late answer may land minutes after
		// its wait.
		...(lapses && { owedLapsesAfterMs: strategy.aggregateWaitMs }),
	};
}
