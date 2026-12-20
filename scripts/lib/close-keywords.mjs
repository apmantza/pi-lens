const CLOSE_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;
// GitHub does not link a keyword and a number split by a newline (#2121).
const CLOSE_ISSUE = /[ \t]*:?[ \t]*#(\d+)/y;
const COMMA_ISSUE = /\s*,\s*#(\d+)/y;

// A clause is the text since the last sentence or clause boundary. A hedge in
// the same clause as the keyword ("not fixed: #N", "Whether this closes #N")
// still leaves GitHub's adjacency rule satisfied, so GitHub closes the issue
// anyway (#4371). A closing line elsewhere ("... are complete. Closes #N",
// "(closes #N", "not a draft and closes #N", "Not a breaking change - Closes
// #N") has its own clause and stays clean.
const CLAUSE_BOUNDARY = /[.!?;,:()\n\u2014\u2013]| - |\b(?:and|but)\b/gi;
const HEDGE =
	/\b(?:not|never|no|cannot|neither|nor|hardly|partial(?:ly)?|whether|if|unless|without|until)\b|n't\b/i;

export const NEGATED_CLOSE_KEYWORD_MESSAGE =
	'Invalid close-keyword usage: GitHub closes the issue for any "keyword #N" or "keyword: #N", even inside a table row or after "not", "never", "partially" or "whether". Rephrase so the keyword is not directly followed by the number, for example "#N stays open" or "refs #N". To close an issue, write "Closes #N"; a colon form ("Fixes: #N") is refused unless the same body also writes a plain "Closes #N" for that issue.';

export const INVALID_CLOSE_KEYWORD_MESSAGE =
	'Invalid close-keyword syntax: GitHub only applies the first issue in a comma-separated close list. Use one close keyword per issue, for example "Closes #123. Closes #456." (not "Closes #123, #456").';

// Every "keyword #N" GitHub's closer sees in `text`, in order: the number, the
// keyword's start, and the offset just past the number.
function* closeMatches(text) {
	for (const match of text.matchAll(CLOSE_KEYWORD)) {
		CLOSE_ISSUE.lastIndex = 0;
		const issue = CLOSE_ISSUE.exec(text.slice(match.index + match[0].length));
		if (!issue) continue;
		yield {
			number: Number(issue[1]),
			index: match.index,
			end: match.index + match[0].length + issue[0].length,
			colon: issue[0].includes(":"),
		};
	}
}

