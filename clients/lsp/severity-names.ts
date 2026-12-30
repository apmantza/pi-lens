/**
 * The ONE numeric-LSP-severity vocabulary: 1=Error, 2=Warning,
 * 3=Information, 4=Hint. Both diagnostics tools and the auxiliary-summary
 * seam read their tier names from here, so no surface invents a third
 * spelling for a tier (an `info`/`help` disagreement is impossible when
 * there is one table).
 */
export const LSP_SEVERITY_NAMES: Record<number, string> = {
	1: "error",
	2: "warning",
	3: "information",
	4: "hint",
};
