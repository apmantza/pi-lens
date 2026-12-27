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
import {
	errorGoneAt,
	noteCutWarnings,
	resetLateDelta,
	unreadIds,
} from "../../clients/dispatch/late-delta.js";
import { blockerSection } from "../../clients/open-blockers.js";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "./test-utils.js";
import {
	appendToldLine,
	openFindings,
	findingMessage,
	lateFindingsPart,
	lateRowLine,
	noteDroppedRun,
	noteLateAnswer,
	readTranscript,
	renderFindingMessage,
	sectionId,
	settleWarnings,
	splitLateRows,
	renderToldLine,
	TOLD_LINE_ENTRY_TYPE,
	splitTold,
	toldBlocker,
	toldRow,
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
		const head = (blockers: Parameters<typeof draw>[0]) =>
			plain(draw(blockers, false, 120)).map((line) =>
				line.replace(/ \(.* to expand\)$/, ""),
			);
		const one = [{ file: "src/app.ts", id: "x", errors: 2 }];
		expect(head(one)).toEqual([
			"pi-lens told the agent: 2 errors in src/app.ts",
		]);
		const two = [...one, { file: "b.ts", id: "y", errors: 1 }];
		expect(head(two)).toEqual(["pi-lens told the agent: 3 errors in 2 files"]);
		// #6623: an outdated one is not counted as an error of now.
		const stale = { file: "b.ts", id: "y", errors: 1, stale: true as const };
		expect(head([stale])).toEqual([
			"pi-lens told the agent: 1 outdated error in b.ts",
		]);
		expect(head([...one, stale])).toEqual([
			"pi-lens told the agent: 2 errors and 1 outdated error in 2 files",
		]);
		// A damaged one is in neither count.
		expect(head([...one, { ...stale, stale: "no" as never }])).toEqual([
			"pi-lens told the agent: 2 errors in src/app.ts",
		]);
		// An entry from before #6623, or one with only an advisory.
		expect(head(undefined)).toEqual(["pi-lens told the agent: advisory notes"]);
	});

	it("names what was told when no blocker is in it", () => {
		// RECURRENCE GUARDED: #6623. "turn-end findings" said nothing.
		const head = (details: Record<string, unknown>) =>
			renderFindingMessage(
				{
					details: {
						deliveries: [{ id: "d", source: "turn-end" }],
						...details,
					},
				} as never,
				{ expanded: false } as never,
				{ fg: (_: string, text: string) => text } as never,
			)
				?.render(100)
				.join("")
				.trim();
		const row = (kind: string, file: string, id: string) => ({
			id,
			kind,
			file,
		});
		const notes = Array.from({ length: 7 }, (_, i) =>
			row("style", i < 3 ? "a.ts" : "b.ts", String(i)),
		);
		expect(head({ rows: notes })).toBe(
			"pi-lens told the agent: 7 style notes in 2 files",
		);
		expect(head({ rows: [row("typo", "a.ts", "t")] })).toBe(
			"pi-lens told the agent: 1 possible typo in a.ts",
		);
		expect(
			head({ rows: [row("warn", "a.ts", "w"), row("style", "a.ts", "s")] }),
		).toBe("pi-lens told the agent: 1 warning and 1 style note in a.ts");
		expect(head({ resolved: ["a.ts"] })).toBe(
			"pi-lens told the agent: resolved blockers in a.ts",
		);
		expect(head({ resolved: ["a.ts", "b.ts"] })).toBe(
			"pi-lens told the agent: resolved blockers in 2 files",
		);
		// A damaged row is dropped; the rest still names the entry.
		expect(head({ rows: [{ id: "x" }, row("style", "a.ts", "s")] })).toBe(
			"pi-lens told the agent: 1 style note in a.ts",
		);
		// A row of an unknown kind, from a damaged session file, is not counted.
		expect(head({ rows: [row("bogus", "a.ts", "x")] })).toBe(
			"pi-lens told the agent: advisory notes",
		);
	});

	it("expands to the whole text the agent got", () => {
		const words = (text: string) => text.split(/\s+/).filter(Boolean);
		const drawn = plain(draw(undefined, true)).slice(1).join(" ");
		expect(words(drawn)).toEqual(words(CONTENT));
	});

	it("draws the same lines on a host that passes no key hint", () => {
		// RECURRENCE GUARDED: #6623. pi 1.8.0 passes `expanded` alone; calling its
		// absent `keyHint` would take the whole entry off the screen.
		const theme = { fg: (_: string, text: string) => text } as never;
		const lines = (
			component: { render(width: number): string[] } | undefined,
		) => plain(component?.render(120) ?? []);
		const message = findingMessage(
			{
				deliveries: [{ id: "d", source: "turn-end" }],
				content: CONTENT,
				blockers: [{ file: "src/app.ts", id: "x", errors: 2 }],
			},
			true,
		);
		const title = "pi-lens told the agent: 2 errors in src/app.ts";
		const host = { expanded: false } as never;
		expect(
			lines(renderFindingMessage(message as never, host, theme) as never),
		).toEqual([title]);
		const data = {
			file: "src/app.ts",
			text: CONTENT,
			blockers: [{ file: "src/app.ts", id: "x", errors: 2 }],
			blocked: false,
		};
		expect(
			lines(renderToldLine({ data } as never, host, theme) as never),
		).toEqual([title]);
	});

	it("counts no error for a block that names no open finding", () => {
		// RECURRENCE GUARDED: #6623 F6. The block of a fixed file counts at least
		// one error, so the line said "1 error" for a file that has none.
		const appendEntry = vi.fn();
		appendToldLine({ appendEntry } as never, {
			before: new Set(),
			content: [{ text: "resolved" }],
			told: [
				{
					text: "resolved",
					blockers: [
						toldBlocker("resolved", { file: "a.ts", fresh: [], still: [] }),
					],
				},
			],
			file: "a.ts",
			blocked: false,
		});
		expect(appendEntry.mock.calls[0]?.[1]).toMatchObject({
			file: "a.ts",
			blockers: [],
		});
	});

	it("draws no line wider than the terminal", () => {
		// RECURRENCE GUARDED: pi stops on a line wider than the terminal.
		for (const expanded of [false, true])
			for (const line of draw(undefined, expanded, 20))
				expect(visibleWidth(line)).toBeLessThanOrEqual(20);
	});
});

