import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
	const rule = { family: "Keys", globs: ["clients/**/*.ts"] };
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
			"empty seam",
			fenced(JSON.stringify([{ ...rule, seam: "" }])),
			/Invalid alignment rule/,
		],
		[
			"admit without seam",
			fenced(JSON.stringify([{ ...rule, admit: "x" }])),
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

	// #5076 review: the gate fails closed. Every added token in a family's
	// start-from file is a hit; Env tunables admits only resolved env reads.
	const alignmentErrors = (
		file: string,
		added: string[],
		before: string[] = [],
		after: string[] = [],
	) => {
		const rows = [...before, ...added, ...after];
		const diff = [
			`diff --git a/${file} b/${file}`,
			`@@ -1,${before.length + after.length} +1,${rows.length} @@`,
			...before.map((row) => ` ${row}`),
			...added.map((row) => `+${row}`),
			...after.map((row) => ` ${row}`),
		].join("\n");
		return lintPrBody("## Class sweep\nAlignment: none: no alignment changes", {
			workingTree: true,
			diff,
			headFiles: new Map([[file, `${rows.join("\n")}\n`]]),
		}).errors.filter((error) => error.startsWith("Alignment:"));
	};

	it.each([
		[
			"computed member key",
			"clients/config-schema.ts",
			[
				'const key = ["dis", "abled"].join("");',
				"const config = { [key]: true };",
			],
			"Turn-off and deny keys",
		],
		[
			"renamed member",
			"clients/config-schema.ts",
			["const config = { turnedOffService: true };"],
			"Turn-off and deny keys",
		],
		[
			"env alias",
			"clients/example.ts",
			["const env = process.env;"],
			"Env tunables",
		],
		[
			"PI_LENS identifier in code",
			"clients/example.ts",
			["const PI_LENS_NEW_MS = 5;"],
			"Env tunables",
		],
		[
			"env computed member key",
			"clients/example.ts",
			["const raw = process.env[name];"],
			"Env tunables",
		],
		[
			"process computed member key",
			"clients/example.ts",
			['const raw = process["env"].HOME;'],
			"Env tunables",
		],
		[
			"destructured env",
			"clients/example.ts",
			["const { env } = process;"],
			"Env tunables",
		],
		[
			"spread process.env",
			"clients/example.ts",
			["const copy = { ...process.env };"],
			"Env tunables",
		],
		[
			"globalThis.process.env computed key",
			"clients/example.ts",
			["const raw = globalThis.process.env[k];"],
			"Env tunables",
		],
		[
			"bare process reference",
			"clients/example.ts",
			["const raw = process;"],
			"Env tunables",
		],
		[
			"process.env without a literal member",
			"clients/example.ts",
			["const all = process.env;"],
			"Env tunables",
		],
		[
			"globalThis.process.env without a literal member",
			"clients/example.ts",
			["const all = globalThis.process.env;"],
			"Env tunables",
		],
		[
			"bare globalThis.process",
			"clients/example.ts",
			["const raw = globalThis.process;"],
			"Env tunables",
		],
		[
			"process passed as an argument",
			"clients/example.ts",
			["fn(process);"],
			"Env tunables",
		],
		[
			"punctuation-only line in a start-from file",
			"clients/config-core/deny.ts",
			["!"],
			"Turn-off and deny keys",
		],
		[
			"import with trailing statement on the same line",
			"clients/config-core/deny.ts",
			['import { foo } from "./bar.js"; const x = 1;'],
			"Turn-off and deny keys",
		],
		[
			"dynamic import in a start-from file",
			"clients/config-core/deny.ts",
			['const mod = await import("./bar.js");'],
			"Turn-off and deny keys",
		],
		[
			"side-effect import in a start-from file",
			"clients/config-core/deny.ts",
			['import "./side-effect.js";'],
			"Turn-off and deny keys",
		],
		[
			"template-only line in a start-from file",
			"clients/config-core/deny.ts",
			["  `disabledServers`"],
			"Turn-off and deny keys",
		],
		[
			"regex-only line in a start-from file",
			"clients/config-core/deny.ts",
			["  /disabledServers/"],
			"Turn-off and deny keys",
		],
	])("refuses none for an unresolved %s", (_label, file, added, family) => {
		expect(alignmentErrors(file, added).join("\n")).toContain(
			`${family} required by ${file}:1`,
		);
	});

	it.each([
		[
			"a literal env read",
			"clients/example.ts",
			"const home = process.env.HOME;",
		],
		[
			"a process member",
			"clients/example.ts",
			'const win = process.platform === "win32";',
		],
		[
			"a dotted process member",
			"clients/example.ts",
			"const dead = state.lspProcess.process.killed;",
		],
		[
			"a globalThis literal env read",
			"clients/example.ts",
			"const home = globalThis.process.env.HOME;",
		],
		[
			"an optional member read named process",
			"clients/example.ts",
			"const raw = launched?.process;",
		],
		[
			"a member read named process as an argument",
			"clients/example.ts",
			"killProcessTree(state.lspProcess.process, pid);",
		],
		[
			"a member read named process in an assertion",
			"clients/example.ts",
			"const dead = (lspProcess.process as { killed?: boolean }).killed;",
		],
		[
			"a bracket member read named process",
			"clients/example.ts",
			"const first = obj.process[0];",
		],
		[
			"a string containing the word process",
			"clients/example.ts",
			'throw new Error("cannot process the file");',
		],
		[
			"a string containing PI_LENS",
			"clients/example.ts",
			'const msg = "PI_LENS_IS_GREAT";',
		],
		[
			"template text containing PI_LENS",
			"clients/example.ts",
			"const label = `PI_LENS_DEMO`;",
		],
		[
			"regex text containing PI_LENS",
			"clients/example.ts",
			"const re = /PI_LENS_DEMO/;",
		],
		[
			"a string bound env name",
			"clients/example.ts",
			'const NAME = "PI_LENS_NEW_MS";',
		],
		[
			"an env module string import",
			"clients/example.ts",
			'import { env } from "node:process";',
		],
		["unrelated code", "clients/example.ts", "const total = a + b;"],
		[
			"a comment in a start-from file",
			"clients/config-core/deny.ts",
			"// disabledServers note",
		],
		[
			"a literal static import in a start-from file",
			"clients/config-core/deny.ts",
			'import type { Config } from "./types.js";',
		],
	])("admits %s", (_label, file, added) => {
		expect(alignmentErrors(file, [added])).toEqual([]);
	});

	it("admits a multiline static import in a start-from file", () => {
		expect(
			alignmentErrors(
				"clients/config-core/deny.ts",
				["\tbar,"],
				["import {", "\tfoo,"],
				['} from "./bar.js";'],
			),
		).toEqual([]);
	});

	it("refuses none for an added interior line of a multiline template in a start-from file", () => {
		expect(
			alignmentErrors(
				"clients/config-core/deny.ts",
				["  disabledServers"],
				["const text = `"],
				["`;"],
			).join("\n"),
		).toContain(
			"Turn-off and deny keys required by clients/config-core/deny.ts:2",
		);
	});

	it("keeps template and regex literal contents hidden from custom seams while refusing seam-less rules", () => {
		for (const added of ["  `PI_LENS_DEMO`", "  /PI_LENS_DEMO/"]) {
			const errors = alignmentErrors("clients/config-core/deny.ts", [added]);
			expect(errors).toEqual([
				`Alignment: Turn-off and deny keys required by clients/config-core/deny.ts:1: ${added}`,
			]);
		}
	});

	it("blanks template and regex literals for custom seams that match placeholder tokens", () => {
		const customSeam = {
			name: "Keys",
			globs: ["clients/**/*.ts"],
			hasSeam: true,
			seam: /[`\/]/gm,
			admit: null,
		};
		for (const added of ["  `disabledServers`", "  /disabledServers/"]) {
			const file = "clients/example.ts";
			const diff = [
				`diff --git a/${file} b/${file}`,
				"@@ -0,0 +1 @@",
				`+${added}`,
			].join("\n");
			const errors = lintPrBody(
				"## Class sweep\nAlignment: none: no alignment changes",
				{
					workingTree: true,
					diff,
					headFiles: new Map([[file, `${added}\n`]]),
					alignmentRules: [customSeam],
				},
			).errors.filter((error) => error.startsWith("Alignment:"));
			expect(errors).toEqual([]);
		}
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
			"tools/shared.ts",
			'export const FILE_PATH_KEYS = ["path", "file", "filePath"] as const;',
		],
		[
			"Closed vocabularies",
			"clients/config-diagnostic-codes.ts",
			"\tPILENS_CFG_0001:",
		],
		[
			"Env tunables",
			"clients/env-utils.ts",
			'\tagentNudgeEnabled ??= process.env.PI_LENS_AGENT_NUDGE !== "0";',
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
		["\t.env[name];", true],
		["\t.env.HOME;", false],
	] as const)(
		"reads an env chain that spans an unchanged line: %s",
		(added, required) => {
			const errors = alignmentErrors(
				"clients/example.ts",
				[added],
				["const raw = process"],
			).join("\n");
			expect(
				errors.includes("Env tunables required by clients/example.ts:2"),
			).toBe(required);
		},
	);

	it.each([
		["simple", "const label = `Mode: ${process.env.PI_LENS_DEMO}`;", true],
		[
			"nested",
			"const label = `Mode: ${`Inner: ${process.env.PI_LENS_DEMO}`}`;",
			true,
		],
		[
			"object and quoted brace",
			'const label = `Mode: ${({ brace: "}", value: process.env.PI_LENS_DEMO }).value}`;',
			true,
		],
		[
			"comment with brace",
			"const label = `Mode: ${ /* } */ process.env.PI_LENS_DEMO }`;",
			true,
		],
		["nested text", "const label = `Mode: ${`PI_LENS_DEMO`}`;", false],
		["plain text", "const label = `PI_LENS_DEMO`;", false],
		["quoted text", 'const label = `Mode: ${"PI_LENS_DEMO"}`;', false],
		["no env text", "const label = `Mode: ${mode}`;", false],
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
	] as const)(
		"classifies template %s for alignment",
		(_name, source, matches) => {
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
		},
	);

	it("requires every matching family and accepts the complete list", () => {
		const file = "tools/shared.ts";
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
		const file = "clients/example.ts";
		const source = "const raw = process.env[name];\nconst unrelated = 1;\n";
		const diff = `diff --git a/${file} b/${file}\n@@ -1 +1,2 @@\n const raw = process.env[name];\n+const unrelated = 1;\n`;
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{ workingTree: true, diff, headFiles: new Map([[file, source]]) },
		).errors.join("\n");
		expect(errors).not.toContain("Env tunables required");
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
		["unrelated code", "const unrelated = 1;", true],
		["comment", "/*\ndisabledServers\n*/", false],
		["string", "const text = `\nturned off\n`;", true],
	] as const)("counts %s in a start-from file", (_label, source, required) => {
		const errors = alignmentErrors(
			"clients/config-core/deny.ts",
			source.split("\n"),
		).join("\n");
		expect(errors.includes("Turn-off and deny keys required")).toBe(required);
	});
	it.each([
		[
			"tools/ast-grep-outline.ts",
			"Tool parameter shapes across pi tools and MCP tools",
		],
		[
			"tools/ast-grep-replace.ts",
			"Tool parameter shapes across pi tools and MCP tools",
		],
		["mcp/server.ts", "Tool parameter shapes across pi tools and MCP tools"],
		["clients/tool-config-presence.ts", "Tool config presence"],
		["clients/dispatch/runners/stylelint.ts", "Tool config presence"],
		["clients/dispatch/runners/sqlfluff.ts", "Tool config presence"],
		["clients/dispatch/runners/biome-check.ts", "Tool config presence"],
	])("requires family %s for its owner file", (file, family) => {
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+const addedPath = 1;\n`;
		const errors = lintPrBody(
			"## Class sweep\nAlignment: none: no alignment changes",
			{
				workingTree: true,
				diff,
				headFiles: new Map([[file, "const addedPath = 1;\n"]]),
			},
		).errors.join("\n");
		expect(errors).toContain(`${family} required by ${file}:1`);
	});

	it("keeps families 5 and 9 table rows and JSON globs in lockstep", () => {
		const doc = readFileSync(
			join(repositoryRoot, "docs", "alignment-families.md"),
			"utf8",
		);
		const rules = parseAlignmentRules(doc);
		const familyRow = (name: string) =>
			doc
				.split("\n")
				.find(
					(line) =>
						line.startsWith("| ") &&
						line.includes(`: `) &&
						line.includes(`| ${name}:`),
				) ?? "";
		for (const name of [
			"Tool parameter shapes across pi tools and MCP tools",
			"Tool config presence",
		]) {
			const rule = rules.find((candidate) => candidate.name === name);
			if (!rule) throw new Error(`missing rule ${name}`);
			const row = familyRow(name);
			expect(row, name).not.toBe("");
			for (const glob of rule.globs)
				expect(row, `${name}: ${glob}`).toContain(`\`${glob}\``);
		}
	});

	it("reads alignment rules from the base revision, not a PR-tree edit", () => {
		const baseDoc = readFileSync(
			join(repositoryRoot, "docs", "alignment-families.md"),
			"utf8",
		);
		const matchingBase = baseDoc.replace(
			/"seam":"PI_LENS\|[^"]*"/,
			'"seam":"total"',
		);
		const loosened = baseDoc.replace(
			/"seam":"PI_LENS\|[^"]*"/,
			'"seam":"ZZZNEVER"',
		);
		const checkout = mkdtempSync(join(tmpdir(), "pi-lens-alignment-base-"));
		try {
			mkdirSync(join(checkout, "docs"), { recursive: true });
			writeFileSync(join(checkout, "docs", "alignment-families.md"), loosened);
			const git = (args: string[]) => {
				if (args[0] === "merge-base") return "base0000\n";
				if (
					args[0] === "show" &&
					args[1] === "base0000:docs/alignment-families.md"
				)
					return matchingBase;
				if (args[0] === "show" && args[1] === "HEAD:docs/alignment-families.md")
					return loosened;
				throw new Error(`unexpected git ${args.join(" ")}`);
			};
			const file = "clients/example.ts";
			const source = "const total = 1;\n";
			const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+const total = 1;\n`;
			const errors = lintPrBody(
				"## Class sweep\nAlignment: none: no alignment changes",
				{
					workingTree: true,
					cwd: checkout,
					alignmentGit: git,
					diff,
					headFiles: new Map([[file, source]]),
				},
			).errors.join("\n");
			expect(errors).toContain(`Env tunables required by ${file}:1`);
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	it("reads the alignment rule table once per process per base", () => {
		const baseDoc = readFileSync(
			join(repositoryRoot, "docs", "alignment-families.md"),
			"utf8",
		);
		const calls: string[][] = [];
		const git = (args: string[]) => {
			calls.push(args);
			if (args[0] === "merge-base") return "cachebase\n";
			if (
				args[0] === "show" &&
				args[1] === "cachebase:docs/alignment-families.md"
			)
				return baseDoc;
			throw new Error(`unexpected git ${args.join(" ")}`);
		};
		const file = "clients/example.ts";
		const source = "const total = 1;\n";
		const diff = `diff --git a/${file} b/${file}\n@@ -0,0 +1 @@\n+const total = 1;\n`;
		const options = {
			workingTree: true,
			cwd: repositoryRoot,
			alignmentGit: git,
			diff,
			headFiles: new Map([[file, source]]),
		};
		for (let run = 0; run < 2; run += 1)
			lintPrBody(
				"## Class sweep\nAlignment: none: no alignment changes",
				options,
			);
		expect(calls.filter(([command]) => command === "merge-base")).toHaveLength(
			1,
		);
		expect(
			calls.filter(
				(args) =>
					args[0] === "show" &&
					args[1] === "cachebase:docs/alignment-families.md",
			),
		).toHaveLength(1);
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
