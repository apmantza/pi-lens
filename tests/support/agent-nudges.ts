/**
 * Read an agent-nudge queue the way a draft and the settle after it do (#5905):
 * freeze the touched files, read every waiting line, then report each as held
 * by the transcript. Nothing is stubbed.
 */
import {
	freezeTouchedNudge,
	settleAgentNudge,
	waitingAgentNudges,
} from "../../clients/agent-nudge.js";
import type { SessionScope } from "../../clients/session-scope.js";

/** The lines `scope` waited for, now settled; `undefined` when there were none. */
export function takeAgentNudge(
	scope: SessionScope,
): { messages: { content: string }[] } | undefined {
	freezeTouchedNudge(scope);
	const waiting = waitingAgentNudges(scope);
	for (const { id } of waiting) settleAgentNudge(scope, id);
	return waiting.length > 0
		? { messages: waiting.map(({ content }) => ({ content })) }
		: undefined;
}
