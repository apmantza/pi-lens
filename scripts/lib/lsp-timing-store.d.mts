export interface TimingNight {
	day: string;
	ms?: number;
	noAnswerMs?: number;
}
export interface TimingRow {
	server: string;
	variant: string | null;
	cell: string;
	platform: string;
	version: string | null;
	waitMs: number;
	ceilingMs?: number;
	nights: TimingNight[];
}
export interface TimingStore {
	schema: 1;
	rows: TimingRow[];
}
export interface TimingDisagreement extends Omit<TimingRow, "nights"> {
	verdict: "too short" | "much too long";
	/** Consecutive newest nights behind the verdict. */
	nights: number;
	measured: number | null;
	noAnswerMs: number | null;
}
export const STORE_PATH: string;
export const KEEP_NIGHTS: number;
export const STEP_MS: number;
export function storeChanged(options: {
	root?: string;
	git?: (args: string[], options: { cwd: string }) => string;
}): boolean;
export function changedOutput(
	write: boolean,
	options?: Parameters<typeof storeChanged>[0],
): string;
export function readStore(
	file: string,
	log?: (line: string) => void,
): TimingStore;
export function samplesFromLog(text: string): Array<Record<string, unknown>>;
export function foldNight(
	store: TimingStore,
	samples: Array<Record<string, unknown>>,
	day: string,
): TimingStore;
export function disagreements(store: TimingStore): TimingDisagreement[];
export function formatList(list: TimingDisagreement[]): string[];
export function reportNight(options: {
	text: string;
	file?: string;
	day?: string;
	write?: boolean;
	ownOnly?: boolean;
	log?: (line: string) => void;
}): {
	samples: Array<Record<string, unknown>>;
	store: TimingStore;
	list: TimingDisagreement[];
};
