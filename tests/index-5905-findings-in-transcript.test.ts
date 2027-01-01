/**
 * #5905 slice 1, #6552: a turn-end finding is one entry of the pi session.
 *
 * Recurrence prevented: pi-lens put the finding into one provider request
 * only, as an extra user message after the last tool result. No session entry
 * held it, so a restart, a resume or the next prompt dropped it, and a strict
 * provider saw a message the transcript does not have (#6552).
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary. The entries are read from pi's own
 * session manager. A tool result that shows the finding makes no entry
 * (#6599, `index-5240-blocker-repeat.test.ts`), so `stripToolTexts` takes that
 * text out here. `PI_LENS_PI_HOST_PACKAGE` runs the file on another host.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { normalizeLoggedPath, toDisplayPath } from "../clients/path-utils.js";
import { BLOCKER_REMINDER_HEADING } from "../clients/runtime-context.js";
import {
	renderToldLine,
	TOLD_LINE_ENTRY_TYPE,
	type ToldLine,
} from "../clients/transcript-delivery.js";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	readTarget,
	RAN_MARKER,
	seed,
	step,
	toolResults,
	warmGuardedSession,
	writeTarget,
	stripToolTexts,
} from "./support/pi-session-commit-gate.js";
import {
	entriesWith,
	findingEntries,
	toldIn,
} from "./support/pi-session-findings.js";
import { pinFixtureHome } from "./clients/test-utils.js";
import {
	fauxAssistantMessage,
	fauxText,
	type PiFauxReply,
	type PiFauxReplyFactory,
	type PiProviderRequest,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const CASE_TIMEOUT_MS = 120_000;
beforeAll(() => warmGuardedSession(fixture.root), CASE_TIMEOUT_MS);
afterEach(() => {
	vi.unstubAllEnvs();
});

const BAD = path.join("src", "bad.ts");
/** Past pi's `keepRecentTokens`, so a compaction summarizes what came before. */
const LONG_PROMPT = "word ".repeat(20_000);

const last = (handle: PiSession): PiProviderRequest =>
	handle.requests.at(-1) as PiProviderRequest;

/** One prompt that writes a file, then answers. */
const write = (proj: string, name: string, content: string): PiFauxReply[] => [
	step(writeTarget(path.join(proj, "src", name), content), "writing"),
	endTurn("turn done"),
];
const listen = (times = 1): PiFauxReply[] =>
	Array.from({ length: times }, () => endTurn("listening"));
const commit = (): PiFauxReply[] => [
	step(commitAttempt(), "committing"),
	endTurn("commit done"),
];

async function open(
	name: string,
	build: (proj: string) => PiFauxReply[],
	options: Partial<Parameters<typeof startPiSession>[0]> = {},
): Promise<{ handle: PiSession; proj: string }> {
	const { proj } = seed(fixture.root, name, CLEAN_FILE);
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(GUARDED_FLAGS),
		responses: build(proj),
		...options,
		extraExtensions: {
			...options.extraExtensions,
			after: [
				stripToolTexts(fixture.root),
				...(options.extraExtensions?.after ?? []),
			],
		},
	});
	return { handle, proj };
}

/** The commit gate's answer in the last request. */
function gateAnswer(handle: PiSession): "blocked" | "ran" {
	const text = toolResults(last(handle), "bash").at(-1)?.text ?? "";
	if (text.includes(GATE_BLOCK)) return "blocked";
	expect(text).toContain(RAN_MARKER);
	return "ran";
}

/** The branch's reminders: entries that open with the reminder heading. */
const reminders = (handle: PiSession) =>
	findingEntries(handle).filter(({ content }) =>
		content.includes(BLOCKER_REMINDER_HEADING),
	);

const entryIdOf = (handle: PiSession, role: string): string => {
	const entry = handle.session.sessionManager
		.getBranch()
		.find((item) => item.type === "message" && item.message.role === role);
	if (!entry) throw new Error(`no ${role} entry on the branch`);
	return entry.id;
};

