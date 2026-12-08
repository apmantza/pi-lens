// The `docs/defect-shapes.md` trigger gate (#5753), read once and shared: the
// agents-governance suite (`tests/config/agents-governance.test.ts`) and the
// brief-catalog selector (`scripts/lib/brief-catalog.mjs`) both need the same
// two readings — what is wrong with a block tag tree, and what is wrong with
// the `<!-- trigger: {...} -->` line after a block's opener. The logic moved
// here verbatim from the test file so neither reader carries a private copy;
// the test keeps the tracked-file glob check its gate needs, which needs a
// real `git ls-files` and no script should pay for.
import path from "node:path";

import { minimatch } from "minimatch";

/**
 * What is wrong with the line after a catalog block's opener (#5753): it must
 * be `<!-- trigger: {...} -->` whose JSON is `{"always": true}` alone, or names
 * `paths` (a non-empty list of repo-relative globs that each select a
 * git-tracked file) and/or `diff` (a regex that compiles and does not match the
 * empty string, i.e. every added line of every diff). Anything else, including
 * an unknown key, is a problem: the gate admits the known forms and refuses
 * the rest. `trackedFiles` is injected: the agents-governance gate passes the
 * checkout's `git ls-files` list, and a caller that cannot run git (the
 * brief-catalog selector over any checkout) omits it, skipping only the
 * glob-selects-a-tracked-file check.
 */
export function parseTriggerLine(line, { trackedFiles } = {}) {
	const match = /^<!-- trigger: (.*) -->$/.exec(line);
	if (!match)
		return {
			trigger: null,
			problems: ["no `<!-- trigger: {...} -->` line directly after the opener"],
		};
	// A JSON string holding `-->` ends the HTML comment before its own end, so
	// the reader sees a truncated object and the tail as prose (review 5754 F1).
	if (match[1].includes("-->"))
		return {
			trigger: null,
			problems: [
				"trigger carries `-->` inside its JSON, which ends the comment",
			],
		};
	let trigger;
	try {
		trigger = JSON.parse(match[1]);
	} catch {
		return { trigger: null, problems: ["trigger JSON does not parse"] };
	}
	if (typeof trigger !== "object" || trigger === null || Array.isArray(trigger))
		return { trigger: null, problems: ["trigger JSON is not an object"] };
	const record = trigger;
	const keys = Object.keys(record);
	const problems = [];
	const unknown = keys.filter(
		(key) => !["always", "paths", "diff"].includes(key),
	);
	if (unknown.length > 0)
		problems.push(`unknown trigger key ${unknown.join(", ")}`);
	if (record.always !== undefined) {
		if (record.always !== true || keys.length !== 1)
			problems.push('"always" is `{"always": true}` alone');
		return { trigger, problems };
	}
	if (record.paths === undefined && record.diff === undefined)
		problems.push("trigger names no path, diff or always key");
	if (record.paths !== undefined) {
		const paths = record.paths;
		if (
			!Array.isArray(paths) ||
			paths.length === 0 ||
			!paths.every((glob) => typeof glob === "string" && glob.length > 0)
		)
			problems.push('"paths" is not a non-empty list of globs');
		else
			for (const glob of paths) {
				// The population is the tracked set `git diff --name-only` draws from,
				// never the working tree: a directory, a gitignored build twin and a path
				// outside the checkout all match something on disk and nothing in a diff
				// (review 5754 F3). The check needs the tracked list, so it runs only
				// where a caller supplies one.
				if (path.isAbsolute(glob) || /(^|\/)\.\.(\/|$)/.test(glob))
					problems.push(`glob "${glob}" is not relative to the repo`);
				else if (
					trackedFiles &&
					!trackedFiles().some((file) => minimatch(file, glob, { dot: true }))
				)
					problems.push(`glob "${glob}" matches no tracked file`);
			}
	}
	if (record.diff !== undefined) {
		if (typeof record.diff !== "string" || record.diff.length === 0)
			problems.push('"diff" is not a non-empty regex string');
		else {
			let regex;
			try {
				regex = new RegExp(record.diff);
			} catch {
				problems.push('"diff" does not compile as a RegExp');
			}
			// A regex that matches the empty string fires on every added line of
			// every diff, which is `{"always": true}` respelled (review 5754 F3).
			if (regex?.test("")) problems.push('"diff" matches the empty string');
		}
	}
	return { trigger, problems };
}

/**
 * Problems with the `AGENTS.md` and catalog `<important` tags, read from
 * markdown-blanked lines (#5753 review 5754 F1, r3). Every tag must be the
 * standalone form this gate reads, and a block must open before it closes:
 * an opener spelled any other way would ship with no trigger line while the
 * other blocks satisfied the floor, a commented-out opener would hide its
 * block from the reader while still counting here, and a count of openers
 * against closers accepts a closer before its opener and an opener nested in
 * an open block. The depth is tracked in source order for that reason
 * (AGENTS.md shapes 43 and 69: a detector matches code, not prose, and fails
 * closed on what it does not recognize).
 */
export function blockTagProblems(blankedLines) {
	const problems = [];
	// The line of the open block, or 0 at depth 0: nesting is refused, so the
	// depth never exceeds one and the opener's line is what a later problem
	// needs to name.
	let openedAt = 0;
	blankedLines.forEach((line, index) => {
		const at = `line ${index + 1}`;
		if (line.includes("<important")) {
			if (!/^<important if="[^"]*">$/.test(line))
				problems.push(
					`${at}: ${JSON.stringify(line.trim())} is not the standalone \`<important if="...">\` opener`,
				);
			else if (openedAt > 0)
				problems.push(
					`${at}: ${JSON.stringify(line.trim())} is an opener inside an unclosed block (line ${openedAt})`,
				);
			else openedAt = index + 1;
		}
		// The closer rule mirrors the opener rule: a `</important` spelling this
		// gate cannot read is refused, never counted as an opener's partner.
		if (line.includes("</important")) {
			if (!/^<\/important>$/.test(line))
				problems.push(
					`${at}: ${JSON.stringify(line.trim())} is not the standalone \`</important>\` closer`,
				);
			else if (openedAt === 0)
				problems.push(
					`${at}: \`</important>\` closes a block that was never opened`,
				);
			else openedAt = 0;
		}
	});
	if (openedAt > 0)
		problems.push(
			`\`</important>\` closers are missing: the block opened at line ${openedAt} is never closed`,
		);
	return problems;
}
