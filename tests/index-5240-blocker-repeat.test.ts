/**
 * #5240, #5532, #5905: how often the agent is told about a blocker it has not
 * fixed.
 *
 * Recurrence prevented: a stuck blocker came in full at every later prompt
 * (28 full deliveries in 21 prompts, #5532), and the turn end repeated what the
 * tool result beside it had just said (#6599). The transcript replays both, so
 * a blocker it shows comes back only inside a message that other news makes, as
 * one line. The first two blocks take the tool results' text away
 * (`stripToolTexts`), so the entries tell; the last one leaves it.
 * `index-5905-findings-in-transcript.test.ts` holds the replay and return rows.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary; no store, cache or composer is replaced.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CacheManager } from "../clients/cache-manager.js";
import type { TurnEndFindingsCache } from "../clients/git-guard.js";
import { BLOCKER_REMINDER_HEADING } from "../clients/runtime-context.js";
import {
	activateMarkTool,
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	MARKED_FILE,
	markFalsePositive,
	seed,
	step,
	toolResults,
	writeTarget,
	stripToolTexts,
} from "./support/pi-session-commit-gate.js";
import {
	entriesWith,
	findingEntries,
	stageTestBatch,
	toldIn,
} from "./support/pi-session-findings.js";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type PiFauxReply,
	type PiProviderRequest,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const CASE_TIMEOUT_MS = 120_000;

/** Past pi's `keepRecentTokens`, so a compaction summarizes what came before. */
const LONG_PROMPT = "word ".repeat(20_000);
/** Two debuggers: the same file with other blocking content than `BLOCKING_FILE`. */
const CHANGED_BLOCKING_FILE =
	"const a = 1;\nexport function f() {\n\tdebugger;\n\tdebugger;\n\treturn a;\n}\n";
/** More debugger statements than one turn-end message has lines for. */
const LONG_BLOCKING_FILE = `export function f() {\n${"\tdebugger;\n".repeat(30)}}\n`;

/**
 * A project whose blockers only the bundled rules report. A linter found on
 * PATH would report each debugger statement once more, on some machines only.
 */
function project(name: string): { proj: string } {
	const { proj } = seed(fixture.root, name, CLEAN_FILE);
	fs.writeFileSync(
		path.join(proj, ".pi-lens.json"),
		JSON.stringify({
			dispatch: { disabledRunners: ["biome-check-json", "eslint", "oxlint"] },
		}),
	);
	return { proj };
}

const write = (
	proj: string,
	name: string,
	content = BLOCKING_FILE,
): PiFauxReply[] => [
	step(writeTarget(path.join(proj, "src", name), content), "writing"),
	endTurn("turn done"),
];
const listen = (times = 1): PiFauxReply[] =>
	Array.from({ length: times }, () => endTurn("listening"));

async function open(
	name: string,
	build: (proj: string) => PiFauxReply[],
	flags = GUARDED_FLAGS,
): Promise<PiSession> {
	const { proj } = project(name);
	return startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(flags),
		responses: build(proj),
		extraExtensions: { after: [stripToolTexts(fixture.root)] },
	});
}

async function run(handle: PiSession, prompts: number): Promise<void> {
	for (let turn = 1; turn <= prompts; turn++) await handle.prompt(`p${turn}`);
}

const section = (name: string): string =>
	`Unresolved from this turn — ${path.join("src", name)}`;
const pointer = (name: string): string =>
	`Still unfixed in ${path.join("src", name)}: `;
/** For each finding entry that names `src/<name>`: how it renders it. */
const rendered = (handle: PiSession, name: string): string[] =>
	findingEntries(handle).flatMap(({ content }) =>
		content.includes(section(name))
			? ["full"]
			: content.includes(pointer(name))
				? ["pointer"]
				: [],
	);
const lastRequest = (handle: PiSession): PiProviderRequest =>
	handle.requests.at(-1) as PiProviderRequest;

