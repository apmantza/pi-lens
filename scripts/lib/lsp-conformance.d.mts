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
export function conformanceIdleEvictMs(perServerMs: number): number;
export function setConformanceIdleEvictEnv(
	perServerMs: number,
	env?: Record<string, string | undefined>,
): void;
export function probeSequence(texts: {
	seed: string;
	clean?: string;
	edit: string;
	burstText?: string;
}): ProbeSequence;

/** #6279 slice 2: the steps after the re-send, by version. */
export interface ProbeSequence {
	texts: string[];
	cleanVersion?: number;
	cleanAgainVersion?: number;
	resendVersion: number;
	burst?: { older: number; newer: number; text?: string };
	saveOrderVersion?: number;
	confirmVersion?: number;
}

export interface LspRange {
	start: { line: number; character: number };
	end: { line: number; character: number };
}
export function wholeRange(text: string): LspRange;
export interface FixtureProbePlan extends ProbeSequence {
	watchedControl: { file: string; text: string; preloaded: boolean };
	preload?: { file: string; text: string };
	sends: Array<{
		method: string;
		version?: number;
		text?: string;
		range?: LspRange;
		after?: string[];
		pullsAfter?: boolean;
		symbols?: boolean;
		incremental?: boolean;
		saveAfter?: boolean;
	}>;
}
export function probeSequenceForFixture(
	fx: {
		kit?: {
			cleanText?: string;
			conformanceCleanText?: string;
			watchedControlText?: string;
			rangedChanges?: boolean;
		};
	},
	opts: {
		seed: string;
		edit: string;
		controlFile: string;
		incremental?: boolean;
	},
): FixtureProbePlan;
export function watchedControlSpec(
	fx: { kit?: { watchedControlText?: string } },
	opts: { controlFile: string; fallbackText: string },
): { file: string; text: string; preloaded: boolean };
export function probeChangeRange(opts: {
	incremental: boolean;
	ranged: boolean;
	currentText: string;
	range?: LspRange;
}): LspRange | undefined;
export function startFixtureWithPreload<T>(
	plan: { preload?: { file: string; text: string } },
	run: {
		writeFile: (file: string, text: string) => void;
		start: () => T;
	},
): T;
export function writeWatchedControlIfNeeded(
	watchedControl: { file: string; text: string; preloaded: boolean },
	writeFile: (file: string, text: string) => void,
): void;
export function syncKind(
	capabilities: Record<string, unknown> | undefined,
): "none" | "full" | "incremental" | "absent";
export function saveKind(
	capabilities: Record<string, unknown> | undefined,
): "none" | "save" | "save+text";

export type ParamShape = string | { object: ParamShape[] };

