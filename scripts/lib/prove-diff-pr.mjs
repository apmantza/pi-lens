/**
 * What the pull request says about itself, for scripts/prove-diff.mjs (#6254).
 *
 * Red-first proof (revert the source, keep the tests, expect them to fail) is
 * the right check for a bug fix and the wrong one for a test-only change, a
 * refactor or a fold, whose changed tests are meant to pass on both sides. This
 * module answers two questions from the PR's own metadata:
 *
 *   - Is it judged? A PR is judged unless it is KNOWN not to be a bug fix. The
 *     known-good non-fix is a conventional title type other than `fix`
 *     (`feat`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`) on a PR whose
 *     body closes no issue labelled `bug`. A `fix` title, a closed bug, a title
 *     of any other form, and every metadata read that fails are judged: a
 *     gate that cannot tell what it is judging judges (principles, "Gates fail
 *     closed on what they do not recognize").
 *   - Which still-passing test files does the body declare as controls? One
 *     strict line form, below; anything else is not a control.
 *
 * The title, the body and the closing-issue labels are read through
 * scripts/check-pr-body.mjs, which owns the live-body fetch and the bug-label
 * read the Detection lint uses, so "closes a bug" has one definition.
 */
import { readFileSync } from "node:fs";
import { fetchLivePrBody, resolveBugClosing } from "../check-pr-body.mjs";
import { blankMarkdownRegions } from "./markdown-lexer.mjs";

/** The reason floor `--accept` uses too (scripts/prove-diff.mjs). */
export const REASON_MIN_CHARS = 8;

/**
 * The conventional types a title may carry and still be a known non-fix. The
 * list is what `scripts/check-pr-title.mjs` admits, minus `fix`.
 */
const NON_FIX_TITLE =
	/^\s*(?<type>feat|chore|docs|refactor|test|ci|perf)(?:\([^)\n]*\))?:\s/i;
const FIX_TITLE = /^\s*fix/i;

/**
 * The control line, the only form: `Control: <test file>: <reason>`, as
 * `.github/PULL_REQUEST_TEMPLATE.md` writes it. The line may sit in a list
 * (`-`, `*`, `+`) and the file may be in backticks. The file is a repo-relative
 * `tests/**\/*.test.ts` path, and the reason has `REASON_MIN_CHARS` characters
 * and a letter. A `Control:` line of any other shape is `malformed`.
 */
const CONTROL_PREFIX = /^[ \t]*(?:[-*+][ \t]+)?Control:(?<rest>.*)$/;
const CONTROL_FORM =
	/^[ \t]+`?(?<file>tests\/[A-Za-z0-9_./-]+\.test\.ts)`?:[ \t]+(?<reason>\S.*)$/;

/** The syntax, as the report quotes it beside a control that did not parse. */
export const CONTROL_SYNTAX = "Control: <test file>: <reason of 8+ characters>";

/**
 * The controls a PR body declares. Fenced and indented code, and HTML comments,
 * hold examples, not declarations, so they are blanked first. `controls` maps a
 * test file to its reason (the first line for a file wins); `malformed` lists
 * each `Control:` line that is not the form.
 */
export function parseControls(body) {
	const text = blankMarkdownRegions(String(body ?? ""), {
		code: "blocks",
		html: "comments",
	});
	const controls = new Map();
	const malformed = [];
	for (const line of text.split(/\r?\n/)) {
		const prefix = CONTROL_PREFIX.exec(line);
		if (!prefix) continue;
		const form = CONTROL_FORM.exec(prefix.groups.rest);
		const reason = form?.groups.reason.trim() ?? "";
		if (!form || reason.length < REASON_MIN_CHARS || !/\p{L}/u.test(reason)) {
			malformed.push(line.trim());
			continue;
		}
		if (!controls.has(form.groups.file)) controls.set(form.groups.file, reason);
	}
	return { controls, malformed };
}

const judged = (via, reason) => ({ judged: true, via, reason });

/**
 * How a PR is judged, from its title and whether its body closes a bug.
 * `bugClosing` is `true`, `false`, or `null` when the labels could not be read.
 */
export function classifyPr({ title, bugClosing }) {
	if (typeof title !== "string" || title.trim() === "")
		return judged("undetermined", "the PR has no title to read");
	if (FIX_TITLE.test(title))
		return judged("title", 'the title starts with "fix"');
	if (bugClosing === true)
		return judged("closes_bug", "the body closes an issue labelled bug");
	const type = NON_FIX_TITLE.exec(title)?.groups.type.toLowerCase();
	if (!type)
		return judged(
			"undetermined",
			"the title is not a conventional type this check recognizes",
		);
	if (bugClosing === null)
		return judged(
			"undetermined",
			"the labels of the closed issues could not be read",
		);
	return {
		judged: false,
		via: "not_a_fix",
		reason: `the title type is "${type}" and the body closes no issue labelled bug`,
	};
}

/** A judged PR whose metadata could not be read. */
function undetermined(reason) {
	return {
		...judged("undetermined", reason),
		source: "none",
		controls: new Map(),
		malformed: [],
	};
}

/**
 * Read the PR this run is for: from the `pull_request` event payload the CI job
 * carries (`GITHUB_EVENT_PATH`), the live title and body when the API answers
 * (a re-run replays the original payload, so a body edited since lists its
 * controls only live), and the labels of the issues the body closes. Never
 * throws: any read that fails leaves the PR judged, with the reason recorded.
 *
 * @returns {Promise<{judged: boolean, via: string, reason: string,
 *   source: "live" | "payload" | "none", controls: Map<string, string>,
 *   malformed: string[]}>}
 */
export async function readPrContext({
	eventPath = process.env.GITHUB_EVENT_PATH,
	fetchImpl = globalThis.fetch,
	warn = (message) => console.error(message),
} = {}) {
	try {
		if (!eventPath)
			return undetermined("no pull_request event: not a CI pull request run");
		let pr;
		try {
			pr = JSON.parse(readFileSync(eventPath, "utf8"))?.pull_request;
		} catch (error) {
			return undetermined(
				`the event payload is unreadable (${error instanceof Error ? error.message : error})`,
			);
		}
		if (!pr || !Number.isInteger(pr.number))
			return undetermined("the event payload holds no pull request");
		let { title } = pr;
		let body = typeof pr.body === "string" ? pr.body : "";
		let source = "payload";
		try {
			const live = await fetchLivePrBody(pr, fetchImpl);
			title = live.title ?? title;
			body = live.body;
			source = "live";
		} catch (error) {
			warn(
				`prove-diff: warning: could not fetch the live PR (${error instanceof Error ? error.message : error}); reading the event payload`,
			);
		}
		const bugClosing = FIX_TITLE.test(title ?? "")
			? null
			: await resolveBugClosing(body, fetchImpl).catch(() => null);
		return {
			...classifyPr({ title, bugClosing }),
			source,
			...parseControls(body),
		};
	} catch (error) {
		return undetermined(
			`reading the PR failed (${error instanceof Error ? error.message : error})`,
		);
	}
}