describe("#6552: a finding after a tool result is a session entry", () => {
	it(
		"every later request holds it at the same place with the same bytes",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj } = await open("placed", (root) => [
				...write(root, "bad.ts", BLOCKING_FILE),
				...listen(2),
			]);
			for (const prompt of ["p1", "p2", "p3"]) await handle.prompt(prompt);
			expect(findingEntries(handle)).toHaveLength(1);
			const [entry] = findingEntries(handle);
			expect(entry?.content).toContain(BAD);
			expect(entry?.display).toBe(false);
			// The write's own request comes first; every request after it holds
			// the finding once, right after the tool result.
			const after = handle.requests.slice(1).map(toldIn);
			expect(after).toHaveLength(3);
			for (const found of after) {
				expect(found).toEqual(after[0]);
				expect(found.map(({ text }) => text)).toEqual([entry?.content]);
			}
			const at = after[0]?.[0]?.at ?? 0;
			expect(last(handle)[at - 1]?.role).toBe("toolResult");
			const rows = (await handle.latencyRows()).rows.filter(
				(row) =>
					row.phase === "transcript_delivery" &&
					row.filePath === normalizeLoggedPath(proj) &&
					(row.metadata as { kind?: string } | undefined)?.kind !==
						"session-guidance",
			);
			expect(rows.map((row) => row.metadata)).toEqual([
				{
					kind: "turn-end",
					deliveryId: entry?.details.deliveries[0]?.id,
					chars: entry?.content.length,
					blockers: 1,
				},
			]);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#5905: a session that continues replays the finding", () => {
	it.each(["process restart", "resume", "reload", "fork"] as const)(
		"%s: the first request holds it at its place, nothing repeats it, and the commit stays blocked",
		{ timeout: CASE_TIMEOUT_MS },
		async (how) => {
			const { handle } = await open(how.replace(" ", "-"), (proj) => [
				...write(proj, "bad.ts", BLOCKING_FILE),
				...listen(),
			]);
			await handle.prompt("p1");
			await handle.prompt("p2");
			const before = toldIn(last(handle));
			expect(before).toHaveLength(1);
			const script = commit();
			const next =
				how === "process restart"
					? await handle.resume(script)
					: await handle.restart(
							how === "resume"
								? {
										reason: "resume",
										sessionFile: handle.sessionFile() as string,
									}
								: how === "fork"
									? {
											reason: "fork",
											entryId:
												handle.session.sessionManager.getLeafId() as string,
											position: "at",
										}
									: { reason: "reload" },
							script,
						);
			const from = how === "process restart" ? 0 : next.requests.length;
			await next.prompt("p3");
			expect(toldIn(next.requests[from] as PiProviderRequest)).toEqual(before);
			expect(findingEntries(next)).toHaveLength(1);
			expect(gateAnswer(next)).toBe("blocked");
			expect(next.errors).toEqual([]);
		},
	);
});

