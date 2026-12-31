export const DECLARED_FORMAT_SKIPS: Record<string, string>;
export const FORMAT_KNOWN_DEFECTS: Record<
	string,
	{ issue: number; got: string }
>;
export function classifyFormatRow(
	target: {
		changed?: boolean;
		success?: boolean;
		error?: string;
		outcome?: string;
	},
	fx: { formatter: string; expect?: string },
): { status: "pass" | "fail" | "skip"; detail: string };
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
