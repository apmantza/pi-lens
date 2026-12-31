import type { Observation } from "./smoke-linter-events.mjs";

export declare function observe(
	scan: {
		text: string;
		ran: boolean;
		refused?: string;
		shimRan?: boolean;
		diagnostics: object[];
	},
	context: {
		event: string;
		root: string;
		file?: string;
		refusal?: readonly string[];
		advisories?: false | { tool: string; planted?: string };
	},
): Observation & { unplanted?: string[] };
export declare function runScannerEvents(
	tool: string,
	sinks: {
		rows: unknown[];
		expected: unknown[];
		snapshotTree: (root: string) => unknown;
		verbose?: boolean;
		scan?: (event: string, tool: string, root: string) => Promise<unknown>;
	},
): Promise<void>;