describe("#5532, #6599: a stuck blocker comes in full once", () => {
	it(
		"while the session raises and fixes others, and stays held by the tools",
		async () => {
			// RECURRENCE GUARDED: #5532 review r1 F1, F2. Every change of the set sent
			// the stuck blocker in full again.
			const handle = await open("cycles", (proj) => [
				...write(proj, "bad.ts"),
				...Array.from({ length: 4 }, () => [
					...write(proj, "a.ts"),
					...write(proj, "a.ts", CLEAN_FILE),
				]).flat(),
				step(
					fauxToolCall("lens_diagnostics", {
						source: "session",
						mode: "all",
						severity: "error",
					}),
					"listing",
				),
				step(commitAttempt(), "committing"),
				endTurn("done"),
			]);
			await run(handle, 10);
			const bad = rendered(handle, "bad.ts");
			expect(bad[0]).toBe("full");
			expect(new Set(bad.slice(1))).toEqual(new Set(["pointer"]));
			// The transient blocker is its own: a fix ends it, its return is news.
			expect(rendered(handle, "a.ts")).toEqual([
				"full",
				"full",
				"full",
				"full",
			]);
			const last = lastRequest(handle);
			expect(toolResults(last, "lens_diagnostics")[0]?.text).toContain(
				"bad.ts",
			);
			expect(toolResults(last, "bash")[0]?.text).toContain(GATE_BLOCK);
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"each blocker alone, and in full again when its content changed",
		async () => {
			// RECURRENCE GUARDED: #5532 review r1 Q1: a joiner brought the other
			// blocker back in full; a line that outlived the blocker's content would
			// point at a text the agent was never given.
			const handle = await open("alone", (proj) => [
				...write(proj, "bad.ts"),
				...write(proj, "b.ts"),
				...write(proj, "c.ts"),
				...write(proj, "d.ts"),
				...write(proj, "bad.ts", CHANGED_BLOCKING_FILE),
			]);
			await run(handle, 5);
			expect(rendered(handle, "bad.ts")).toEqual([
				"full",
				"pointer",
				"pointer",
				"pointer",
				"full",
			]);
			expect(rendered(handle, "d.ts")[0]).toBe("full");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"and in full, not as a pointer, once pi compacted the texts away",
		async () => {
			// RECURRENCE GUARDED: #5905: a pointer to a text the request no longer
			// holds tells the agent nothing.
			const handle = await open("compacted", (proj) => [
				...write(proj, "bad.ts"),
				...write(proj, "b.ts"),
				...write(proj, "c.ts"),
				...write(proj, "d.ts"),
				...listen(),
				endTurn("summary"),
				...listen(),
			]);
			await run(handle, 4);
			expect(rendered(handle, "bad.ts").at(-1)).toBe("pointer");
			await handle.prompt(LONG_PROMPT);
			await handle.compact();
			await handle.prompt("p6");
			const [back] = toldIn(lastRequest(handle));
			expect(back?.text).toContain(BLOCKER_REMINDER_HEADING);
			expect(back?.text).toContain(section("bad.ts"));
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"tells nothing while /lens-context-toggle holds the findings back",
		async () => {
			// RECURRENCE GUARDED: #5532 review r3: a turn end counted its blockers
			// when it staged them, so the first message after the toggle carried only
			// a pointer.
			const handle = await open(
				"toggle-off",
				(proj) => [
					...write(proj, "bad.ts"),
					...write(proj, "a.ts"),
					...write(proj, "a.ts", CLEAN_FILE),
					...write(proj, "a.ts"),
					...write(proj, "a.ts", CLEAN_FILE),
					...listen(),
				],
				[...GUARDED_FLAGS, ["no-lens-context", true]],
			);
			await run(handle, 5);
			expect(findingEntries(handle)).toEqual([]);
			await handle.prompt("/lens-context-toggle");
			await handle.prompt("p6");
			expect(rendered(handle, "bad.ts")).toEqual(["full"]);
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);
});

describe("#5905: what the transcript does not show comes with the next prompt", () => {
	it(
		"a blocker the message cap cut",
		async () => {
			// RECURRENCE GUARDED: #5532 review r2 N3: a blocker that the cap cut from
			// every message was never shown.
			const handle = await open("cut", (proj) => [
				step(
					writeTarget(path.join(proj, "src", "long.ts"), LONG_BLOCKING_FILE),
					"writing",
				),
				step(
					writeTarget(path.join(proj, "src", "zlast.ts"), BLOCKING_FILE),
					"writing",
				),
				endTurn("turn done"),
				...listen(3),
			]);
			await run(handle, 1);
			expect(findingEntries(handle)[0]?.content).not.toContain(
				section("zlast.ts"),
			);
			await handle.prompt("p2");
			await handle.prompt("p3");
			const entries = findingEntries(handle).length;
			await handle.prompt("p4");
			expect(rendered(handle, "zlast.ts")).toEqual(["full"]);
			expect(findingEntries(handle)).toHaveLength(entries);
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"but not one the agent marked, though another session holds a blocker",
		async () => {
			// RECURRENCE GUARDED: #5254 review r1 F1: the check asked whether ANY
			// session held a blocker, so the primary's let the marked one through.
			const { proj } = project("marked");
			const session = (responses: PiFauxReply[]) =>
				startPiSession({
					root: fixture.root,
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
				});
			const theirs = path.join(proj, "src", "theirs.ts");
			const primary = await session(write(proj, "mine.ts"));
			const secondary = await session([
				step(writeTarget(theirs, MARKED_FILE), "writing"),
				endTurn("turn done"),
				step(activateMarkTool()),
				step(markFalsePositive(theirs)),
				endTurn("marked"),
				...listen(),
				endTurn("summary"),
				...listen(),
			]);
			try {
				await primary.prompt("p1");
				await run(secondary, 2);
				expect(rendered(secondary, "theirs.ts")).toEqual(["full"]);
				await secondary.prompt(LONG_PROMPT);
				await secondary.compact();
				await secondary.prompt("p4");
				expect(toldIn(lastRequest(secondary))).toEqual([]);
				expect(rendered(primary, "mine.ts")).toEqual(["full"]);
				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
			} finally {
				await secondary.dispose();
				await primary.dispose();
			}
		},
		CASE_TIMEOUT_MS,
	);
});

describe("#6599 review F1, F4: only what a text prints counts as told", () => {
	/** Lines named with their message, in every text that reached the model. */
	const toldLines = (texts: readonly string[]): number[] =>
		texts.flatMap((text) =>
			[...text.matchAll(/^ {2}L(\d+): Debugger statement .*$/gm)].map((row) =>
				Number(row[1]),
			),
		);
	const linesFrom = (first: number, count: number) =>
		Array.from({ length: count }, (_, i) => first + i);

	it.each([
		["the entries tell", [stripToolTexts]],
		["the tool result tells first", []],
	] as const)(
		"ten blockers in one file: each is told once, whatever the cap cut (%s)",
		async (_name, after) => {
			// RECURRENCE GUARDED: the cap of the message, and the cap of ten rows, cut
			// findings that were then "reported earlier": the agent never saw them.
			const { proj } = project(`ten-${after.length}`);
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [
					...write(proj, "long.ts", LONG_BLOCKING_FILE),
					...listen(3),
				],
				extraExtensions: { after: after.map((make) => make(fixture.root)) },
			});
			await run(handle, 4);
			const texts = [
				...toolResults(lastRequest(handle), "write").map(({ text }) => text),
				...findingEntries(handle).map(({ content }) => content),
			];
			// The runner reports ten rows of a file at most.
			expect(toldLines(texts)).toEqual(linesFrom(2, 10));
			// A count of "reported earlier" never passes what earlier texts printed.
			for (const [index, text] of texts.entries()) {
				const said = /(\d+) blockers? reported earlier/.exec(text)?.[1];
				expect(Number(said ?? 0)).toBeLessThanOrEqual(
					toldLines(texts.slice(0, index)).length,
				);
			}
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"the rest of a cut message comes with the next turn of the same prompt",
		async () => {
			// RECURRENCE GUARDED: a turn with the same files and blockers says
			// nothing, and the part the cap cut waited for the next prompt.
			const { proj } = project("same-prompt");
			const [first = endTurn()] = write(proj, "long.ts", LONG_BLOCKING_FILE);
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [first, first, endTurn()],
				extraExtensions: { after: [stripToolTexts(fixture.root)] },
			});
			await run(handle, 1);
			expect(
				toldLines(findingEntries(handle).map(({ content }) => content)),
			).toEqual(linesFrom(2, 10));
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"an edit elsewhere does not call a blocker reported that no text printed",
		async () => {
			// RECURRENCE GUARDED: the edit counted the row the cap had cut among
			// "10 blockers reported earlier".
			const { proj } = project("held");
			const file = path.join(proj, "src", "long.ts");
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [
					step(writeTarget(file, LONG_BLOCKING_FILE)),
					step(
						fauxToolCall("edit", {
							path: file,
							edits: [{ oldText: "f() {", newText: "g() {" }],
						}),
					),
					endTurn(),
				],
				extraExtensions: { after: [stripToolTexts(fixture.root, 1)] },
			});
			await run(handle, 1);
			const [edited] = toolResults(lastRequest(handle), "edit");
			expect(edited?.text).toContain(
				"Still unfixed: 10 blockers, 1 not told in full yet (",
			);
			expect(
				toldLines(findingEntries(handle).map(({ content }) => content)),
			).toEqual(linesFrom(2, 10));
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"a write tells in full a blocker it saw again that no text printed",
		async () => {
			// RECURRENCE GUARDED: the write held the row back as already seen, and
			// counted it among "10 blockers reported earlier".
			const { proj } = project("seen-again");
			const file = path.join(proj, "src", "long.ts");
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				// The delta holds a row back only without `no-delta`.
				flags: new Map([...GUARDED_FLAGS, ["no-delta", false]]),
				responses: [
					step(writeTarget(file, LONG_BLOCKING_FILE)),
					step(writeTarget(file, `${LONG_BLOCKING_FILE}export const z = 1;\n`)),
					endTurn(),
				],
				extraExtensions: { after: [stripToolTexts(fixture.root, 1)] },
			});
			await run(handle, 1);
			const written = toolResults(lastRequest(handle), "write").at(-1)?.text;
			expect(toldLines([written ?? ""])).toEqual([11]);
			expect(written).toContain("Still unfixed: 9 blockers reported earlier");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"a moved blocker past the fifth place is named at its new line",
		async () => {
			// RECURRENCE GUARDED: the short line prints five places, and the ones it
			// left to "+3 more" counted as told at their new lines.
			const { proj } = project("moved");
			const file = path.join(proj, "src", "many.ts");
			const spaced = `export function f() {\n${"\tdebugger;\n".repeat(5)}\tf();\n${"\tdebugger;\n".repeat(3)}}\n`;
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [
					...write(proj, "many.ts", spaced),
					step(
						fauxToolCall("edit", {
							path: file,
							edits: [{ oldText: "\tf();\n", newText: "\tf();\n\tf();\n" }],
						}),
					),
					endTurn(),
					...listen(),
				],
			});
			await run(handle, 3);
			const texts = [
				...toolResults(lastRequest(handle), "write"),
				...toolResults(lastRequest(handle), "edit"),
				...findingEntries(handle).map(({ content }) => ({ text: content })),
			];
			for (const line of [2, 3, 4, 5, 6, 9, 10, 11])
				expect(texts.map(({ text }) => text).join("\n")).toMatch(
					new RegExp(`\\bL${line}\\b`),
				);
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"two parallel calls that name one blocker leave it told, and no entry repeats it",
		async () => {
			// RECURRENCE GUARDED: neither call sees the other's text, and the later
			// result decides what the transcript shows of the file.
			const { proj } = project("parallel");
			const file = path.join(proj, "src", "bad.ts");
			const edit = (oldText: string, newText: string) =>
				fauxToolCall("edit", { path: file, edits: [{ oldText, newText }] });
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [
					step(writeTarget(file, CLEAN_FILE)),
					fauxAssistantMessage(
						[
							edit("return a;", "debugger;\n\treturn a;"),
							edit("const a = 1;", "const a = 2;"),
						],
						{ stopReason: "toolUse" },
					),
					endTurn(),
					...listen(2),
				],
			});
			await run(handle, 3);
			const results = toolResults(lastRequest(handle), "edit");
			expect(results).toHaveLength(2);
			expect(
				results.filter(({ text }) => text.includes("must be fixed")),
			).not.toEqual([]);
			// A late linter answer may make an entry; no entry repeats the blocker.
			expect(rendered(handle, "bad.ts")).not.toContain("full");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);
});