describe("#5905: a transcript that lost the entry gets an open blocker back", () => {
	/** Takes the finding out of the next request. */
	const losing = {
		compaction: async (handle: PiSession) => {
			await handle.prompt(LONG_PROMPT);
			await handle.compact();
			return handle;
		},
		tree: async (handle: PiSession) => {
			await handle.prompt("p2");
			await handle.session.navigateTree(entryIdOf(handle, "user"));
			return handle;
		},
	};

	it.each(Object.entries(losing))(
		"%s: once, at the next prompt, and the commit stays blocked",
		{ timeout: CASE_TIMEOUT_MS },
		async (how, lose) => {
			const { handle } = await open(`open-${how.slice(1, 5)}`, (proj) => [
				...write(proj, "bad.ts", BLOCKING_FILE),
				...listen(),
				...(how === "compaction" ? [endTurn("summary")] : []),
				...listen(),
				...commit(),
			]);
			await handle.prompt("p1");
			const [first] = findingEntries(handle);
			await lose(handle);
			await handle.prompt("p3");
			const back = toldIn(last(handle));
			expect(back).toHaveLength(1);
			expect(back[0]?.text).toContain(BLOCKER_REMINDER_HEADING);
			expect(back[0]?.text).toContain(BAD);
			expect(back[0]?.text).not.toContain("Historical finding");
			expect(reminders(handle)).toHaveLength(1);
			expect(reminders(handle)[0]?.details.deliveries[0]?.id).not.toBe(
				first?.details.deliveries[0]?.id,
			);
			await handle.prompt("p4");
			expect(toldIn(last(handle))).toEqual(back);
			expect(reminders(handle)).toHaveLength(1);
			expect(gateAnswer(handle)).toBe("blocked");
			expect(handle.errors).toEqual([]);
		},
	);

	it.each(Object.entries(losing))(
		"%s: a solved blocker does not come back, and the commit runs",
		{ timeout: CASE_TIMEOUT_MS },
		async (how, lose) => {
			const { handle } = await open(`solved-${how.slice(1, 5)}`, (proj) => [
				...write(proj, "bad.ts", BLOCKING_FILE),
				...write(proj, "bad.ts", CLEAN_FILE),
				...listen(),
				...(how === "compaction" ? [endTurn("summary")] : []),
				...listen(),
				...commit(),
			]);
			await handle.prompt("p1");
			await handle.prompt("fix");
			await lose(handle);
			await handle.prompt("p3");
			await handle.prompt("p4");
			expect(toldIn(last(handle))).toEqual([]);
			expect(gateAnswer(handle)).toBe("ran");
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"/tree away from the entry of a run's last turn: only the gate's stale blocker is told",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// No request follows that entry. Settled only by the next one, a message
			// about a solved blocker waited, and the other branch was told.
			const { handle } = await open("last-turn", (root) => [
				step(
					writeTarget(path.join(root, "src", "bad.ts"), BLOCKING_FILE),
					"writing",
				),
				() => {
					fs.writeFileSync(path.join(root, BAD), CLEAN_FILE);
					return endTurn("turn done") as ReturnType<PiFauxReplyFactory>;
				},
				...listen(),
			]);
			await handle.prompt("p1");
			expect(findingEntries(handle)).toHaveLength(2);
			await handle.session.navigateTree(entryIdOf(handle, "user"));
			await handle.prompt("p2");
			// The file was repaired outside pi, so the gate still refuses the commit
			// for it, and the reminder says so (A7). The turn-end message, which the
			// other branch holds, does not come again.
			const told = toldIn(last(handle));
			expect(told).toHaveLength(1);
			expect(told[0]?.text).toContain(BLOCKER_REMINDER_HEADING);
			expect(told[0]?.text).toContain("stale");
			expect(handle.errors).toEqual([]);
		},
	);

	it.each([
		{ state: "open", fixed: false },
		{ state: "solved outside pi", fixed: true },
	])(
		"a fork from before it: the blocker is $state",
		{ timeout: CASE_TIMEOUT_MS },
		async ({ fixed }) => {
			const { handle, proj } = await open(`fork-${fixed}`, (root) => [
				...listen(),
				...write(root, "bad.ts", BLOCKING_FILE),
			]);
			await handle.prompt("p1");
			const entryId = handle.session.sessionManager.getLeafId() as string;
			await handle.prompt("p2");
			if (fixed) fs.writeFileSync(path.join(proj, BAD), CLEAN_FILE);
			const forked = await handle.restart(
				{ reason: "fork", entryId, position: "at" },
				[...listen(), ...commit()],
			);
			await forked.prompt("p3");
			await forked.prompt("p4");
			const told = toldIn(last(forked));
			// Only a check of the new bytes clears the record the parent left, so
			// the gate blocks both, and the reminder names both (A7).
			expect(told).toHaveLength(1);
			expect(told[0]?.text).toContain(BLOCKER_REMINDER_HEADING);
			expect(told[0]?.text.includes("stale")).toBe(fixed);
			expect(gateAnswer(forked)).toBe("blocked");
			expect(forked.errors).toEqual([]);
		},
	);
});

