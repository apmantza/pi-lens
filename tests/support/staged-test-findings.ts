/**
 * Read a staged test batch the way a draft and the settle after it do (#5905):
 * find it, render it, then report its entry as held by the transcript. Nothing
 * is stubbed.
 */
import { waitingTestRunnerFindings } from "../../clients/test-runner-delivery.js";

/** The batch waiting for a session, now settled; `undefined` when none waits. */
export function takeStagedTestFindings(
	args: Parameters<typeof waitingTestRunnerFindings>[0],
): { messages: { content: string }[] } | undefined {
	const waiting = waitingTestRunnerFindings(args);
	const content = waiting?.render();
	if (!waiting || !content) return undefined;
	waiting.settle();
	return { messages: [{ content }] };
}
