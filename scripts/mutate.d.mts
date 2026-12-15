export declare function classifyTestRun(testRun: {
	code: number;
	signal: string | null;
	output: string;
}): "SURVIVED" | "RED" | "NOT-RUN" | "ERROR";
