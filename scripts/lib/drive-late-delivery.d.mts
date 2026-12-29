export interface LateMessage {
	role: string;
	tool?: string;
	customType?: string;
	text: string;
}

export interface LateRecord {
	messages: LateMessage[];
	gate?: string;
	turnEndWaited?: boolean;
	errors?: string[];
	failure?: string;
}

export interface LateVerdict {
	state: "inline" | "pass" | "fail";
	detail: string;
	faults: string[];
}

export interface LateOptions {
	wanted: string;
	file: string;
	gateExpected: boolean;
}

export const GATE_BLOCK: string;
export const LATE_ATTEMPT_TIMEOUT_MS: number;
export const LATE_WAIT_MS: number;
export function judgeLateDelivery(
	record: LateRecord,
	options: LateOptions,
): LateVerdict;
export function driveLateDelivery(options: {
	repoRoot: string;
	dirtyText: string;
	cleanText: string;
	wanted: string;
	gateExpected: boolean;
	prepare: () => { workspace: string; file: string };
	run?: (input: unknown) => Promise<LateRecord>;
}): Promise<{
	state: LateVerdict["state"];
	detail: string;
	attempts: (LateVerdict & { mode: string; record: LateRecord })[];
}>;