describe("#6599: a blocker its tool result shows makes no entry beside it", () => {
	/** A session whose tool results keep the pi-lens text. */
	const openWhole = (
		name: string,
		build: (proj: string) => PiFauxReply[],
		after: string[] = [],
	): Promise<PiSession> => {
		const { proj } = project(name);
		return startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(GUARDED_FLAGS),
			responses: build(proj),
			extraExtensions: { after },
		});
	};
	const commit = (): PiFauxReply[] => [
		step(commitAttempt(), "committing"),
		endTurn("commit done"),
	];
	const FULL = "issue(s) must be fixed";
	/** How often the last request states a blocker in full. */
	const timesTold = (handle: PiSession): number =>
		toolResults(lastRequest(handle), "write").filter(({ text }) =>
			text.includes(FULL),
		).length +
		toldIn(lastRequest(handle)).filter(({ text }) =>
			text.includes(section("bad.ts")),
		).length;

	it(
		"told once, held by the gate, and told again only when its content changed",
		async () => {
			// RECURRENCE GUARDED: #6599: the turn end repeated each STOP block beside
			// the tool result that held it. The gate's record holds it all the same:
			// it is what another process, or a restart, refuses the commit from.
			// Other extensions still hear of the turn's findings, once per change.
			const heard = path.join(fixture.root, "heard.txt");
			const listener = path.join(fixture.root, "listener.mjs");
			fs.writeFileSync(
				listener,
				`import { appendFileSync } from "node:fs";
export default (pi) => pi.events.on("pi-lens/turn-findings", () => appendFileSync(@@, "x"));
`.replace("@@", JSON.stringify(heard)),
			);
			const handle = await openWhole(
				"whole",
				(proj) => [
					...write(proj, "bad.ts"),
					...commit(),
					...write(proj, "bad.ts", CHANGED_BLOCKING_FILE),
					...listen(),
				],
				[listener],
			);
			await run(handle, 2);
			expect(timesTold(handle)).toBe(1);
			expect(toolResults(lastRequest(handle), "bash")[0]?.text).toContain(
				GATE_BLOCK,
			);
			const record = new CacheManager(false).readCache<TurnEndFindingsCache>(
				"turn-end-findings",
				path.join(fixture.root, "whole", "proj"),
			)?.data;
			expect(record?.blockerContent).toContain(section("bad.ts"));
			expect(record?.hasBlockers).toBe(true);
			await run(handle, 2);
			expect(timesTold(handle)).toBe(2);
			expect(findingEntries(handle)).toEqual([]);
			expect(fs.readFileSync(heard, "utf8")).toBe("xx");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it.each(["compaction", "tree"] as const)(
		"%s took the tool result away: the next prompt tells it in full, once",
		async (how) => {
			// RECURRENCE GUARDED: #6599 acceptance 3: with no entry, only the replayed
			// tool result shows the blocker; a record that outlived it would leave the
			// agent with a refused commit and no reason.
			const handle = await openWhole(`lost-${how}`, (proj) => [
				...write(proj, "bad.ts"),
				...listen(),
				...(how === "compaction" ? [endTurn("summary")] : []),
				...listen(2),
			]);
			await handle.prompt("p1");
			if (how === "compaction") {
				await handle.prompt(LONG_PROMPT);
				await handle.compact();
			} else {
				await handle.prompt("p2");
				const first = handle.session.sessionManager
					.getBranch()
					.find(
						(entry) =>
							entry.type === "message" && entry.message.role === "user",
					);
				await handle.session.navigateTree(first?.id as string);
			}
			await handle.prompt("p3");
			await handle.prompt("p4");
			const told = toldIn(lastRequest(handle)).filter(({ text }) =>
				text.includes(section("bad.ts")),
			);
			expect(told).toHaveLength(1);
			expect(told[0]?.text).toContain(BLOCKER_REMINDER_HEADING);
			expect(told[0]?.text).toContain("L3");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it.each(["a failed request", "a resume"] as const)(
		"%s keeps the tool result: the next request holds it, and nothing repeats it",
		async (how) => {
			// RECURRENCE GUARDED: #6599: told means the next request replays it, not
			// that an answer came. An entry here would be the repeat again.
			const handle = await openWhole(`kept-${how.slice(2, 4)}`, (proj) => [
				step(
					writeTarget(path.join(proj, "src", "bad.ts"), BLOCKING_FILE),
					"writing",
				),
				how === "a resume"
					? endTurn("turn done")
					: fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "invalid request",
						}),
				...listen(),
			]);
			await handle.prompt("p1");
			const next = how === "a resume" ? await handle.resume(listen()) : handle;
			await next.prompt("p2");
			expect(timesTold(next)).toBe(1);
			expect(findingEntries(next)).toEqual([]);
			expect(next.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);

	it(
		"a failing test batch is told in full once, then by its failed tests",
		async () => {
			// RECURRENCE GUARDED: #6599: an unchanged failing batch came whole at
			// every prompt. A changed one is news, and the short form keeps the name
			// of every failed test.
			const failing = (name: string, reason: string) =>
				`[Tests] ✗ 1/12 failed, 11 passed — vitest\n  ✗ ${name}\n    ${reason}\n    at sum.test.ts:4:21\n  → Fix failing tests before proceeding`;
			const { proj } = project("batch");
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: listen(5),
			});
			const batches = [
				failing("sum", "expected 3 to be 4"),
				failing("sum", "expected 3 to be 4"),
				failing("sum", "expected 3 to be 5"),
				failing("sum", "expected 3 to be 4"),
			];
			for (const [turn, batch] of batches.entries()) {
				await handle.prompt(`p${turn}`);
				stageTestBatch(handle, proj, batch);
			}
			await handle.prompt("last");
			const told = entriesWith(handle, "test-findings").map(
				(row) => row.content,
			);
			expect(told).toHaveLength(4);
			expect(told[0]).toContain("expected 3 to be 4");
			expect(told[1]).toContain("Same test result as reported earlier:");
			expect(told[1]).toContain("✗ sum");
			expect(told[1]).not.toContain("expected 3");
			expect(told[2]).toContain("expected 3 to be 5");
			// The first reason again: the short form would read as the one just told.
			expect(told[3]).toContain("expected 3 to be 4");
			expect(handle.errors).toEqual([]);
		},
		CASE_TIMEOUT_MS,
	);
});
