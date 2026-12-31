import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	classifyFiles,
	classifyIssue,
	formatPlan,
	assertNotTruncated,
	duplicateLogins,
	isBot,
	loadLists,
	main,
	orderContributors,
	planContributions,
	setTopLine,
	topContributors,
} from "../../scripts/update-contributors.mjs";

// Recorded `gh pr list` / `gh issue list` / `gh pr view --json files` shapes
// (refs #3772). Recurrence guarded: the hand-run refresh in PR #3773 that
// omitted reporters and docs/tests-only authors and could not be re-run.
const prs = [
	{ number: 3702, author: { login: "LucaBarrella" } },
	{ number: 3369, author: { login: "AngriestBird" } },
	{ number: 3638, author: { login: "app/dependabot" } },
	{ number: 1, author: { login: "apmantza" } },
];
const issues = [
	{
		number: 3693,
		title: "Support X",
		author: { login: "LucaBarrella" },
		labels: [{ name: "enhancement" }],
	},
	{
		number: 3749,
		title: "MCP tools accept unknown arguments silently",
		author: { login: "zjael" },
		labels: [],
	},
	{
		number: 3442,
		title: "nightly drift",
		author: { login: "app/github-actions" },
		labels: [{ name: "nightly-drift" }],
	},
	{ number: 9, title: "Some question", author: { login: "asker" }, labels: [] },
];
const filesByPr = {
	3702: ["clients/a.ts", "tests/a.test.ts"],
	3369: ["AGENTS.md", "tests/b.test.ts"],
};

describe("update-contributors planning", () => {
	it("credits code, reporters, and docs/tests-only PRs; skips owner and bots", () => {
		const plan = planContributions({
			prs,
			issues,
			filesByPr,
			existing: {},
			owner: "apmantza",
		});
		const by = Object.fromEntries(plan.map((p) => [p.login, p]));
		expect(by.LucaBarrella.add).toEqual(["code", "ideas"]);
		expect(by.LucaBarrella.evidence).toEqual({ code: [3702], ideas: [3693] });
		expect(by.AngriestBird.add).toEqual(["doc", "test"]);
		expect(by.zjael.add).toEqual(["bug"]);
		expect(Object.keys(by).sort()).toEqual([
			"AngriestBird",
			"LucaBarrella",
			"zjael",
		]);
	});

	it("is idempotent: a second run over the applied result plans nothing", () => {
		const first = planContributions({
			prs,
			issues,
			filesByPr,
			existing: {},
			owner: "apmantza",
		});
		const existing = Object.fromEntries(first.map((p) => [p.login, p.add]));
		const second = planContributions({
			prs,
			issues,
			filesByPr,
			existing,
			owner: "apmantza",
		});
		expect(second).toEqual([]);
		expect(formatPlan(second)).toContain("up to date");
	});

	it("only adds missing types to an existing entry, case-insensitively", () => {
		const plan = planContributions({
			prs,
			issues,
			filesByPr,
			existing: { lucabarrella: ["code"] },
			owner: "apmantza",
		});
		const luca = plan.find((p) => p.login === "LucaBarrella");
		expect(luca).toMatchObject({ isNew: false, add: ["ideas"] });
	});
});

