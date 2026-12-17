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
}): {
	texts: string[];
	cleanVersion?: number;
	cleanAgainVersion?: number;
	resendVersion: number;
};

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
	/**
	 * #6247: on a `workspace/applyEdit` request. A `documentChanges` list also
	 * records its entry count and how many are resource operations.
	 */
	edit?: {
		shape: "changes" | "documentChanges" | "both" | "none";
		entries?: number;
		resourceOps?: number;
	};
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
	resendVersion?: number;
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
export function classifyResourceOperationOrder(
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
export function classifyResendIdentical(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;

export type Agreement =
	| "conforms"
	| "contradicts"
	| "policy-unmet"
	| "client-fault"
	| "not-declared"
	| "not-exercised"
	| "unjudged";
export interface Verdict {
	declared: { path: string | null; value: unknown };
	observed: unknown;
	agreement: Agreement;
}
export const DECLARED: Record<
	string,
	{
		path?: string;
		read?: (capabilities: Record<string, unknown>) => unknown;
		promises?: (value: unknown) => boolean;
		observe?: (raw: Record<string, unknown>) => unknown;
		/** "client": the cell judges the client's act, never the server's. */
		actor?: "client";
	}
>;
export function judgeRow(
	rule: { id: string; kind?: string },
	entry: { cell: Cell; raw?: Record<string, unknown> },
	capabilities: Record<string, unknown> | undefined,
): Verdict;
export function clientRuleRows(
	rules: ReadonlyArray<{ id: string; probe: string }>,
): Record<string, RuleRow>;

export function splitRules<R extends { decidedBy?: string }>(
	rules: ReadonlyArray<R>,
): { server: R[]; client: R[] };
export interface SendStep {
	method: "textDocument/didOpen" | "textDocument/didChange";
	version: number;
	text: string;
	after: Array<"wait" | "drain">;
}
export function sendPlan(sequence: {
	texts: string[];
	resendVersion: number;
}): SendStep[];
export interface Evaluated {
	measured: number;
	expected: number;
	fixtures?: { reached: number; total: number };
	budgetExhausted?: boolean;
	notReached?: string[];
}
export function evaluation(input: {
	servers: Record<string, { status: string }>;
	notReached: string[];
	budgetExhausted: boolean;
	fixtures: number;
}): { complete: boolean; evaluated: Required<Evaluated> };
export function serverFlags(
	info: object | undefined,
	strategy: object | undefined,
): string[];

export interface FlagRules {
	flag: string;
	rules: string[];
	why?: string;
	/** What the rule's probe measures of the flag's own subject. */
	measures?: string;
	/** Why the rule's probe measures none of it: every server reads not exercised. */
	unprobed?: string;
	/** #6279 F14: the raw field `measures` names, read as yes, no or null. */
	subject?: {
		field: string;
		read: (raw: Record<string, unknown>) => "yes" | "no" | null;
	};
}
export const FLAG_RULES: FlagRules[];
export interface FlagRuleEvidence {
	conforms: Array<{ server: string; observed: unknown }>;
	contradicts: Array<{ server: string; row: RuleRow }>;
	policyUnmet: Array<{ server: string; row: RuleRow }>;
	notDeclared: string[];
	unjudged: string[];
	notExercised: string[];
}
export function flagEvidence(
	servers: Record<string, MatrixServer>,
	ruleProbes: Record<string, { probe: string }>,
	notReached?: string[],
): Array<{
	flag: string;
	why?: string;
	measures?: string;
	unprobed?: string;
	carriers: string[];
	rules: Record<string, FlagRuleEvidence | "pending">;
}>;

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
	/** #6279: the declared-versus-observed verdict, on a probed rule. */
	verdict?: Verdict;
	/** Same cell as last night's matrix; null when none was comparable. */
	reproduced?: boolean | null;
	/** Consecutive nights this cell has read the same. */
	nights?: number;
	/** Last night's server name and version, when they differ from tonight's. */
	serverChanged?: { from: string; to: string };
}

export function serverRuleRows(
	rules: ReadonlyArray<{ id: string; probe: string; kind?: string }>,
	input: {
		rows?: WireRow[];
		uri?: string;
		cleanVersion?: number;
		cleanAgainVersion?: number;
		resendVersion?: number;
		interrupted?: "timeout" | "crash";
		editProbe?: EditProbeOutcome | undefined;
		deviationFor?: (ruleId: string) => unknown;
	},
): Record<string, RuleRow>;

export interface MatrixServer {
	status: string;
	rows: Record<string, RuleRow>;
	/** #6279: the FLAG_RULES flags this server carries. */
	flags?: string[];
	[key: string]: unknown;
}

export interface Matrix {
	schema: number;
	rules: Record<string, { probe: string; [key: string]: unknown }>;
	servers: Record<string, MatrixServer>;
	evaluated: Evaluated;
	complete?: boolean;
	/** #6279: the rules the client decides, reported once. */
	client: { rows: Record<string, RuleRow> };
	flags?: ReturnType<typeof flagEvidence>;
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
