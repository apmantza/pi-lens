/**
 * #4483: which calls of a pi-lens tool change no file. The recurrence: a
 * `suppress` mark wrote its comment into a source, the rule looked at `apply`
 * alone, and a linter's late answer after it could still call an error old.
 */
import { describe, expect, it } from "vitest";
import { piLensCallReads } from "../../clients/tool-config.js";

describe("a call of a pi-lens tool that writes", () => {
	it.each([
		["ast_grep_replace", { pattern: "a", rewrite: "b", apply: true }],
		["lsp_navigation", { operation: "rename", newName: "b", apply: true }],
		["lsp_navigation", { operation: "rename_file", apply: true }],
		["lsp_navigation", { operation: "executeCommand", apply: true }],
		["lens_diagnostic_mark", { line: 1, disposition: "suppress" }],
		// What nobody declared counts as writing.
		["lsp_navigation", { operation: "rename", apply: "false" }],
		["lens_diagnostic_mark", { line: 1, disposition: "fix" }],
		["symbol_search", { query: "a", replaceWith: "b" }],
		["a_new_tool", {}],
		["constructor", {}],
	])("%s %j", (tool, input) => {
		expect(piLensCallReads(tool, input)).toBe(false);
	});

	it.each([
		["ast_grep_replace", { pattern: "a", rewrite: "b" }],
		["lsp_navigation", { operation: "rename", apply: false }],
		["lens_diagnostic_mark", { line: 1, disposition: "defer" }],
		["symbol_search", { query: "a", lang: undefined }],
		["project_report", undefined],
	])("but not %s %j", (tool, input) => {
		expect(piLensCallReads(tool, input)).toBe(true);
	});
});
