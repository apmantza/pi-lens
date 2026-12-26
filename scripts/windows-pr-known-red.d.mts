import type { NightlyVerdict } from "./lib/nightly-known-red.mjs";

export interface WindowsPrKnownRedResult {
	passed: boolean;
	verdict: NightlyVerdict;
}

export interface SelectionMetadata {
	selected: Set<string>;
	subset: Set<string>;
}
export declare function parseSelectionMetadata(
	value: unknown,
): SelectionMetadata | null;
export declare function readSelectionMetadata(
	file: string | undefined,
): SelectionMetadata | null;

export declare function judgeWindowsPrRun(input: {
	report: unknown;
	logText: string;
	exitCode: number | null;
	baselineValue: unknown;
	selectionMetadata?: unknown;
}): WindowsPrKnownRedResult;

export declare function main(
	argv?: string[],
	io?: { log: (line: string) => void; error: (line: string) => void },
): number;