describe("#6623: a late row", () => {
	it.each([
		["Avoid eval. It runs any text.", "Avoid eval."],
		["Avoid e.g. eval! Use a parser.", "Avoid e.g. eval!"],
		["Avoid eval\n  in a.b code", "Avoid eval in a.b code"],
	])("says only the first sentence of %j", (message, said) => {
		// RECURRENCE GUARDED: a long rule text pushed the row past the message cap.
		const row = { id: "r", rule: "r", line: 2, column: 5, message };
		expect(lateRowLine("a.ts", row as Diagnostic)).toBe(
			`  a.ts:2:5 [r] ${said}`,
		);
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
	/** The findings as the turn end asks for them. */
	const asked = (...rows: Diagnostic[]) =>
		openFindings(rows, { editedFile: FILE, root: CWD });
	const session = () => {
		const manager = SessionManager.inMemory(CWD);
		const split = (...rows: Diagnostic[]) =>
			splitTold(
				asked(...rows),
				readTranscript(manager).shownFindings("src/a.ts"),
			);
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
			shows: (...rows: Diagnostic[]) => split(...rows).fresh.length === 0,
			/** Told at this line, and nothing else is told of the file. */
			knows: (...rows: Diagnostic[]) => split(...rows).known,
			showsSection: (text: string) =>
				readTranscript(manager).showsSection(sectionId(text)),
		};
	};
	/** The record of a text that prints every row and names every held one. */
	const told = (
		shown: Diagnostic[],
		still: Diagnostic[] = [],
		text = [
			...shown.map((row) => `L${row.line}: ${row.message}`),
			"still",
		].join("\n"),
		cut = false,
	) => ({
		blockers: [
			toldBlocker(text, {
				file: "src/a.ts",
				fresh: asked(...shown),
				still: asked(...still).map((one) => ({ ...one, was: undefined })),
				stillLine: "still",
				cut,
			}),
		],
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
		const { tell, knows } = session();
		tell(told([finding("one", 3)]));
		expect(knows(finding("one", 3))).toBe(true);
		expect(knows(finding("one", 5))).toBe(false);
		tell(told([], [finding("one", 5)]));
		expect(knows(finding("one", 5))).toBe(true);
	});

	it("does not show a finding a later result no longer names", () => {
		// RECURRENCE GUARDED: a blocker that was fixed and came back is news.
		const { tell, shows } = session();
		tell(told([finding("one")]));
		tell(told([]));
		tell(told([], [finding("one")]));
		expect(shows(finding("one"))).toBe(false);
	});

	it("counts a finding only when the text as sent prints its row", () => {
		// RECURRENCE GUARDED: #6599 review F1, F4: the ids came from the list that
		// went into the text, so a row the cap cut, or left to "... and 2 more",
		// was "reported earlier" though the agent never saw it.
		const rows = [finding("a", 1), finding("b", 2), finding("b c", 3)];
		const { tell, shows } = session();
		tell(told(rows, [], "STOP\n  L1: a\n  L2: b\n  L3: b"));
		expect(shows(finding("a", 1), finding("b", 2))).toBe(true);
		expect(shows(finding("b c", 3))).toBe(false);
		// One row for two equal findings tells one of them.
		tell(told([finding("a", 1), finding("a", 1)], [], "L1: a"));
		expect(shows(finding("a", 1))).toBe(true);
		expect(shows(finding("a", 1), finding("a", 1))).toBe(false);
	});

	it("counts a first row that is longer than the message cap", () => {
		// It can never be whole: not counted, it would come at every prompt.
		const { tell, shows } = session();
		tell(told([finding("long row"), finding("two")], [], "L3: long", true));
		expect(shows(finding("long row"))).toBe(true);
		expect(shows(finding("two"))).toBe(false);
	});

	it("knows a new line only from a text that prints it", () => {
		// RECURRENCE GUARDED: #6599 review F4: the short line names five places,
		// and all the lines counted as told.
		const at = (shift: number) =>
			Array.from({ length: 6 }, (_, i) => finding(`m${i}`, i + shift));
		const { tell, knows } = session();
		tell(told(at(1)));
		expect(knows(...at(1))).toBe(true);
		const retold = (shift: number) => {
			const { still } = splitTold(
				asked(...at(shift)),
				at(1).map((row, i) => ({
					id: asked(row)[0]?.id ?? "",
					line: String(i + 1),
				})),
			);
			return {
				blockers: [
					toldBlocker("still", {
						file: "src/a.ts",
						fresh: [],
						still,
						stillLine: "still",
					}),
				],
			};
		};
		tell(retold(20));
		expect(knows(...at(20))).toBe(false);
		expect(knows(...at(20).slice(0, 5), finding("m5", 6))).toBe(true);
	});

	it("keeps the old line when the cap cut the short line away", () => {
		// RECURRENCE GUARDED: #6599 review N1: the record would name a line the
		// agent never read, and the next turn would call that line known.
		const { tell, knows } = session();
		tell(told([finding("one", 3)]));
		tell({
			blockers: [
				toldBlocker("STOP (truncated)", {
					file: "src/a.ts",
					fresh: [],
					still: asked(finding("one", 7)).map((one) => ({ ...one, was: "3" })),
					stillLine: "still",
				}),
			],
		});
		expect(knows(finding("one", 7))).toBe(false);
		expect(knows(finding("one", 3))).toBe(true);
	});

	it("tells equal findings apart by their lines", () => {
		// RECURRENCE GUARDED: an equal new finding above an old one must not make
		// the old one news.
		const { tell, knows } = session();
		tell(told([finding("one", 3)]));
		tell(told([finding("one", 2)], [finding("one", 4)]));
		expect(knows(finding("one", 2), finding("one", 4))).toBe(true);
		expect(knows(finding("one", 4))).toBe(false);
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

describe("#6599: a blocker due for the prompt reminder", () => {
	it("moved only when the short line can say the new line", () => {
		// RECURRENCE GUARDED: review B2 made a moved blocker due. A demoted one
		// has no short line, and an entry from before #6599 names no line: either
		// read as moved would be sent at every prompt past the named places.
		const row: Diagnostic = {
			id: "a",
			tool: "biome",
			rule: "r",
			message: "one",
			filePath: "/w/a.ts",
			line: 5,
			severity: "error",
			semantic: "blocking",
		};
		const [open] = openFindings([row], { editedFile: "/w/a.ts", root: "/w" });
		const moved = (line: string | undefined, dead?: number[]) =>
			blockerSection(
				"/w",
				{ filePath: "/w/a.ts" },
				{
					body: "b",
					candidates: 1,
					kept: 1,
					suppressed: 0,
					unstructured: false,
					keptDiagnostics: [row],
				},
				"pi",
				{ shownFindings: () => [{ id: open?.id ?? "", line }] } as never,
				dead,
			).moved;
		expect(moved("L3")).toBe(true);
		expect(moved(open?.line)).toBe(false);
		expect(moved(undefined)).toBe(false);
		expect(moved("L3", [])).toBe(false);
	});
});

describe("#6623: a shown line for a tool result", () => {
	// RECURRENCE GUARDED: the line counted as something the agent was told, or
	// a damaged session entry broke the transcript view.
	const line = (data: unknown, expanded = false): string[] =>
		plain(
			renderToldLine(
				{ data } as never,
				{ expanded } as never,
				{ fg: (_: string, text: string) => text } as never,
			)?.render(100) ?? [],
		);
	const data = {
		file: "src/a.ts",
		text: "a note",
		blockers: [] as unknown[],
		blocked: false,
	};

	it("names the file, and shows the agent's text when expanded", () => {
		expect(line(data)).toEqual([
			"pi-lens told the agent: advisory notes in src/a.ts",
		]);
		expect(line(data, true).at(-1)).toBe("a note");
		expect(line({ ...data, blocked: true })).toEqual([
			"pi-lens told the agent: a blocker in src/a.ts",
		]);
		expect(line({ text: 1 })).toEqual([]);
	});

	it("is not something the transcript reader counts", () => {
		const session = SessionManager.inMemory();
		session.appendCustomEntry(TOLD_LINE_ENTRY_TYPE, {
			...data,
			blockers: [{ file: "src/a.ts", id: "x@1", errors: 1 }],
		});
		expect(readTranscript(session).shownFindings("src/a.ts")).toEqual([]);
	});
});

describe("#6623: the collapsed line names the expand key", () => {
	// RECURRENCE GUARDED: #6623. No message said it could be expanded.
	const hint = (width: number) =>
		draw([{ file: "src/app.ts", id: "x", errors: 2 }], false, width)
			.map((line) => stripVTControlCharacters(line).trim())
			.join("\n");

	it("on the same line, or on its own when the terminal is narrow", () => {
		expect(hint(100)).toMatch(/errors in src\/app\.ts \(.* to expand\)$/);
		expect(hint(50)).toMatch(/errors in src\/app\.ts\n\(.* to expand\)$/);
	});

	it("draws no hint once expanded", () => {
		expect(plain(draw(undefined, true)).join(" ")).not.toContain("to expand");
	});
});

describe("#6623: the record of warnings nobody read", () => {
	const FILE = "/nowhere/a.sh";
	const row = (severity: "error" | "warning", line: number): Diagnostic => ({
		id: "r",
		tool: "t",
		filePath: FILE,
		line,
		severity,
		semantic: "warning",
		message: "m",
	});
	afterEach(resetLateDelta);

	it("takes no error, whether cut or of a dropped run", () => {
		// RECURRENCE GUARDED: a cut error had a record beside the transcript. The
		// two disagreed, and equal errors were told again or never.
		const rows = [row("error", 1), row("warning", 2)];
		noteDroppedRun(FILE, { diagnostics: rows });
		expect(unreadIds(FILE).size).toBe(1);
		resetLateDelta();
		const split = splitLateRows(rows, { file: "a.sh", filePath: FILE });
		settleWarnings(FILE, split, () => false);
		expect(unreadIds(FILE).size).toBe(1);
		settleWarnings(FILE, split, () => true);
		expect(unreadIds(FILE).size).toBe(0);
	});

	it("is bounded per file", () => {
		// RECURRENCE GUARDED: a file count alone bounds no row count.
		const diagnostics = Array.from({ length: 600 }, (_, i) =>
			row("warning", i + 1),
		);
		noteDroppedRun(FILE, { diagnostics });
		expect(unreadIds(FILE).size).toBe(512);
	});

	it("keys a row in another file by that row's own file", () => {
		// RECURRENCE GUARDED: #6623 G1. A late runner can keep a row from a file
		// other than the pending one; its answer and unread records must follow it.
		const env = setupTestEnvironment("pi-lens-6623-g1-records-");
		try {
			const pending = path.join(env.tmpDir, "a.sh");
			const OTHER = path.join(env.tmpDir, "b.sh");
			fs.writeFileSync(pending, "echo a\n");
			fs.writeFileSync(OTHER, "echo b\n");
			const warning = { ...row("warning", 1), filePath: OTHER };
			const error = { ...row("error", 2), filePath: OTHER };
			noteDroppedRun(pending, { diagnostics: [warning] });
			noteLateAnswer(OTHER, "lsp", []);
			noteLateAnswer(pending, "lsp", [error]);
			const id = toldRow(error, "", OTHER).id.split("@")[0] ?? "";
			expect(unreadIds(OTHER).has(toldRow(warning, "", OTHER).id)).toBe(true);
			expect(unreadIds(pending).size).toBe(0);
			expect(errorGoneAt(OTHER, id)).toBeDefined();
			expect(errorGoneAt(pending, id)).toBeUndefined();
			// A cut warning of another file is recorded under that file too.
			const warningId = toldRow(warning, "", OTHER).id;
			noteCutWarnings(OTHER, [warningId], []);
			expect(unreadIds(OTHER).size).toBe(0);
			const split = splitLateRows([warning], {
				file: "a.sh",
				filePath: pending,
				fileOf: () => "b.sh",
			});
			settleWarnings(pending, split, () => false);
			expect(unreadIds(OTHER).has(warningId)).toBe(true);
			expect(unreadIds(pending).size).toBe(0);
		} finally {
			env.cleanup();
		}
	});

	it("reads the unread record of a row in another file from that file", () => {
		// RECURRENCE GUARDED: #6623 G1. A cut warning of another file is listed
		// again only when that file's own unread record holds it.
		const env = setupTestEnvironment("pi-lens-6623-g1-unread-");
		try {
			const pending = path.join(env.tmpDir, "a.sh");
			const OTHER = path.join(env.tmpDir, "b.sh");
			fs.writeFileSync(pending, "echo a\n");
			fs.writeFileSync(OTHER, "echo b\n");
			const warning: Diagnostic = {
				...row("warning", 1),
				filePath: OTHER,
				lateDelta: "unknown",
			};
			noteCutWarnings(OTHER, [], [toldRow(warning, "", OTHER).id]);
			const split = splitLateRows([warning], {
				file: "a.sh",
				filePath: pending,
				fileOf: () => "b.sh",
			});
			expect(split.listed).toContain(warning);
			expect(split.unknown).toEqual([]);
		} finally {
			env.cleanup();
		}
	});

	it("asks errorGoneAt about the row's own file", () => {
		// RECURRENCE GUARDED: #6623 G1. A gone error in another file must be
		// judged against that file's answers, not the pending file's.
		const env = setupTestEnvironment("pi-lens-6623-g1-gone-");
		try {
			const pending = path.join(env.tmpDir, "a.sh");
			const OTHER = path.join(env.tmpDir, "b.sh");
			fs.writeFileSync(pending, "echo a\n");
			fs.writeFileSync(OTHER, "echo b\n");
			const t0 = new Date(Date.now() - 5_000);
			fs.utimesSync(OTHER, t0, t0);
			const error: Diagnostic = {
				...row("error", 2),
				filePath: OTHER,
				lateDelta: "unknown",
			};
			noteLateAnswer(OTHER, "lsp", []);
			const t1 = new Date(Date.now() - 1_000);
			fs.utimesSync(OTHER, t1, t1);
			noteLateAnswer(OTHER, "lsp", [error]);
			const told = toldRow(error, "b.sh", OTHER);
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...told, mtimeMs: t0.getTime() - 1_000 }],
			});
			const split = splitLateRows([error], {
				file: "a.sh",
				filePath: pending,
				fileOf: () => "b.sh",
				transcript: readTranscript(session),
			});
			expect(split.listed).toContain(error);
			expect(split.repeated).toEqual([]);
		} finally {
			env.cleanup();
		}
	});
});

describe("#6623: a cut place covers an error only when it was told as one", () => {
	it("does not let a cut warning cover a later error at the same place", () => {
		const env = setupTestEnvironment("pi-lens-6623-cut-kind-");
		try {
			const file = path.join(env.tmpDir, "a.sh");
			fs.writeFileSync(file, "echo a\n");
			const at = new Date(Date.now() - 5_000);
			fs.utimesSync(file, at, at);
			const error: Diagnostic = {
				id: "r",
				tool: "t",
				filePath: file,
				line: 1,
				severity: "error",
				semantic: "warning",
				message: "m",
			};
			const told = toldRow(error, "a.sh", file);
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...told, kind: "warn", cut: true }],
			});
			const split = splitLateRows([error], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(split.listed).toContain(error);
			expect(split.alreadyTold).toBe(0);
			// A cut error does cover the error at its place.
			const second = SessionManager.inMemory(env.tmpDir);
			second.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...told, cut: true }],
			});
			const covered = splitLateRows([error], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(second),
			});
			expect(covered.alreadyTold).toBe(1);
			expect(covered.listed).toEqual([]);
		} finally {
			env.cleanup();
		}
	});
});

