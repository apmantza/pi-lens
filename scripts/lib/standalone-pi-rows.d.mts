export interface StepEvidence {
	text: string;
	isError: boolean;
	later: string;
}
export interface SessionEvidence {
	error?: string;
	execPath?: string;
	bun?: string;
	commands?: string[];
	notices?: string[];
	steps?: Record<string, StepEvidence>;
	latency?: Array<Record<string, unknown>>;
	timeouts?: string[];
	leftovers?: string[];
	failures?: string[];
	expectedNotices?: string[];
	turnsEnded?: number;
	exitedEarly?: string;
	expectedTools?: string[];
	installedTools?: string[];
}
export interface Verdict {
	status: "pass" | "fail" | "skip" | "known-defect";
	detail: string;
}
export type Judge = (evidence: SessionEvidence) => Verdict;
export type Row = [id: string, session: string, judge: Judge];

export declare function isStandaloneHost(host: {
	execPath?: string;
	bun?: string;
}): boolean;
export declare const judgeLoad: Judge;
export declare const judgeMarkdown: Judge;
export declare const judgeCss: Judge;
export declare const judgeTypeScript: Judge;
export declare const judgeCleanCommit: Judge;
export declare const judgeBadCommit: Judge;
export declare const judgeGraphWorker: Judge;
export declare const judgeSnapshotWorker: Judge;
export declare const judgeInstall: Judge;
export declare const judgeNoNodeFresh: Judge;
export declare const judgeNoNodeInstalled: Judge;
export declare const judgeNoNodeUnnamed: Judge;
export declare const judgeNoNodeLanguageServer: Judge;
export declare const judgeSession: Judge;
export declare const judgeScanner: (serverId: string) => Judge;
export declare const NODE_GONE: string;
export declare const SCANNERS: Array<{ serverId: string; binary: string }>;
export declare function namedTools(text: string, tools: string[]): string[];
export declare const ROWS: Row[];
export declare const DECLARED_SKIPS: Record<string, string>;
export declare function judgeRun(
	sessions: Record<string, SessionEvidence>,
	rows?: Row[],
	declared?: Record<string, string>,
): {
	results: Array<Verdict & { id: string; declared?: boolean }>;
	code: number;
};
