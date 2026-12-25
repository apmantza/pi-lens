/**
 * #5905 slice 2, #6552: guidance, test findings and nudges are entries too.
 *
 * Recurrence prevented: these three sources were added to one provider request
 * and nowhere else, and a side store re-created them on the later ones. A
 * restart lost them, a rejected draft consumed them, and a strict provider got
 * messages the transcript does not have (#6552).
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary. `PI_LENS_PI_HOST_PACKAGE` runs the file on
 * another host.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	BUS_FILES_TOUCHED_EVENT,
	BUS_FILES_TOUCHED_VERSION,
} from "../clients/bus-publish.js";
import { BLOCKER_REMINDER_HEADING } from "../clients/runtime-context.js";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	readTarget,
	seed,
	step,
	textBlocks,
	toolResults,
	warmGuardedSession,
	writeTarget,
	stripToolTexts,
} from "./support/pi-session-commit-gate.js";
import {
	entriesWith,
	lensEntries,
	stageTestBatch,
} from "./support/pi-session-findings.js";
import {
	type PiFauxReply,
	type PiProviderRequest,
	type PiSession,
	fauxAssistantMessage,
	fauxText,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const CASE_TIMEOUT_MS = 120_000;
beforeAll(() => warmGuardedSession(fixture.root), CASE_TIMEOUT_MS);
afterEach(() => {
	vi.unstubAllEnvs();
});

const GUIDANCE = "pi-lens active";
const NUDGE = "file(s) were reformatted";
const FAILURE = "FAIL tests/sum.test.ts > adds";
/** Past pi's `keepRecentTokens`, so a compaction summarizes what came before. */
const LONG_PROMPT = "word ".repeat(20_000);

const last = (handle: PiSession): PiProviderRequest =>
	handle.requests.at(-1) as PiProviderRequest;
const listen = (times = 1): PiFauxReply[] =>
	Array.from({ length: times }, () => endTurn("listening"));

/** Where `needle` sits in one request, and the text around it. */
const found = (
	request: PiProviderRequest,
	needle: string,
): Array<{ at: number; text: string }> =>
	request.flatMap((message, at) =>
		textBlocks(message)
			.filter((text) => text.includes(needle))
			.map((text) => ({ at, text })),
	);

/** An extension of the case's own. `source` is the body of its factory. */
function extension(name: string, source: string): string {
	const file = path.join(fixture.root, `${name}.mjs`);
	fs.writeFileSync(file, `export default (pi) => {\n${source}\n};\n`);
	return file;
}

/** `/touched <file>`: the bus event an autoformat outside the turn sends. */
const toucher = (): string =>
	extension(
		"toucher",
		`pi.registerCommand("touched", { description: "", handler: async (file, ctx) => {
	pi.events.emit(${JSON.stringify(BUS_FILES_TOUCHED_EVENT)}, {
		v: ${BUS_FILES_TOUCHED_VERSION}, source: "pi-lens", reason: "format", paths: [file], cwd: ctx.cwd,
	});
} });`,
	);

/** Takes every entry another extension drafted at a turn end. */
const refuser = (): string =>
	extension("refuser", 'pi.on("turn_end", () => ({ entries: [] }));');

async function open(
	name: string,
	build: (proj: string) => PiFauxReply[],
	options: Partial<Parameters<typeof startPiSession>[0]> = {},
): Promise<{ handle: PiSession; proj: string; target: string }> {
	const { proj, target } = seed(fixture.root, name, CLEAN_FILE);
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(GUARDED_FLAGS),
		responses: build(proj),
		...options,
		extraExtensions: {
			after: [
				stripToolTexts(fixture.root),
				...(options.extraExtensions?.after ?? [toucher()]),
			],
		},
	});
	return { handle, proj, target };
}

/** Reads the seeded file, so a later touch of it concerns this session. */
const reads = (proj: string): PiFauxReply[] => [
	step(readTarget(path.join(proj, "src", "target.ts")), "reading"),
	endTurn("read it"),
];

/**
 * #6552: the request is what pi builds from its own branch: the same messages,
 * in the same order, and no other.
 */
