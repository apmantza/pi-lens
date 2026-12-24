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
	// #6230 L2: no general lapse. Only a declared REPUBLISH_ON_CHANGE
	// deviation (none currently declared; L5 owns the trait census) credits a
	// skipped republish after the server's wait budget.
	const lapses =
		inOrder &&
		!isAuxiliary({ role }) &&
		deviationFor({ deviations }, "REPUBLISH_ON_CHANGE") !== undefined;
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
		// A declared skipper's owed sends lapse after the wait budget a touch
		// gives it, with a mark that keeps the next publication unattributed
		// until a send finds nothing owed.
		...(lapses && { owedLapsesAfterMs: strategy.aggregateWaitMs }),
	};
}
