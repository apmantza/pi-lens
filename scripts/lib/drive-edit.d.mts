export interface DriveEditOptions {
	cwd?: string;
	auxiliaryServerIds?: readonly string[];
	primaryOnly?: boolean;
	traceSource?: string;
}

export type DriveEdit = (
	file: string,
	content: string,
	options?: DriveEditOptions,
) => Promise<{
	touched: any;
	options: Record<string, unknown> | undefined;
	result: any;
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
}): DriveEdit;

export function loadEditDriver(repoRoot: string, lsp: any): Promise<DriveEdit>;
