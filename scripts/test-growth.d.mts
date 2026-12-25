export const PR_MARK_SECONDS: number;
export const TEST_MARK_SECONDS: number;
export const BASELINE_DAYS: number;
export const NOISE_DAYS: number;
export type TestChange = {
	kind: "added" | "changed" | "deleted" | "renamed";
	path: string;
	from?: string;
};
export function parseNameStatus(text: string): TestChange[];
export function main(argv: string[], env?: Record<string, string>): void;
