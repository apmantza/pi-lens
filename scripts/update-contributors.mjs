#!/usr/bin/env node
// Refresh .all-contributorsrc + the README table from GitHub (closes #3772).
//
// Population: merged-PR authors (code; doc/test when every changed file is
// docs/tests) and issue authors (bug for bug-labelled or bug-shaped titles,
// ideas for feature/enhancement). The owner and bots are excluded. Only adds
// types, never removes, so a second run is a no-op. It also orders the list
// (merged PRs, issues opened, previous order), keeps the owner out of it and
// writes the top contributors line between the README's TOP-CONTRIBUTORS markers.
//
// Usage: node scripts/update-contributors.mjs [--dry-run]
//   --dry-run  print the planned changes and the top line; write nothing.
// The logic is exported and tested (tests/scripts/update-contributors.test.ts)
// with recorded gh JSON; main() takes gh and all-contributors-cli as arguments.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";

const BOT_LOGIN = /^app\/|\[bot\]$/;
const DOC_FILE = /^(docs\/|\.changelog\/)|(^|\/)[^/]*\.(md|mdx)$/i;
const TEST_FILE = /^tests\/|(^|\/)[^/]*\.(test|spec)\.[cm]?[jt]sx?$/i;
const BUG_TITLE =
	/\b(bug|crash(es)?|error|fail(s|ed|ures?)?|broken|collision|ignores?|kills?|false positives?|leak(s|age)?|stale|wrong|silently|corrupts?|uncaught|blind write)\b/i;
const IDEAS_TITLE =
	/^(add|allow|support|optional|separate|per-|condense|make|inherit|feature|request|proposal)\b|\b(opt-out|denylist)\b/i;

/** gh marks bot authors with `is_bot`; the login patterns cover `app/x` and `x[bot]`. */
export function isBot(login, isBotFlag = false) {
	return isBotFlag === true || BOT_LOGIN.test(login);
}

/** Types earned by one merged PR from its changed file paths. */
export function classifyFiles(paths) {
	if (paths.length === 0) return ["code"];
	if (paths.every((p) => DOC_FILE.test(p) || TEST_FILE.test(p))) {
		const types = [];
		if (paths.some((p) => DOC_FILE.test(p))) types.push("doc");
		if (paths.some((p) => TEST_FILE.test(p))) types.push("test");
		return types;
	}
	return ["code"];
}

/** bug / ideas / null for one issue; labels win, then the title. */
export function classifyIssue({ title = "", labels = [] }) {
	const names = labels.map((l) => (typeof l === "string" ? l : l.name));
	if (names.includes("bug")) return "bug";
	if (names.includes("enhancement") || names.includes("feature"))
		return "ideas";
	if (names.some((n) => /^(nightly-drift|duplicate)$/.test(n))) return null;
	if (/^(bug|fix)\b/i.test(title)) return "bug";
	if (IDEAS_TITLE.test(title)) return "ideas";
	if (BUG_TITLE.test(title)) return "bug";
	return null;
}

/**
 * @param {{prs: {number:number,author:{login:string}}[], issues: {number:number,title:string,author:{login:string},labels:unknown[]}[],
 *   filesByPr: Record<number,string[]>, existing: Record<string,string[]>, owner: string}} input
 * @returns {{login:string,isNew:boolean,add:string[],evidence:Record<string,number[]>}[]}
 */
export function planContributions({ prs, issues, filesByPr, existing, owner }) {
	const skip = (login, author) =>
		!login ||
		login.toLowerCase() === owner.toLowerCase() ||
		isBot(login, author?.is_bot);
	const earned = new Map();
	const earn = (login, type, n) => {
		const e = earned.get(login) ?? {};
		(e[type] ??= []).push(n);
		earned.set(login, e);
	};
	for (const pr of prs) {
		const login = pr.author?.login;
		if (skip(login, pr.author)) continue;
		for (const t of classifyFiles(filesByPr[pr.number] ?? []))
			earn(login, t, pr.number);
	}
	for (const is of issues) {
		const login = is.author?.login;
		if (skip(login, is.author)) continue;
		const t = classifyIssue(is);
		if (t) earn(login, t, is.number);
	}
	const order = ["code", "doc", "test", "bug", "ideas"];
	const have = new Map(
		Object.entries(existing).map(([l, t]) => [l.toLowerCase(), t]),
	);
	const plan = [];
	for (const [login, evidence] of earned) {
		const current = have.get(login.toLowerCase());
		const add = order.filter(
			(t) => evidence[t] && !(current ?? []).includes(t),
		);
		if (add.length === 0) continue;
		plan.push({ login, isNew: !current, add, evidence });
	}
	return plan;
}

export function formatPlan(plan) {
	if (plan.length === 0) return "all-contributors is up to date (no changes)";
	return plan
		.map(
			(p) =>
				`${p.isNew ? "add   " : "update"} ${p.login}: ` +
				p.add.map((t) => `${t} (#${p.evidence[t].join(", #")})`).join("; "),
		)
		.join("\n");
}