describe("#5905: a damaged row in a stored entry", () => {
	it(
		"no hook throws, and the gate still blocks",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: #6567 R1. One null row threw at every turn end
			// and prompt of that session.
			const { handle } = await open("damaged", (root) => [
				...write(root, "bad.ts", BLOCKING_FILE),
				...commit(),
			]);
			handle.session.sessionManager.appendCustomMessageEntry(
				"pilens:finding",
				"told",
				false,
				{ deliveryId: "damaged", blockers: [null] },
			);
			await handle.prompt("p1");
			await handle.prompt("p2");
			expect(gateAnswer(handle)).toBe("blocked");
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#5905: an entry pi did not take is not delivered", () => {
	/** An extension that answers `turn_end` with `result`, a JS expression. */
	const extension = (name: string, result: string): string => {
		const file = path.join(fixture.root, `${name}.mjs`);
		fs.writeFileSync(
			file,
			`export default (pi) => pi.on("turn_end", (event) => (${result}));\n`,
		);
		return file;
	};

	it(
		"another extension replaces the list: the finding comes with the next prompt, once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open(
				"replaced",
				(proj) => [
					step(
						writeTarget(path.join(proj, "src", "bad.ts"), BLOCKING_FILE),
						"writing",
					),
					endTurn("turn done"),
					...listen(2),
				],
				{
					extraExtensions: {
						after: [extension("replacer", "{ entries: [] }")],
					},
				},
			);
			await handle.prompt("p1");
			expect(findingEntries(handle)).toEqual([]);
			await handle.prompt("p2");
			expect(findingEntries(handle)).toHaveLength(1);
			await handle.prompt("p3");
			expect(findingEntries(handle)).toHaveLength(1);
			expect(toldIn(last(handle))).toHaveLength(1);
			const refused = (await handle.latencyRows()).rows.filter(
				(row) =>
					(row.metadata as Record<string, unknown> | undefined)?.kind ===
					"transcript-delivery-refused",
			);
			expect(refused).toHaveLength(1);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"an entry another extension drafted first is kept",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open(
				"kept",
				(proj) => write(proj, "bad.ts", BLOCKING_FILE),
				{
					extraExtensions: {
						before: [
							extension(
								"drafter",
								'{ entries: [...event.entries, { type: "custom_message", customType: "other", content: "theirs", display: false }] }',
							),
						],
					},
				},
			);
			await handle.prompt("p1");
			const types = handle.session.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom_message" ? [entry.customType] : [],
				);
			// The first is the session's guidance.
			expect(types).toEqual([
				"pilens:finding",
				"other",
				"pilens:finding",
				"other",
			]);
		},
	);
});

describe("#5905: context injection off", () => {
	it(
		"writes nothing new and still replays the older entry",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("off", (proj) => [
				...write(proj, "bad.ts", BLOCKING_FILE),
				...write(proj, "worse.ts", BLOCKING_FILE),
				...listen(2),
			]);
			await handle.prompt("p1");
			const before = toldIn(last(handle));
			await handle.prompt("/lens-context-toggle");
			await handle.prompt("p2");
			await handle.prompt("p3");
			expect(findingEntries(handle)).toHaveLength(1);
			expect(toldIn(last(handle))).toEqual(before);
			// Held, not lost: switched on again, the next prompt brings it.
			await handle.prompt("/lens-context-toggle");
			await handle.prompt("p4");
			expect(findingEntries(handle)).toHaveLength(2);
			expect(findingEntries(handle)[1]?.content).toContain("worse.ts");
		},
	);
});

describe("#5905: the user can have the findings shown", () => {
	/** Raises one blocker per prompt; `between` runs before the second prompt. */
	async function displays(
		name: string,
		config: { show?: boolean },
		commands: string[] = [],
	): Promise<{ shown: boolean[]; texts: string[]; handle: PiSession }> {
		const file = path.join(fixture.root, `${name}-config.json`);
		fs.writeFileSync(file, JSON.stringify({ contextInjection: config }));
		vi.stubEnv("PI_LENS_CONFIG_PATH", file);
		const { handle } = await open(
			name,
			(proj) =>
				["a.ts", "b.ts", "c.ts"].flatMap((target) =>
					write(proj, target, BLOCKING_FILE),
				),
			{ captureUi: true },
		);
		for (const [index, prompt] of ["p1", "p2", "p3"].entries()) {
			if (index > 0 && commands[index - 1])
				await handle.prompt(commands[index - 1] as string);
			await handle.prompt(prompt);
		}
		const found = findingEntries(handle);
		expect(handle.errors).toEqual([]);
		// pi-lens declines a start while another project's session lives.
		await handle.dispose();
		return {
			shown: found.map(({ display }) => display),
			texts: found.map(({ content }) => content),
			handle,
		};
	}

	it(
		"contextInjection.show and the toggle change `display` alone",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const TOGGLE = "/lens-context-show-toggle";
			const off = await displays("show-default", {});
			const on = await displays("show-on", { show: true });
			const toggled = await displays("show-toggled", {}, [TOGGLE, TOGGLE]);
			expect(off.shown).toEqual([false, false, false]);
			expect(on.shown).toEqual([true, true, true]);
			expect(toggled.shown).toEqual([false, true, false]);
			expect(off.texts).toHaveLength(3);
			expect(on.texts).toEqual(off.texts);
			expect(toggled.texts).toEqual(off.texts);
			expect(toggled.handle.requests.map(toldIn)).toEqual(
				off.handle.requests.map(toldIn),
			);
			const said = toggled.handle.notifications
				.map(({ message }) => message)
				.filter((message) => message.startsWith("New findings"));
			expect(said).toHaveLength(2);
		},
	);

	it(
		"the toggle says so when context injection is off",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("show-disabled", () => [], {
				captureUi: true,
				flags: new Map([...GUARDED_FLAGS, ["no-lens-context", true]]),
			});
			await handle.prompt("/lens-context-show-toggle");
			expect(handle.notifications.at(-1)?.message).toMatch(
				/context injection is off/i,
			);
		},
	);
});

