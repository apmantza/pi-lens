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

describe("importSpecifiers: could not tell (#5898)", () => {
	it("answers undefined for a path whose extension names no JS/TS grammar", () => {
		expect(importSpecifiers('import "./a";\n', "page.vue")).toBeUndefined();
		expect(importSpecifiers('import "./a";\n', "Makefile")).toBeUndefined();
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

	it("still reads a file whose only parse error is not an import", () => {
		expect(
			importSpecifiers(
				'const x = 1 +;\nimport "./a";\nexport * from "./b";\n',
				"importer.ts",
			),
		).toEqual(["./a", "./b"]);
	});
});
