/**
 * #6247: the LSP spec-contract rule list is well formed.
 *
 * Recurrence this file prevents: a rule whose section names no 3.18 anchor
 * (a typo, or a 3.17 name the 3.18 page renamed) points every deviation and
 * every matrix row filed under it at nothing a reader can open; two rules with
 * one id or one handler make a deviation ambiguous. The nightly iterates the
 * list, so a malformed rule reaches the artifact unseen.
 *
 * The anchors are the page's own `<a name>` values, committed in
 * `tests/fixtures/lsp-spec-3.18-anchors.json` with the fetch date.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	RULE_IDS,
	SPEC_RULES,
	type SpecRule,
} from "../../clients/lsp/spec-contract.js";

const anchors = new Set<string>(
	(
		JSON.parse(
			fs.readFileSync(
				path.join(__dirname, "../fixtures/lsp-spec-3.18-anchors.json"),
				"utf8",
			),
		) as { anchors: string[] }
	).anchors,
);

const rules: readonly SpecRule[] = SPEC_RULES;

describe("LSP spec-contract rules (#6247)", () => {
	it("reads a real anchor list", () => {
		// An emptied fixture would pass the section check below vacuously.
		expect(anchors.size).toBeGreaterThan(400);
	});

	it("gives every rule a unique id and a unique default handler", () => {
		expect(new Set(RULE_IDS).size).toBe(rules.length);
		expect(new Set(rules.map((r) => r.defaultHandler)).size).toBe(rules.length);
		for (const rule of rules) expect(rule.id).toMatch(/^[A-Z][A-Z_]*[A-Z]$/);
	});

	it("quotes the spec text for every rule and names each method once", () => {
		// Recurrence (#6247 slice 2): a row with no quoted text states a reading
		// nobody can check against the page; a method listed twice on one row,
		// or a wire rule that claims a handler, miscounts the method census.
		for (const rule of rules) {
			expect(rule.quote.trim().length, rule.id).toBeGreaterThan(20);
			const named = [...(rule.sends ?? []), ...(rule.handles ?? [])];
			expect(new Set(named).size, rule.id).toBe(named.length);
			if (rule.census === "wire") {
				expect(rule.handles ?? [], rule.id).toEqual([]);
				expect(rule.sends?.length, rule.id).toBeGreaterThan(0);
			}
		}
	});

	it("names a section that exists on the 3.18 page for every rule", () => {
		const missing = rules
			.filter((rule) => !anchors.has(rule.section.slice(1)))
			.map((rule) => `${rule.id} -> ${rule.section}`);
		expect(missing).toEqual([]);
	});
});