describe("#6623: a write stamp is the same write only when it is equal", () => {
	it("does not count an older stamp as fresh and agrees with toldBefore", () => {
		const env = setupTestEnvironment("pi-lens-6623-stamp-");
		try {
			const file = path.join(env.tmpDir, "a.sh");
			fs.writeFileSync(file, "echo a\n");
			const t0 = new Date(Date.now() - 5_000);
			const t1 = new Date(Date.now() - 1_000);
			fs.utimesSync(file, t1, t1);
			const error: Diagnostic = {
				id: "r",
				tool: "t",
				filePath: file,
				line: 1,
				severity: "error",
				semantic: "warning",
				message: "m",
			};
			const toldAtT1 = toldRow(error, "a.sh", file);
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [toldAtT1],
			});
			// A restore moves the file's time backward: another write, not fresh.
			fs.utimesSync(file, t0, t0);
			const restored = toldRow(error, "a.sh", file);
			const older = splitLateRows([error], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(older.alreadyTold).toBe(0);
			expect([...older.listed, ...older.repeated]).toContain(error);
			// A cut row at the older stamp is listed, and toldBefore says another
			// write too.
			const cutSession = SessionManager.inMemory(env.tmpDir);
			cutSession.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...toldAtT1, cut: true }],
			});
			const cut = splitLateRows([error], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(cutSession),
			});
			expect(cut.listed).toContain(error);
			expect(cut.toldBefore.has(error)).toBe(true);
			// The same stamp is the same write.
			fs.utimesSync(file, t1, t1);
			expect(toldRow(error, "a.sh", file).mtimeMs).toBe(toldAtT1.mtimeMs);
			expect(restored.mtimeMs).not.toBe(toldAtT1.mtimeMs);
			const same = splitLateRows([error], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(same.alreadyTold).toBe(1);
			expect([...same.listed, ...same.repeated]).toEqual([]);
		} finally {
			env.cleanup();
		}
	});
});

