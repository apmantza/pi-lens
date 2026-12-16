import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyPr,
	CONTROL_SYNTAX,
	parseControls,
	readPrContext,
} from "../../scripts/lib/prove-diff-pr.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";

// #6254: how prove-diff decides a PR is judged and which still-passing files
// its body declares as controls. The CLI cases over a fixture repo are in
// tests/scripts/prove-diff.test.ts; these are the spellings and the API reads.
// The one double is `fetch`, the network boundary: a real `Response` per route.

const cleanups: (() => void)[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const REASON = "guards the unchanged path against the refactor";

describe("classifyPr: judged unless known not to be a bug fix", () => {
	// Recurrence (#6254): 19 of the last 40 merged PRs read red; the test-only and
	// governance PRs among them had no defect to prove.
	it.each(["feat", "chore", "docs", "refactor", "test", "ci", "perf"])(
		"a `%s` title that closes no bug is not judged",
		(type) => {
			for (const title of [
				`${type}: a change (refs #1)`,
				`${type}(scope): a change (refs #1)`,
				`  ${type.toUpperCase()}(scope): a change`,
			])
				expect(classifyPr({ title, bugClosing: false })).toMatchObject({
					judged: false,
					via: "not_a_fix",
				});
		},
	);

	it.each([
		["fix: x", "fix: x"],
		["fix(scope): x", "fix(scope): x"],
		["Fix the thing", "Fix the thing"],
		["a longer word that starts fix", "fixes the thing"],
	])("a title that starts with fix is judged: %s", (_, title) => {
		for (const bugClosing of [true, false, null])
			expect(classifyPr({ title, bugClosing })).toMatchObject({
				judged: true,
				via: "title",
			});
	});

	it("a non-fix title that closes an issue labelled bug is judged", () => {
		expect(
			classifyPr({ title: "refactor: x", bugClosing: true }),
		).toMatchObject({ judged: true, via: "closes_bug" });
	});

	// Gates fail closed: only the known non-fix types are skipped, and a closing
	// issue whose label was not read leaves the PR judged.
	it.each([
		["no title", undefined, false],
		["an empty title", "  ", false],
		["no conventional prefix", "Update the thing", false],
		["a type this check does not know", "build: the thing", false],
		["a breaking-change bang", "feat!: the thing", false],
		["a missing space after the colon", "test:the thing", false],
		["an unterminated scope", "test(scope: the thing", false],
		["a type that merely contains a known one", "contest: the thing", false],
		["a known type but unreadable labels", "docs: the thing", null],
	])("%s is judged, via `undetermined`", (_, title, bugClosing) => {
		expect(classifyPr({ title, bugClosing })).toMatchObject({
			judged: true,
			via: "undetermined",
		});
	});
});

describe("parseControls: one strict line form", () => {
	const parse = (body: string) => parseControls(body);

	it.each([
		["plain", `Control: tests/a.test.ts: ${REASON}`],
		["backticked file", `Control: \`tests/a.test.ts\`: ${REASON}`],
		["dash list item", `- Control: tests/a.test.ts: ${REASON}`],
		["star list item", `* Control: tests/a.test.ts: ${REASON}`],
		["indented list item", `  - Control: tests/a.test.ts: ${REASON}`],
		["extra spaces", `Control:   tests/a.test.ts:   ${REASON}  `],
		["nested path", `Control: tests/clients/lsp/a-b_c.1.test.ts: ${REASON}`],
	])("admits %s", (_, line) => {
		const { controls, malformed } = parse(`Intro.\n\n${line}\n\nOutro.`);
		expect(malformed).toEqual([]);
		expect([...controls.values()]).toEqual([REASON]);
	});

	it("admits a CRLF body and several controls, the first line for a file wins", () => {
		const body = [
			`Control: tests/a.test.ts: ${REASON}`,
			`Control: tests/b.test.ts: a second reason that is long enough`,
			`Control: tests/a.test.ts: a later line for the same file`,
		].join("\r\n");
		const { controls, malformed } = parse(body);
		expect(malformed).toEqual([]);
		expect([...controls]).toEqual([
			["tests/a.test.ts", REASON],
			["tests/b.test.ts", "a second reason that is long enough"],
		]);
	});

	// Each of these once looked like a control to a reader; none is the form.
	it.each([
		["no reason", "Control: tests/a.test.ts:"],
		["no reason after a space", "Control: tests/a.test.ts: "],
		["a reason of 7 characters", "Control: tests/a.test.ts: seven.."],
		["a reason with no letter", "Control: tests/a.test.ts: 12345678"],
		["a placeholder reason", "Control: tests/a.test.ts: n/a"],
		["a parenthesised reason", `Control: tests/a.test.ts (${REASON})`],
		["no colon", `Control: tests/a.test.ts ${REASON}`],
		["a dash separator", `Control: tests/a.test.ts - ${REASON}`],
		["a dot-slash path", `Control: ./tests/a.test.ts: ${REASON}`],
		["an absolute path", `Control: /tests/a.test.ts: ${REASON}`],
		["a path outside tests/", `Control: scripts/a.test.ts: ${REASON}`],
		["a file that is not a test", `Control: tests/a.mjs: ${REASON}`],
		["no file", `Control: ${REASON}`],
		["two files", `Control: tests/a.test.ts, tests/b.test.ts: ${REASON}`],
		["a glob", `Control: tests/*.test.ts: ${REASON}`],
		// Spellings the form was not written for (principles, "Gates fail closed").
		["a link around the file", `Control: [tests/a.test.ts](x): ${REASON}`],
		["a no-break space after the colon", `Control: tests/a.test.ts: ${REASON}`],
		[
			"a path that goes on past the file",
			`Control: tests/a.test.ts/x: ${REASON}`,
		],
	])("refuses %s, and names the line as malformed", (_, line) => {
		const { controls, malformed } = parse(line);
		expect(controls.size).toBe(0);
		expect(malformed).toEqual([line.trim()]);
	});

	// Not a control and not even a malformed one: the line is not the keyword.
	it.each([
		["a plural", `Controls: tests/a.test.ts: ${REASON}`],
		["lower case", `control: tests/a.test.ts: ${REASON}`],
		["a bold keyword", `**Control:** tests/a.test.ts: ${REASON}`],
		["a controls row", `Controls row: tests/a.test.ts: ${REASON}`],
		[
			"prose that mentions the keyword",
			`See Control: tests/a.test.ts: ${REASON}`,
		],
		["a table row", `| Control: tests/a.test.ts: ${REASON} |`],
		["a full-width colon", `Control： tests/a.test.ts: ${REASON}`],
		[
			"a zero-width space in the keyword",
			`Con​trol: tests/a.test.ts: ${REASON}`,
		],
	])("reads %s as no control line at all", (_, line) => {
		expect(parse(line)).toEqual({ controls: new Map(), malformed: [] });
	});

	// Recurrence: an example in the PR body (this one's own documentation of the
	// form) must not excuse a file. Code, comments and quotes hold examples.
	it.each([
		["a fenced block", `\`\`\`\nControl: tests/a.test.ts: ${REASON}\n\`\`\``],
		["a tilde fence", `~~~\nControl: tests/a.test.ts: ${REASON}\n~~~`],
		[
			"an indented code block",
			`Text.\n\n    Control: tests/a.test.ts: ${REASON}\n`,
		],
		["an HTML comment", `<!--\nControl: tests/a.test.ts: ${REASON}\n-->`],
		["a block quote", `> Control: tests/a.test.ts: ${REASON}`],
	])("ignores a line in %s", (_, body) => {
		expect(parse(body)).toEqual({ controls: new Map(), malformed: [] });
	});

	it("the syntax the report quotes is the syntax the parser admits", () => {
		const line = CONTROL_SYNTAX.replace(
			"<test file>",
			"tests/a.test.ts",
		).replace("<reason of 8+ characters>", "eight chars");
		expect(parse(line).controls.get("tests/a.test.ts")).toBe("eight chars");
	});

	// Recurrence: the template documents `Control: <file>: <reason>`; if it stops
	// naming the form the parser admits, authors write one the check refuses.
	it("the PR template names the form", () => {
		const template = fs.readFileSync(
			path.resolve(".github/PULL_REQUEST_TEMPLATE.md"),
			"utf8",
		);
		expect(template).toContain("`Control: <file>: <reason>`");
	});
});

describe("readPrContext: the event payload, then the API", () => {
	const PR = { number: 7, title: "chore: tidy", body: "" };

	function eventFile(pull_request: unknown) {
		const env = setupTestEnvironment("pi-lens-prove-pr-test-");
		cleanups.push(env.cleanup);
		const file = path.join(env.tmpDir, "event.json");
		fs.writeFileSync(file, JSON.stringify({ pull_request }));
		return file;
	}

	/** A GitHub API double: a route is a status and a JSON body, or an Error. */
	function api(routes: Record<string, [number, unknown] | Error>) {
		vi.stubEnv("GITHUB_TOKEN", "ghs_test");
		vi.stubEnv("GITHUB_API_URL", "https://api.example.test");
		vi.stubEnv("GITHUB_REPOSITORY", "o/r");
		const asked: string[] = [];
		const fetchImpl = (async (url: string) => {
			const route = url.replace("https://api.example.test/repos/o/r", "");
			asked.push(route);
			const answer = routes[route];
			if (!answer) return new Response("{}", { status: 404 });
			if (answer instanceof Error) throw answer;
			return new Response(JSON.stringify(answer[1]), { status: answer[0] });
		}) as typeof fetch;
		return { fetchImpl, asked };
	}
	const issue = (...labels: string[]): [number, unknown] => [
		200,
		{ labels: labels.map((name) => ({ name })) },
	];
	const warnings: string[] = [];
	const context = (
		eventPath: string,
		fetchImpl: typeof fetch = (async () => {
			throw new Error("no network");
		}) as typeof fetch,
	) =>
		readPrContext({
			eventPath,
			fetchImpl,
			warn: (message: string) => warnings.push(message),
		});

	it("a live title and body replace a payload a re-run replays", async () => {
		const { fetchImpl } = api({
			"/pulls/7": [
				200,
				{
					title: "fix(x): the fix (refs #1)",
					body: `Control: tests/a.test.ts: ${REASON}`,
				},
			],
		});
		const result = await context(eventFile(PR), fetchImpl);
		expect(result).toMatchObject({
			judged: true,
			via: "title",
			source: "live",
			malformed: [],
		});
		expect([...result.controls]).toEqual([["tests/a.test.ts", REASON]]);
	});

	it("a non-fix PR that closes an issue labelled bug is judged, one that closes none is not", async () => {
		const bug = api({
			"/pulls/7": [
				200,
				{ title: "refactor: fold (refs #9)", body: "Closes #9" },
			],
			"/issues/9": issue("bug", "area:lsp"),
		});
		expect(await context(eventFile(PR), bug.fetchImpl)).toMatchObject({
			judged: true,
			via: "closes_bug",
		});
		const feature = api({
			"/pulls/7": [
				200,
				{ title: "refactor: fold (refs #9)", body: "Closes #9" },
			],
			"/issues/9": issue("enhancement"),
		});
		expect(await context(eventFile(PR), feature.fetchImpl)).toMatchObject({
			judged: false,
			via: "not_a_fix",
		});
		const open = api({
			"/pulls/7": [
				200,
				{ title: "refactor: fold (refs #9)", body: "Closes #9" },
			],
			"/issues/9": issue("enhancement"),
		});
		await context(eventFile(PR), open.fetchImpl);
		// The label read is one request per closed issue, after the PR.
		expect(open.asked).toEqual(["/pulls/7", "/issues/9"]);
	});

	it("a title that starts with fix reads no issue", async () => {
		const { fetchImpl, asked } = api({
			"/pulls/7": [200, { title: "fix: x (refs #1)", body: "Closes #9" }],
		});
		await context(eventFile(PR), fetchImpl);
		expect(asked).toEqual(["/pulls/7"]);
	});

	// Gates fail closed: each read that fails leaves the PR judged and says why.
	it.each([
		[
			"an issue the API will not show",
			{
				"/pulls/7": [200, { title: "docs: x (refs #9)", body: "Closes #9" }],
				"/issues/9": [403, {}],
			} as Record<string, [number, unknown]>,
		],
		[
			"an issue read that throws",
			{
				"/pulls/7": [200, { title: "docs: x (refs #9)", body: "Closes #9" }],
				"/issues/9": new Error("socket hang up"),
			} as Record<string, Error | [number, unknown]>,
		],
	])("%s leaves the PR judged", async (_, routes) => {
		const { fetchImpl } = api(routes);
		expect(await context(eventFile(PR), fetchImpl)).toMatchObject({
			judged: true,
			via: "undetermined",
			reason: "the labels of the closed issues could not be read",
		});
	});

	it("a live read that fails falls back to the payload, with a warning, and its controls", async () => {
		warnings.length = 0;
		const { fetchImpl } = api({ "/pulls/7": [500, {}] });
		const result = await context(
			eventFile({
				...PR,
				title: "fix(x): the fix (refs #1)",
				body: `Control: tests/a.test.ts: ${REASON}`,
			}),
			fetchImpl,
		);
		expect(result).toMatchObject({
			judged: true,
			via: "title",
			source: "payload",
		});
		expect([...result.controls.keys()]).toEqual(["tests/a.test.ts"]);
		expect(warnings).toEqual([
			expect.stringContaining(
				"could not fetch the live PR (GitHub API returned 500)",
			),
		]);
	});

	it.each([
		// An empty path, not `undefined`: an absent option reads the ambient CI event.
		["no event path", ""],
		["a missing file", "/nonexistent/event.json"],
	])("%s is judged, source `none`", async (_, eventPath) => {
		expect(await context(eventPath)).toMatchObject({
			judged: true,
			via: "undetermined",
			source: "none",
		});
	});

	it("an event with no pull_request, or no number, is judged", async () => {
		for (const pull_request of [undefined, null, { title: "test: x" }]) {
			expect(await context(eventFile(pull_request))).toMatchObject({
				judged: true,
				via: "undetermined",
				source: "none",
			});
		}
	});

	it("a payload body that is not a string reads as an empty body", async () => {
		const result = await context(
			eventFile({ number: 7, title: "fix: x (refs #1)", body: null }),
		);
		expect(result).toMatchObject({ judged: true, source: "payload" });
		expect(result.controls.size).toBe(0);
	});
});
