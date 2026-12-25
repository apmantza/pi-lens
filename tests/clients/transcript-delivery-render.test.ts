/**
 * #5905: the finding entry as pi draws it when the user opts in, through pi's
 * own `CustomMessageComponent`.
 */
import { stripVTControlCharacters } from "node:util";
import {
	CustomMessageComponent,
	initTheme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
	findingMessage,
	renderFindingMessage,
} from "../../clients/transcript-delivery.js";

beforeAll(() => initTheme("dark"));

const CONTENT = [
	"Unresolved from this turn — src/app.ts:",
	`  L3: ${"a long message ".repeat(12)}END-OF-LINE`,
	"  L9: Debugger statement",
].join("\n");

const plain = (lines: readonly string[]): string[] =>
	lines.map((line) => stripVTControlCharacters(line).trimEnd()).filter(Boolean);

function draw(
	blockers: Parameters<typeof findingMessage>[0]["blockers"],
	expanded: boolean,
	width = 60,
) {
	const message = findingMessage(
		{
			deliveries: [{ id: "d", source: "turn-end" }],
			content: CONTENT,
			blockers,
		},
		true,
	);
	const component = new CustomMessageComponent(
		{ ...message, role: "custom", timestamp: 0 } as never,
		renderFindingMessage as never,
	);
	component.setExpanded(expanded);
	return component.render(width);
}

describe("#5905: a shown finding", () => {
	it("is one line until the user expands it", () => {
		const one = [{ file: "src/app.ts", id: "x", errors: 2 }];
		expect(plain(draw(one, false))).toEqual([
			"pi-lens told the agent: 2 errors in src/app.ts",
		]);
		const two = [...one, { file: "b.ts", id: "y", errors: 1 }];
		expect(plain(draw(two, false))).toEqual([
			"pi-lens told the agent: 3 errors in 2 files",
		]);
		expect(plain(draw(undefined, false))).toEqual([
			"pi-lens told the agent: turn-end findings",
		]);
	});

	it("expands to the whole text the agent got", () => {
		const words = (text: string) => text.split(/\s+/).filter(Boolean);
		const drawn = plain(draw(undefined, true)).slice(1).join(" ");
		expect(words(drawn)).toEqual(words(CONTENT));
	});

	it("draws no line wider than the terminal", () => {
		// RECURRENCE GUARDED: pi stops on a line wider than the terminal.
		for (const expanded of [false, true])
			for (const line of draw(undefined, expanded, 20))
				expect(visibleWidth(line)).toBeLessThanOrEqual(20);
	});
});
