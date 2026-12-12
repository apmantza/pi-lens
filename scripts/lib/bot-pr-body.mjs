// One PR-body assembler for the bot PRs the nightly opens (#6011): the LSP-docs
// refresh, the runner-fixture drift and the idle-eviction promotion.
//
// Each of them is linted like any other PR (`PR body (advisory)`, land.sh), so
// each body must follow .github/PULL_REQUEST_TEMPLATE.md. Three composers that
// each spelled the section skeleton by hand let the fixture drift PR (#6010)
// open with none of the sections and a `Refs #5951` with no remainder line.
// This module owns the skeleton, the order of the sections, and the
// `Refs` / `Remaining` lines; a composer supplies only what is specific to its
// PR. Pure over its input: no I/O, no clock.

/**
 * @typedef {object} BotPrBody
 * @property {readonly string[]} summary  prose lines (one to three sentences with the lines below)
 * @property {readonly number[]} refs  issues the PR references and does not close
 * @property {{ issue: number, text: string }} [remaining]  what `issue` still owes after this PR
 * @property {readonly string[]} notes  reviewer bullets, at most five, each starting `- `
 * @property {readonly string[]} outline  change outline lines (bullets, a table, a fence)
 * @property {readonly string[]} tests  `### Tests` lines
 * @property {readonly string[]} classSweep  `### Class sweep` lines, ending in the `Alignment:` line
 * @property {readonly string[]} observability  `### Observability` lines
 * @property {readonly string[]} foldCheck  `### Fold check` lines
 * @property {readonly string[]} [trailer]  lines after the last section (a marker a later run reads)
 */

/**
 * The body, ending in a newline. A section a composer leaves empty throws: a
 * bot body missing a template section is the #6010 defect, and the nightly
 * must say so rather than open the PR.
 *
 * @param {BotPrBody} body
 * @returns {string}
 */
export function renderBotPrBody(body) {
	const sections = [
		["## Summary", [...body.summary, ...refsLines(body)]],
		["## Notes for the reviewer", body.notes],
		["## Change outline", body.outline],
		["## Proof and checks", []],
		["### Tests", body.tests],
		["### Class sweep", body.classSweep],
		["### Observability", body.observability],
		["### Fold check", body.foldCheck],
	];
	const lines = [];
	for (const [heading, content] of sections) {
		if (content.length === 0 && heading !== "## Proof and checks")
			throw new Error(`bot PR body has an empty "${heading}" section`);
		if (lines.length > 0) lines.push("");
		lines.push(heading);
		if (content.length > 0) lines.push("", ...content);
	}
	if (body.trailer?.length) lines.push("", ...body.trailer);
	return `${lines.join("\n")}\n`;
}

/** `Refs #a, #b.` and, when the PR leaves an issue open, its `Remaining #n:` line. */
function refsLines({ refs, remaining }) {
	if (refs.length === 0) return [];
	return [
		"",
		`Refs ${refs.map((n) => `#${n}`).join(", ")}.`,
		...(remaining
			? ["", `Remaining #${remaining.issue}: ${remaining.text}`]
			: []),
	];
}