/** Items per author login, compared without letter case. */
function countByLogin(items) {
	const counts = new Map();
	for (const { author } of items) {
		const key = author?.login?.toLowerCase();
		if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/**
 * A sorted copy without the owner: merged PRs, issues opened, then the order
 * given (the sort is stable). The owner is the one entry ever dropped.
 */
export function orderContributors(contributors, { prs, issues, owner }) {
	const merged = countByLogin(prs);
	const opened = countByLogin(issues);
	const rank = ({ login }) => {
		const key = login.toLowerCase();
		return [merged.get(key) ?? 0, opened.get(key) ?? 0];
	};
	const others = contributors.filter(
		(c) => c.login.toLowerCase() !== owner.toLowerCase(),
	);
	return others.sort((a, b) => {
		const x = rank(a);
		const y = rank(b);
		return y[0] - x[0] || y[1] - x[1];
	});
}

/** Logins listed more than once (lower case). */
export function duplicateLogins(contributors) {
	const logins = contributors.map((c) => c.login.toLowerCase());
	return [...new Set(logins.filter((l, i) => logins.indexOf(l) !== i))];
}

/** The people with the most merged PRs, without the owner and bots. */
export function topContributors({ prs, issues, owner }, size = 5) {
	const merged = countByLogin(prs);
	const opened = countByLogin(issues);
	const people = new Map();
	for (const { author } of prs) {
		const login = author?.login;
		if (!login || isBot(login, author.is_bot)) continue;
		const key = login.toLowerCase();
		if (key === owner.toLowerCase()) continue;
		people.set(key, { login, count: merged.get(key) });
	}
	return [...people]
		.sort(
			([a, x], [b, y]) =>
				y.count - x.count ||
				(opened.get(b) ?? 0) - (opened.get(a) ?? 0) ||
				a.localeCompare(b),
		)
		.slice(0, size)
		.map(([, person]) => person);
}

export function formatTopContributors(top) {
	const links = top.map(
		({ login, count }) => `[${login}](https://github.com/${login}) (${count})`,
	);
	return `Most merged pull requests: ${links.join(", ")}`;
}

const TOP_START = "<!-- TOP-CONTRIBUTORS:START -->";
const TOP_END = "<!-- TOP-CONTRIBUTORS:END -->";

/** Replace what sits between the two markers; they stay outside the generated list. */
export function setTopLine(readme, line) {
	const start = readme.indexOf(TOP_START);
	const end = readme.indexOf(TOP_END);
	if (start === -1 || end < start) {
		throw new Error(`README.md needs ${TOP_START} followed by ${TOP_END}`);
	}
	return `${readme.slice(0, start + TOP_START.length)}\n${line}\n${readme.slice(end)}`;
}

const LIST_LIMIT = 5000;

/** A list that comes back exactly at the limit may be truncated; refuse to plan from it. */
export function assertNotTruncated(list, what, limit = LIST_LIMIT) {
	if (list.length >= limit) {
		throw new Error(
			`gh returned ${list.length} ${what} (limit ${limit}); the list may be truncated, raise the limit`,
		);
	}
	return list;
}

function gh(args) {
	return JSON.parse(
		execFileSync("gh", args, {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		}),
	);
}

/** Both gh lists, each refused when it comes back at the limit. `run` is gh (injectable). */
export function loadLists(run, repo) {
	const prs = assertNotTruncated(
		run([
			"pr",
			"list",
			"-R",
			repo,
			"--state",
			"merged",
			"--limit",
			String(LIST_LIMIT),
			"--json",
			"author,number",
		]),
		"merged PRs",
	);
	const issues = assertNotTruncated(
		run([
			"issue",
			"list",
			"-R",
			repo,
			"--state",
			"all",
			"--limit",
			String(LIST_LIMIT),
			"--json",
			"author,number,title,labels",
		]),
		"issues",
	);
	return { prs, issues };
}

function allContributors(args, dir) {
	execFileSync("npx", ["--yes", "all-contributors-cli", ...args], {
		cwd: dir,
		stdio: "inherit",
	});
}

export function main(
	argv,
	{ dir = ".", run = gh, cli = allContributors, log = console.log } = {},
) {
	const dry = argv.includes("--dry-run");
	const rcPath = join(dir, ".all-contributorsrc");
	const readmePath = join(dir, "README.md");
	const readRc = () => JSON.parse(readFileSync(rcPath, "utf8"));
	const rc = readRc();
	// Fail on missing markers before anything is read from GitHub or written.
	setTopLine(readFileSync(readmePath, "utf8"), "");
	const repo = `${rc.projectOwner}/${rc.projectName}`;
	const existing = Object.fromEntries(
		rc.contributors.map((c) => [c.login, c.contributions]),
	);
	const { prs, issues } = loadLists(run, repo);
	const filesByPr = {};
	for (const pr of prs) {
		const login = pr.author?.login;
		if (!login || isBot(login, pr.author?.is_bot) || login === rc.projectOwner)
			continue;
		filesByPr[pr.number] = run([
			"pr",
			"view",
			String(pr.number),
			"-R",
			repo,
			"--json",
			"files",
		]).files.map((f) => f.path);
	}
	const counted = { prs, issues, owner: rc.projectOwner };
	// The new list, or null when its entries and order stay as they are.
	const reordered = (list) => {
		const ordered = orderContributors(list, counted);
		return ordered.length === list.length &&
			ordered.every((c, i) => c === list[i])
			? null
			: ordered;
	};
	const plan = planContributions({ ...counted, filesByPr, existing });
	log(formatPlan(plan));
	const duplicates = duplicateLogins(rc.contributors);
	if (duplicates.length > 0)
		log(`duplicate logins (kept): ${duplicates.join(", ")}`);
	const top = formatTopContributors(topContributors(counted));
	if (dry) {
		if (reordered(rc.contributors))
			log("the list order changes (the owner is never listed)");
		log(top);
		return;
	}
	for (const p of plan) cli(["add", p.login, p.add.join(",")], dir);
	// Read again: each add rewrote the file and appended new people.
	const next = readRc();
	const ordered = reordered(next.contributors);
	if (ordered) {
		writeFileSync(
			rcPath,
			`${JSON.stringify({ ...next, contributors: ordered }, null, 2)}\n`,
		);
	}
	cli(["generate"], dir);
	const readme = readFileSync(readmePath, "utf8");
	const updated = setTopLine(readme, top);
	if (updated !== readme) writeFileSync(readmePath, updated);
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2));
}
