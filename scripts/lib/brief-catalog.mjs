// The diff-selected defect-shape catalog (#5860 item 1). A brief should carry
// only the catalog entries a change can bite, not all 94: this module reads the
// `<!-- trigger: {...} -->` lines the trigger gate owns
// (`scripts/lib/shape-triggers.mjs`), selects the blocks of
// `docs/defect-shapes.md` whose path globs match the diff's changed files or
// whose diff regex matches its added lines, and renders the selected entries
// with their AGENTS.md digest index. Fail closed: a block with no
// machine-readable trigger line is always included, never dropped, and the
// render states that count.
//
// Selection is per BLOCK, not per entry: the trigger line is the unit the
// catalog's own gate defines ("each block loads only when its trigger
// applies"), and the entries inside one block share its surface.
import { minimatch } from "minimatch";

import {
	blankMarkdown,
	parseDefectShapes,
	sourceWithoutFencedBlocks,
} from "./defect-shapes.mjs";
import { blockTagProblems, parseTriggerLine } from "./shape-triggers.mjs";

/**
 * The AGENTS.md digest index: shape number to its digest line, reusing the
 * owner parser (AGENTS.md carries the same `## Recurring defect shapes`
 * heading and section, so the same reader answers both files).
 */
export function parseAgentsIndex(agentsMarkdown) {
	return parseDefectShapes(agentsMarkdown);
}

/**
 * Parse the catalog into its trigger blocks. Structure is read from the
 * comment- and fence-blanked text (a fenced or commented opener is prose, not
 * a block), the trigger line from the fence-blanked text (the trigger IS an
 * HTML comment), and each entry's text from the owner parser
 * (`parseDefectShapes`), keyed by the shape number its head carries.
 */
export function parseCatalogBlocks(catalogMarkdown) {
	const blankedLines = blankMarkdown(catalogMarkdown).split("\n");
	const commentLines = sourceWithoutFencedBlocks(catalogMarkdown).split("\n");
	const shapes = parseDefectShapes(catalogMarkdown);
	const blocks = [];
	let open = null;
	blankedLines.forEach((line, index) => {
		const opener = /^<important if="([^"]*)">$/.exec(line);
		if (opener) {
			const triggerLine =
				/^<!-- trigger: .* -->$/.exec(commentLines[index + 1] ?? "")?.[0] ??
				null;
			const { trigger, problems } = parseTriggerLine(
				commentLines[index + 1] ?? "",
			);
			open = {
				condition: opener[1],
				openerLine: index + 1,
				trigger,
				triggerLine,
				triggerProblems: problems,
				tagProblems: [],
				entryNumbers: [],
				entries: [],
			};
			blocks.push(open);
			return;
		}
		if (open && line === "</important>") open = null;
	});
	// Tag problems over the whole document, attached to the block each opener
	// belongs to (a problem at the document level — a missing closer — names
	// the opener it orphaned).
	const tagProblems = blockTagProblems(blankedLines);
	for (const problem of tagProblems) {
		const at = /line (\d+)/.exec(problem);
		const openerLine = at ? Number(at[1]) : 0;
		const block = blocks.find((b) => b.openerLine === openerLine);
		if (block) block.tagProblems.push(problem);
		else blocks[blocks.length - 1]?.tagProblems.push(problem);
	}
	// Entries inside each block: shape heads between this opener and the next.
	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index];
		const next = blocks[index + 1];
		const start = block.openerLine;
		const end = next ? next.openerLine : blankedLines.length;
		for (let i = start; i < end; i++) {
			const head = /^(\d+)\. \*\*/.exec(blankedLines[i] ?? "");
			const number = head ? Number(head[1]) : 0;
			const text = shapes.get(number);
			if (head && text) {
				block.entryNumbers.push(number);
				block.entries.push({ number, text });
			}
		}
	}
	return { blocks, tagProblems };
}

/**
 * Select the blocks a diff bites. `files` is the diff's changed-file list and
 * `addedLines` its added lines without the `+` (the trigger gate's `diff`
 * axis). A block is selected when its trigger is unreadable (fail closed,
 * always included), when it is `{"always": true}`, when a path glob matches a
 * changed file, or when the diff regex matches an added line — the first
 * matching reason wins, in that order.
 */
