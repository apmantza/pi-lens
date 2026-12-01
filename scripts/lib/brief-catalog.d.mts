// Hand-written type contract for `scripts/lib/brief-catalog.mjs` (#2725): the
// value export set must stay equal in both directions
// (`tests/config/dmts-export-drift.test.ts`).
export interface CatalogEntry {
	number: number;
	text: string;
}

export interface CatalogBlock {
	condition: string;
	openerLine: number;
	/** Set on the one synthetic block holding shapes outside every block. */
	outsideBlock?: true;
	trigger: unknown;
	triggerLine: string | null;
	triggerProblems: string[];
	tagProblems: string[];
	entryNumbers: number[];
	entries: CatalogEntry[];
}

export interface ParsedCatalog {
	blocks: CatalogBlock[];
	tagProblems: string[];
}

export interface CatalogSelectionCounts {
	totalEntries: number;
	totalBlocks: number;
	selectedEntries: number;
	selectedBlocks: number;
	matchedByTrigger: number;
	alwaysEntries: number;
	unhintedEntries: number;
}

export interface CatalogSelection {
	selected: Array<{ block: CatalogBlock; reason: string }>;
	counts: CatalogSelectionCounts;
}

export function parseAgentsIndex(agentsMarkdown: string): Map<number, string>;
export function parseCatalogBlocks(catalogMarkdown: string): ParsedCatalog;
export function selectCatalogBlocks(
	blocks: CatalogBlock[],
	input: { files: string[]; addedLines: string[] },
): CatalogSelection;
export function renderCatalogBrief(input: {
	base: string;
	selection: CatalogSelection;
	agentsIndex: Map<number, string>;
	catalogPath: string;
	changedFileCount: number;
	addedLineCount: number;
}): string;