describe("#6623: a cut place takes no full text from another place", () => {
	it("leaves the cut row listed while an eligible moved row still pools", () => {
		const env = setupTestEnvironment("pi-lens-6623-pool-");
		try {
			const file = path.join(env.tmpDir, "a.sh");
			fs.writeFileSync(file, "echo a\n");
			const t0 = new Date(Date.now() - 5_000);
			const t1 = new Date(Date.now() - 1_000);
			fs.utimesSync(file, t0, t0);
			const error = (line: number): Diagnostic => ({
				id: "r",
				tool: "t",
				filePath: file,
				line,
				severity: "error",
				semantic: "warning",
				message: "m",
				lateDelta: "unknown",
			});
			const told = (line: number) => toldRow(error(line), "a.sh", file);
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...told(1), cut: true }, told(2), told(3)],
			});
			fs.utimesSync(file, t1, t1);
			const cut = error(1);
			const whole = error(2);
			const split = splitLateRows([whole, cut], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(split.repeated).toContain(whole);
			expect(split.repeated).not.toContain(cut);
			expect(split.listed).toContain(cut);
			expect(split.rowOf.get(cut)?.short).toBeUndefined();
			// A moved error with no cut mark of its own still uses the pool.
			const moved = error(4);
			const pooled = splitLateRows([whole, moved], {
				file: "a.sh",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(pooled.repeated).toContain(whole);
			expect(pooled.repeated).toContain(moved);
		} finally {
			env.cleanup();
		}
	});
});

