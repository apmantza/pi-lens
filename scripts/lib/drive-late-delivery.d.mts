export interface LateMessage {
	role: string;
	tool?: string;
	customType?: string;
	text: string;
	blocking?: boolean;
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
	severity?: "error" | "warning" | "hint" | "info";
	/** The rule code a turn-end summary counts a warning under. */
	code?: string;
	/** Whether an error of this server may hold the commit gate here. */
	mayBlock?: boolean;
	newFile?: boolean;
	/** The finding is on an importer of the edited file (#6745). */
	dependent?: boolean;
	unknownLine?: (count: number, listsOthers: boolean) => string;
}

export interface LateWorkspace {
	workspace: string;
	file: string;
	cleanup?: () => unknown;
}

export const GATE_BLOCK: string;
export const LATE_ATTEMPT_TIMEOUT_MS: number;
export const LATE_WAIT_MS: number;
export function judgeLateDelivery(
	record: LateRecord,
	options: LateOptions,
): LateVerdict;
export function canFreeze(): boolean;
export function readChildResult(
	error: { signal?: string | null; code?: string | number | null } | null,
	stdout: string,
	stderr: string,
): LateRecord;
export function thawAfter<T>(
	work: (frozen: number[]) => Promise<T>,
): Promise<T>;
export function descendants(pid: number): number[];
export function driveLateDelivery(options: {
	repoRoot: string;
	dirtyText: string;
	cleanText?: string;
	wanted: string;
	severity?: LateOptions["severity"];
	code?: string;
	/** The helper server the finding comes from; absent for a primary. */
	auxiliaryServerId?: string;
	flags?: string[];
	/** The workspace-relative importer the finding is on (#6745). */
	dependent?: string;
	freeze?: boolean;
	workspace?: string;
	file?: string;
	prepare?: () => LateWorkspace | Promise<LateWorkspace>;
	run?: (input: unknown) => Promise<LateRecord>;
}): Promise<{
	state: LateVerdict["state"] | "skip";
	detail: string;
	attempts: (LateVerdict & { mode: string; record: LateRecord })[];
}>;
