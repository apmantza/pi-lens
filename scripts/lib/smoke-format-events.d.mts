export const DECLARED_FORMAT_SKIPS: Record<string, string>;
export function classifyFormatRow(
	target: {
		changed?: boolean;
		success?: boolean;
		error?: string;
		outcome?: string;
	},
	fx: { formatter: string; expect?: string },
): { status: "pass" | "fail" | "skip"; detail: string; idle?: boolean };
export function settleRow(
	row: string,
	layer: "format" | "autofix" | `format-${string}`,
	verdict: { status: string; detail: string; idle?: boolean },
	options?: { skips?: Record<string, string>; answers?: boolean },
): { state: string; detail: string };
export function classifyAutofixRow(
	row: {
		before: string;
		after: string;
		result: {
			attemptedTools: string[];
			autofixTools: string[];
			fixedCount: number;
			skipReason?: string;
			failures?: string[];
		};
	},
	fx: { tool: string; expected?: string; excluded?: Record<string, string> },
): { status: string; detail: string; idle?: boolean };
export const FORMAT_EVENTS: Record<
	string,
	Record<"excluded" | "clean" | "broken", Record<string, string>>
>;
export const FORMAT_KNOWN_DEFECTS: Record<
	string,
	{ issue: number; got: string }
>;
export function classifyFormatEvent(
	event: string,
	target: { success?: boolean; error?: string; outcome?: string } | undefined,
	unchanged: boolean,
): { status: "pass" | "fail" | "skip"; detail: string; idle?: boolean };
export function formatCopy(
	repoRoot: string,
	formatService: unknown,
	fx: { dir: string; file: string; formatter: string },
	files?: Record<string, string>,
): Promise<{
	workspace: string;
	summary: {
		formatters: { name: string }[];
		anyChanged: boolean;
		allSucceeded: boolean;
	};
	target: unknown;
	unchanged: boolean;
}>;
export function formatterAnswers(
	repoRoot: string,
	formatService: unknown,
	fixtures: { dir: string; file: string; formatter: string; expect?: string }[],
	formatter: string,
): Promise<boolean>;
export function runFormatEvents(
	repoRoot: string,
	formatService: unknown,
	fx: { lang: string; dir: string; file: string; formatter: string },
	out: {
		events: typeof FORMAT_EVENTS;
		rows: unknown[];
		expected: { lang: string; runner: string }[];
		answers: (formatter: string) => Promise<boolean>;
	},
): Promise<void>;
