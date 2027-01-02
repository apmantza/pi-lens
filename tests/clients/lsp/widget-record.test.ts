/**
 * Recurrence (#6758): the two tools each had their own copy of this write, and
 * they differ in `content`. With "" the owner cannot read an inline mark, so a
 * caller that passes the file's text must keep its marked rows out of the store.
 */
import { describe, expect, it } from "vitest";
import { reconcileFromLsp } from "../../../clients/lsp/widget-record.js";

const marked = "const a = 1; // nosemgrep\n";
const diags = [
	{
		severity: 1 as const,
		message: "m",
		source: "Semgrep",
		code: "r",
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	},
];

function rowsFor(content: string) {
	return reconcileFromLsp("/nowhere/a.ts", diags, {
		scanOrigin: "lsp_diagnostics",
		cwd: "/nowhere",
		fileRole: "source",
		content,
		writeIndex: () => undefined,
		observedAt: undefined,
		incomplete: false,
		keep: () => new Set(),
	}).rows;
}

describe("reconcileFromLsp content", () => {
	it("keeps a row the file's text marks out of the record", () => {
		expect(rowsFor("")).toHaveLength(1);
		expect(rowsFor(marked)).toHaveLength(0);
	});
});
