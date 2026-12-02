/**
 * #5835 / #5898 r4: the one import scanner (`clients/import-specifiers.ts`).
 * The shared regex read `Array.from("./b")` as an import (Greptile P1), and a
 * string literal ending in a keyword as a real one (CodeRabbit): either one
 * consumed the quote that opens the next real import, so `importsChanged`
 * never saw it. Member keywords and keywords inside strings are not forms.
 */
import { describe, expect, it } from "vitest";
import { importSpecifiers } from "../../clients/import-specifiers.js";

describe("importSpecifiers: keywords that are not import forms (#5898)", () => {
	// Recurrence: Greptile P1 on #5898 (PRRT_kwDORt8rec6-rWcG). `from` takes a
	// quote directly; the optional `(` belongs to `import` and `require` only.
	it('does not read Array.from("...") as an import', () => {
		expect(importSpecifiers('Array.from("./b")')).toEqual([]);
	});

	// The paren rule alone: a bare `from(...)` call (a local `from`, such as
	// RxJS's) has no member dot, so only the `from` form decides it.
	it('does not read a bare from("...") call as an import', () => {
		expect(importSpecifiers('const s = from("./b");')).toEqual([]);
	});

	it("reads the real import beside an Array.from call, not the call", () => {
		expect(
			importSpecifiers('const a = Array.from("./b");\nimport "./c";'),
		).toEqual(["./c"]);
	});

	// Recurrence: a member call named like a keyword is not an import; the
	// `(?<!\.)` lookbehind on the keyword is the guard.
	it("does not read a member call named import or require as an import", () => {
		expect(importSpecifiers('foo.require("./x")')).toEqual([]);
		expect(importSpecifiers('obj.import("./y")')).toEqual([]);
	});

	// Recurrence: CodeRabbit on #5898 (PRRT_kwDORt8rec6-rdKl). The string "from"
	// ends in `from"`, which the old regex took for `from "` and read to the
	// next quote as `; import `, hiding `./a`.
	it("does not let a string ending in from hide the import after it", () => {
		expect(importSpecifiers('const label = "from"; import "./a";')).toEqual([
			"./a",
		]);
	});

	it("does not let a string ending in import hide the import after it", () => {
		expect(
			importSpecifiers('const m = "Cannot import"; import "./a";'),
		).toEqual(["./a"]);
	});
});

describe("importSpecifiers: the admitted forms still yield (control)", () => {
	it("reads static, side-effect, dynamic, require, JSDoc and reference forms", () => {
		const source = [
			'import { a } from "./alpha";',
			'import "./beta";',
			'export * from "../gamma";',
			'const d = await import("./delta");',
			'const d2 = await import ("./d2");',
			'const e = require("./epsilon");',
			'/** @import { T } from "./jsdoc" */',
			'/// <reference path="./zeta.d.ts" />',
		].join("\n");
		expect(importSpecifiers(source)).toEqual([
			"./alpha",
			"./beta",
			"../gamma",
			"./delta",
			"./d2",
			"./epsilon",
			"./jsdoc",
			"./zeta.d.ts",
		]);
	});
});