function expectOnlyBranchMessages(handle: PiSession): void {
	const own = handle.session.sessionManager
		.buildContextEntries()
		.flatMap((entry) =>
			entry.type === "message"
				? entry.message.role === "system"
					? []
					: [textBlocks(entry.message as never).join("\n")]
				: entry.type === "custom_message"
					? [textBlocks(entry as never).join("\n")]
					: [],
		);
	// The branch also holds the answer to the last request.
	const sent = last(handle)
		.filter(({ role }) => role !== "system")
		.map((message) => textBlocks(message).join("\n"));
	expect(sent).toEqual(own.slice(0, sent.length));
	expect(own.length - sent.length).toBe(1);
}

describe("#5905 A1: session guidance is an entry", () => {
	it(
		"every request holds it once, at one place, also after a restart",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("guidance", (proj) => [
				...reads(proj),
				...listen(),
			]);
			await handle.prompt("p1");
			await handle.prompt("p2");
			const [entry] = entriesWith(handle, "session-guidance");
			expect(entry?.content).toContain(GUIDANCE);
			const first = found(handle.requests[0] as PiProviderRequest, GUIDANCE);
			expect(first.map(({ text }) => text)).toEqual([entry?.content]);
			for (const request of handle.requests)
				expect(found(request, GUIDANCE)).toEqual(first);

			// The restart's own `session_start` writes the guidance again.
			const resumed = await handle.resume(listen(2));
			await resumed.prompt("p3");
			await resumed.prompt("p4");
			for (const request of resumed.requests)
				expect(found(request, GUIDANCE)).toEqual(first);
			expect(entriesWith(resumed, "session-guidance")).toHaveLength(1);
			expectOnlyBranchMessages(resumed);
			expect(resumed.errors).toEqual([]);
		},
	);

	it(
		"a restart after a compaction took it away tells it again, once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await open("compacted", () => [
				...listen(2),
				endTurn("summary"),
			]);
			await handle.prompt("p1");
			await handle.prompt(LONG_PROMPT);
			await handle.compact();
			const resumed = await handle.resume(listen(2));
			await resumed.prompt("p3");
			await resumed.prompt("p4");
			for (const request of resumed.requests)
				expect(found(request, GUIDANCE)).toHaveLength(1);
			expect(resumed.errors).toEqual([]);
		},
	);
});

describe("#5905 A2: a test finding and a nudge", () => {
	it(
		"reach the agent at the run's next turn end, after the tool result, and stay",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj, target } = await open("told", (root) => [
				...reads(root),
				...reads(root),
				...listen(),
			]);
			await handle.prompt("p1");
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			await handle.prompt("p3");
			for (const needle of [FAILURE, NUDGE]) {
				const per = handle.requests.slice(2).map((r) => found(r, needle));
				expect(per[0]).toHaveLength(1);
				for (const at of per) expect(at).toEqual(per[0]);
			}
			expectOnlyBranchMessages(handle);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"survive a refused draft and a restart, then appear exactly once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// The touch and the failure land inside the run, so the turn end that
			// drafts them is one whose entries the other extension takes.
			let during: () => Promise<void> = async () => undefined;
			const { handle, proj, target } = await open(
				"refused",
				(root) => [
					step(readTarget(path.join(root, "src", "target.ts")), "reading"),
					async () => {
						await during();
						return endTurn("read it") as never;
					},
				],
				{ extraExtensions: { after: [toucher(), refuser()] } },
			);
			during = async () => {
				stageTestBatch(handle, proj, FAILURE);
				await handle.prompt(`/touched ${target}`);
			};
			await handle.prompt("p1");
			expect(entriesWith(handle, "test-findings")).toEqual([]);
			expect(entriesWith(handle, "agent-nudge")).toEqual([]);

			const resumed = await handle.resume(listen(2));
			await resumed.prompt("p2");
			await resumed.prompt("p3");
			for (const needle of [FAILURE, NUDGE])
				for (const request of resumed.requests)
					expect(found(request, needle)).toHaveLength(1);
			// One entry, with both.
			expect(entriesWith(resumed, "test-findings")).toEqual(
				entriesWith(resumed, "agent-nudge"),
			);
			// And a second restart does not tell them again.
			const again = await resumed.resume(listen());
			await again.prompt("p4");
			for (const needle of [FAILURE, NUDGE])
				expect(found(last(again), needle)).toHaveLength(1);
			expect(again.errors).toEqual([]);
		},
	);
});

