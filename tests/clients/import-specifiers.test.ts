/**
 * #5835 / #5898 r5: the one import reader (`clients/import-specifiers.ts`)
 * reads a parse. Round 4's regex read `Array.from("./b")` as an import, let a
 * string ending in `from` swallow the next import, and lost a same-line import
 * after a continued string, a comment apostrophe, JSX text, a regex or a
 * template holding a quote; those cases run through `importsChanged` in
 * `dependency-checker-extract-imports.test.ts`. This file pins the forms read,
 * one file per grammar, and the "could not tell" answers.
 */
import { describe, expect, it } from "vitest";
import { importSpecifiers } from "../../clients/import-specifiers.js";

describe("importSpecifiers: the forms a parse reads (#5898)", () => {
	it("reads static, type, side-effect, re-export, dynamic, require, JSDoc and reference forms", () => {
		const source = [
			'import { a } from "./alpha";',
			'import { c } from /* R1-C2 */ "./commented";',
			'import type { T } from "./type-only";',
			'import "./beta";',
			'export * from "../gamma";',
			"import {",
			"\tmulti,",
			'} from "./multi-line";',
			'const d = await import("./delta");',
			'type Q = typeof import("./type-query");',
			'const e = require("./epsilon");',
			'import legacy = require("./legacy");',
			'/** @import { T } from "./jsdoc" */',
			'/// <reference path="./zeta.d.ts" />',
			'///  <reference  path = "./spaced.d.ts" />',
		].join("\n");
		expect(importSpecifiers(source, "importer.ts")).toEqual([
			"./alpha",
			"./commented",
			"./type-only",
			"./beta",
			"../gamma",
			"./multi-line",
			"./delta",
			"./type-query",
			"./epsilon",
			"./legacy",
			"./jsdoc",
			"./zeta.d.ts",
			"./spaced.d.ts",
		]);
	});

	// Recurrence: the rule reads only a statement's `source` field; any string
	// child of an export statement would read `export default "./x"` as one.
	it("does not read a default export or export assignment of a string", () => {
		expect(importSpecifiers('export default "./n1";\n', "importer.ts")).toEqual(
			[],
		);
		expect(importSpecifiers('export = "./n2";\n', "importer.ts")).toEqual([]);
	});

	it("reads JSX files with the TSX grammar and JS files with the JavaScript grammar", () => {
		const jsx = 'import { A } from "./a";\nexport const e = <A>don\'t</A>;\n';
		expect(importSpecifiers(jsx, "view.tsx")).toEqual(["./a"]);
		expect(
			importSpecifiers(`${jsx}const b = require("./b");\n`, "view.jsx"),
		).toEqual(["./a", "./b"]);
		expect(
			importSpecifiers('const c = require("./c");\n', "legacy.cjs"),
		).toEqual(["./c"]);
	});
});

// Recurrence: verify r5 V5-4. The grammar comes from the language registry
// (V5-2), and a row dropped from the napi map, or an extension the registry
// stopped resolving, would answer "could not tell" for a whole family.
describe("importSpecifiers: the registry picks the grammar (#5898)", () => {
	it.each([
		"a.ts",
		"a.mts",
		"a.cts",
		"a.d.ts",
		"A.TS",
		"a.tsx",
		"A.TSX",
		"a.js",
		"a.mjs",
		"a.cjs",
		"a.jsx",
		"A.JS",
		".eslintrc.js",
	])("reads %s", (file) => {
		expect(importSpecifiers('import "./a";\n', file)).toEqual(["./a"]);
	});

	// The JavaScript grammar's `export_statement` has its own `source` field.
	it("reads an export-from and an import in a JavaScript file", () => {
		expect(
			importSpecifiers(
				'export * from "./a";\nexport { b } from "./b";\nimport c from "./c";\n',
				"index.js",
			),
		).toEqual(["./a", "./b", "./c"]);
	});

	it("answers undefined for a language the registry names but the reader does not parse", () => {
		for (const file of ["a.vue", "a.html", "a.json", "a.py"]) {
			expect(importSpecifiers('import "./a";\n', file), file).toBeUndefined();
		}
	});
});

describe("importSpecifiers: could not tell (#5898)", () => {
	it("answers undefined for a path whose extension names no JS/TS grammar", () => {
		expect(importSpecifiers('import "./a";\n', "page.vue")).toBeUndefined();
		expect(importSpecifiers('import "./a";\n', "Makefile")).toBeUndefined();
		// No registry language at all, or one with no grammar.
		expect(importSpecifiers('import "./a";\n', "notes.zzz")).toBeUndefined();
		expect(importSpecifiers('import "./a";\n', "LICENSE")).toBeUndefined();
	});

	// Recurrence: a half-typed import, or an unclosed string, regex or call,
	// leaves the keyword in an ERROR node and the import out of every
	// statement; a recovered set there would hide the import from the cache.
	it("answers undefined when the parse leaves an import keyword in an error", () => {
		for (const source of [
			'import { a, from "./a";\nimport "./b";\n',
			'export { a, from "./a";\nimport "./b";\n',
			'const s = "abc\nimport "./a";\n',
			'const r = /abc\nimport "./a";\n',
			'foo(1, 2\nimport "./a";\n',
			'class A {\n  m( {\n}\nimport "./a";\n',
			"export { a,\n",
		]) {
			expect(importSpecifiers(source, "importer.ts"), source).toBeUndefined();
		}
	});

	// The grammar splits `export import X = require("x")` so its string sits in
	// no import; TypeScript reads it.
	it("answers undefined for an exported import-require alias", () => {
		expect(
			importSpecifiers('export import Q = require("./q");\n', "importer.ts"),
		).toBeUndefined();
	});

	// Recurrence: the identifier mark must match the keyword whole; an
	// unanchored match marks every file naming `importer` or `exportName`.
	it("reads a file whose identifiers merely contain import or export", () => {
		expect(
			importSpecifiers(
				'const importer = 1;\nconst exportName = importer;\nimport "./a";\n',
				"importer.ts",
			),
		).toEqual(["./a"]);
	});

	it("still reads a file whose only parse error is not an import", () => {
		expect(
			importSpecifiers(
				'const x = 1 +;\nimport "./a";\nexport * from "./b";\n',
				"importer.ts",
			),
		).toEqual(["./a", "./b"]);
	});
});
