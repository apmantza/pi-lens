import {
	getStrategy,
	SERVER_DIAGNOSTIC_STRATEGIES,
} from "../../clients/lsp/wait-policy/strategies.js";

/**
 * Take the first answer of a project-configured fake server as it comes. By
 * default pi-lens holds an answer without findings, 400 ms the first time and
 * 250 ms after, for a server that answers before it has analysed. A fake that
 * answers from its files at once gains nothing from that hold, and a test whose
 * subject is not the hold pays it on nearly every check. The row lasts for the
 * test file: each file runs in its own process.
 */
export function skipPullHold(serverId: string): void {
	SERVER_DIAGNOSTIC_STRATEGIES[serverId] = {
		...getStrategy(serverId),
		pullRetryBudgetMs: 0,
	};
}