/** A run whose last turn end tells a test finding and a note. */
async function toldByLastTurn(name: string, ...rest: PiFauxReply[]) {
	let during: () => Promise<void> = async () => undefined;
	const opened = await open(name, (root) => [
		step(readTarget(path.join(root, "src", "target.ts")), "reading"),
		async () => {
			await during();
			return endTurn("read it") as never;
		},
		...rest,
	]);
	const { handle, proj, target } = opened;
	during = async () => {
		stageTestBatch(handle, proj, FAILURE);
		await handle.prompt(`/touched ${target}`);
	};
	await handle.prompt("p1");
	for (const source of ["test-findings", "agent-nudge"] as const)
		expect(entriesWith(handle, source)).toHaveLength(1);
	return opened;
}

/** `/tree` to the branch point before the newest prompt. */
async function treeBeforePrompt(handle: PiSession): Promise<void> {
	const prompt = handle.session.sessionManager
		.getBranch()
		.filter((item) => item.type === "message" && item.message.role === "user")
		.at(-1);
	await handle.session.navigateTree(prompt?.id as string);
}

/** An answer that the model did not give: a refused or an interrupted request. */
const unanswered = (stopReason: "error" | "aborted"): PiFauxReply =>
	fauxAssistantMessage(fauxText(""), {
		stopReason,
		errorMessage: "invalid request",
	});

describe("#5905: a test finding and a nudge count as told once a request with them was answered", () => {
	it(
		"/tree away from the entry of a run's last turn: the next prompt tells both, once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: PR #6577 F1. The settle of the run's end counted
			// them as told, no request ever carried them, and /tree lost both.
			const { handle } = await toldByLastTurn("tree", ...listen(2));
			await treeBeforePrompt(handle);
			for (const needle of [FAILURE, NUDGE])
				for (const request of handle.requests)
					expect(found(request, needle)).toEqual([]);
			await handle.prompt("p2");
			await handle.prompt("p3");
			for (const needle of [FAILURE, NUDGE]) {
				const [first, second] = handle.requests
					.slice(2)
					.map((request) => found(request, needle));
				expect(first).toHaveLength(1);
				expect(second).toEqual(first);
			}
			expect(handle.errors).toEqual([]);
		},
	);

	it.each(["error", "aborted"] as const)(
		"/tree away after a request that ended as %s: the next prompt tells both, once",
		{ timeout: CASE_TIMEOUT_MS },
		async (stopReason) => {
			// The user stops a prompt or the provider refuses it, and goes back.
			const { handle, proj, target } = await open(stopReason, (root) => [
				...reads(root),
				unanswered(stopReason),
				...listen(2),
			]);
			await handle.prompt("p1");
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			expect(entriesWith(handle, "test-findings")).toHaveLength(1);
			await treeBeforePrompt(handle);
			await handle.prompt("p3");
			await handle.prompt("p4");
			for (const needle of [FAILURE, NUDGE])
				for (const request of handle.requests.slice(3))
					expect(found(request, needle)).toHaveLength(1);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"compacted away before any answer: the next prompt tells both, once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// The entry is on the branch, and no request replays it any more.
			const { handle, proj, target } = await open("unread", (root) => [
				...reads(root),
				unanswered("error"),
				unanswered("error"),
				endTurn("summary"),
				...listen(2),
			]);
			await handle.prompt("p1");
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			await handle.prompt(LONG_PROMPT);
			expect(entriesWith(handle, "test-findings")).toHaveLength(1);
			await handle.compact();
			await handle.prompt("p4");
			await handle.prompt("p5");
			for (const needle of [FAILURE, NUDGE])
				for (const request of handle.requests.slice(-2))
					expect(found(request, needle)).toHaveLength(1);
			expect(entriesWith(handle, "test-findings")).toHaveLength(2);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"/tree away after the answer: not told again",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await toldByLastTurn("answered", ...listen(2));
			await handle.prompt("p2");
			for (const needle of [FAILURE, NUDGE])
				expect(found(last(handle), needle)).toHaveLength(1);
			await treeBeforePrompt(handle);
			await treeBeforePrompt(handle);
			await handle.prompt("p3");
			for (const needle of [FAILURE, NUDGE])
				expect(found(last(handle), needle)).toEqual([]);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"a note placed and not yet answered does not hold back a later one",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, target } = await toldByLastTurn("later", ...listen(2));
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			expect(found(last(handle), NUDGE)).toHaveLength(2);
			expect(found(last(handle), FAILURE)).toHaveLength(1);
			await handle.prompt("p3");
			expect(found(last(handle), NUDGE)).toHaveLength(2);
			expect(entriesWith(handle, "agent-nudge")).toHaveLength(2);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#5905: a session started in a subfolder", () => {
	it("gets its guidance, once", { timeout: CASE_TIMEOUT_MS }, async () => {
		// RECURRENCE GUARDED: PR #6577 F7. The record was written under the
		// project's root and read under the folder pi runs in.
		const { proj } = seed(fixture.root, "subfolder", CLEAN_FILE);
		fs.mkdirSync(path.join(proj, ".git"));
		fs.writeFileSync(path.join(proj, "package.json"), "{}\n");
		const handle = await startPiSession({
			root: fixture.root,
			cwd: path.join(proj, "src"),
			git: false,
			startupMode: "full",
			flags: new Map(GUARDED_FLAGS),
			responses: listen(2),
		});
		await handle.prompt("p1");
		await handle.prompt("p2");
		for (const request of handle.requests)
			expect(found(request, GUIDANCE)).toHaveLength(1);
		expect(handle.errors).toEqual([]);
	});
});

