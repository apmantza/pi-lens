// Type declarations for lsp-production-budgets.mjs (#6163).

export const BUDGET_BURN_SLACK_MS: number;

export function isValidTiming(elapsedMs: number, budgetMs: number): boolean;

export function isBudgetBurn(elapsedMs: number, budgetMs: number): boolean;

export function productionBudgetMs(
	strategyWaitMs: number,
	dispatchCeilingMs: number,
): number;

export interface BudgetRowVerdict {
	state: "pass" | "fail" | "skip" | "known-defect";
	verdict: string;
	detail: string;
}

export interface SeededFinding {
	server: string;
	line: number;
	message?: string;
	code?: string;
}

export interface SeededDiagnosticExpectation {
	finding?: SeededFinding;
}

type SeededDiagnostic = {
	message?: string;
	serverId?: string;
	code?: string | number;
	rule?: string;
	line?: number;
	range?: { start?: { line?: number } };
};

export function seededDiagnosticFound(
	diags: ReadonlyArray<SeededDiagnostic> | undefined,
	fx?: SeededDiagnosticExpectation,
	options?: { lineShift?: number },
): boolean;

export function sweepTextHasFinding(
	text: string | undefined,
	fx?: SeededDiagnosticExpectation,
	options?: { lineShift?: number; at?: (line: number) => string },
): boolean;

export function describeFindings(
	diags: ReadonlyArray<SeededDiagnostic> | undefined,
): string;

export interface BudgetKnownRedEntry {
	/** The verdicts this row admits; an array is one fact with two readings. */
	verdict: string | string[];
	/** `landing-unconfirmed` is admitted only for a landing with no findings. */
	emptyLanding?: boolean;
	issue: string;
	intermittent?: boolean;
}

export const LSP_BUDGET_KNOWN_RED: Record<string, BudgetKnownRedEntry>;

export function applyBudgetBaseline(
	verdict: BudgetRowVerdict,
	entry: BudgetKnownRedEntry | undefined,
): BudgetRowVerdict;

export function budgetBaselineOwningIssue(
	entry: BudgetKnownRedEntry | undefined,
): number | null;

export function budgetBaselineCitedIssues(
	baseline?: Record<string, BudgetKnownRedEntry>,
): number[];

export function budgetBaselineIssueProblems(
	baseline?: Record<string, BudgetKnownRedEntry>,
	issueStates?: Map<number, string> | Record<string, string>,
): string[];

export function classifyLandingUnconfirmed(obs: {
	elapsedMs: number;
	ceilingMs: number;
	attempts: number;
	diags?: unknown[];
}): BudgetRowVerdict & { landingDiags?: number };

export function classifyServerCeiling(obs: {
	cell: string;
	started?: boolean;
	elapsedMs: number;
	ceilingMs: number;
}): BudgetRowVerdict;

export function classifyWarmClean(obs: {
	elapsedMs: number;
	budgetMs: number;
	confirmed: boolean;
	diagCount: number;
}): BudgetRowVerdict;

export function classifySeededPath(obs: {
	pathCell: string;
	found: boolean;
	elapsedMs: number;
	budgetMs: number;
	from?: string;
	unconfirmed?: boolean;
}): BudgetRowVerdict;

export function classifyRecheck(
	answers: readonly ("found" | "unconfirmed" | "empty")[],
): BudgetRowVerdict;

export function classifyTurnEndCell(obs: {
	inlineFound: boolean;
	inlineTry?: number;
	pendingCollected: boolean;
}): BudgetRowVerdict;

export function classifyAuxiliaryPublish(obs: {
	found: boolean;
	elapsedMs: number;
	budgetMs: number;
	available?: boolean;
}): BudgetRowVerdict;

export const VERDICTS_NAMING_LEFTOVER: Set<string>;
export const LEFTOVER_DIAGNOSTIC_CAP: number;
export const LEFTOVER_PULL_FAILURE_CAP: number;
export const LEFTOVER_TEXT_CAP: number;
export function describeLeftover(obs: {
	touched: Record<string, unknown> | undefined;
	diags: unknown[] | undefined;
	judged?: Array<[string, number]>;
	versionOf?: (diagnostic: unknown) => number | undefined;
	pullFailures?: Array<Record<string, unknown>>;
}): string;

export function unconfirmedHelpers(
	touched: { unconfirmedServerIds?: readonly string[] } | null | undefined,
	auxiliaryIds: ReadonlySet<string> | undefined,
): string[];

export function primaryConfirmed(
	touched:
		| {
				confirmation?: string;
				primaryAnswered?: boolean;
				unconfirmedServerIds?: readonly string[];
		  }
		| null
		| undefined,
	auxiliaryIds: ReadonlySet<string> | undefined,
): boolean;