export interface WireRow {
	t: number;
	dir: "send" | "recv";
	kind: string;
	envelope?: "request" | "notification" | "response" | "malformed";
	/** #6347 R13: explicit artifact truncation marker for the bounded bypass. */
	overflow?: "request" | "malformed";
	refreshOccurrence?: number;
	method?: string;
	id?: number | string;
	/** #6247 S3 review r7: whether a response row carried an id. */
	responseIdPresent?: boolean;
	/** #6247 S3 review r7: whether a response row's id is a JSON-RPC string or integer. */
	responseIdValid?: boolean;
	uri?: string;
	version?: number;
	count?: number;
	ranges?: Array<[number, number]>;
	registrations?: Array<{
		id?: string;
		method?: string;
		commands?: string[];
		watchers?: Array<{
			globPattern?: string | { baseUri?: string; pattern?: string };
			kind?: number;
		}>;
	}>;
	command?: string | null;
	files?: string[];
	filePairs?: Array<{ oldUri?: string; newUri?: string }>;
	/** #6315 F3: the item a callHierarchy incoming/outgoing request asks for. */
	callItem?: Record<string, unknown> | null;
	/** #6315 F3: the call-hierarchy items a prepareCallHierarchy reply returned. */
	callItems?: Array<Record<string, unknown>>;
	resultShape?: Record<string, unknown>;
	resultEdit?: Record<string, unknown>;
	errorCode?: number;
	/** #6424: UTF-16 length of an admitted response error's message, never its text. */
	errorMessageLength?: number;
	/** #6424: closed per-server reason label for an admitted response error. */
	reason?: string;
	/** #6424: a request's ordered child-type shape, with no keys or values. */
	paramsShape?: ParamShape;
	result?: { capabilities: Record<string, unknown>; serverInfo?: unknown };
	/** #6247: on the client's `initialize` request. */
	declares?: {
		applyEdit: boolean;
		documentChanges: boolean;
		workDoneProgress?: boolean;
		/** #6279 slice 3: `general.positionEncodings`, null when absent. */
		positionEncodings?: string[] | null;
		/** #6279 slice 3: `textDocument.diagnostic.relatedDocumentSupport`. */
		relatedDocuments?: boolean;
		/** #6279 slice 3: `workspace.diagnostics.refreshSupport`. */
		refreshSupport?: boolean;
		/** #6279 slice 4: `experimental.serverStatusNotification`. */
		serverStatusNotification?: boolean;
	};
	/** #6279 slice 4: on `experimental/serverStatus`. */
	serverStatus?: { health: string | null; quiescent: boolean };
	/** #6279 slice 4: requested item count on `workspace/configuration`. */
	configItems?: number | null;
	/** #6279 slice 4: payload metadata on `window/showMessage`. */
	showMessage?: { type: number | null; hasMessage: boolean };
	/** #6279 slice 4: array length on a client response. */
	resultLength?: number;
	/** #6279 slice 4: true when a client response returned null. */
	resultNull?: boolean;
	/** #6279 slice 4: typeof non-array, non-null client response result. */
	resultType?: string;
	/** #6279 slice 3: on a `$/cancelRequest`, the id it cancels. */
	cancels?: number | string;
	/** #6279 slice 3: on a pull, the previous result id it carried. */
	previousResultId?: string;
	previousResultIdPresent?: boolean;
	/** #6279 slice 3: a watched-files notification's events. */
	watched?: Array<{ uri?: string; type?: number }>;
	/** #6279 slice 3: a ServerCancelled error's `retriggerRequest`. */
	retrigger?: boolean | null;
	/** #6279 slice 3: a pull's report. */
	report?: {
		kind: "full" | "unchanged";
		resultId?: string | null;
		related: number;
	};
	/** #6247 S3: validated count, display starts, and complete-set digest. */
	pull?: { count: number; ranges: Array<[number, number]>; digest: string };
	/** #6279 slice 2: a didChange whose content change carries a range. */
	ranged?: boolean;
	/** #6279 slice 2: on a didSave, whether it carried the text. */
	saveText?: boolean;
	/** #6279 slice 2: a `$/progress` report's token and kind. */
	progress?: { token: string; kind: string | null };
	/**
	 * #6247: on a `workspace/applyEdit` request. A `documentChanges` list also
	 * records its entry count and how many are resource operations.
	 */
	edit?: {
		shape: "changes" | "documentChanges" | "both" | "none";
		entries?: number;
		resourceOps?: number;
		versionedTextEdits?: number;
		unversionedTextEdits?: number;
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
	burst?: { older: number; newer: number };
	saveOrderVersion?: number;
	editProbe?: EditProbeOutcome | undefined;
	/** #6279 slice 3: the watched-files step's document. */
	watchedUri?: string;
	/** #6279 slice 4: fresh-document control opened without a Created notice. */
	watchedControlUri?: string;
	/** #6279 slice 3: the document the client itself opened. */
	clientUri?: string;
	/** #6247 S5: the server's declared deviation for the rule being probed. */
	declared?: { rule?: string } | undefined;
	/** #6247 S1b: the probe stopped before this capture completed. */
	interrupted?: "timeout" | "crash";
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
	opts: { t0: number; workspaceUri: string; serverId?: string },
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
		ranges: Array<[number, number]>;
	}>;
	/** #6247 S3 review r7: a receive-response row in the window failed identity validation. */
	pullResponseRejected?: boolean;
}