describe("#6552 A3: a request holds what the branch holds", () => {
	it(
		"after a tool result, with all four sources told",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj, target } = await open("parity", (root) => [
				...reads(root),
				step(
					writeTarget(path.join(root, "src", "bad.ts"), BLOCKING_FILE),
					"writing",
				),
				endTurn("wrote"),
				step(readTarget(path.join(root, "src", "target.ts")), "reading"),
				endTurn("done"),
			]);
			await handle.prompt("p1");
			expectOnlyBranchMessages(handle);
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			expectOnlyBranchMessages(handle);
			await handle.prompt("p3");
			expectOnlyBranchMessages(handle);
			const told = new Set(
				lensEntries(handle).flatMap(({ details }) =>
					details.deliveries.map(({ source }) => source),
				),
			);
			expect([...told].sort()).toEqual([
				"agent-nudge",
				"session-guidance",
				"test-findings",
				"turn-end",
			]);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#5905 A4: another session's text", () => {
	it(
		"a subagent takes neither the primary's guidance, nor its test finding, nor its nudge",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const {
				handle: primary,
				proj,
				target,
			} = await open("two", (root) => [...reads(root), ...listen()]);
			await primary.prompt("p1");
			const secondary = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				responses: [...reads(proj).slice(1), ...listen()],
			});
			stageTestBatch(primary, proj, FAILURE);
			await primary.prompt(`/touched ${target}`);
			await secondary.prompt("s1");
			await secondary.prompt("s2");
			expect(lensEntries(secondary)).toEqual([]);
			await primary.prompt("p2");
			for (const needle of [GUIDANCE, FAILURE, NUDGE])
				expect(found(last(primary), needle)).toHaveLength(1);
			expect(primary.errors).toEqual([]);
			expect(secondary.errors).toEqual([]);
			await secondary.dispose();
		},
	);
});

describe("#5905 A5: context injection off", () => {
	it(
		"writes none of the sources, keeps the old entries, and holds the rest",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj, target } = await open("off", (root) => [
				...reads(root),
				...listen(3),
			]);
			await handle.prompt("p1");
			const before = lensEntries(handle);
			expect(before).toHaveLength(1);
			await handle.prompt("/lens-context-toggle");
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`/touched ${target}`);
			await handle.prompt("p2");
			await handle.prompt("p3");
			expect(lensEntries(handle)).toEqual(before);
			expect(found(last(handle), GUIDANCE)).toHaveLength(1);
			await handle.prompt("/lens-context-toggle");
			await handle.prompt("p4");
			for (const needle of [GUIDANCE, FAILURE, NUDGE])
				expect(found(last(handle), needle)).toHaveLength(1);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"--no-lens-context from the start: no entry at all",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, proj } = await open(
				"off-start",
				(root) => [...reads(root), ...listen()],
				{ flags: new Map([...GUARDED_FLAGS, ["no-lens-context", true]]) },
			);
			await handle.prompt("p1");
			stageTestBatch(handle, proj, FAILURE);
			await handle.prompt("p2");
			expect(lensEntries(handle)).toEqual([]);
			expectOnlyBranchMessages(handle);
		},
	);
});