describe("#6623: the terminal shows what pi-lens added to an edit", () => {
	// RECURRENCE GUARDED: #6623. A blocker in a tool result was in the
	// transcript, but nothing told the user that pi-lens had added it.
	const toldEntries = (handle: PiSession) =>
		handle.session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === TOLD_LINE_ENTRY_TYPE
					? [entry.data as ToldLine]
					: [],
			);
	const drawn = (handle: PiSession, data: ToldLine | undefined): string => {
		expect(handle.errors).toEqual([]);
		return (
			renderToldLine(
				{ data } as never,
				{ expanded: false, outputPad: 0 } as never,
				{ fg: (_: string, text: string) => text } as never,
			)
				?.render(200)
				.join("")
				.trim() ?? ""
		);
	};
	async function start(
		name: string,
		responses: (proj: string) => PiFauxReply[],
	) {
		const { proj } = seed(fixture.root, name, CLEAN_FILE);
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			// With the delta on, a repeat is the short "still unfixed" line.
			flags: new Map([...GUARDED_FLAGS, ["no-delta", false]]),
			responses: responses(proj),
		});
		return { handle, proj };
	}

	it(
		"draws a blocker and a pre-existing note, not the clean line, and only while on",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const bad = (proj: string, tail = "") =>
				step(
					writeTarget(
						path.join(proj, "src", "bad.ts"),
						BLOCKING_FILE.concat(tail),
					),
				);
			const { handle } = await start("told-line", (proj) => [
				// First in the session, so no other note joins its clean line.
				...write(proj, "good.yaml", "a: 1\n"),
				...write(proj, "off.ts", BLOCKING_FILE),
				bad(proj),
				bad(proj, "// again\n"),
				endTurn("done"),
				...write(proj, "late.ts", BLOCKING_FILE),
			]);
			await handle.prompt("off");
			await handle.prompt("off, a blocker");
			expect(toldEntries(handle)).toEqual([]);
			await handle.prompt("/lens-context-show-toggle");
			await handle.prompt("twice");
			const lines = toldEntries(handle);
			// One error or two: PATH decides which analyzers answer.
			expect(lines).toHaveLength(2);
			for (const line of lines)
				expect(drawn(handle, line)).toMatch(
					/^pi-lens told the agent: (1 error|2 errors) in src\/bad\.ts$/,
				);
			expect(lines[1]?.text).toContain("Still unfixed");
			// The text is the one the agent got, and the model never got the entry.
			const results = toolResults(last(handle), "write");
			expect(results.at(-1)?.text).toContain(lines[1]?.text.trim());
			expect(JSON.stringify(last(handle))).not.toContain(TOLD_LINE_ENTRY_TYPE);
			await handle.prompt("/lens-context-show-toggle");
			await handle.prompt("off again");
			expect(toldEntries(handle)).toHaveLength(2);
		},
	);

	it(
		"draws nothing for a write that only gets the clean line",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// Read first, or the blind-write note joins the clean line.
			const { handle } = await start("told-line-clean", (root) => {
				const file = path.join(root, "src", "good.yaml");
				fs.writeFileSync(file, "---\na: 0\n");
				return [
					step(readTarget(file)),
					...write(root, "good.yaml", "---\na: 1\n"),
				];
			});
			await handle.prompt("/lens-context-show-toggle");
			await handle.prompt("p1");
			expect(toolResults(last(handle), "write")[0]?.text).toContain(
				"YAML clean",
			);
			expect(toldEntries(handle)).toEqual([]);
		},
	);

	it(
		"draws the resolved path for a home-relative write",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: #6623. The shown label resolved the raw `~/`
			// spelling against cwd and named a path that cannot exist.
			const { home, restore } = pinFixtureHome("told-line-tilde");
			const proj = path.join(home, "proj");
			try {
				fs.mkdirSync(path.join(proj, "src"), { recursive: true });
				const again = () =>
					step(writeTarget("~/proj/src/good.yaml", "---\na: 1\n"));
				const handle = await startPiSession({
					root: fixture.root,
					cwd: proj,
					flags: new Map([...GUARDED_FLAGS, ["no-delta", false]]),
					responses: [again(), again(), again(), endTurn("done")],
				});
				try {
					await handle.prompt("/lens-context-show-toggle");
					await handle.prompt("p1");
					const lines = toldEntries(handle);
					expect(lines).toHaveLength(1);
					expect(drawn(handle, lines[0])).toBe(
						"pi-lens told the agent: advisory notes in src/good.yaml",
					);
				} finally {
					await handle.dispose();
				}
			} finally {
				restore();
			}
		},
	);

	it(
		"draws the note that joins the clean line",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: #6623 F6. The mark for a clean line must not hide
			// a note that joined it: here, that the third equal write got nowhere.
			const { handle } = await start("told-line-joined", (root) => {
				const again = () => write(root, "good.yaml", "---\na: 1\n")[0]!;
				return [again(), again(), again(), endTurn("done")];
			});
			await handle.prompt("/lens-context-show-toggle");
			await handle.prompt("p1");
			const lines = toldEntries(handle);
			expect(lines).toHaveLength(1);
			expect(lines[0]?.text).toContain("YAML clean");
			expect(drawn(handle, lines[0])).toContain("advisory notes");
		},
	);

	it(
		"a session that refuses the entry still gets the result, and records it",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await start("told-line-refused", (proj) => [
				...write(proj, "bad.ts", BLOCKING_FILE),
			]);
			const manager = handle.session.sessionManager;
			const real = manager.appendCustomEntry.bind(manager);
			vi.spyOn(manager, "appendCustomEntry").mockImplementation(
				(type, data) => {
					if (type === TOLD_LINE_ENTRY_TYPE) throw new Error("disk full");
					return real(type, data);
				},
			);
			await handle.prompt("/lens-context-show-toggle");
			await handle.prompt("p1");
			expect(toolResults(last(handle), "write")[0]?.text).toContain("bad.ts");
			expect(toldEntries(handle)).toEqual([]);
			const rows = (await handle.latencyRows()).rows.filter(
				(row) =>
					row.phase === "degradation_ledger" &&
					(row.metadata as { kind?: string }).kind ===
						"told-line-append-failed",
			);
			expect(rows).toHaveLength(1);
		},
	);
});

