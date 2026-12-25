/**
 * #5905: the finding entry as pi draws it when the user opts in, through pi's
 * own `CustomMessageComponent`. #6599: what a transcript says of a blocker that a
 * tool result told, read from pi's own `SessionManager`.
 */
import { stripVTControlCharacters } from "node:util";
import {
	CustomMessageComponent,
	initTheme,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
	blockerLines,
	findingIds,
	findingMessage,
	readTranscript,
	renderFindingMessage,
	sectionId,
	shownIds,
	toldBlocker,
	type ToldText,
	withToldTexts,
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

describe("#6599: the blockers a tool result told", () => {
	const CWD = "/proj";
	const FILE = "/proj/src/a.ts";
	const finding = (message: string, line = 3): Diagnostic => ({
		id: `${message}:${line}`,
		message,
		filePath: FILE,
		line,
		severity: "error",
		semantic: "blocking",
		tool: "biome",
		rule: "noDebugger",
	});
	/** The id the turn end asks for: the same findings, as the record holds them. */
	const asked = (...rows: Diagnostic[]) =>
		shownIds(findingIds(rows, { editedFile: FILE, root: CWD }));
	const session = () => {
		const manager = SessionManager.inMemory(CWD);
		return {
			/** One tool result; `shown` replaces the text pi-lens added. */
			tell: (
				texts: Omit<ToldText, "text">,
				{ shown = "STOP", details = undefined as unknown } = {},
			) =>
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "call",
					toolName: "write",
					content: [
						{ type: "text", text: "written" },
						{ type: "text", text: shown },
					],
					details: withToldTexts(details, [{ text: "STOP", ...texts }]),
					isError: false,
					timestamp: 0,
				} as never),
			shows: (...rows: Diagnostic[]) =>
				readTranscript(manager).showsBlocker("src/a.ts", asked(...rows)),
			namesLine: (row: Diagnostic) =>
				readTranscript(manager).showsLines(
					"src/a.ts",
					blockerLines([row], FILE),
				),
			showsSection: (text: string) =>
				readTranscript(manager).showsSection(sectionId(text)),
		};
	};
	const told = (shown: Diagnostic[], still: Diagnostic[] = []) => ({
		blockers: [toldBlocker(CWD, FILE, { shown, still })],
	});

	it("shows the same finding at another line, and no other finding", () => {
		// RECURRENCE GUARDED: a changed blocker must be told in full. A second
		// equal finding is one more problem, not the one already told.
		const { tell, shows } = session();
		tell(told([finding("Debugger statement")]));
		expect(shows(finding("Debugger statement", 40))).toBe(true);
		expect(shows(finding("Another message"))).toBe(false);
		expect(
			shows(finding("Debugger statement"), finding("Debugger statement", 9)),
		).toBe(false);
	});

	it("adds up what several edits told, and only what one of them showed in full", () => {
		// RECURRENCE GUARDED: "still unfixed" names a finding without its message, so
		// it may keep a told finding and never vouch for an untold one.
		const { tell, shows } = session();
		tell(told([finding("one")]));
		tell(told([finding("two")], [finding("one")]));
		expect(shows(finding("one"), finding("two"))).toBe(true);
		tell(told([], [finding("one"), finding("two"), finding("three")]));
		expect(shows(finding("one"), finding("two"))).toBe(true);
		expect(shows(finding("three"))).toBe(false);
	});

	it("knows the lines the last text named", () => {
		// RECURRENCE GUARDED: #5998: pi-lens's own format moved a told blocker, and
		// with no word of it the agent looks at the old line.
		const { tell, namesLine } = session();
		tell(told([finding("one", 3)]));
		expect(namesLine(finding("one", 3))).toBe(true);
		expect(namesLine(finding("one", 5))).toBe(false);
		tell(told([], [finding("one", 5)]));
		expect(namesLine(finding("one", 5))).toBe(true);
	});

	it("does not show a finding a later result no longer names", () => {
		// RECURRENCE GUARDED: a blocker that was fixed and came back is news.
		const { tell, shows } = session();
		tell(told([finding("one")]));
		tell(told([]));
		tell(told([], [finding("one")]));
		expect(shows(finding("one"))).toBe(false);
	});

	it("does not show a finding past the ones a block prints", () => {
		// RECURRENCE GUARDED: the block prints ten and a count; a finding added
		// behind the count must not read as told.
		const rows = Array.from({ length: 12 }, (_, i) => finding(`m${i}`));
		const { tell, shows } = session();
		tell(told(rows));
		expect(shows(...rows)).toBe(true);
		expect(shows(...rows, finding("m12"))).toBe(false);
		expect(shows(finding("m11"))).toBe(false);
	});

	it("shows nothing once another extension replaced the text", () => {
		// RECURRENCE GUARDED: pi keeps the details when a later handler swaps the
		// content, so the record alone does not prove the agent has the text.
		const { tell, shows, showsSection } = session();
		tell(
			{ ...told([finding("one")]), sections: [sectionId("a hint")] },
			{
				shown: "replaced",
			},
		);
		expect(shows(finding("one"))).toBe(false);
		expect(showsSection("a hint")).toBe(false);
	});

	it("keeps the tool's own details, and adds nothing to details it cannot extend", () => {
		// RECURRENCE GUARDED: pi draws the diff of an edit from its details.
		const { tell, shows } = session();
		tell(told([finding("one")]), { details: { diff: "+x" } });
		expect(shows(finding("one"))).toBe(true);
		expect(withToldTexts({ diff: "+x" }, [{ text: "t" }])).toMatchObject({
			diff: "+x",
		});
		expect(withToldTexts("text", [{ text: "t" }])).toBeUndefined();
		expect(withToldTexts(undefined, [])).toBeUndefined();
	});
});
