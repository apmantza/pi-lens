/**
 * The finding key detector's own state table (#6085): one named case per form
 * it must report, per form it must not, and per plant its author did not
 * design for (an inferred return, a variable's type annotation, an inline
 * type, a method; AGENTS.md shape 69). The census over the shipped runtime is
 * the `finding-key` row of `tests/support/kernel-registry.ts`.
 *
 * Recurrence guarded: a gate that lists `*Key` and `*Identity` passes the next
 * name, and 15 fix PRs since 2026-09-01 came from keys that answered "is this
 * the same finding" one way each. Each `site` row is a shape a private key
 * took or could take; each `clean` row is a shape the row must not bury under
 * pins, so a widened matcher is caught here too.
 */
import { describe, expect, it } from "vitest";
import { scanFindingKeySites } from "./finding-key-scan.js";

const sitesOf = (source: string): string[] =>
	scanFindingKeySites(source).map((site) => site.form);

describe("scanFindingKeySites: forms it reports", () => {
	it.each<[string, string, string[]]>([
		[
			"a declared string return over a Diagnostic",
			"function laneKey(d: Diagnostic): string {\n\treturn d.line + d.rule;\n}",
			["function laneKey"],
		],
		[
			"an inferred template over two fields",
			"const key = (d: Diagnostic) => `${d.line}:${d.rule}`;",
			["const key (inferred string)"],
		],
		[
			"an inferred join over two fields",
			'const key = (d: WidgetDiagnostic) => [d.tool, d.rule].join(":");',
			["const key (inferred string)"],
		],
		[
			"an inferred JSON key in a block body",
			"const key = (d: Diagnostic) => {\n\treturn JSON.stringify([d.tool, d.message]);\n};",
			["const key (inferred string)"],
		],
		[
			"a method",
			"class Index {\n\tprivate keyOf(d: Diagnostic): string {\n\t\treturn d.rule ?? '';\n\t}\n}",
			["method keyOf"],
		],
		[
			"an inline structural type, as the kernel's findingIdentity takes",
			"function k(d: { tool?: string; rule?: string; message: string }): string {\n\treturn d.message;\n}",
			["function k"],
		],
		[
			"a generic bound that spells the fields",
			"function k<T extends { tool?: string; rule?: string }>(d: T): string {\n\treturn '';\n}",
			["function k"],
		],
		[
			"a variable whose annotation names the finding",
			"const k: (d: Diagnostic) => string = (d) => d.rule ?? '';",
			["const k"],
		],
		[
			"a string or undefined return",
			"function k(d: Diagnostic): string | undefined {\n\treturn d.rule;\n}",
			["function k"],
		],
		[
			"a list of findings in, a string out",
			"function k(blockers: readonly Diagnostic[]): string {\n\treturn '';\n}",
			["function k"],
		],
		[
			"a Finding-suffixed type",
			"function k(f: ProjectFinding): string {\n\treturn '';\n}",
			["function k"],
		],
		[
			"an async-free function expression bound to a name",
			"const k = function (d: Diagnostic): string {\n\treturn '';\n};",
			["const k"],
		],
	])("%s", (_name, source, forms) => {
		expect(sitesOf(source)).toEqual(forms);
	});
});

describe("scanFindingKeySites: forms it leaves alone", () => {
	it.each<[string, string]>([
		[
			"a finding in, a boolean out",
			"function isBlocking(d: Diagnostic): boolean {\n\treturn true;\n}",
		],
		[
			"a string function that takes no finding",
			"function name(a: string, line: number): string {\n\treturn a;\n}",
		],
		[
			"parameters that only share a field's name",
			"function uri(filePath: string, line?: number, column?: number): string {\n\treturn filePath;\n}",
		],
		[
			"an inline type with one field",
			"function k(d: { rule?: string }): string {\n\treturn d.rule ?? '';\n}",
		],
		[
			"a comment that quotes a key",
			"// function laneKey(d: Diagnostic): string { return d.rule; }\nconst a = 1;",
		],
		[
			"a string that quotes a key",
			"const a = 'function laneKey(d: Diagnostic): string { return d.rule; }';",
		],
		["a call statement", "register(d);\nif (x) {\n\tgo(d);\n}"],
		[
			"an inferred template over one field",
			"const label = (d: Diagnostic) => `${d.message}`;",
		],
		[
			"an inferred string with no template",
			"const first = (d: Diagnostic) => d.rule ?? d.tool;",
		],
		[
			"a finding in, a number out",
			"function lineOf(d: Diagnostic): number {\n\treturn d.line ?? 1;\n}",
		],
	])("%s", (_name, source) => {
		expect(sitesOf(source)).toEqual([]);
	});

	// Named miss, accepted floor (the header): an anonymous callback is one
	// set's own key. Pinned so a matcher that grows to see it changes this row
	// on purpose, with the population it adds.
	it("does not see an anonymous callback that builds a key inline", () => {
		expect(
			sitesOf(
				"const keys = rows.map((d: Diagnostic) => `${d.line}:${d.rule}`);",
			),
		).toEqual([]);
	});
});
