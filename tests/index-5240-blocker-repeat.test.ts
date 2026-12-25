/**
 * #5240, #5532, #5905: how often the agent is told about a blocker it has not
 * fixed.
 *
 * Recurrence prevented: a stuck blocker came in full at every later prompt
 * (28 full deliveries in 21 prompts, #5532). As a transcript entry (#5905) it
 * needs no repeat, so a text comes back only inside a message that other news
 * makes, in full at most 3 times and then as one pointer line.
 * `index-5905-findings-in-transcript.test.ts` holds the replay and return rows.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary; no store, cache or composer is replaced.
 *
 * Lane: ubuntu Unit tests.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { toPosix } from "../clients/path-utils.js";
import {
	BLOCKER_CAPPED_MARK,
	BLOCKER_REMINDER_HEADING,
} from "../clients/runtime-context.js";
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
} from "./support/pi-session-commit-gate.js";
import { findingEntries, toldIn } from "./support/pi-session-findings.js";
import {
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
	const { proj } = seed(fixture.root, name, CLEAN_FILE);
	return startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(flags),
		responses: build(proj),
	});
}

async function run(handle: PiSession, prompts: number): Promise<void> {
	for (let turn = 1; turn <= prompts; turn++) await handle.prompt(`p${turn}`);
}

const section = (name: string): string =>
	`Unresolved from this turn — ${path.join("src", name)}`;
const pointer = (name: string): string =>
	`${path.join("src", name)}: ${BLOCKER_CAPPED_MARK}`;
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

/** The subjects of this project's cap rows. The log is shared by the file. */
async function cappedSubjects(
	handle: PiSession,
	from: number,
): Promise<{ total: number; subjects: unknown[] }> {
	const { rows, skipped } = await handle.latencyRows();
	expect(skipped).toBe(0);
	const capped = rows
		.filter((row) => row.phase === "degradation_ledger")
		.map((row) => row.metadata as Record<string, unknown>)
		.filter((metadata) => metadata.kind === "blocker-repeat-capped");
	return {
		total: capped.length,
		subjects: capped.slice(from).map((metadata) => metadata.subject),
	};
}
const capSubject = (name: string): string =>
	`inline-blocker-repeat:${toPosix(path.join("src", name))}`;

describe("#5532: a stuck blocker comes in full at most 3 times", () => {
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
			const { total } = await cappedSubjects(handle, 0);
			await run(handle, 10);
			const bad = rendered(handle, "bad.ts");
			expect(bad.slice(0, 3)).toEqual(["full", "full", "full"]);
			expect(new Set(bad.slice(3))).toEqual(new Set(["pointer"]));
			// The transient blocker is its own count: a fix ends it.
			expect(rendered(handle, "a.ts")).toEqual([
				"full",
				"full",
				"full",
				"full",
			]);
			expect((await cappedSubjects(handle, total)).subjects).toEqual([
				capSubject("bad.ts"),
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
		"counts each blocker alone, and changed content starts again",
		async () => {
			// RECURRENCE GUARDED: #5532 review r1 Q1: a per-set count let a joiner
			// lift the cap of the other blocker; a cap that outlived the blocker's
			// content would point at a text the agent was never given.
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
				"full",
				"full",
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
		"counts no delivery while /lens-context-toggle holds the findings back",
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
			const cut = ["long.ts", "zlast.ts"].filter(
				(name) => rendered(handle, name).length === 0,
			);
			expect(cut).not.toEqual([]);
			await handle.prompt("p2");
			await handle.prompt("p3");
			const entries = findingEntries(handle).length;
			await handle.prompt("p4");
			expect(cut.map((name) => rendered(handle, name)[0])).toEqual(
				cut.map(() => "full"),
			);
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
			const { proj } = seed(fixture.root, "marked", CLEAN_FILE);
			const session = (responses: PiFauxReply[]) =>
				startPiSession({
					root: fixture.root,
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses,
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