export function sendWindows(rows: WireRow[], uri: string): SendWindow[];
export function isPullServer(
	capabilities: Record<string, unknown> | undefined,
	rows: WireRow[],
	until?: number,
): boolean;
export interface PullProbe {
	isPull(): boolean;
	pullDocument(uri: string): Promise<boolean>;
	repullOnRefresh(uri: string): Promise<void>;
	watchPull(uri: string): Promise<void>;
	controlPulls(
		uri: string,
		waitControlWindow: () => Promise<void> | void,
	): Promise<void>;
}
export function createPullProbe(input: {
	capabilities: Record<string, unknown> | undefined;
	rows: () => WireRow[];
	sendPull: (uri: string) => Promise<void> | void;
	messages?: () => Array<{
		type: string;
		message: Record<string, unknown>;
		refreshOccurrence?: number;
	}>;
}): PullProbe;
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
export function classifyFirstPublish(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyStaleAfterBurst(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifySaveChangesAnswer(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifySaveAfterChangeOrder(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyRulesRefreshed(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyDocumentAnalyzed(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyWorkDoneProgress(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
// #6279 slice 3.
export const WATCHED_CONTROL_MARGIN_MS: number;
export function watchedControlWindowMs(watchedSpanMs: number): number;
export function classifyWatchedFilesNotice(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyInitializedOnce(rows: WireRow[]): CellResult;
export function classifyShutdownThenExit(rows: WireRow[]): CellResult;
export function classifyOpenCloseBalanced(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyCloseAfterOpen(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyChangeVersionIncreases(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyCancelRequest(rows: WireRow[]): CellResult;
export function classifyPullUnchanged(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyPullRelatedDocuments(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyDiagnosticRefresh(
	rows: WireRow[],
	ctx?: ProbeContext,
): CellResult;
export function classifyServerCancelledRetrigger(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyPositionEncoding(rows: WireRow[]): CellResult;
// #6279 slice 4.
export function classifyMidwriteRecovery(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyServerStatusReady(
	rows: WireRow[],
	ctx: ProbeContext,
): CellResult;
export function classifyContentModifiedRetry(rows: WireRow[]): CellResult;
export function classifyConfigurationAnswer(rows: WireRow[]): CellResult;
export function classifyConfigurationPush(rows: WireRow[]): CellResult;
export function classifyWorkspaceFoldersAnswer(rows: WireRow[]): CellResult;
export function classifyCapabilityGatedRequest(rows: WireRow[]): CellResult;
export function classifyDynamicRegistration(rows: WireRow[]): CellResult;
export function classifyDynamicUnregistration(rows: WireRow[]): CellResult;
export function classifyProgressCreateAnswer(rows: WireRow[]): CellResult;
export function classifyShowMessage(rows: WireRow[]): CellResult;
export function classifyTelemetryEvent(rows: WireRow[]): CellResult;
export function classifyVersionedEditStale(
	rows: WireRow[],
	ctx?: Record<string, unknown>,
): CellResult;
export function classifyExecuteCommandEdits(
	rows: WireRow[],
	ctx?: Record<string, unknown>,
): CellResult;
export function classifyRenameResult(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown>; positionResolved?: boolean },
): CellResult;
export function classifyCodeActionResolve(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyWillRenameEdit(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyFileOperationNotices(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function fileOperationProbePlan(
	capabilities: Record<string, unknown> | undefined,
	server?: { createdFileNotice?: string },
): {
	sends: { willRename: boolean; didRename: boolean; didCreate: boolean };
	notDriven: Record<string, string>;
};
export function driveFileOperationProbes(
	plan: ReturnType<typeof fileOperationProbePlan>,
	target: { oldPath: string; newPath: string; createUri?: string },
	handlers: {
		willRename: (oldPath: string, newPath: string) => unknown;
		didRename: (oldPath: string, newPath: string) => unknown;
		didCreate: (createUri: string | undefined) => unknown;
	},
): Promise<string[]>;
export function classifyLocationResultShapes(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyNullIsNoResult(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyDocumentSymbolShapes(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyWorkspaceSymbolShapes(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function classifyCallHierarchyTwoStep(
	rows: WireRow[],
	ctx?: { capabilities?: Record<string, unknown> },
): CellResult;
export function probeRequestWindowMs(measuredSpanMs: number): number;
export function probePosition(
	text: string,
	symbols?: unknown,
): {
	line: number;
	character: number;
	resolved: boolean;
};
export function renameProbePosition(
	prepareResult: unknown,
	fallback: { line: number; character: number },
): { line: number; character: number };
export interface ResultShapeProbePlan {
	prepare: {
		method: "textDocument/prepareRename";
		params: Record<string, unknown>;
	} | null;
	rename: (prepareResult: unknown) => {
		method: "textDocument/rename";
		params: Record<string, unknown>;
	} | null;
	workspaceSymbol: {
		method: "workspace/symbol";
		params: Record<string, unknown>;
		waitMs: number;
	} | null;
}
export function resultShapeProbePlan(input: {
	capabilities: Record<string, unknown> | undefined;
	uri: string;
	position: { line: number; character: number };
	workspaceSymbolQuery: string;
	windowMs: number;
}): ResultShapeProbePlan;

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
		/** #6279 slice 3: a declaration read off the probe's record. */
		readRaw?: (raw: Record<string, unknown>) => unknown;
		promises?: (value: unknown) => boolean;
		observe?: (raw: Record<string, unknown>) => unknown;
		/** "client": the cell judges the client's act, never the server's. */
		actor?: "client";
		/** #6279 slice 2: what the rule's probe reads off the wire. */
		measures: string;
	}
>;
export function judgeRow(
	rule: { id: string; kind?: string },
	entry: { cell: Cell; raw?: Record<string, unknown> },
	capabilities: Record<string, unknown> | undefined,
): Verdict;
export function clientRuleRows(
	rules: ReadonlyArray<{ id: string; probe: string; kind?: string }>,
	servers?: Record<
		string,
		{
			clientCells?: Record<
				string,
				{ cell: Cell; raw?: Record<string, unknown> }
			>;
		}
	>,
): Record<string, RuleRow>;
export function clientRuleCells(
	rules: ReadonlyArray<{ id: string; probe: string }>,
	input: Parameters<typeof serverRuleRows>[1],
): Record<string, { cell: Cell; raw?: Record<string, unknown> }>;

export function splitRules<R extends { decidedBy?: string }>(
	rules: ReadonlyArray<R>,
): { server: R[]; client: R[] };
export interface SendStep {
	method:
		| "textDocument/didOpen"
		| "textDocument/didChange"
		| "textDocument/didSave";
	/** Absent on a didSave, which carries no version. */
	version?: number;
	text: string;
	after: Array<"wait" | "drain">;
	/** #6279 slice 2: a ranged change over this range. */
	range?: LspRange;
	/** Sent only to a server with incremental sync. */
	incremental?: true;
	/** A didSave follows in the same tick. */
	saveAfter?: true;
	/** A documentSymbol request follows, where the server provides one. */
	symbols?: true;
	/** #6247 S3 B9: false on the burst's older change, which defers pulls. */
	pullsAfter?: boolean;
}
export function sendPlan(sequence: ProbeSequence): SendStep[];
export function lastSentText(plan: SendStep[], incremental: boolean): string;
export interface Evaluated {
	measured: number;
	expected: number;
	fixtures?: { reached: number; total: number };
	budgetExhausted?: boolean;
	notReached?: string[];
}
export interface NightProgress {
	total: number;
	visited: number;
	notReached: string[];
	budgetExhausted: boolean;
}
export function evaluation(
	input: NightProgress & { servers: Record<string, { status: string }> },
): { complete: boolean; evaluated: Required<Evaluated> };
export function visitFixtures<F extends { lang: string }>(
	fixtures: ReadonlyArray<F>,
	opts: {
		budgetMs: number;
		now?: () => number;
		visit: (fixture: F) => Promise<void>;
		checkpoint: (progress: NightProgress) => void;
	},
): Promise<NightProgress>;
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
		/** `flagValue`: the server's own value of the flag (#6279 slice 2). */
		read: (
			raw: Record<string, unknown>,
			flagValue?: unknown,
		) => "yes" | "no" | null;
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
	also?: Array<string | undefined>,
): { rows: WireRow[]; omitted: number };

export const PROBES: Record<
	string,
	(rows: WireRow[], ctx: ProbeContext) => CellResult
>;

export const CRASH_WINDOWS: Record<
	string,
	(rows: WireRow[], ctx: ProbeContext, result: CellResult) => boolean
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
	/** Consecutive UTC capture days this cell has read the same. */
	nights?: number;
	/** The measured verdict a crash-voided cell carries across nights. */
	lastMeasured?: { cell: Cell; nights: number };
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
		burst?: { older: number; newer: number };
		saveOrderVersion?: number;
		interrupted?: "timeout" | "crash";
		exitedAt?: string;
		editProbe?: EditProbeOutcome | undefined;
		watchedUri?: string;
		watchedControlUri?: string;
		clientUri?: string;
		noDiagnostics?: unknown;
		deviationFor?: (ruleId: string) => unknown;
	},
): Record<string, RuleRow>;

export interface MatrixServer {
	status: string;
	rows: Record<string, RuleRow>;
	/** #6279: the FLAG_RULES flags this server carries. */
	flags?: string[];
	/** #6279 slice 2: each carried flag's value. */
	flagValues?: Record<string, unknown>;
	serverInfo?: { name?: string; version?: string };
	/** #6247: what ran, recorded when `serverInfo` names no version. */
	serverVersion?: {
		source?: "package" | "version-command";
		package?: string;
		version?: string;
		unknown?: string;
	};
	/** #6279 slice 3: this server's cells for the client's rules. */
	clientCells?: Record<string, { cell: Cell; raw?: Record<string, unknown> }>;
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
		| {
				schema?: number;
				date?: string;
				servers?: Record<string, MatrixServer>;
		  }
		| undefined,
	date: string | undefined,
): "absent" | "schema-mismatch" | "compared";
export function tallyCells(
	servers: Record<string, MatrixServer>,
): Record<Cell, number>;
export function renderSummary(matrix: Matrix): string;
export function trackConnectionRequests(
	connection: { sendRequest: (...args: any[]) => any },
	trackSend: <T>(method: string, run: () => T) => T,
): void;
export function sendPullWithinBound(input: {
	checkpoint: () => void;
	sendRequest: () => Promise<unknown>;
	ms: number;
}): Promise<void>;
export function createBoundedPullSender(input: {
	connection: {
		sendRequest: (method: string, params: unknown) => Promise<unknown>;
	};
	checkpoint: () => void;
	ms: number;
}): (uri: string) => Promise<void>;
export function settleWithin(
	promise: Promise<unknown>,
	ms: number,
): Promise<"done" | "timeout" | "rejected">;
export function runGracefulShutdown(
	client: { shutdown: (opts: { fast?: boolean }) => Promise<unknown> },
	waitMs: number,
	afterGraceful?: () => void | Promise<void>,
): Promise<"done" | "timeout" | "rejected">;
export function conformanceExitCode(matrix: {
	complete?: boolean;
	evaluated?: { measured?: number; budgetExhausted?: boolean };
}): 0 | 1;
