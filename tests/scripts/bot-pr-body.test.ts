/**
 * The shared assembler for the nightly's bot PR bodies (#6011).
 *
 * Recurrence this prevents: the runner-fixture drift PR (#6010) opened with a
 * body that had none of the template sections, because its composer spelled
 * the skeleton by hand. The assembler refuses a missing section instead of
 * opening a PR the land gate then refuses. Whether each real composer's output
 * passes the body lint is `bot-refresh-pr-body-lint.test.ts`; this file pins
 * the assembler's own contract.
 */
import { describe, expect, it } from "vitest";
import { renderBotPrBody } from "../../scripts/lib/bot-pr-body.mjs";

const body = {
	summary: ["One sentence."],
	refs: [7, 8],
	remaining: { issue: 8, text: "the rest stays." },
	notes: ["- a note"],
	outline: ["- a change"],
	tests: ["Control: tests/x.test.ts: reason."],
	classSweep: ["none: no code.", "", "Alignment: none: no family member"],
	observability: ["none: no new failure path."],
	foldCheck: ["none: nothing to fold."],
};

describe("renderBotPrBody", () => {
	it("orders the template sections and puts Remaining after Refs", () => {
		const out = renderBotPrBody(body);
		const at = (needle: string) => out.indexOf(needle);
		const order = [
			"## Summary",
			"Refs #7, #8.",
			"Remaining #8: the rest stays.",
			"## Notes for the reviewer",
			"## Change outline",
			"## Proof and checks",
			"### Tests",
			"### Class sweep",
			"### Observability",
			"### Fold check",
		].map(at);
		expect(order.every((n) => n >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(out.endsWith("\n")).toBe(true);
	});

	it("puts the trailer after the last section", () => {
		const out = renderBotPrBody({ ...body, trailer: ["<!-- marker -->"] });
		expect(out.endsWith("none: nothing to fold.\n\n<!-- marker -->\n")).toBe(
			true,
		);
	});

	it.each([
		"notes",
		"outline",
		"tests",
		"classSweep",
		"observability",
		"foldCheck",
	])("refuses an empty %s section", (key) => {
		expect(() => renderBotPrBody({ ...body, [key]: [] })).toThrow(
			/empty ".*" section/,
		);
	});
});
