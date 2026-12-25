/**
 * #5999 S1 (blocker audit N3): a turn-end message waits for its own session,
 * whatever another session in the same project stages meanwhile.
 *
 * The defect: the project held ONE turn-end message and ONE last-delivery
 * signature. A second session's turn end replaced both, so the first session's
 * next request carried nothing, and its read-only turn ends returned early
 * because the signature named the other session: the blocker was never
 * composed again.
 *
 * Tier 2 (#4632): the BUILT extension in two real pi `AgentSession`s in one
 * project, the model scripted at the provider boundary.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { toPosix } from "../clients/path-utils.js";
import { readDeliverySlot } from "../clients/turn-end-deliveries.js";
import { beforeAll, describe, expect, it } from "vitest";
import {} from "./support/pi-session-findings.js";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	GUARDED_FLAGS,
	MARKED_FILE,
	activateMarkTool,
	endTurn,
	markFalsePositive,
	readTarget,
	step,
	textBlocks,
	warmGuardedSession,
	writeTarget,
	stripToolTexts,
} from "./support/pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeAll(() => warmGuardedSession(fixture.root));

/** Two real pi sessions; the other two-session files budget 60 s. */
const TWO_SESSION_TIMEOUT_MS = 60_000;

const P_FILE = path.join("src", "mine.ts");
const S_FILE = path.join("src", "theirs.ts");
const HEADER = (file: string): string => `Unresolved from this turn — ${file}`;

/** The default flag set: `GUARDED_FLAGS` with the commit gate off. */
const UNGUARDED_FLAGS = GUARDED_FLAGS.filter(([name]) => name !== "lens-guard");

function project(name: string): string {
	const proj = path.join(fixture.root, name, "proj");
	fs.mkdirSync(path.join(proj, "src"), { recursive: true });
	fs.writeFileSync(path.join(proj, "src", "seed.ts"), CLEAN_FILE);
	return proj;
}

function open(
	proj: string,
	flags: ReadonlyArray<[string, boolean]>,
	responses: readonly PiFauxReply[],
): Promise<PiSession> {
	return startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(flags),
		responses,
		extraExtensions: { after: [stripToolTexts(fixture.root)] },
	});
}

/** One prompt, and the `user`-role text of every request it made. */
async function ask(handle: PiSession, prompt: string): Promise<string> {
	const before = handle.requests.length;
	await handle.prompt(prompt);
	return handle.requests
		.slice(before)
		.flatMap((request) =>
			request
				.filter((message) => message.role === "user")
				.flatMap((message) => textBlocks(message)),
		)
		.join("\n");
}

const raise = (proj: string, file: string): PiFauxReply[] => [
	step(writeTarget(path.join(proj, file), BLOCKING_FILE), "writing"),
	endTurn("wrote"),
];

describe("#5999 S1: a replaced turn-end message still reaches its own session", () => {
	for (const [mode, flags] of [
		["--lens-guard", GUARDED_FLAGS],
		["default flags", UNGUARDED_FLAGS],
	] as const) {
		it(
			`P's next prompts carry P's blocker after S's turn end took the record (${mode})`,
			{ timeout: TWO_SESSION_TIMEOUT_MS },
			async () => {
				// RECURRENCE GUARDED: #5999 N3. S's turn end replaced the one staged
				// message and the one last-delivery signature, so P's next request
				// carried nothing (first prompt) and P's read-only turn end composed
				// nothing for the one after (second prompt).
				const proj = project(mode === "--lens-guard" ? "guarded" : "default");
				const p = await open(proj, flags, [
					...raise(proj, P_FILE),
					endTurn("looks"),
					endTurn("looks again"),
				]);
				const s = await open(proj, flags, [
					...raise(proj, S_FILE),
					endTurn("s looks"),
				]);
				expect(await ask(p, "raise")).toContain(HEADER(toPosix(P_FILE)));
				expect(await ask(s, "raise another")).toContain(
					HEADER(toPosix(S_FILE)),
				);

				const first = await ask(p, "anything new?");
				const second = await ask(p, "and now?");
				const theirs = await ask(s, "anything new?");
				expect({
					first: first.includes(HEADER(toPosix(P_FILE))),
					second: second.includes(HEADER(toPosix(P_FILE))),
					theirs: theirs.includes(HEADER(toPosix(S_FILE))),
				}).toEqual({ first: true, second: true, theirs: true });
				// Each session still reads only its own.
				expect(first + second).not.toContain("theirs.ts");
				expect(theirs).not.toContain("mine.ts");

				expect(p.errors).toEqual([]);
				expect(s.errors).toEqual([]);
				await s.dispose();
				await p.dispose();
			},
		);
	}

	it(
		"an ended subagent gives up its slot, and the primary's survives its own reload",
		{ timeout: TWO_SESSION_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: #5999 S1. A subagent's last turn end stages a
			// message no request will take; left behind, sixteen of them push an
			// idle session's waiting message past the store's cap. A reload keeps
			// the session id, so that session is still owed its message.
			const proj = project("ends");
			const p = await open(proj, GUARDED_FLAGS, raise(proj, P_FILE));
			const s = await open(proj, GUARDED_FLAGS, raise(proj, S_FILE));
			// With injection off the message waits (#5905: on, pi's transcript takes
			// it at the turn end).
			for (const [session, prompt] of [
				[p, "raise"],
				[s, "raise another"],
			] as const) {
				await session.prompt("/lens-context-toggle");
				await session.prompt(prompt);
			}
			const pId = p.session.sessionManager.getSessionId();
			const sId = s.session.sessionManager.getSessionId();
			expect(readDeliverySlot(proj, pId).staged?.content).toContain(
				toPosix(P_FILE),
			);
			expect(readDeliverySlot(proj, sId).staged?.content).toContain(
				toPosix(S_FILE),
			);

			await s.dispose();
			expect(readDeliverySlot(proj, sId)).toEqual({});

			const reloaded = await p.restart({ reason: "reload" }, [endTurn("back")]);
			expect(readDeliverySlot(proj, pId).staged?.content).toContain(
				toPosix(P_FILE),
			);
			expect(reloaded.errors).toEqual([]);
			await reloaded.dispose();
		},
	);
});