describe("#6623: tool headings keep the row order", () => {
	it("renders contiguous tool groups and repeats a heading when the tool returns", () => {
		const env = setupTestEnvironment("pi-lens-6623-order-");
		try {
			const file = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(file, "const a = 1;\n");
			const t0 = new Date(Date.now() - 5_000);
			const t1 = new Date(Date.now() - 1_000);
			fs.utimesSync(file, t0, t0);
			const row = (
				line: number,
				tool: string,
				rule: string,
				message: string,
			): Diagnostic => ({
				id: `${tool}-${line}`,
				tool,
				rule,
				filePath: file,
				line,
				column: 1,
				severity: "warning",
				semantic: "warning",
				message,
			});
			const a1 = row(1, "tool-one", "r1", "m1");
			const b = row(2, "tool-two", "r2", "m2");
			const a2 = row(3, "tool-one", "r1", "m1");
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [toldRow(a2, "a.ts", file)],
			});
			fs.utimesSync(file, t1, t1);
			const split = splitLateRows([a1, b, a2], {
				file: "a.ts",
				filePath: file,
				transcript: readTranscript(session),
			});
			expect(split.listed).toEqual([a1, b, a2]);
			const part = lateFindingsPart({ file: "a.ts", split, suppressed: 0 });
			const at = (line: number) => part.text.indexOf(`a.ts:${line}:1`);
			expect(at(1)).toBeGreaterThanOrEqual(0);
			expect(at(1)).toBeLessThan(at(2));
			expect(at(2)).toBeLessThan(at(3));
			expect(part.text.match(/tool-one found 1 warning:/g)).toHaveLength(2);
			expect(part.text).toContain("tool-two found 1 warning:");
		} finally {
			env.cleanup();
		}
	});
});

