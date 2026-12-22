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
}

export interface EditRows {
	mark(): Promise<number>;
	since(mark: number, file: string): Promise<any[]>;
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

export type DriveEdit = (
	file: string,
	content: string,
	options: DriveEditOptions,
) => Promise<{
	touched: any;
	options: Record<string, unknown> | undefined;
	result: any;
	timing: EditTiming;
}>;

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
}): DriveEdit;

export function loadEditDriver(repoRoot: string, lsp: any): Promise<DriveEdit>;
