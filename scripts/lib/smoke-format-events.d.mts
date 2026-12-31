export function settleRow(
	row: string,
	layer: "format" | "autofix",
	verdict: { status: string; detail: string },
	tables?: {
		skips?: Record<string, string>;
		known?: Record<string, { issue: number; got: string }>;
	},
): { state: string; detail: string };
export function classifyAutofixRow(
	row: {
		before: string;
		after: string;
		result: {
			attemptedTools: string[];
			fixedCount: number;
			skipReason?: string;
		};
	},
	fx: { tool: string; expected?: string },
): { status: string; detail: string };