describe("update-contributors classification", () => {
	it("maps changed files to code, doc, test", () => {
		expect(classifyFiles(["docs/x.md"])).toEqual(["doc"]);
		expect(classifyFiles(["tests/x.test.ts"])).toEqual(["test"]);
		expect(classifyFiles(["README.md", "tests/x.test.ts"])).toEqual([
			"doc",
			"test",
		]);
		expect(classifyFiles(["README.md", "clients/x.ts"])).toEqual(["code"]);
	});

	it("labels win, then titles; drift and duplicates earn nothing", () => {
		expect(classifyIssue({ title: "x", labels: [{ name: "bug" }] })).toBe(
			"bug",
		);
		expect(classifyIssue({ title: "Bug: thing", labels: [] })).toBe("bug");
		expect(classifyIssue({ title: "Add Expert LSP", labels: [] })).toBe(
			"ideas",
		);
		expect(
			classifyIssue({
				title: "crash on start",
				labels: [{ name: "duplicate" }],
			}),
		).toBeNull();
		expect(classifyIssue({ title: "hello", labels: [] })).toBeNull();
	});

	it("recognises bot logins", () => {
		expect(isBot("app/dependabot")).toBe(true);
		expect(isBot("renovate[bot]")).toBe(true);
		expect(isBot("LucaBarrella")).toBe(false);
		expect(isBot("anyone", true)).toBe(true);
	});

	// Recurrence: the first bot regex ended in (\\b|$), so human logins that merely
	// start with a bot name were dropped from the credit list (review of #3773).
	it("keeps human logins that start with a bot name", () => {
		for (const login of [
			"claude-fan",
			"copilot-jones",
			"codecov-user",
			"renovate-x",
			"github-actions-fan",
		]) {
			expect(isBot(login)).toBe(false);
		}
	});

	// Recurrence: repo-specific words in the bug regex made docs/UX questions count as bugs.
	it("does not classify generic titles as bugs", () => {
		expect(
			classifyIssue({ title: "Question about reference docs", labels: [] }),
		).toBeNull();
		expect(
			classifyIssue({ title: "Make error messages clearer", labels: [] }),
		).toBe("ideas");
		expect(classifyIssue({ title: "Add fix for error", labels: [] })).toBe(
			"ideas",
		);
		expect(
			classifyIssue({ title: "Multiple failures on start", labels: [] }),
		).toBe("bug");
	});

	// Recurrence: a gh list truncated at --limit silently dropped contributors.
	it("refuses a list that came back at the limit", () => {
		expect(() => assertNotTruncated([1, 2, 3], "issues", 3)).toThrow(
			/truncated/,
		);
		expect(assertNotTruncated([1, 2], "issues", 3)).toEqual([1, 2]);
	});

	// Recurrence: assertNotTruncated existed but main() never called it (verify of #3773).
	it("loadLists refuses a full-limit gh result for either list", () => {
		const full = Array.from({ length: 5000 }, (_, i) => ({ number: i }));
		expect(() => loadLists((a) => (a[0] === "pr" ? full : []), "o/r")).toThrow(
			/merged PRs/,
		);
		expect(() =>
			loadLists((a) => (a[0] === "issue" ? full : []), "o/r"),
		).toThrow(/issues/);
		expect(loadLists(() => [], "o/r")).toEqual({ prs: [], issues: [] });
	});

	// Recurrence: a planner that ignored gh's author.is_bot stayed green (verify of #3773).
	it("plans nothing for an author gh marks as a bot", () => {
		const plan = planContributions({
			prs: [{ number: 1, author: { login: "x-robot", is_bot: true } }],
			issues: [
				{
					number: 2,
					title: "Bug: crash",
					labels: [],
					author: { login: "x-robot", is_bot: true },
				},
			],
			filesByPr: { 1: ["clients/a.ts"] },
			existing: {},
			owner: "apmantza",
		});
		expect(plan).toEqual([]);
	});
});

// Recurrence guarded: the README listed 274 people in the order they were added,
// so a new run never moved anyone.
const by = (login: string, n: number) =>
	Array.from({ length: n }, (_, i) => ({
		number: i,
		title: "hello",
		labels: [],
		author: { login },
	}));
const people = (...logins: string[]) => logins.map((login) => ({ login }));
const logins = (list: { login: string }[]) => list.map((c) => c.login);

describe("update-contributors ordering", () => {
	it("drops the owner, then orders by merged PRs, issues and today's order", () => {
		const input = people(
			"zero1",
			"issues",
			"one",
			"two",
			"zero2",
			"Owner",
			"tie",
		);
		const ordered = orderContributors(input, {
			prs: [...by("TWO", 2), ...by("one", 1), ...by("tie", 1)],
			issues: [...by("Issues", 3), ...by("tie", 1)],
			owner: "owner",
		});
		expect(logins(ordered)).toEqual([
			"two",
			"tie",
			"one",
			"issues",
			"zero1",
			"zero2",
		]);
		expect(input[0].login).toBe("zero1");
	});

	it("keeps every entry, duplicates included, and reports the duplicates", () => {
		const input = people("a", "B", "b", "c");
		const ordered = orderContributors(input, {
			prs: by("c", 1),
			issues: [],
			owner: "o",
		});
		expect(logins(ordered)).toEqual(["c", "a", "B", "b"]);
		expect(duplicateLogins(input)).toEqual(["b"]);
		expect(duplicateLogins(people("a", "b"))).toEqual([]);
	});

	it("names the five top PR authors without the owner and bots", () => {
		const prs = [
			...by("Owner", 9),
			...by("app/dependabot", 8),
			{ author: { login: "robot", is_bot: true } },
			...by("e", 1),
			...by("d", 1),
			...by("c", 1),
			...by("b", 1),
			...by("a", 3),
			...by("z", 1),
		];
		const top = topContributors({
			prs,
			issues: [...by("z", 1), ...by("onlyissues", 5)],
			owner: "owner",
		});
		expect(top.map((t) => [t.login, t.count])).toEqual([
			["a", 3],
			["z", 1],
			["b", 1],
			["c", 1],
			["d", 1],
		]);
	});

	it("names both markers when the README lacks one", () => {
		const start = "<!-- TOP-CONTRIBUTORS:START -->";
		const end = "<!-- TOP-CONTRIBUTORS:END -->";
		for (const readme of ["x", start, end, `${end}\n${start}`]) {
			expect(() => setTopLine(readme, "line")).toThrow(
				/TOP-CONTRIBUTORS:START.*TOP-CONTRIBUTORS:END/,
			);
		}
		expect(setTopLine(`a\n${start}\nold\n${end}\nb`, "new $&")).toBe(
			`a\n${start}\nnew $&\n${end}\nb`,
		);
	});
});