export function selectCatalogBlocks(blocks, { files, addedLines }) {
	const selected = [];
	for (const block of blocks) {
		let reason = null;
		if (!block.trigger || block.triggerProblems.length > 0) reason = "unhinted";
		else if (block.trigger.always === true) reason = "always";
		else if (
			Array.isArray(block.trigger.paths) &&
			block.trigger.paths.some((glob) =>
				files.some((file) => minimatch(file, glob, { dot: true })),
			)
		)
			reason = "paths";
		else if (
			typeof block.trigger.diff === "string" &&
			safeRegExp(block.trigger.diff)?.test(addedLines.join("\n"))
		)
			reason = "diff";
		if (reason) selected.push({ block, reason });
	}
	return { selected, counts: selectionCounts(blocks, selected) };
}

function safeRegExp(source) {
	try {
		return new RegExp(source);
	} catch {
		return null;
	}
}

/** The render counts: entries, not blocks, are what a brief carries. */
function selectionCounts(blocks, selected) {
	const selectedBlocks = new Set(selected.map((row) => row.block));
	const countEntries = (predicate) =>
		blocks
			.filter((block) => predicate(block) && selectedBlocks.has(block))
			.reduce((sum, block) => sum + block.entryNumbers.length, 0);
	const totalEntries = blocks.reduce(
		(sum, block) => sum + block.entryNumbers.length,
		0,
	);
	return {
		totalEntries,
		totalBlocks: blocks.length,
		selectedEntries: selected.reduce(
			(sum, row) => sum + row.block.entryNumbers.length,
			0,
		),
		selectedBlocks: selected.length,
		matchedByTrigger: countEntries(
			(block) =>
				block.trigger &&
				block.triggerProblems.length === 0 &&
				block.trigger.always !== true,
		),
		alwaysEntries: countEntries(
			(block) =>
				block.trigger?.always === true && block.triggerProblems.length === 0,
		),
		unhintedEntries: countEntries(
			(block) => !block.trigger || block.triggerProblems.length > 0,
		),
	};
}

/**
 * Render the selection as brief text: the counts (with the fail-closed
 * unhinted total the acceptance asks to state), the pointer to the full
 * catalog, then each selected block with its trigger, its AGENTS.md digest
 * lines and its full entries. An entry with no digest line is printed with a
 * fail-closed marker, never dropped.
 */
export function renderCatalogBrief({
	base,
	selection,
	agentsIndex,
	catalogPath,
	changedFileCount,
	addedLineCount,
}) {
	const { selected, counts } = selection;
	const lines = [
		"# Defect-shape catalog entries selected for this diff",
		"",
		`base: ${base}`,
		`changed files: ${changedFileCount}; added lines: ${addedLineCount}`,
		`selected: ${counts.selectedEntries} of ${counts.totalEntries} entries in ${counts.selectedBlocks} of ${counts.totalBlocks} blocks — by trigger: ${counts.matchedByTrigger}, always: ${counts.alwaysEntries}, no machine-readable hint, included fail-closed: ${counts.unhintedEntries}`,
		`Full catalog: ${catalogPath} — read a selected block's full text, enforcers and censuses there; AGENTS.md "Recurring defect shapes" holds the digest index.`,
		"",
	];
	for (const { block, reason } of selected) {
		lines.push("---", "");
		lines.push(`## <important if="${block.condition}">`);
		lines.push(`selected by: ${reason}`);
		lines.push(
			`trigger: ${block.triggerLine ?? "(none — included fail-closed, never dropped)"}`,
		);
		lines.push("", "### AGENTS.md digest index", "");
		for (const number of block.entryNumbers) {
			const digest = agentsIndex.get(number);
			lines.push(
				digest ??
					`shape ${number} has no AGENTS.md digest line; included fail-closed`,
			);
		}
		lines.push("", "### Full entries", "");
		for (const { number, text } of block.entries)
			lines.push(text ?? `shape ${number} has no catalog entry text`);
	}
	return lines.join("\n") + "\n";
}
