export const DIRTY_TAIL_LANGS: Set<string>;
export const DIRTY_TAIL_SAMPLES: number;
export const DIRTY_TAIL_LOAD_MODE: string;
export const TOUCH_TRACE_LANGS: Set<string>;
export const TOUCH_TRACE_SAMPLE_CONFIG: string;
export const TRACE_PREFIX: string;
export const DIRTY_TAIL_PREFIX: string;
export const EDIT_TIMING_PREFIX: string;
export function dirtyTailSampleConfig(n: number): string;
export interface TouchMeasurementRow {
	[key: string]: unknown;
	fixture: string | null;
	launch: string | null;
	serverName: string | null;
	serverVersion: string | null;
	loadMode: string | null;
	sampleConfig: string | null;
	evidence: "observed" | "inconclusive";
	inconclusiveReason: string | null;
	diagnosticsTimedOut?: boolean | null;
	primaryAnswered?: boolean | null;
	confirmation?: string | null;
	stage?: string | null;
	wireTruncated?: boolean;
	wireSends?: Array<Record<string, unknown>>;
	ownCount?: number;
	subject?: Record<string, unknown> | null;
	metadata?: Record<string, unknown> | null;
	expectedN?: number | null;
	n?: number;
	attempted?: number;
	samplesMs?: number[];
	p50?: number | null;
	p99?: number | null;
	max?: number | null;
}
export function classifyDirtyTailRow(
	input: Record<string, unknown>,
): TouchMeasurementRow;
export function classifyTouchTraceRow(
	input: Record<string, unknown>,
): TouchMeasurementRow;
export function parseTouchMeasurementRows(text: string): {
	traces: TouchMeasurementRow[];
	dirtyTails: TouchMeasurementRow[];
	editTimings: Array<Record<string, unknown>>;
	skipped: number;
};
export function carryNightKey(row: Record<string, unknown>): string | null;
export function compareCarryNights(
	currentRows?: Array<Record<string, unknown>>,
	previousRows?: Array<Record<string, unknown>>,
): {
	matched: Array<{
		key: string;
		current: Record<string, unknown>;
		previous: Record<string, unknown>;
	}>;
	fresh: Array<Record<string, unknown>>;
	absent: Array<Record<string, unknown>>;
};