describe("update-contributors main", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true });
	});
	const rcText = (names: string[]) =>
		`${JSON.stringify(
			{
				projectOwner: "owner",
				projectName: "p",
				contributors: names.map((login) => ({
					login,
					contributions: ["code"],
				})),
			},
			null,
			2,
		)}\n`;
	function repo(readme: string) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-contrib-"));
		dirs.push(dir);
		const rc = path.join(dir, ".all-contributorsrc");
		const md = path.join(dir, "README.md");
		fs.writeFileSync(rc, rcText(["low", "owner"]));
		fs.writeFileSync(md, readme);
		const calls: string[][] = [];
		// The process boundary: `gh` answers and the all-contributors CLI.
		const deps = {
			dir,
			log: () => {},
			run: (args: string[]) => {
				if (args[1] === "view") return { files: [{ path: "clients/a.ts" }] };
				return args[0] === "pr"
					? [
							{ number: 1, author: { login: "new" } },
							{ number: 2, author: { login: "new" } },
							{ number: 3, author: { login: "low" } },
							{ number: 4, author: { login: "Owner" } },
						]
					: [];
			},
			cli: (args: string[]) => {
				calls.push(args);
				if (args[0] !== "add") return;
				const json = JSON.parse(fs.readFileSync(rc, "utf8"));
				json.contributors.push({ login: args[1], contributions: ["code"] });
				fs.writeFileSync(rc, `${JSON.stringify(json, null, 2)}\n`);
			},
		};
		const read = () => [
			fs.readFileSync(rc, "utf8"),
			fs.readFileSync(md, "utf8"),
		];
		return { deps, calls, read, rc };
	}
	const marked =
		"<!-- TOP-CONTRIBUTORS:START -->\n<!-- TOP-CONTRIBUTORS:END -->\n";

	it("sorts after the adds, writes the top line, and a second run changes nothing", () => {
		const { deps, calls, read, rc } = repo(marked);
		main([], deps);
		const first = read();
		expect(first[0]).toBe(rcText(["new", "low"]));
		expect(first[1]).toContain(
			"Most merged pull requests: [new](https://github.com/new) (2), [low](https://github.com/low) (1)",
		);
		expect(calls.map((c) => c[0])).toEqual(["add", "generate"]);
		const before = fs.statSync(rc, { bigint: true }).mtimeNs;
		main([], deps);
		expect(read()).toEqual(first);
		expect(fs.statSync(rc, { bigint: true }).mtimeNs).toBe(before);
	});

	it("drops an owner listed last when the plan is empty, and never adds it back", () => {
		const { deps, calls, read, rc } = repo(marked);
		fs.writeFileSync(rc, rcText(["new", "low", "Owner"]));
		main([], deps);
		expect(calls).toEqual([["generate"]]);
		expect(read()[0]).toBe(rcText(["new", "low"]));
	});

	it("reorders a list of unchanged length and reports its duplicates", () => {
		const { deps, read, rc } = repo(marked);
		fs.writeFileSync(rc, rcText(["low", "new", "new"]));
		const lines: string[] = [];
		main([], { ...deps, log: (line: string) => lines.push(line) });
		expect(read()[0]).toBe(rcText(["new", "new", "low"]));
		expect(lines).toContain("duplicate logins (kept): new");
	});

	it("--dry-run writes nothing and runs no CLI", () => {
		const { deps, calls, read } = repo(marked);
		const before = read();
		main(["--dry-run"], deps);
		expect(read()).toEqual(before);
		expect(calls).toEqual([]);
	});

	it("--dry-run reports a new order when nobody is added", () => {
		const { deps, rc } = repo(marked);
		const preview = (logins: string[]) => {
			fs.writeFileSync(rc, rcText(logins));
			const lines: string[] = [];
			main(["--dry-run"], {
				...deps,
				log: (line: string) => lines.push(line),
			});
			return lines.some((line) => line.includes("list order changes"));
		};
		expect(preview(["low", "new"])).toBe(true);
		expect(preview(["new", "low", "Owner"])).toBe(true);
		expect(preview(["new", "low"])).toBe(false);
	});

	it("fails on missing markers before anything is written", () => {
		const { deps, calls, read } = repo("no markers\n");
		const before = read();
		expect(() => main([], deps)).toThrow(/TOP-CONTRIBUTORS:START/);
		expect(read()).toEqual(before);
		expect(calls).toEqual([]);
	});
});