describe("#5905 A6: contextInjection.show", () => {
	it(
		"draws every source and changes no byte of what the agent reads",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const run = async (show: boolean) => {
				const file = path.join(fixture.root, `show-${show}.json`);
				fs.writeFileSync(file, JSON.stringify({ contextInjection: { show } }));
				vi.stubEnv("PI_LENS_CONFIG_PATH", file);
				const { handle, proj, target } = await open(`show-${show}`, (root) => [
					...reads(root),
					step(
						writeTarget(path.join(root, "src", "bad.ts"), BLOCKING_FILE),
						"writing",
					),
					endTurn("wrote"),
				]);
				await handle.prompt("p1");
				stageTestBatch(handle, proj, FAILURE);
				await handle.prompt(`/touched ${target}`);
				await handle.prompt("p2");
				const entries = lensEntries(handle).map((entry) => ({
					...entry,
					content: entry.content.replaceAll(proj, "<proj>"),
				}));
				await handle.dispose();
				return entries;
			};
			const off = await run(false);
			const on = await run(true);
			expect(off.map(({ display }) => display)).toEqual(off.map(() => false));
			expect(on.map(({ display }) => display)).toEqual(on.map(() => true));
			expect(on.map(({ content }) => content)).toEqual(
				off.map(({ content }) => content),
			);
			expect(
				new Set(
					on.flatMap((e) => e.details.deliveries.map(({ source }) => source)),
				).size,
			).toBe(4);
		},
	);
});

describe("#5905 A7: the reminder names what the commit gate names", () => {
	it(
		"a blocker whose file changed outside pi is in both, as unconfirmed",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: the gate refused the commit for a blocker the
			// reminder left out, because the reminder skipped every stale record.
			const { handle, proj } = await open("stale", (root) => [
				step(
					writeTarget(path.join(root, "src", "bad.ts"), BLOCKING_FILE),
					"writing",
				),
				endTurn("wrote"),
				...listen(),
				endTurn("summary"),
				step(commitAttempt(), "committing"),
				endTurn("tried"),
			]);
			await handle.prompt("p1");
			await handle.prompt(LONG_PROMPT);
			await handle.compact();
			fs.appendFileSync(path.join(proj, "src", "bad.ts"), "// more\n");
			await handle.prompt("p3");
			const [reminder] = found(last(handle), BLOCKER_REMINDER_HEADING);
			expect(reminder?.text).toContain("bad.ts");
			expect(reminder?.text).toContain("stale");
			const answer = toolResults(last(handle), "bash").at(-1)?.text ?? "";
			expect(answer).toContain(GATE_BLOCK);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#5905 A9: retired retention settings", () => {
	it(
		"an old config and an old launch flag still start, and the flag says so once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const file = path.join(fixture.root, "retired.json");
			fs.writeFileSync(
				file,
				JSON.stringify({
					contextInjection: { retain: true, retainMaxEntries: 4 },
				}),
			);
			vi.stubEnv("PI_LENS_CONFIG_PATH", file);
			const { handle } = await open("retired", () => listen(), {
				captureUi: true,
				flags: new Map([...GUARDED_FLAGS, ["lens-retain-injections", true]]),
			});
			await handle.prompt("p1");
			expect(found(last(handle), GUIDANCE)).toHaveLength(1);
			const said = handle.notifications
				.map(({ message }) => message)
				.filter((message) => message.includes("no longer has an effect"));
			// The config's own notice is in `lens-config.test.ts`: the file is read
			// before pi has a UI to show it in.
			expect(said).toHaveLength(1);
			expect(said[0]).toContain("--lens-retain-injections");
			expect(handle.errors).toEqual([]);
		},
	);
});