describe("#6623: a note about an outdated finding is told once", () => {
	// RECURRENCE GUARDED: #6623. The note was no finding of the transcript, so
	// each turn end that wrote another file sent it again, three times in all.
	const shown = toDisplayPath(BAD);
	const NOTE = `[stale — re-run to confirm] ${shown}`;
	const LIVE = `Unresolved from this turn — ${shown}`;
	const FRAMING = "Fix 🔴 blockers before continuing";
	/** One prompt in which `bad.ts` changes outside pi, and pi writes `name`. */
	const outside = (root: string, name: string, tail: string): PiFauxReply[] => {
		const [first, ...rest] = write(root, name, CLEAN_FILE);
		return [
			() => {
				fs.writeFileSync(path.join(root, BAD), BLOCKING_FILE.concat(tail));
				return first as ReturnType<PiFauxReplyFactory>;
			},
			...rest,
		];
	};
	/** What each prompt's own entries say of `bad.ts`. */
	async function perPrompt(handle: PiSession, prompts: number) {
		const said: string[] = [];
		for (let turn = 1; turn <= prompts; turn++) {
			const before = findingEntries(handle).length;
			await handle.prompt(`p${turn}`);
			const text = findingEntries(handle)
				.slice(before)
				.map(({ content }) => content)
				.join("\n");
			said.push(
				[text.includes(NOTE) && "note", text.includes(LIVE) && "live"]
					.filter(Boolean)
					.join("+") || (text ? "other" : "-"),
			);
		}
		expect(handle.errors).toEqual([]);
		return said;
	}
	/** How many records each turn end of `proj` retired so far, summed. */
	const retired = async (handle: PiSession, proj: string) =>
		(await handle.latencyRows()).rows
			.filter(
				(row) =>
					row.toolName === "turn_end" &&
					row.filePath === normalizeLoggedPath(proj),
			)
			.reduce(
				(sum, { metadata }) =>
					sum +
					Number(
						(metadata as Record<string, unknown> | undefined)
							?.demotedFindingsRetired ?? 0,
					),
				0,
			);

	it(
		"until the finding is confirmed and outdated again",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("outdated-again", (root) => [
				...write(root, "bad.ts", BLOCKING_FILE),
				...outside(root, "a.ts", "// 1\n"),
				...write(root, "b.ts", CLEAN_FILE),
				...write(root, "bad.ts", BLOCKING_FILE),
				...outside(root, "a.ts", "// 2\n"),
				...listen(),
			]);
			expect(await perPrompt(handle, 6)).toEqual([
				"live",
				"note",
				"-",
				"live",
				"note",
				"-",
			]);
		},
	);

	it(
		"news of another file comes without it",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("outdated-beside-news", (root) => [
				...write(root, "bad.ts", BLOCKING_FILE),
				...outside(root, "a.ts", "// 1\n"),
				...write(root, "other.ts", BLOCKING_FILE),
			]);
			expect(await perPrompt(handle, 3)).toEqual(["live", "note", "other"]);
			expect(findingEntries(handle).at(-1)?.content).toContain("other.ts");
		},
	);

	it(
		"the silent turns still end the record",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj } = await open("outdated-retires", (root) => {
				const [changed, ...rest] = outside(root, "a.ts", "// 1\n");
				const again = write(root, "a.ts", CLEAN_FILE).slice(0, 1);
				return [
					...write(root, "bad.ts", BLOCKING_FILE),
					// The same file twice more: such a turn never counted.
					...[changed as PiFauxReply, ...again, ...again, ...rest],
					...write(root, "b.ts", CLEAN_FILE),
				];
			});
			expect(await perPrompt(handle, 2)).toEqual(["live", "note"]);
			expect(await retired(handle, proj)).toBe(0);
			expect(await perPrompt(handle, 1)).toEqual(["-"]);
			expect(await retired(handle, proj)).toBe(1);
		},
	);

	it(
		"the line about blockers comes with a blocker, not with a note alone",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: #6623. A message of advisories alone told the
			// agent to address blockers that it did not hold.
			const { handle } = await open("framing", (root) => [
				...write(root, "bad.ts", BLOCKING_FILE),
				...outside(root, "a.ts", "// 1\n"),
			]);
			expect(await perPrompt(handle, 2)).toEqual(["live", "note"]);
			const [live, note] = findingEntries(handle).map(({ content }) => content);
			expect(live).toContain(FRAMING);
			expect(note).toMatch(/^\[pi-lens, not a user request\] \[stale/);
			expect(note).not.toContain(FRAMING);
			// #6869: alone, the note carries no advisory heading either.
			expect(note).not.toContain("Advisory");
		},
	);
});

