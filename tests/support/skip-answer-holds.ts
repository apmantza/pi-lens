import {
	getStrategy,
	SERVER_DIAGNOSTIC_STRATEGIES,
} from "../../clients/lsp/wait-policy/strategies.js";

/**
 * Take the answers of a project-configured fake server as they come. By default
 * pi-lens holds an answer without findings, 400 ms the first time and 250 ms
 * after, for a server that answers before it has analysed, and stores a
 * published answer after 150 quiet ms. A fake that answers at once gains
 * nothing from either, and a test whose subject is not the hold pays them on
 * nearly every check. The row lasts for the test file: each file runs in its
 * own process.
 */
export function skipAnswerHolds(serverId: string): void {
	SERVER_DIAGNOSTIC_STRATEGIES[serverId] = {
		...getStrategy(serverId),
		pullRetryBudgetMs: 0,
		debounceMs: 10,
	};
}
