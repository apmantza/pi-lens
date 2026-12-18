export declare const REPORT_TASK_PATH: string;
export declare const POLL_INTERVAL_MS: number;
export declare const POLL_TIMEOUT_MS: number;
export declare class VerdictFailure extends Error {}
export interface ReportTask {
	ceTaskId: string;
	ceTaskUrl: string;
}
export interface ProcessingTask {
	id: string | null;
	status: string;
	errorMessage: string | null;
}
export declare function parseReportTask(text: string): ReportTask;
export declare function processingTaskUrl(
	reportTask: ReportTask,
	apiBase: string | undefined,
): string;
export declare function waitForProcessingTask(options: {
	taskUrl: string;
	token: string;
	fetchImpl?: typeof fetch;
	sleepImpl?: (ms: number) => Promise<void>;
	timeoutMs?: number;
	intervalMs?: number;
}): Promise<{
	outcome: "success" | "failed";
	task: ProcessingTask;
}>;
export declare function runProcessingVerdict(options?: {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: typeof fetch;
	sleepImpl?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
	errorLog?: (line: string) => void;
}): Promise<number>;