export function stripNonSemanticMarkdown(body = "") {
	const kept = [];
	let fence = null;
	for (const line of String(body).split("\n")) {
		if (fence) {
			const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
			if (closing && closing[0] === fence[0] && closing.length >= fence.length)
				fence = null;
			continue;
		}
		if (/^\s*>/.test(line)) continue;
		const opening = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		// A backtick fence's info string may not contain a backtick; otherwise
		// the line is an inline code span, not a fence (#6402 F1). Indented code
		// is not stripped: Markdown indentation is ambiguous in list
		// continuations, and stripping it dropped real close keywords (#6402 F1).
		if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
			fence = opening[1];
			continue;
		}
		kept.push(line.replace(/`[^`\n]*`/g, ""));
	}
	return kept.join("\n");
}

function scanCloseIssues(text = "") {
	// Curly apostrophes (Word, macOS, LLM output) hide "doesn’t" from the hedge
	// test; the swap is one character for one, so offsets are unchanged.
	const scanned = text.replace(/[\u2018\u2019]/g, "'");
	const issues = [];
	const commaLists = [];
	const offendingLines = [];
	const negatedMatches = [];
	const cleanIssues = [];
	for (const { number, index, end, colon } of closeMatches(scanned)) {
		if (!issues.includes(number)) issues.push(number);
		const lineStart = scanned.lastIndexOf("\n", index) + 1;
		const lineEnd = scanned.indexOf("\n", index);
		const line = scanned
			.slice(lineStart, lineEnd === -1 ? undefined : lineEnd)
			.trim();
		// #5941: GitHub closes on the colon spelling too, but the colon says the
		// author meant a reference. It counts as a close only beside a plain close.
		if (line.startsWith("|") || colon || isHedged(scanned, index, lineStart)) {
			negatedMatches.push({ number, line });
		} else if (!cleanIssues.includes(number)) cleanIssues.push(number);
		COMMA_ISSUE.lastIndex = 0;
		if (COMMA_ISSUE.exec(scanned.slice(end))) {
			commaLists.push(number);
			offendingLines.push(line);
		}
	}
	// Issues GitHub closes only through a table row or hedged clause: the author
	// did not mean to close them (#4371).
	const negatedIssues = issues.filter(
		(number) => !cleanIssues.includes(number),
	);
	// An issue also closed plainly elsewhere is the author's intent (#3583).
	const negatedLines = [
		...new Set(
			negatedMatches
				.filter(({ number }) => negatedIssues.includes(number))
				.map(({ line }) => line),
		),
	];
	return { issues, commaLists, offendingLines, negatedLines, negatedIssues };
}

function isHedged(scanned, keywordIndex, lineStart) {
	const before = scanned.slice(lineStart, keywordIndex);
	let clauseStart = 0;
	for (const boundary of before.matchAll(CLAUSE_BOUNDARY))
		clauseStart = boundary.index + boundary[0].length;
	return HEDGE.test(before.slice(clauseStart));
}

export function parseCloseKeywords(body = "") {
	return scanCloseIssues(stripNonSemanticMarkdown(body));
}

export function lintCloseKeywords(body = "") {
	const parsed = parseCloseKeywords(body);
	return {
		...parsed,
		valid: parsed.commaLists.length === 0 && parsed.negatedIssues.length === 0,
	};
}

/** The error lines every lint consumer prints for an invalid body. */
export function closeKeywordErrors(result) {
	const errors = [];
	if (result.commaLists.length > 0) {
		errors.push(INVALID_CLOSE_KEYWORD_MESSAGE);
		for (const line of result.offendingLines)
			errors.push(`  offending line: ${line}`);
	}
	if (result.negatedLines.length > 0) {
		errors.push(NEGATED_CLOSE_KEYWORD_MESSAGE);
		for (const line of result.negatedLines)
			errors.push(`  offending line: ${line}`);
	}
	return errors;
}

export function lintCloseKeywordPlacement(title = "", body = "") {
	const scannedTitle = String(title);
	const titleIssues = [...scanCloseIssues(scannedTitle).issues];
	for (const { end } of closeMatches(scannedTitle)) {
		const commaTail = scannedTitle.slice(end).match(/^(?:\s*,\s*#\d+)+/);
		for (const number of commaTail?.[0].matchAll(/#(\d+)/g) ?? []) {
			const value = Number(number[1]);
			if (!titleIssues.includes(value)) titleIssues.push(value);
		}
	}
	const bodyIssues = parseCloseKeywords(body).issues;
	const missingBodyIssues = titleIssues.filter(
		(number) => !bodyIssues.includes(number),
	);
	return {
		valid: missingBodyIssues.length === 0,
		titleIssues,
		missingBodyIssues,
	};
}

// #6371: a PR title that names an issue the body closes must use the one
// known-good form `(closes #N)`. The title check is an admit-list: any other
// title spelling of a body-closed issue, or an omission beside another issue
// the body closes, is refused; a title that names no issue the body closes
// passes. Land.sh's closes-check enforces the same agreement after the
// merge-ready verdict (AGENTS shape 34, #6402 F2).
const TITLE_GOOD_CLOSE = /\(\s*closes\s+#(\d+)\s*\)/gi;
const TITLE_ISSUE = /#(\d+)\b/g;

export function titleRefsBodyCloses(title = "", body = "") {
	const titleText = String(title);
	const bodyCloses = [...new Set(parseCloseKeywords(body).issues)];
	if (bodyCloses.length === 0) return [];
	const titleIssues = new Set(
		[...titleText.matchAll(TITLE_ISSUE)].map((match) => Number(match[1])),
	);
	if (!bodyCloses.some((number) => titleIssues.has(number))) return [];
	const goodCloses = new Set(
		[...titleText.matchAll(TITLE_GOOD_CLOSE)].map((match) => Number(match[1])),
	);
	const remaining = titleText.replace(TITLE_GOOD_CLOSE, "");
	const otherIssues = new Set(
		[...remaining.matchAll(TITLE_ISSUE)].map((match) => Number(match[1])),
	);
	return bodyCloses.filter(
		(number) => !goodCloses.has(number) || otherIssues.has(number),
	);
}

export function titleRefsBodyClosesMessage(numbers = []) {
	const forms = numbers.map((number) => `(closes #${number})`).join(" ");
	return `PR title names ${numbers.map((n) => `#${n}`).join(", ")} while the body closes ${numbers.map((n) => `#${n}`).join(", ")}: name each in the title as ${forms} or change the body to Refs (#6371).`;
}

export function closeKeywordPlacementMessage(missing) {
	const repairs = missing.map((number) => `Closes #${number}.`).join(" ");
	const alternatives = missing.map((number) => `refs #${number}`).join(", ");
	return `Invalid close-keyword placement: GitHub only honours closing keywords in the PR body, never in the title. Add the matching body keyword(s): ${repairs} Alternatively, use ${alternatives} in the title.`;
}

export const COMMIT_CLOSE_KEYWORD_MESSAGE =
	'Unintended close keyword in a commit message: GitHub closes the issue for any "keyword #N" or "keyword: #N" in a commit that reaches master, even when quoted, hedged or negated (#4371). Rephrase the commit so the keyword is not directly followed by the number (for example "refs #N"), or close it in the PR body (a commit trailer alone does not count).';

/**
 * #4371: GitHub also closes on a close keyword in a COMMIT message once the
 * commit reaches the default branch, which no PR-body lint sees. Returns the
 * issues each commit would close that the PR itself does not close: a keyword
 * is fine only when the PR title or a clean (not negated) body keyword names
 * that issue. The PR body is the closes-versus-refs record, so no commit-level
 * form (a trailer, a headline "(closes #N)", a line-leading keyword) is intent
 * by itself: a line-leading keyword also closes inside prose ("...when it\n
 * fixes #7 and similar") and after a negation, and a trailer would let a
 * commit override a body that only refs the issue (#4422 review F1, F4).
 *
 * The scan runs on the RAW message, not markdown-stripped text: no GitHub
 * behaviour proves a fence or backtick shields a keyword in a commit message
 * (a probe needs a scratch repository), and a false positive costs one
 * rephrase where a false negative closes an issue.
 */
export function lintCommitCloseKeywords(commits = [], title = "", body = "") {
	const { issues: bodyIssues, negatedIssues } = parseCloseKeywords(body);
	const intended = new Set([
		...lintCloseKeywordPlacement(title, "").titleIssues,
		...bodyIssues.filter((number) => !negatedIssues.includes(number)),
	]);
	const offenses = [];
	for (const { sha, message } of commits) {
		const flagged = new Set();
		const text = String(message).replace(/\r\n?/g, "\n");
		for (const { number, index } of closeMatches(text)) {
			if (intended.has(number) || flagged.has(number)) continue;
			flagged.add(number);
			const lineStart = text.lastIndexOf("\n", index) + 1;
			const lineEnd = text.indexOf("\n", index);
			offenses.push({
				sha,
				number,
				line: text
					.slice(lineStart, lineEnd === -1 ? undefined : lineEnd)
					.trim(),
			});
		}
	}
	return { valid: offenses.length === 0, offenses };
}

export function commitCloseKeywordErrors(result) {
	if (result.valid) return [];
	return [
		COMMIT_CLOSE_KEYWORD_MESSAGE,
		...result.offenses.map(
			({ sha, number, line }) =>
				`  commit ${String(sha).slice(0, 9)} would close #${number}: ${line}`,
		),
	];
}
