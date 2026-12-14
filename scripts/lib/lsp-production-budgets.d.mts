// Type declarations for lsp-production-budgets.mjs (#6163).

export const BUDGET_BURN_SLACK_MS: number;

export function isBudgetBurn(elapsedMs: number, budgetMs: number): boolean;

export function productionBudgetMs(
	strategyWaitMs: number,
	dispatchCeilingMs: number,
): number;

export interface BudgetRowVerdict {
	state: "pass" | "fail";
	verdict: string;
	detail: string;
}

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
}): BudgetRowVerdict;

export function classifyTurnEndCell(obs: {
	inlineFound: boolean;
	pendingCollected: boolean;
}): BudgetRowVerdict;

export function classifyAuxiliaryPublish(obs: {
	found: boolean;
	elapsedMs: number;
	budgetMs: number;
}): BudgetRowVerdict;
