/** #5835: which creations a server's module-not-found reports name. */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	creationsReportedMissing,
	missingModuleNames,
} from "../../../clients/lsp/swallowed-creation.js";

const notFound = (specifier: string, code: number | string = 2307) => ({
	code,
	message: `Cannot find module '${specifier}' or its corresponding type declarations.`,
});
const file = (name: string) => path.join("/proj", "scripts", name);
const matched = (specifier: string, creations: string[]) =>
	creationsReportedMissing(creations, [
		missingModuleNames([notFound(specifier)]),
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
		expect(missingModuleNames([notFound("./a", 2305)])).toEqual([]);
		expect(missingModuleNames([notFound("./a", "2792")])).toEqual(["a"]);
		expect(
			missingModuleNames([{ message: "Cannot find module './a'" }]),
		).toEqual([]);
	});
});
