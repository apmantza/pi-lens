// Type declarations for lsp-conformance.mjs (untyped .mjs imported from .ts tests).

export type Cell =
	| "yes"
	| "no"
	| "n/a"
	| "inconclusive"
	| "unavailable"
	| "pending";

export const CELLS: Cell[];
export const MATRIX_SCHEMA: number;
export function probeSequence(texts: {
	seed: string;
	clean?: string;
	edit: string;
}): { texts: string[]; cleanVersion?: number; cleanAgainVersion?: number };

export interface WireRow {
	t: number;
	dir: "send" | "recv";
	kind: string;
	method?: string;
	id?: number | string;
	uri?: string;
	version?: number;
	count?: number;
	ranges?: Array<[number, number]>;
	registrations?: Array<{ id?: string; method?: string }>;
	errorCode?: number;
	result?: { capabilities: Record<string, unknown>; serverInfo?: unknown };
	/** #6247: on the client's `initialize` request. */
	declares?: { applyEdit: boolean; documentChanges: boolean };
	/** #6247: on a `workspace/applyEdit` request. */
	edit?: { shape: "changes" | "documentChanges" | "both" | "none" };
	/** #6247: on the client's answer to an applyEdit request. */
	answer?: { applied: unknown; reason: boolean; failedChange?: number };
}

export interface CellResult {
	cell: Cell;
	raw?: Record<string, unknown>;
	capabilities?: Record<string, unknown>;
}

export interface ProbeContext {
	uri?: string;
	capabilities?: Record<string, unknown>;
	cleanVersion?: number;
	cleanAgainVersion?: number;
	editProbe?: EditProbeOutcome | undefined;
}

export function relativizeUri(
	uri: string | undefined,
	workspaceUri: string,
): string | undefined;

export function wireRow(
	record: {
		type: string;
		message: Record<string, unknown>;
		timestamp: number;
	},
	opts: { t0: number; workspaceUri: string },
): WireRow;

export interface SendWindow {
	method: string;
	version?: number;
	/** The send's row position in the log. */
	index: number;
	t: number;
	publishes: Array<{
		index: number;
		t: number;
		version: number | null;
		count: number;
	}>;
}

export function sendWindows(rows: WireRow[], uri: string): SendWindow[];
export function classifyInitializeRaw(rows: WireRow[]): CellResult;
/** How the driver's edit command ended (#6276 r1 C5). */
export interface EditProbeOutcome {
	command: string;
	outcome: "executed" | "not executed" | "rejected" | "timeout";
}
export function classifyWorkspaceEditShape(
	rows: WireRow[],
	ctx?: { editProbe?: EditProbeOutcome | undefined },
): CellResult;
export function classifyApplyEditAnswer(
	rows: WireRow[],
	ctx?: { editProbe?: EditProbeOutcome | undefined },
): CellResult;
export interface EditCommandProbe {
	command: string;
	file: string;
	languageId: string;
	text: string;
	args: (filePath: string) => unknown[];
}
export const EDIT_COMMAND_PROBES: EditCommandProbe[];
export function editCommandProbe(
	advertised: readonly string[],
): EditCommandProbe | undefined;
export function classifyPublishVersion(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyRepublishOnChange(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;

export function artifactRows(
	rows: WireRow[],
	uri: string | undefined,
): { rows: WireRow[]; omitted: number };

export const PROBES: Record<
	string,
	(rows: WireRow[], ctx: ProbeContext) => CellResult
>;

export interface RuleRow {
	probe: string;
	cell: Cell;
	raw?: Record<string, unknown>;
	declared?: unknown;
	/** Same cell as last night's matrix; null when none was comparable. */
	reproduced?: boolean | null;
	/** Consecutive nights this cell has read the same. */
	nights?: number;
	/** Last night's server name and version, when they differ from tonight's. */
	serverChanged?: { from: string; to: string };
}

export function serverRuleRows(
	rules: ReadonlyArray<{ id: string; probe: string }>,
	input: {
		rows?: WireRow[];
		uri?: string;
		cleanVersion?: number;
		cleanAgainVersion?: number;
		interrupted?: "timeout" | "crash";
		editProbe?: EditProbeOutcome | undefined;
		deviationFor?: (ruleId: string) => unknown;
	},
): Record<string, RuleRow>;

export interface MatrixServer {
	status: string;
	rows: Record<string, RuleRow>;
	[key: string]: unknown;
}

export interface Matrix {
	schema: number;
	rules: Record<string, { probe: string; [key: string]: unknown }>;
	servers: Record<string, MatrixServer>;
	evaluated: { measured: number; expected: number };
	[key: string]: unknown;
}

export function carryNights(
	servers: Record<string, MatrixServer>,
	previous:
		| { schema?: number; servers?: Record<string, MatrixServer> }
		| undefined,
): "absent" | "schema-mismatch" | "compared";
export function tallyCells(
	servers: Record<string, MatrixServer>,
): Record<Cell, number>;
export function renderSummary(matrix: Matrix): string;