/**
 * #6815: the turn end leaves out the line of a blocked file nothing happened
 * to. Recurrence prevented: "Still unfixed: 17 blockers" came back at four
 * turn ends in a minute, carried along by whatever else the message said.
 */
describe("#6815: an unchanged blocker line is told once", () => {
	const A = path.join("src", "a.ts");
	/** One linter per finding: a second one that answers late changes the set. */
	const oneLinter = (proj: string): string => {
		fs.writeFileSync(
			path.join(proj, "biome.json"),
			JSON.stringify({ linter: { enabled: false } }),
		);
		return proj;
	};
	/** What the turn end of each finished prompt added, "" for nothing. */
	async function turnEnds(
		handle: PiSession,
		prompts: readonly string[],
	): Promise<string[]> {
		const told: string[] = [];
		for (const prompt of prompts) {
			const before = entriesWith(handle, "turn-end").length;
			await handle.prompt(prompt);
			told.push(
				entriesWith(handle, "turn-end")
					.slice(before)
					.map(({ content }) => content)
					.join("\n"),
			);
		}
		return told;
	}
	/** One response: its writes share one turn end. */
	const writes = (
		proj: string,
		names: string[],
		content = BLOCKING_FILE,
	): PiFauxReply[] => [
		fauxAssistantMessage([
			fauxText("writing"),
			...names.map((name) =>
				writeTarget(path.join(proj, "src", name), content),
			),
		]),
		endTurn("turn done"),
	];

	it(
		"says it again only when its file is written or a compaction took it",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("once", (dir) => {
				const proj = oneLinter(dir);
				return [
					...writes(proj, ["a.ts"]),
					...writes(proj, ["b.ts"]),
					...listen(),
					// a.ts changed and b.ts as it was, both without a fix; c.ts is new.
					fauxAssistantMessage([
						fauxText("writing"),
						...["a.ts", "b.ts", "c.ts"].map((name) =>
							writeTarget(
								path.join(proj, "src", name),
								name === "b.ts"
									? BLOCKING_FILE
									: BLOCKING_FILE + "export const n = 1;\n",
							),
						),
					]),
					endTurn("turn done"),
					...listen(),
					endTurn("summary"),
					...writes(proj, ["d.ts"]),
					...commit(),
				];
			});
			const repeats = async () =>
				(await handle.latencyRows()).rows.filter(
					(row) =>
						(row.metadata as { deliverySuppressed?: string } | undefined)
							?.deliverySuppressed === "duplicate",
				).length;
			const [first, second] = await turnEnds(handle, ["p1", "p2"]);
			const beforeQuiet = await repeats();
			const [third] = await turnEnds(handle, ["p3"]);
			// A turn end with nothing left to say is still judged as a repeat.
			expect(await repeats()).toBeGreaterThan(beforeQuiet);
			const [fourth] = await turnEnds(handle, ["p4"]);
			expect(first).toContain(A);
			// Another file's blocker is news; a.ts, untouched, is not.
			expect(second).toContain(path.join("src", "b.ts"));
			expect(second).not.toContain(A);
			expect(third).toBe("");
			// Written without a fix: the line rides again, changed or not.
			expect(fourth).toContain(A);
			expect(fourth).toContain(path.join("src", "b.ts"));

			// Compacted away: it comes back once, and only once.
			await handle.prompt(LONG_PROMPT);
			await handle.compact();
			const [fifth] = await turnEnds(handle, ["p5"]);
			const holding = toldIn(last(handle)).filter(({ text }) =>
				text.includes(A),
			);
			expect(holding).toHaveLength(1);
			expect(fifth).not.toContain(A);

			await handle.prompt("p6");
			expect(gateAnswer(handle)).toBe("blocked");
			const { rows } = await handle.latencyRows();
			// Not its end: the ledger cuts a long subject, so a deep TMPDIR drops
			// the file name (seen under prove-diff).
			const held = rows.filter((row) => {
				const meta = row.metadata as Record<string, string> | undefined;
				return (
					meta?.kind === "blocker-replay-suppressed" &&
					/^turn-end:./.test(meta.subject ?? "")
				);
			});
			expect(held.length).toBeGreaterThan(0);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"does not count a line the message cap cut",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const many = Array.from("abcdefg", (letter) => letter + ".ts");
			const { handle } = await open("cut", (dir) => {
				const proj = oneLinter(dir);
				return [...writes(proj, many), ...writes(proj, ["z.ts"])];
			});
			await handle.prompt("p1");
			const [first, next] = entriesWith(handle, "turn-end");
			const cut = many
				.map((name) => path.join("src", name))
				.filter((file) => !first?.content.includes(file));
			expect(cut).not.toEqual([]);
			// The next turn end writes nothing: a cut line is still to be told.
			for (const file of cut) expect(next?.content).toContain(file);
			const [later] = await turnEnds(handle, ["p2"]);
			expect(later).toContain(path.join("src", "z.ts"));
			expect(later).not.toContain(A);
			expect(handle.errors).toEqual([]);
		},
	);
});
