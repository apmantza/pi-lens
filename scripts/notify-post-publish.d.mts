export const POST_PUBLISH_LABELS: string;
export function postPublishIssueTitle(version: string): string;
export function decidePostPublishAction(result: string): "file" | "no-action";
export function buildPostPublishIssueBody(args: {
	version: string;
	result: string;
	runUrl?: string | null;
	timeoutCells?: string[];
	errorCells?: string[];
}): string;
export function timeoutCellsFromOutcomes(outcomes?: unknown[]): string[];
export function errorCellsFromOutcomes(outcomes?: unknown[]): string[];
export function main(
	env?: NodeJS.ProcessEnv,
	gh?: (args: string[]) => string,
): {
	action: "created" | "updated" | "closed" | "no-action";
	issueNumber?: number;
};
