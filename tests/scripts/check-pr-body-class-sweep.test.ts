import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	lintClassSweep,
	lintLocalPrBody,
	lintPrBody,
	parseAlignmentRules,
} from "../../scripts/check-pr-body.mjs";

// #4273: a `## Class sweep` names the defect shape, quotes the search that
// defines its population, and gives a verdict; or it says `none: <reason>`.
// A section that only enumerates the files this PR changed is refused, so the
// population of a shape cannot hide behind the change list (#4248 missed the
// #4268 members this way). The body fixtures are `gh pr view --json body`
// captures, bodies only, of the two real PRs the issue names.
const repositoryRoot = process.cwd();
const readBody = (name: string) =>
	readFileSync(
		join(repositoryRoot, "tests", "fixtures", "ci-pr-bodies", name),
		"utf8",
	);
const pr4248Body = readBody("pr-4248-body.md");
const pr4245Body = readBody("pr-4245-body.md");

const section = (sweep: string) =>
	`## Class sweep\n${sweep}\n\n## Observability\nRecorded.`;

// #5076: self-reported none must not hide a new configuration deny key.
describe("alignment diff truth (#5076)", () => {
	const catalog = "| # | Family |\n| --- | --- |\n| 1 | Keys: deny keys |\n";
	const rule = {
		family: "Keys",
		globs: ["clients/**/*.ts"],
		needle: "disabled",
	};
	const fenced = (value: string) => `${catalog}\n~~~json\n${value}\n~~~\n`;
	it.each([
		["no selector block", catalog, /Missing alignment rules/],
		[
			"malformed JSON",
			fenced("["),
			/Invalid selector JSON in docs\/alignment-families\.md/,
		],
		["non-list", fenced("{}"), /Invalid alignment rules/],
		["missing family", fenced("[]"), /Incomplete alignment rules/],
		[
			"duplicate family",
			fenced(JSON.stringify([rule, rule])),
			/Incomplete alignment rules/,
		],
		[
			"unlisted family",
			fenced(JSON.stringify([{ ...rule, family: "Other" }])),
			/Invalid alignment rule/,
		],
		[
			"empty glob",
			fenced(JSON.stringify([{ ...rule, globs: [""] }])),
			/Invalid alignment rule/,
		],
		[
			"empty needle",
			fenced(JSON.stringify([{ ...rule, needle: "" }])),
			/Invalid alignment rule/,
		],
	] as const)("refuses a catalog with %s", (_label, source, reason) => {
		expect(() => parseAlignmentRules(source)).toThrow(reason);
	});

	it("refuses none for an added deny key and names its actual line", () => {
		const source =
			'const LSP_KEY_DENY = {\n  disabledNewService: "array-union",\n};\n';
		const diff =
			'diff --git a/clients/config-schema.ts b/clients/config-schema.ts\n@@ -1,2 +1,3 @@\n const LSP_KEY_DENY = {\n+  disabledNewService: "array-union",\n };\n';
		const body =
			"## Summary\nChange config.\n## Tests\nTested.\n## Class sweep\nAlignment: none: no alignment changes\n## Observability\nNo new failure path; no record added.";
		const result = lintPrBody(body, {
			workingTree: true,
			diff,
			headFiles: new Map([["clients/config-schema.ts", source]]),
		});
		expect(result.errors.join("\n")).toContain("Turn-off and deny keys");
		expect(result.errors.join("\n")).toContain("clients/config-schema.ts:2");
	});

	it.each([
		[
			"Path globs and their anchors",
			"clients/dispatch/rule-policy.ts",
			"\tignorePaths?: (string | RuleIgnoreScope)[];",
		],
		[
			"Turn-off and deny keys",
			"clients/config-schema.ts",
			'\tdisabledServers: "array-union",',
		],
		[
			"Config tiers and nested owners",
			"clients/analysis-root.ts",
			"export function resolveSessionConfigRoot(",
		],
		[
			"Verdict and coverage wording",
			"clients/dispatch/dispatcher.ts",
			"function buildCoverageNotice(",
		],
		[
			"Tool parameter shapes across pi tools and MCP tools",
			"tools/lens-diagnostics.ts",
			"\t\t\tpath: Type.Optional(",
		],
		[
			"Closed vocabularies",
			"clients/config-diagnostic-codes.ts",
			"\tPILENS_CFG_0001:",
		],
		[
			"Env tunables",
			"clients/agent-nudge.ts",
			'\t\t_enabledCache = process.env.PI_LENS_AGENT_NUDGE !== "0";',
		],
		[
			"One object with different keys",
			"clients/path-utils.ts",
			"export function normalizeMapKey(filePath: string): string {",
		],
		[
			"Tool config presence",
			"clients/tool-policy.ts",
			"\thasEslintConfig?: boolean;",
		],
	])("requires family %s for its registered code", (family, file, source) => {
		expect(readFileSync(join(repositoryRoot, file), "utf8")).toContain(source);
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+${source}\n`;
		const result = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{
				workingTree: true,
				diff,
				headFiles: new Map([[file, `${source}\n`]]),
			},
		);
		expect(result.errors.join("\n")).toContain(
			`${family} required by ${file}:1`,
		);
	});

	it.each([
		["  : string;", true],
		["  other: number;", false],
	] as const)(
		"checks whether an added line completes a selector: %s",
		(added, completesSelector) => {
			const file = "tools/example.ts";
			const context = completesSelector
				? ["interface Options {", "  path", "}"]
				: ["interface Options {", "  path: string;", "}"];
			const source = [...context.slice(0, 2), added, context[2]].join("\n");
			const diff = [
				`diff --git a/${file} b/${file}`,
				"@@ -1,3 +1,4 @@",
				...context.slice(0, 2).map((row) => ` ${row}`),
				`+${added}`,
				` ${context[2]}`,
			].join("\n");
			const result = lintPrBody(
				"## Class sweep\nAlignment: none: no alignment changes",
				{ workingTree: true, diff, headFiles: new Map([[file, source]]) },
			).errors.join("\n");
			const required = `Tool parameter shapes across pi tools and MCP tools required by ${file}:3`;
			expect(result.includes(required)).toBe(completesSelector);
		},
	);

	it.each([
		[
			"simple",
			"const label = `Mode: ${process.env.PI_LENS_DEMO}`;",
			true,
		],
		[
			"nested",
			"const label = `Mode: ${`Inner: ${process.env.PI_LENS_DEMO}`}`;",
			true,
		],
		[
			"object and quoted brace",
			"const label = `Mode: ${({ brace: \"}\", value: process.env.PI_LENS_DEMO }).value}`;",
			true,
		],
		[
			"comment with brace",
			"const label = `Mode: ${ /* } */ process.env.PI_LENS_DEMO }`;",
			true,
		],
		[
			"nested text",
			"const label = `Mode: ${`PI_LENS_DEMO`}`;",
			false,
		],
		[
			"plain text",
			"const label = `PI_LENS_DEMO`;",
			false,
		],
		[
			"quoted text",
			"const label = `Mode: ${\"PI_LENS_DEMO\"}`;",
			false,
		],
		[
			"comment text",
			"const label = `Mode: ${ /* PI_LENS_DEMO */ mode }`;",
			false,
		],
		[
			"escaped interpolation",
			"const label = `Mode: \\${process.env.PI_LENS_DEMO}`;",
			false,
		],
		[
			"regexp text",
			"const label = `Mode: ${/PI_LENS_DEMO/.test(mode)}`;",
			false,
		],
		[
			"multiple substitutions",
			"const label = `Mode: ${mode} ${process.env.PI_LENS_DEMO}`;",
			true,
		],
		[
			"escaped newline and line comment",
			"const label = `Mode: \\\n${mode // comment }\n|| process.env.PI_LENS_DEMO}`;",
			true,
		],
	] as const)("classifies template %s for alignment", (_name, source, matches) => {
		const file = "tools/example.ts";
		const rows = source.split("\n");
		const diff = [
			`diff --git a/${file} b/${file}`,
			`@@ -0,0 +1,${rows.length} @@`,
			...rows.map((row) => `+${row}`),
		].join("\n");
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{ workingTree: true, diff, headFiles: new Map([[file, source]]) },
		).errors.join("\n");
		expect(errors.includes("Env tunables required by")).toBe(matches);
	});

	it("requires every matching family and accepts the complete list", () => {
		const file = "tools/example.ts";
		const source = "const params = { path: process.env.PI_LENS_TEST };";
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+${source}\n`;
		const options = {
			workingTree: true,
			diff,
			headFiles: new Map([[file, `${source}\n`]]),
		};
		const partial = lintPrBody(
			"## Class sweep\nAlignment: Env tunables",
			options,
		).errors.join("\n");
		expect(partial).toContain(
			"Tool parameter shapes across pi tools and MCP tools required",
		);
		expect(partial).not.toContain("Env tunables required");
		const complete = lintPrBody(
			"## Class sweep\nAlignment: Env tunables, Tool parameter shapes across pi tools and MCP tools",
			options,
		).errors.join("\n");
		expect(complete).not.toContain(" required by ");
	});

	it.each([
		["unreadable", undefined],
		["mismatched", "const other = 1;\n"],
	])("refuses an %s applicable post-image", (_label, source) => {
		const file = "clients/config-schema.ts";
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+const disabledNewService = [];\n`;
		const headFiles = new Map([[file, source as string]]);
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{ workingTree: true, diff, headFiles },
		).errors.join("\n");
		expect(errors).toContain(`Alignment: cannot read or verify ${file}`);
	});

	it.each(["docs/example.md", "clients/unrelated.ts"])(
		"ignores a needle on unrelated path %s",
		(file) => {
			const source = "const disabledNewService = [];";
			const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+${source}\n`;
			const errors = lintPrBody(
				"## Class sweep\nAlignment: none: no alignment changes",
				{
					workingTree: true,
					diff,
					headFiles: new Map([[file, `${source}\n`]]),
				},
			).errors.join("\n");
			expect(errors).not.toContain("Turn-off and deny keys required");
		},
	);

	it("ignores an existing matching line when another line is added", () => {
		const file = "clients/config-schema.ts";
		const source = "const disabledServers = [];\nconst unrelated = 1;\n";
		const diff = `diff --git a/${file} b/${file}\n@@ -1 +1,2 @@\n const disabledServers = [];\n+const unrelated = 1;\n`;
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{ workingTree: true, diff, headFiles: new Map([[file, source]]) },
		).errors.join("\n");
		expect(errors).not.toContain("Turn-off and deny keys required");
	});

	it.each([
		["alias", "const alias = disabledServers;"],
		["indirect call", "invoke(disabledServers);"],
		["bound value", "const value = disabledServers; use(value);"],
	])("detects a registered identifier in an %s", (_label, source) => {
		const file = "clients/config-core/deny.ts";
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+${source}\n`;
		const body = "## Class sweep\nAlignment: none: no alignment changes";
		const errors = lintPrBody(body, {
			workingTree: true,
			diff,
			headFiles: new Map([[file, `${source}\n`]]),
		}).errors.join("\n");
		expect(errors).toContain(`Turn-off and deny keys required by ${file}:1`);
	});

	it.each([
		["unrelated code", "const unrelated = 1;"],
		["comment", "/*\ndisabledServers\n*/"],
		["string", "const text = `\ndisabledServers\n`;"],
	])("ignores %s", (_label, source) => {
		const file = "clients/config-core/deny.ts";
		const added = source
			.split("\n")
			.map((line) => `+${line}`)
			.join("\n");
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1,3 @@\n${added}\n`;
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{ workingTree: true, diff, headFiles: new Map([[file, `${source}\n`]]) },
		).errors.join("\n");
		expect(errors).not.toContain("Turn-off and deny keys required");
	});
});

describe("Class sweep shape and search (#4273)", () => {
	it("fails #4248's changed-file population with a template pointer", () => {
		const errors = lintClassSweep(pr4248Body);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain('"## Class sweep"');
		expect(errors[0]).toContain(".github/PULL_REQUEST_TEMPLATE.md");
	});

	it("passes #4245's named shape, quoted search, and per-member verdict", () => {
		expect(lintClassSweep(pr4245Body)).toEqual([]);
	});

	it("accepts none: with a reason of at least three words", () => {
		expect(
			lintClassSweep(section("none: docs only, no runtime change")),
		).toEqual([]);
	});

	it.each([
		[
			"no shape",
			"Search: `rg -n foo clients`. The family folds onto the bar seam.",
		],
		[
			"no quoted search",
			"Defect shape: a foo. The family folds onto the bar seam.",
		],
		[
			"no verdict",
			"Defect shape: a foo. Search: `rg -n foo clients`. The changed population is the loader.",
		],
	])("refuses a sweep with %s", (_name, sweep) => {
		expect(lintClassSweep(section(sweep))).toHaveLength(1);
	});

	// Recurrence: #4385. The test ran against the real repository root, and
	// `lintPrBody` hands `testCorpus` no git stub, so the 4248 body's `tests/`
	// citations made it run a real `git ls-files tests` and lex every test file:
	// 2024 of 2072 ms in one profiled call, over the 5000 ms default under shard
	// load. An empty root keeps the composition (Class sweep reached through
	// `lintLocalPrBody`) and drops the whole-tree scan.
	it("reaches the local preflight composition", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-lens-class-sweep-"));
		try {
			const gitStub = () => "";
			expect(
				lintLocalPrBody(pr4248Body, root, gitStub as never).errors.join(" "),
			).toContain('"## Class sweep"');
			expect(
				lintLocalPrBody(pr4245Body, root, gitStub as never).errors.join(" "),
			).not.toContain('"## Class sweep"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	// #4717 F1, class-wide: the reviewed head (and master, by measurement)
	// accepted a `## Class sweep` hidden inside an HTML comment, because the
	// heading scan read the fence-blanked body only. GitHub renders no section
	// for it, so the requirement and the section lint now read the
	// comment-blanked body as the reader sees it.
	it("does not read a Class sweep an HTML comment hides", () => {
		const hidden = [
			"## Summary",
			"The section is hidden.",
			"",
			"<!--",
			"## Class sweep",
			"Defect shape: x. Search: `rg x`. Verdict: none.",
			"-->",
			"",
			"## Observability",
			"Recorded.",
		].join("\n");
		expect(lintClassSweep(hidden)).toEqual([]);
		expect(lintPrBody(hidden, { workingTree: true }).errors).toContainEqual(
			expect.stringContaining('missing "## Class sweep"'),
		);
	});

	// F1: the template sanctions "a per-member line (an arrow or a coverage
	// note)" and the repo writes sweeps as markdown tables. The header here
	// carries no verdict keyword, so only the table-row branch can pass it.
	it("accepts a markdown table as a per-member verdict", () => {
		const table = [
			"Defect shape: a mapped runtime file changed without its model.",
			"Search: `rg -n read-guard formal`.",
			"",
			"| member | note |",
			"| --- | --- |",
			"| clients/a.ts | → read-guard seam |",
			"| clients/b.ts | Clean |",
		].join("\n");
		expect(lintClassSweep(section(table))).toEqual([]);
	});

	// The per-member branch predates the table form; keep a bullet/numbered
	// line pinned with no fold/stay keyword anywhere, so a mutation that drops
	// the line-prefix branch cannot ride the keyword path.
	it("accepts a bullet per-member verdict with no fold keyword", () => {
		const bullets = [
			"Defect shape: a mapped runtime file changed without its model.",
			"Search: `rg -n read-guard formal`.",
			"",
			"- clients/a.ts → read-guard seam",
			"- clients/b.ts — Clean",
		].join("\n");
		expect(lintClassSweep(section(bullets))).toEqual([]);
	});

	// F2: the repository cites AGENTS.md's numbered catalog (`Defect shape 25`)
	// and uses `Defect class:` / `Class:` for the same concept.
	it.each([
		[
			"numbered citation without a colon",
			"Defect shape 25 (mapped runtime file). Search: `rg -n read-guard formal`. Verdict: contained.",
		],
		[
			"numbered citation with a colon",
			"Defect shape 25: a mapped runtime file. Search: `rg -n read-guard formal`. Verdict: contained.",
		],
		[
			"defect class synonym",
			"Defect class: a mapped runtime file. Search: `rg -n read-guard formal`. Verdict: contained.",
		],
		[
			"class synonym",
			"Class: a mapped runtime file. Search: `rg -n read-guard formal`. Verdict: contained.",
		],
	])("accepts the shape label %s", (_name, sweep) => {
		expect(lintClassSweep(section(sweep))).toEqual([]);
	});

	it.each([
		["ugrep", "Search: `ugrep -n read-guard formal`."],
		[
			"a fenced ast-grep run",
			"Search:\n```sh\nast-grep run -p read-guard formal\n```",
		],
		["sg run", "Search: `sg run -p read-guard formal`."],
	])("accepts the %s search tool", (_name, search) => {
		expect(
			lintClassSweep(
				section(
					`Defect shape: a mapped runtime file. ${search} Verdict: contained.`,
				),
			),
		).toEqual([]);
	});

	// F3: `TLA+ unaffected: <family>` is a different governance statement and
	// must not satisfy the class-sweep verdict.
	it("does not accept a TLA+ unaffected line as the verdict", () => {
		expect(
			lintClassSweep(
				section(
					"Defect shape: a mapped runtime file. Search: `rg -n read-guard formal`. TLA+ unaffected: read-guard",
				),
			),
		).toHaveLength(1);
	});

	// F3: bound `none:`.
	it.each([
		["a one-word reason", "none: docs-only"],
		["a two-word reason", "none: no runtime"],
		["a punctuation-only reason", "none: ."],
	])("refuses none: with %s", (_name, sweep) => {
		expect(lintClassSweep(section(sweep))).toHaveLength(1);
	});

	const runtimeDiff =
		"diff --git a/clients/example.ts b/clients/example.ts\n@@ -1 +1 @@\n+const x = 1;";
	const shippedScriptDiff =
		"diff --git a/scripts/rpc-load-check.mjs b/scripts/rpc-load-check.mjs\n@@ -1 +1 @@\n+x";
	const governanceScriptDiff =
		"diff --git a/scripts/check-pr-body.mjs b/scripts/check-pr-body.mjs\n@@ -1 +1 @@\n+x";
	const docsDiff =
		"diff --git a/docs/example.md b/docs/example.md\n@@ -1 +1 @@\n+x";

	it.each([
		["a clients/ diff", runtimeDiff],
		["index.ts", "diff --git a/index.ts b/index.ts\n@@ -1 +1 @@\n+x"],
		["a shipped script diff", shippedScriptDiff],
	])("refuses none: when the diff changes %s", (_name, diff) => {
		expect(
			lintClassSweep(section("none: documentation only, nothing runtime"), {
				diff,
			}),
		).toHaveLength(1);
	});

	it.each([
		["a docs-only diff", docsDiff],
		["a non-shipped governance-script diff", governanceScriptDiff],
	])("accepts none: for %s", (_name, diff) => {
		expect(
			lintClassSweep(section("none: documentation only, nothing runtime"), {
				diff,
			}),
		).toEqual([]);
	});

	it("keeps the reason check when no diff is available", () => {
		expect(
			lintClassSweep(section("none: documentation only, nothing runtime")),
		).toEqual([]);
		expect(lintClassSweep(section("none: docs-only"))).toHaveLength(1);
	});
});
