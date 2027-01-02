export interface DriveEditOptions {
	cwd: string;
	auxiliaryServerIds?: readonly string[];
	primaryOnly?: boolean;
	traceSource?: string;
}

export interface EditTiming {
	wholeMs: number;
	primaryMs: number | null;
	auxMs: number | null;
	unreadable: string | null;
	auxArrivalMs?: Record<string, number>;
	auxOutcome?: Record<string, string>;
	readiness?: Readiness;
}

export interface Readiness {
	ms: number;
	ready: string[];
	cold: string[];
	notReady: string[];
}

export function readinessFromRows(
	rows: readonly any[],
	touch: { source: string | undefined; wanted?: readonly string[] },
): Readiness | undefined;

export function describeReadiness(readiness: Readiness): string;

/** A place in the latency log, only to hand back to `since`. */
export interface LogMark {
	size: number;
}

export interface EditRows {
	mark(): Promise<LogMark>;
	since(mark: LogMark, file?: string): Promise<any[]>;
}

export function primaryFromRows(
	rows: readonly any[],
	touch: {
		source: string | undefined;
		offsetMs: number;
		profiles: readonly { serverId: string }[];
	},
): Omit<EditTiming, "wholeMs">;

export function latencyRows(latency: {
	flushLatencyLog(): Promise<void>;
	getLatencyLogPath(): string;
	normalizeLoggedPath(file: string): string;
}): EditRows;

export interface DriveEdit {
	(
		file: string,
		content: string,
		options: DriveEditOptions,
	): Promise<{
		touched: any;
		options: Record<string, unknown> | undefined;
		result: any;
		timing: EditTiming;
	}>;
	auxiliaryIds: ReadonlySet<string>;
	/** The latency-log rows the driver itself reads. */
	rows: EditRows;
	auxiliariesFor(
		file: string,
		options?: { auxiliaryServerIds?: readonly string[]; primaryOnly?: boolean },
	): string[];
	warmAuxiliaries<T>(
		file: string,
		source: string,
		wanted: readonly string[],
		send: () => Promise<T>,
	): Promise<{ value: T; readiness: Readiness | undefined }>;
}

export function createEditDriver(deps: {
	lsp: any;
	resyncLspFile: (...args: any[]) => Promise<unknown>;
	createDispatchContext: (...args: any[]) => unknown;
	lspRunner: { run(ctx: any): Promise<unknown> };
	FactStore: new () => unknown;
	profiles: readonly {
		serverId: string;
		killSwitchFlag?: string;
		optInFlag?: string;
	}[];
	rows: EditRows;
	enabledAuxiliaries?: (
		getFlag: (flag: string) => unknown,
		file: string,
	) => string[];
}): DriveEdit;

export function loadEditDriver(repoRoot: string, lsp: any): Promise<DriveEdit>;

export function loadDeleteDriver(
	repoRoot: string,
): Promise<(file: string, cwd: string) => Promise<void>>;