describe("#6623: an old row without the cut mark keeps its meaning", () => {
	it("treats an old error row as its full text", () => {
		// RECURRENCE GUARDED: #6623 G2. An entry from before the optional mark
		// still counts as showing the error in full.
		const env = setupTestEnvironment("pi-lens-6623-old-row-");
		try {
			const pending = path.join(env.tmpDir, "a.sh");
			const file = path.join(env.tmpDir, "b.sh");
			fs.writeFileSync(pending, "echo a\n");
			fs.writeFileSync(file, "echo b\n");
			const t0 = new Date(Date.now() - 5_000);
			const t1 = new Date(Date.now() - 1_000);
			fs.utimesSync(file, t1, t1);
			const error: Diagnostic = {
				id: "r",
				tool: "t",
				filePath: file,
				line: 2,
				severity: "error",
				semantic: "warning",
				message: "m",
				lateDelta: "unknown",
			};
			const told = toldRow(error, "b.sh", file);
			expect(told.cut).toBeUndefined();
			const session = SessionManager.inMemory(env.tmpDir);
			session.appendCustomMessageEntry("pilens:finding", "old text", false, {
				deliveries: [{ id: "d", source: "turn-end" }],
				rows: [{ ...told, mtimeMs: t0.getTime() }],
			});
			const split = splitLateRows([error], {
				file: "a.sh",
				filePath: pending,
				fileOf: () => "b.sh",
				transcript: readTranscript(session),
			});
			expect(split.repeated).toContain(error);
			expect(split.listed).toEqual([]);
			expect(split.rowOf.get(error)?.short).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