describe("#5999 S1: a blocker that is gone leaves its session's waiting message", () => {
	it(
		"P's next prompt names only its live blocker after S fixed the other and took the record",
		{ timeout: TWO_SESSION_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: PR #6075 round 4. S's clean write took the fixed
			// file's section out of the record and left P's slot, so P's next
			// prompt reported a blocker that no longer existed.
			const proj = project("fixed-by-s");
			const fixed = path.join("src", "fixed.ts");
			const p = await open(proj, GUARDED_FLAGS, [
				step(writeTarget(path.join(proj, fixed), BLOCKING_FILE), "one"),
				step(writeTarget(path.join(proj, P_FILE), BLOCKING_FILE), "two"),
				endTurn("wrote"),
				endTurn("looks"),
			]);
			const s = await open(proj, GUARDED_FLAGS, [
				step(readTarget(path.join(proj, fixed)), "reading"),
				step(writeTarget(path.join(proj, fixed), CLEAN_FILE), "fixing"),
				step(writeTarget(path.join(proj, S_FILE), BLOCKING_FILE), "own"),
				endTurn("s wrote"),
			]);
			// With injection off the message waits; on, pi's transcript has it.
			await p.prompt("/lens-context-toggle");
			await p.prompt("raise two");
			const waiting = readDeliverySlot(
				proj,
				p.session.sessionManager.getSessionId(),
			).staged?.content;
			expect(waiting).toContain(HEADER(toPosix(fixed)));
			expect(waiting).toContain(HEADER(toPosix(P_FILE)));
			await ask(s, "fix one, raise another");
			await p.prompt("/lens-context-toggle");

			const next = await ask(p, "anything new?");
			expect({
				live: next.includes(HEADER(toPosix(P_FILE))),
				fixed: next.includes(HEADER(toPosix(fixed))),
				theirs: next.includes("theirs.ts"),
			}).toEqual({ live: true, fixed: false, theirs: false });
			expect(p.errors).toEqual([]);
			expect(s.errors).toEqual([]);
			await s.dispose();
			await p.dispose();
		},
	);

	it(
		"a blocker marked false-positive before any request took its message is not told after",
		{ timeout: TWO_SESSION_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: PR #6075 round 4. The read-only turn end after the
			// mark retired the record and left the slot, so the first request with
			// injection back on told the agent about the marked blocker.
			const proj = project("marked");
			const target = path.join(proj, P_FILE);
			const p = await open(proj, GUARDED_FLAGS, [
				step(writeTarget(target, MARKED_FILE), "writing"),
				endTurn("wrote"),
				step(activateMarkTool(), "activating"),
				step(markFalsePositive(target), "marking"),
				endTurn("marked"),
				endTurn("looks"),
			]);
			// With injection off a staged message waits, as it does for a session
			// that is idle: no request takes it before the mark.
			await p.prompt("/lens-context-toggle");
			await p.prompt("raise");
			const pId = p.session.sessionManager.getSessionId();
			expect(readDeliverySlot(proj, pId).staged?.content).toContain(
				HEADER(toPosix(P_FILE)),
			);
			await p.prompt("mark it");
			await p.prompt("/lens-context-toggle");

			expect(await ask(p, "anything new?")).not.toContain("mine.ts");
			expect(p.errors).toEqual([]);
			await p.dispose();
		},
	);
});
