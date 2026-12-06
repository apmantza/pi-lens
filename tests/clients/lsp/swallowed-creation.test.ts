/** #5835: which creations a server's module-not-found reports name. */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	creationsReportedMissing,
	importedModuleNames,
	MISSING_MODULE_NAMES_CHARS_MAX,
	MISSING_MODULE_NAMES_MAX,
	missingModuleNames,
} from "../../../clients/lsp/swallowed-creation.js";

const notFound = (specifier: string, code: number | string = 2307) => ({
	code,
	message: `Cannot find module '${specifier}' or its corresponding type declarations.`,
});
const file = (name: string) => path.join("/proj", "scripts", name);
const matched = (specifier: string, creations: string[]) =>
	creationsReportedMissing(creations, [
		missingModuleNames([notFound(specifier)]).names,
	]);

describe("creationsReportedMissing (#5835)", () => {
	it.each([
		["./sync-roster.ts", "sync-roster.ts"],
		["./sync-roster", "sync-roster.tsx"],
		["../scripts/sync-roster.js", "sync-roster.ts"],
		["@/lib/sync-roster", "sync-roster.mts"],
		["./types", "types.d.ts"],
		["./Sync-Roster", "sync-roster.ts"],
		["./sub", path.join("sub", "index.ts")],
		["./sub/index", path.join("sub", "index.ts")],
	])("matches an import of %s to the created %s", (specifier, created) => {
		expect(matched(specifier, [file(created)])).toEqual([file(created)]);
	});

	it.each([
		["./sync-roster", "sync-roster.test.ts"],
		["./sync", "sync-roster.ts"],
		["./other", path.join("sub", "index.ts")],
	])(
		"does not match an import of %s to the created %s",
		(specifier, created) => {
			expect(matched(specifier, [file(created)])).toEqual([]);
		},
	);

	it("reads only the module-not-found codes", () => {
		expect(missingModuleNames([notFound("./a", 2305)]).names).toEqual([]);
		expect(missingModuleNames([notFound("./a", "2792")]).names).toEqual(["a"]);
		expect(
			missingModuleNames([{ message: "Cannot find module './a'" }]).names,
		).toEqual([]);
	});
});

describe("missingModuleNames bounds (#5835)", () => {
	// Recurrence: AGENTS.md shape 9. The per-path map bounded its paths and kept
	// every name, duplicates included, so one broken file's cost was unbounded.
	it("keeps a name once however many imports report it", () => {
		const repeated = ["./a", "./a", "../x/a", "./b", "./a"].map((s) =>
			notFound(s),
		);
		expect(missingModuleNames(repeated)).toEqual({
			names: ["a", "b"],
			dropped: 0,
		});
	});

	it("keeps the first names up to the count cap and counts the rest", () => {
		const reports = Array.from(
			{ length: MISSING_MODULE_NAMES_MAX + 3 },
			(_, i) => notFound(`./m${i}`),
		);
		const { names, dropped } = missingModuleNames(reports);
		expect(names).toHaveLength(MISSING_MODULE_NAMES_MAX);
		expect(names[0]).toBe("m0");
		expect(dropped).toBe(3);
	});

	it("keeps a path's names within the size cap and counts the rest", () => {
		const long = (i: number) =>
			`n${i}`.padEnd(Math.floor(MISSING_MODULE_NAMES_CHARS_MAX / 4), "x");
		const { names, dropped } = missingModuleNames(
			Array.from({ length: 6 }, (_, i) => notFound(`./${long(i)}`)),
		);
		expect(names.join("").length).toBeLessThanOrEqual(
			MISSING_MODULE_NAMES_CHARS_MAX,
		);
		expect(names.length).toBeGreaterThan(0);
		expect(names.length + dropped).toBe(6);
		expect(dropped).toBeGreaterThan(0);
	});

	it("drops a single name larger than the whole size cap", () => {
		const huge = "h".repeat(MISSING_MODULE_NAMES_CHARS_MAX + 1);
		expect(
			missingModuleNames([notFound(`./${huge}`), notFound("./ok")]),
		).toEqual({ names: ["ok"], dropped: 1 });
	});
});

describe("importedModuleNames (#5835)", () => {
	it("extracts stems from static, side-effect, re-export, dynamic, require, JSDoc and triple-slash forms", () => {
		const source = [
			'import { a } from "./alpha.ts";',
			'import "./beta.js";',
			'export { c } from "../lib/gamma.mts";',
			'export * from "@app/delta";',
			'const e = await import("./epsilon.tsx");',
			'const f = require("./zeta");',
			'/** @import { Eta } from "./eta.d.ts" */',
			'/// <reference path="./theta.d.ts" />',
		].join("\n");
		expect(importedModuleNames(source, "importer.ts")).toEqual([
			"alpha",
			"beta",
			"gamma",
			"delta",
			"epsilon",
			"zeta",
			"eta",
			"theta",
		]);
	});

	it("deduplicates repeated stems and returns empty for files with no imports", () => {
		expect(
			importedModuleNames(
				'import { a } from "./same.ts";\nimport { b } from "../x/Same.js";\n',
				"importer.ts",
			),
		).toEqual(["same"]);
		expect(importedModuleNames("export const x = 1;\n", "importer.ts")).toEqual(
			[],
		);
	});

	// Recurrence: an empty list here would read as "imports nothing"; the
	// first-open path must see that it cannot tell and leave the reload to the
	// publication.
	it("answers undefined when the importer's imports cannot be told", () => {
		expect(
			importedModuleNames('import { a, from "./new_mod";\n', "importer.ts"),
		).toBeUndefined();
	});
});
