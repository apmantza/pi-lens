export declare function isBot(login: string, isBotFlag?: boolean): boolean;
export declare function classifyFiles(paths: string[]): string[];
export declare function classifyIssue(issue: {
	title?: string;
	labels?: unknown[];
}): "bug" | "ideas" | null;
export declare function planContributions(input: {
	prs: { number: number; author?: { login: string; is_bot?: boolean } }[];
	issues: {
		number: number;
		title: string;
		author?: { login: string; is_bot?: boolean };
		labels: unknown[];
	}[];
	filesByPr: Record<number, string[]>;
	existing: Record<string, string[]>;
	owner: string;
}): {
	login: string;
	isNew: boolean;
	add: string[];
	evidence: Record<string, number[]>;
}[];
export declare function formatPlan(
	plan: ReturnType<typeof planContributions>,
): string;
export declare function assertNotTruncated<T>(
	list: T[],
	what: string,
	limit?: number,
): T[];
export declare function loadLists(
	run: (args: string[]) => any,
	repo: string,
): { prs: any[]; issues: any[] };
interface Activity {
	prs: { author?: { login: string; is_bot?: boolean } }[];
	issues: { author?: { login: string } }[];
	owner: string;
}
export declare function orderContributors<T extends { login: string }>(
	contributors: T[],
	activity: Activity,
): T[];
export declare function duplicateLogins(
	contributors: { login: string }[],
): string[];
export declare function topContributors(
	activity: Activity,
	size?: number,
): { login: string; count: number }[];
export declare function formatTopContributors(
	top: ReturnType<typeof topContributors>,
): string;
export declare function setTopLine(readme: string, line: string): string;
export declare function main(
	argv: string[],
	deps?: {
		dir?: string;
		run?: (args: string[]) => any;
		cli?: (args: string[], dir: string) => void;
		log?: (line: string) => void;
	},
): void;
