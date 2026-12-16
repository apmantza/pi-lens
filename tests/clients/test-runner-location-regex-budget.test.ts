// flake-shape: elapsed-time-assertion — the defect under test IS wall-clock.
// The runner-location regexes gave the right ANSWER on every input below; only
// the time was wrong (exponential in path depth, quadratic in a blank run or a
// long token), so no non-clock assertion separates fixed from broken. A mocked
// clock is by construction unfaithful here: it would measure nothing.

/**
 * #3871 r2/r3: bounded-time pin for the PHPUnit, Mix, and generic text-runner
 * location scans in `clients/test-runner-client.ts`. The parsers run inside
 * turn_end with no timeout of their own, so a slow match is a blocked host
 * event loop, not a slow answer.
 *
 * Measured on the maintainer host by restoring each regressed form in the
 * built output and running this file (`scripts/mutate.mjs --built`, node 24):
 *
 *   row                              | regressed form                    | elapsed
 *   ---------------------------------+-----------------------------------+--------
 *   PHPUnit path-only line, depth 30 | nested `(?:[^\s:]+\/)*` group      | 211 s
 *   Mix path-only line, depth 30     | nested `(?:[^\s:]+\/)*` group      | 212 s
 *   PHPUnit 100K blank lines         | `(?:^|\n)\s*` failure-block search | 3.7 s
 *   PHPUnit 100K blank, no location  | `(?:^|\n)\s*` location scan        | 5.4 s
 *   Mix 100K blank lines             | `^\s*` failure header (on master)  | 3.7 s
 *   Mix 100K blank lines             | `(?:^|\n)\s*` failure-block search | 4.0 s
 *   Mix 100K blank, no location      | `(?:^|\n)\s*` location scan        | 5.4 s
 *   generic 100K-character token     | unanchored `[^\s:]+\.ext`          | 4.5 s
 *
 * Every fixed row parses in about 1 ms. Budget (AGENTS.md loose bound screen,
 * both directions): 1000 ms per row sits three orders of magnitude above the
 * fixed cost and 3.7x below the cheapest regressed row.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { extractGrepSearchReadsFromOutput } from "../../clients/bash-file-access.js";
import { degradeDemotedFindingBody } from "../../clients/demoted-finding-render.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { placeholderCommentsRule } from "../../clients/dispatch/rules/placeholder-comments.js";
import type { DispatchContext } from "../../clients/dispatch/types.js";
import type { FileKind } from "../../clients/file-kinds.js";
import { TestRunnerClient } from "../../clients/test-runner-client.js";
import { removeTempDirSync } from "./test-utils.js";

const BUDGET_MS = 1000;

type ParserRow = {
	name: string;
	parse: (
		client: any,
	) =>
		| { failures: Array<{ location?: string }> }
		| Promise<{ failures: Array<{ location?: string }> }>;
	location: string | undefined;
};

async function expectWithinBudget(rows: readonly ParserRow[]): Promise<void> {
	const client = new TestRunnerClient(false) as any;
	for (const row of rows) {
		const started = performance.now();
		const result = await row.parse(client);
		const elapsed = performance.now() - started;
		// The answer is asserted beside the time: a fix that made the scan
		// fast by dropping the location would otherwise pass.
		expect(result.failures[0]?.location, row.name).toBe(row.location);
		expect(elapsed).toBeLessThan(BUDGET_MS);
	}
}

describe("text-runner location regex budget (#3871)", () => {
	it("keeps depth-30 text location parsing non-blocking (#3871 F2)", async () => {
		const nested = Array.from({ length: 30 }, (_, index) => `d${index}`).join(
			"/",
		);
		await expectWithinBudget([
			{
				name: "phpunit",
				parse: (client) =>
					client.parsePhpunitOutput(
						`1) A::a\n/${nested}/file.txt\ntests/Foo.php:7\nTests: 1, Errors: 1.`,
						"",
						1,
						"/repo/tests/Foo.php",
						"phpunit",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "tests/Foo.php:7",
			},
			{
				name: "mix",
				parse: (client) =>
					client.parseMixTestOutput(
						`  1) test a (FooTest)\n  /${nested}/file.txt\n  test/foo_test.exs:9\n1 test, 1 failure`,
						"",
						1,
						"/repo/test/foo_test.exs",
						"mix",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "test/foo_test.exs:9",
			},
			{
				name: "generic",
				parse: (client) =>
					client.parseGenericRunnerOutput(
						`FAILED /${nested}/test.py::test_value\n1 tests completed, 1 failed`,
						"",
						1,
						"/repo/test.py",
						"generic",
						"/repo",
						"/repo",
						"/repo",
					),
				location: undefined,
			},
		]);
	});

	it("keeps blank-run and long-token runner output linear (#3871 r3)", async () => {
		// Recurrence (#3871 r2 verify LOW-1, Sonar S8786): `\s*` after a line
		// anchor crossed newlines, so each of 100K blank lines restarted a scan
		// of the whole run, and the unanchored generic match restarted inside a
		// 100K-character token at every offset.
		const blank = "\n".repeat(100_000);
		const token = "a".repeat(100_000);
		await expectWithinBudget([
			{
				name: "phpunit blank run",
				parse: (client) =>
					client.parsePhpunitOutput(
						`1) A::a\nx${blank}tests/Foo.php:7\nTests: 1, Errors: 1.`,
						"",
						1,
						"/repo/tests/Foo.php",
						"phpunit",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "tests/Foo.php:7",
			},
			{
				name: "mix blank run",
				parse: (client) =>
					client.parseMixTestOutput(
						`  1) test a (FooTest)\n  x${blank}  test/foo_test.exs:9\n1 test, 1 failure`,
						"",
						1,
						"/repo/test/foo_test.exs",
						"mix",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "test/foo_test.exs:9",
			},
			// No location after the run: every line start fails, which is the
			// shape a `\s*` location scan pays for on every line.
			{
				name: "phpunit blank run, no location",
				parse: (client) =>
					client.parsePhpunitOutput(
						`1) A::a\nx${blank}y\nTests: 1, Errors: 1.`,
						"",
						1,
						"/repo/tests/Foo.php",
						"phpunit",
						"/repo",
						"/repo",
						"/repo",
					),
				location: undefined,
			},
			{
				name: "mix blank run, no location",
				parse: (client) =>
					client.parseMixTestOutput(
						`  1) test a (FooTest)\n  x${blank}y\n1 test, 1 failure`,
						"",
						1,
						"/repo/test/foo_test.exs",
						"mix",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "FooTest",
			},
			{
				name: "generic long token",
				parse: (client) =>
					client.parseGenericRunnerOutput(
						`FAILED see ${token} at tests/widget.py:12\n1 tests completed, 1 failed`,
						"",
						1,
						"/repo/tests/widget.py",
						"generic",
						"/repo",
						"/repo",
						"/repo",
					),
				location: "tests/widget.py:12",
			},
		]);
	});
});

describe("SonarCloud S8786 rows (#6253)", () => {
	// Recurrence: #3871 r3 fixed the same shape (a quantifier pair that overlaps
	// on a blank or digit run) in sibling parsers; SonarCloud typescript:S8786
	// found these. Every row's answer is checked beside its time.
	const parseMix = (client: any, output: string) =>
		client.parseMixTestOutput(
			output,
			"",
			1,
			"/repo/test/foo_test.exs",
			"mix",
			"/repo",
			"/repo",
			"/repo",
		);

	it("keeps a mix failure row followed by a long blank run linear", async () => {
		// `\s+(.+?)\s*\(` overlapped three ways: 2000 blanks took about 1.5 s, 3000 about 5 s.
		// The row keeps `\s{1,32}(.+?)\s{0,32}`: each cap alone still leaves a
		// quadratic scan (10_000 blanks: 1.4 s with only `{0,32}`, 3.7 s with only
		// `{1,32}`), so 10_000 blanks reds when either cap is reverted by itself.
		await expectWithinBudget([
			{
				name: "mix N) then 10000 blanks",
				parse: (client) =>
					parseMix(
						client,
						"  1) " + " ".repeat(10_000) + "\n1 test, 1 failure",
					),
				location: undefined,
			},
			{
				name: "mix row still parses with a one-blank gap",
				parse: (client) =>
					parseMix(client, "  1) test a (FooTest)\n1 test, 1 failure"),
				location: "FooTest",
			},
		]);
	});

	it("keeps digit and carriage-return runs in runner output linear", async () => {
		const digits = "1".repeat(100_000);
		const returns = "\r".repeat(100_000);
		await expectWithinBudget([
			{
				name: "mix summary search over a digit run",
				parse: (client) => parseMix(client, digits + "!"),
				location: undefined,
			},
			{
				name: "dotnet duration over a digit run",
				parse: (client) => ({
					failures: [
						{
							location: String(
								client.parseDotnetDuration(
									"Failed: 0, Passed: 1, Skipped: 0, Total: 1, Duration: " +
										digits +
										"!",
								),
							),
						},
					],
				}),
				location: "undefined",
			},
			{
				// `(\d+)\s+examples?`, `(\d+)\s+runs?` and `(\d+)\s+tests? completed`
				// started at every digit of a run: 40_000 digits cost 2 s through
				// the whole generic parser.
				name: "generic summaries over a digit run",
				parse: (client) => {
					const result = client.parseGenericRunnerOutput(
						digits + "!\n3 examples, 1 failure",
						"",
						1,
						"/repo/tests/widget.py",
						"generic",
						"/repo",
						"/repo",
						"/repo",
					);
					return {
						failures: [{ location: result.passed + "/" + result.failed }],
					};
				},
				location: "2/1",
			},
			{
				name: "generic FAILED scan over a carriage-return run",
				parse: (client) =>
					client.parseGenericRunnerOutput(
						returns +
							"x\nFAILED tests/widget.py::test_a\n1 tests completed, 1 failed",
						"",
						1,
						"/repo/tests/widget.py",
						"generic",
						"/repo",
						"/repo",
						"/repo",
					),
				location: undefined,
			},
		]);
	});

	it("keeps the banner rewrite and the sed-quit scan linear and unchanged", async () => {
		// Banner: two adjacent blank quantifiers around an optional emoji took
		// about 6 s on 3200 blanks. Sed: `(^|[;\n])\s*(\d+|\$)?\s*q` took about 8 s
		// on 3200 newlines.
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sed-budget-"));
		const file = path.join(tmp, "a.ts");
		fs.writeFileSync(
			file,
			Array.from({ length: 40 }, (_, i) => "line" + (i + 1)).join("\n"),
		);
		const truncating = (script: string) =>
			extractGrepSearchReadsFromOutput(
				"grep -n -C2 foo " + file + " | sed '" + script + "'",
				tmp,
				"9:foo",
			);
		const contextBefore = (script: string) =>
			String(truncating(script)[0]?.contextBefore);
		await expectWithinBudget([
			{
				// The `(?<![^\S\n])` guard is what makes the scan linear: without it
				// 3000 blanks cost 5 ms and 100_000 cost 5.3 s, so 3000 would not red.
				name: "banner over 100000 blanks",
				parse: () => ({
					failures: [
						{
							location: degradeDemotedFindingBody(
								" ".repeat(100_000) + "x\n  L1: msg",
							).body.length.toString(),
						},
					],
				}),
				location: String(100_000 + "x\n  L1: msg".length),
			},
			{
				name: "banner with spaced emoji still rewrites",
				parse: () => ({
					failures: [
						{
							location: degradeDemotedFindingBody(
								"  \u{1F534}   STOP \u2014 2 issue(s) must be fixed:\n  L1: msg",
							).body.split("\n")[0],
						},
					],
				}),
				location:
					"2 issue(s) were flagged before this file changed; the coordinates below may no longer exist:",
			},
			{
				name: "sed script of 3000 newlines, no quit",
				parse: () => ({
					failures: [{ location: contextBefore("\n".repeat(3000)) }],
				}),
				location: "2",
			},
			{
				name: "sed script `1,3p;q` quits",
				parse: () => ({ failures: [{ location: contextBefore("1,3p;q") }] }),
				location: "0",
			},
			{
				name: "sed script `\\n $ q` quits",
				parse: () => ({ failures: [{ location: contextBefore("\n $ q") }] }),
				location: "0",
			},
		]);
		removeTempDirSync(tmp);
	});

	it("keeps a pom <module> followed by a long blank run linear", async () => {
		// declaresMavenModule read `\s*([^<]+?)\s*` between the tags: three adjacent
		// whitespace quantifiers, about 6 s on 3000 blanks. Linear now.
		const { JavaServer } = await import("../../clients/lsp/server.js");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pom-blanks-"));
		fs.writeFileSync(
			path.join(tmp, "pom.xml"),
			"<project><modules><module>" + " ".repeat(3000) + "</modules></project>",
		);
		const file = path.join(tmp, "m", "src", "Main.java");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(path.join(tmp, "m", "pom.xml"), "<project/>");
		fs.writeFileSync(file, "class Main {}\n");
		await expectWithinBudget([
			{
				name: "pom module followed by 3000 blanks",
				parse: async () => {
					const root = await JavaServer.root(file);
					return {
						failures: [
							{
								location: path.relative(
									tmp,
									typeof root === "string" ? root : "",
								),
							},
						],
					};
				},
				location: "m",
			},
		]);
		removeTempDirSync(tmp);
	});
});

describe("SonarCloud S8786 rows: version and rule-count scans, placeholder comments (#6253)", () => {
	// Recurrence: the same quantifier overlap as the rows above, in the
	// installer's `--version` token, the opengrep `--validate` rule count and the
	// `implement ... here` placeholder pattern. Each row checks its answer.
	const digits = "1".repeat(100_000);

	it("keeps the version token and the rule count linear over a digit run", async () => {
		// `\d+\.\d+\.\d+` and `(\d+) rule\(s\)` started at every digit of a run:
		// 100_000 digits cost about 3 s each before `(?<!\d)`.
		const { extractVersionToken } =
			await import("../../clients/installer/index.js");
		const { parseOpengrepRuleCount } =
			await import("../../clients/installer/managed-tool-refresh.js");
		await expectWithinBudget([
			{
				name: "version token over a digit run",
				parse: () => ({
					failures: [
						{
							location: String(extractVersionToken(digits + "! v3.5.10-rc.1")),
						},
					],
				}),
				location: "3.5.10-rc.1",
			},
			{
				name: "version token keeps a run's own head",
				parse: () => ({
					failures: [
						{ location: String(extractVersionToken("tool 12.34.56")) },
					],
				}),
				location: "12.34.56",
			},
			{
				name: "rule count over a digit run",
				parse: () => ({
					failures: [
						{
							location: String(
								parseOpengrepRuleCount(digits + "! found 412 rule(s)."),
							),
						},
					],
				}),
				location: "412",
			},
			{
				name: "rule count keeps a run's own head",
				parse: () => ({
					failures: [
						{ location: String(parseOpengrepRuleCount("found 1234 rule(s).")) },
					],
				}),
				location: "1234",
			},
		]);
	});

	it("keeps the placeholder comment scan over a blank run linear", async () => {
		// `implement\s+.+\s+here`: three overlapping blank quantifiers, cubic.
		// `// implement` plus 2000 blank-tab pairs took about 10 s.
		const filePath = "/repo/src/widget.ts";
		const flagged = (text: string): number => {
			const facts = new FactStore();
			facts.setFileFact(filePath, "file.comments", [{ line: 1, text }]);
			const ctx: DispatchContext = {
				filePath,
				cwd: "/repo",
				kind: "jsts" as FileKind,
				fileRole: "source",
				pi: { getFlag: () => undefined },
				autofix: false,
				deltaMode: false,
				facts,
				hasTool: async () => false,
				log: () => {},
			};
			return placeholderCommentsRule.evaluate(ctx, facts).length;
		};
		const blanks = " \t".repeat(2000);
		await expectWithinBudget([
			{
				name: "implement then a blank run, no `here`",
				parse: () => ({
					failures: [{ location: String(flagged("// implement" + blanks)) }],
				}),
				location: "0",
			},
			{
				name: "implement then a blank run, a body and `here`",
				parse: () => ({
					failures: [
						{
							location: String(flagged("// implement" + blanks + "x here")),
						},
					],
				}),
				location: "1",
			},
			{
				name: "implement, one blank, a body, one blank, `here`",
				parse: () => ({
					failures: [
						{ location: String(flagged("// implement the thing here")) },
					],
				}),
				location: "1",
			},
			{
				name: "a line break the body cannot cross",
				parse: () => ({
					failures: [
						{ location: String(flagged("// implement\nthe\nthing here")) },
					],
				}),
				location: "0",
			},
		]);
	});
});
