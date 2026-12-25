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
	return {
		publishOrder: inOrder ? "in-order" : "out-of-order",
		serverCancelledRetrigger:
			deviationFor({ deviations }, "SERVER_CANCELLED_RETRIGGER") === undefined,
		progressAnnouncesLoading:
			deviationFor({ deviations }, "WORKDONE_PROGRESS_READY") !== undefined,
		clearsUnsentFiles:
			deviationFor({ deviations }, "MIDWRITE_RECOVERY") !== undefined,
		firstPushComplete: strategy.seedFirstPush,
		emptyUntilAnalyzed: strategy.emptyUntilAnalyzed !== undefined,
		// Not for an auxiliary: a scan may take minutes, so no quiet spell shows
		// that its answer is not coming.
		skipsUnchanged:
			!isAuxiliary({ role }) &&
			deviationFor({ deviations }, "REPUBLISH_ON_CHANGE") !== undefined,
	};
}
