// #6163: pure row classification for the `--lsp-budgets` smoke layer.
//
// The nightly used to prove each LSP server answered under a generous budget
// (`serverCountReady > 0`). These classifiers judge the same servers at the
// budgets users run with — read by the runner from the built wait policy and
// dispatch ceilings, never copied here — so a warm clean edit that waits out
// its whole budget (#6161), a finding path that loses a seeded finding
// (#6162), and an auxiliary publish that arrives late or never each report
// as a named row instead of passing silently.

// A touch that resolves at or near its budget waited for a publish that never
// came: the wall time equals the budget within a small slack for timer jitter.
export const BUDGET_BURN_SLACK_MS = 50;

export function isBudgetBurn(elapsedMs, budgetMs) {
	if (!Number.isFinite(elapsedMs) || !Number.isFinite(budgetMs)) return false;
	return elapsedMs >= budgetMs - BUDGET_BURN_SLACK_MS;
}

/**
 * The production diagnostics wait for one server: its strategy
 * `aggregateWaitMs` capped by the dispatch runner's ceiling. `touchFile`
 * applies the same min (the strategy caps the caller's ceiling), so the row
 * budget is the wait a user edit actually pays.
 */
export function productionBudgetMs(strategyWaitMs, dispatchCeilingMs) {
	const strategy = Number(strategyWaitMs);
	const ceiling = Number(dispatchCeilingMs);
	if (!Number.isFinite(strategy) || strategy <= 0) return ceiling;
	if (!Number.isFinite(ceiling) || ceiling <= 0) return strategy;
	return Math.min(strategy, ceiling);
}

function row(state, verdict, detail) {
	return { state, verdict, detail };
}

/** (a) Warm clean edit at production budget. */
export function classifyWarmClean({
	elapsedMs,
	budgetMs,
	confirmed,
	diagCount,
}) {
	if (!confirmed) {
		return row(
			"fail",
			"unconfirmed",
			`warm clean edit unconfirmed after ${elapsedMs}ms (budget ${budgetMs}ms)`,
		);
	}
	if (diagCount > 0) {
		return row(
			"fail",
			"unexpected-findings",
			`warm clean edit returned ${diagCount} diagnostic(s) in ${elapsedMs}ms (budget ${budgetMs}ms)`,
		);
	}
	if (isBudgetBurn(elapsedMs, budgetMs)) {
		return row(
			"fail",
			"budget-burn",
			`warm clean edit waited out its budget: ${elapsedMs}ms of ${budgetMs}ms budget (budget-burn)`,
		);
	}
	return row(
		"pass",
		"clean-in-budget",
		`warm clean edit confirmed in ${elapsedMs}ms of ${budgetMs}ms budget`,
	);
}

/** (b) One finding path (edit / sweep) carrying a seeded known finding. */
export function classifySeededPath({ pathCell, found, elapsedMs, budgetMs }) {
	if (found) {
		return row(
			"pass",
			"found",
			`${pathCell} path returned the seeded finding in ${elapsedMs}ms (budget ${budgetMs}ms)`,
		);
	}
	return row(
		"fail",
		"lost-path",
		`${pathCell} path lost the seeded finding after ${elapsedMs}ms (budget ${budgetMs}ms) (lost-path)`,
	);
}

/** (b) Turn end: delivered inline, collected late from pending coverage, or lost. */
export function classifyTurnEndCell({ inlineFound, pendingCollected }) {
	if (inlineFound) {
		return row(
			"pass",
			"inline",
			"turn-end: seeded finding already delivered inline on the edit path",
		);
	}
	if (pendingCollected) {
		return row(
			"pass",
			"collected-late",
			"turn-end: seeded finding collected from pending coverage",
		);
	}
	return row(
		"fail",
		"lost-path",
		"turn-end: seeded finding neither delivered inline nor pending for collection (lost-path)",
	);
}

/** (c) Auxiliary server: seeded finding within the auxiliary budget, one touch. */
export function classifyAuxiliaryPublish({ found, elapsedMs, budgetMs }) {
	if (!found) {
		return row(
			"fail",
			"lost-path",
			`auxiliary seeded finding did not arrive within ${budgetMs}ms (after ${elapsedMs}ms) (lost-path)`,
		);
	}
	if (elapsedMs > budgetMs) {
		return row(
			"fail",
			"over-budget",
			`auxiliary seeded finding arrived after its budget: ${elapsedMs}ms of ${budgetMs}ms (over-budget)`,
		);
	}
	return row(
		"pass",
		"in-budget",
		`auxiliary seeded finding arrived in ${elapsedMs}ms of ${budgetMs}ms budget`,
	);
}
