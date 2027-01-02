/**
 * #5950 grid, row 5 (slice S0 of #5999): a blocker the PERSISTED gate record
 * holds for a session other than the one that commits, by the exits that cross
 * a session: X8 /new and /fork (the owner ended), X10 a live secondary session
 * in the same project, X13 reload and resume (same session id, new activation).
 *
 * Each cell drives the BUILT extension in real pi `AgentSession`s (tier 2,
 * #4632), the model scripted at the provider boundary, and asserts what the
 * commit gate, `lens_diagnostics source=session` and the footer say
 * (`tests/support/blocker-grid.ts`).
 *
 * #5968 (decision on the issue): a blocker belongs to its file, and holds every
 * commit from the checkout that contains it, whichever session recorded it. A
 * file fixed OUTSIDE pi lets go the same way for every session: one refusal
 * that names it, then the commit runs and names it as not checked. A file still
 * broken keeps refusing (D3 of #5999).
 *
 * Not driven: X9 (a crashed owner: no shutdown handler runs, so it reads like
 * /new here) and a second pi process.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	endTurn,
	readTarget,
	step,
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	GRID_TIMEOUT_MS,
	type Readout,
	bash,
	expectAgreement,
	gateThenRead,
	openGridSession,
	raisedSession,
	readout,
} from "./support/blocker-grid.js";
import { toDisplayPath } from "../clients/path-utils.js";
import {
	type PiReplacement,
	type PiSession,
	piSessionFixture,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeAll(() => warmGuardedSession(fixture.root));

type Successor = "new" | "fork";

/** pi's own replacement for the successor kind; a fork branches at the leaf. */
function replacement(kind: Successor, from: PiSession): PiReplacement {
	return kind === "new"
		? { reason: "new" }
		: {
				reason: "fork",
				entryId: from.session.sessionManager.getLeafId() ?? "",
				position: "at",
			};
}

const sessionId = (handle: PiSession): string =>
	handle.session.sessionManager.getSessionId();

/** The record still names the session that raised the blocker, and still claims it. */
function expectOwnedBy(out: Readout, owner: string): void {
	expect(out.record).toEqual({ sessionId: owner, hasBlockers: true });
}

/** No reader of THIS session claims a blocker (its gate may still refuse). */
function expectReadersSilent(out: Readout): void {
	expect(out.session).not.toBe("blocking");
	expect(out.footer).not.toBe("blocking");
}

/** #5968: the next commit is refused for the changed file, the one after runs. */
async function expectOneRefusal(
	handle: PiSession,
	proj: string,
	recorder = "another session",
): Promise<void> {
	await handle.prompt("c1");
	const first = readout(handle, proj);
	expect(first.gate, first.gateText).toBe("blocking");
	expect(first.gateText).toContain(
		`${toDisplayPath("src/target.ts")} changed outside pi-lens after ${recorder} recorded a blocker in it`,
	);
	expectReadersSilent(first);
	await handle.prompt("c2");
	const second = readout(handle, proj);
	expectAgreement(second, "clear", "c2: ");
	expect(second.gateText).toContain(
		`not checked: ${toDisplayPath("src/target.ts")}`,
	);
	expect(second.record?.hasBlockers).not.toBe(true);
}

const STAGE = "git add -- src/target.ts; echo STAGED";

describe("#5950 grid row 5: the record read by a successor session", () => {
	for (const kind of ["new", "fork"] as const) {
		// RECURRENCE GUARDED: #5968. The file is fixed outside pi after its owner
		// session ended, and the successor commits. The gate refused every commit
		// (`session_mismatch`) while the successor's own readers held nothing and
		// the file was clean on disk. Now one refusal, then the commit runs and
		// its own result names the file nobody checked.
		it(
			`X8 /${kind}: file fixed outside pi: one refusal naming the file, then the commit runs and says it is unchecked`,
			async () => {
				const {
					proj,
					target,
					handle: owner,
				} = await raisedSession(fixture.root, `x8-${kind}-outside`, () => []);
				const successor = await owner.restart(
					replacement(kind, owner),
					["c1", "c2", "c3"].flatMap(gateThenRead),
				);
				expect(sessionId(successor)).not.toBe(sessionId(owner));
				fs.writeFileSync(target, CLEAN_FILE);
				// A fork takes over the conversation that shows the blocker, and with
				// it the blocker (`restoreOpenBlockers`).
				await expectOneRefusal(
					successor,
					proj,
					kind === "fork" ? "pi-lens" : undefined,
				);
				await successor.prompt("c3");
				const later = readout(successor, proj);
				expectAgreement(later, "clear", "c3: ");
				expect(later.gateText).not.toContain("not checked");
			},
			GRID_TIMEOUT_MS,
		);

		// RECURRENCE GUARDED: #5968 (the fix path the refusal prints). The
		// successor's own clean write of the file is its pi-lens check, and ends
		// the ended session's entry for that file in every reader.
		it(
			`X8 /${kind}: file fixed by the successor's own write: every reader clears`,
			async () => {
				const {
					proj,
					target,
					handle: owner,
				} = await raisedSession(fixture.root, `x8-${kind}-tool`, () => []);
				const successor = await owner.restart(replacement(kind, owner), [
					step(readTarget(target)),
					step(writeTarget(target, CLEAN_FILE)),
					endTurn("fixed"),
					...gateThenRead("check"),
				]);
				await successor.prompt("fix by a write");
				await successor.prompt("check");
				const out = readout(successor, proj);
				expectAgreement(out, "clear");
				expect(out.record?.hasBlockers).not.toBe(true);
			},
			GRID_TIMEOUT_MS,
		);

		// RECURRENCE GUARDED: D3 of #5999. An ended session's entry keeps force
		// over a file the commit STAGES: pi-lens runs only seeded lanes on
		// staged lines, never a language server or a type checker, so letting
		// the entry retire at its owner's end would let a still-broken file
		// land. The refusal holds at two checkpoints; the record keeps its owner.
		it(
			`X8 /${kind}: file still broken and staged: the ended session's entry still refuses the commit (D3)`,
			async () => {
				const { proj, handle: owner } = await raisedSession(
					fixture.root,
					`x8-${kind}-staged`,
					() => [],
				);
				const successor = await owner.restart(replacement(kind, owner), [
					step(bash(STAGE)),
					...gateThenRead("c1"),
					...gateThenRead("c2"),
				]);
				for (const turn of ["c1", "c2"]) {
					await successor.prompt(turn);
					const out = readout(successor, proj);
					expect(out.gate, `${turn}: ${out.gateText}`).toBe("blocking");
					expectOwnedBy(out, sessionId(owner));
				}
			},
			GRID_TIMEOUT_MS,
		);
	}
});

describe("#5950 grid row 5: a record-affected file deleted outside pi", () => {
	// RECURRENCE GUARDED: #5968, on the one case where `session_mismatch` was the
	// ONLY refusal: the file is gone outside pi, nothing is staged, and the
	// gate still refused for the ended session's section. A deleted file holds
	// no commit (#5950 B1), whoever recorded the blocker.
	it(
		"X8 /new: file deleted outside pi: every reader clears",
		async () => {
			const {
				proj,
				target,
				handle: owner,
			} = await raisedSession(fixture.root, "x8-new-deleted", () => []);
			const successor = await owner.restart(replacement("new", owner), [
				...gateThenRead("c1"),
				...gateThenRead("c2"),
			]);
			fs.rmSync(target);
			for (const turn of ["c1", "c2"]) {
				await successor.prompt(turn);
				expectAgreement(readout(successor, proj), "clear", `${turn}: `);
			}
		},
		GRID_TIMEOUT_MS,
	);
});

describe("#5968: what an outside change is, and is not", () => {
	// RECURRENCE GUARDED: #5968. The stored hash of a section was sampled again
	// at every write of the record, so a later session's own blocker in ANOTHER
	// file made the fixed bytes look like the ones the first blocker was found
	// in, and that blocker then held every commit for good.
	it(
		"another file's blocker, recorded after the outside fix, does not hide it",
		async () => {
			const {
				proj,
				target,
				handle: owner,
			} = await raisedSession(fixture.root, "hash-kept", () => []);
			await owner.dispose();
			fs.writeFileSync(target, CLEAN_FILE);
			const other = path.join(path.dirname(target), "b.ts");
			const later = await openGridSession(fixture.root, proj, [
				step(writeTarget(other, BLOCKING_FILE)),
				endTurn("raised in b.ts"),
				step(readTarget(other)),
				step(writeTarget(other, CLEAN_FILE)),
				endTurn("fixed b.ts"),
				...["c1", "c2"].flatMap(gateThenRead),
			]);
			await later.prompt("raise in b.ts");
			await later.prompt("fix b.ts");
			await expectOneRefusal(later, proj);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5968 decision (issue, newest comment). The refusal
	// was one flag for the record's life, so a second outside change went
	// through unnamed; and a release forgot the blocker, so bringing the bad
	// bytes back (a checkout, an undo) let them be committed.
	it(
		"another outside change is refused for again, and the recorded bytes coming back hold again",
		async () => {
			const {
				proj,
				target,
				handle: owner,
			} = await raisedSession(fixture.root, "digest", () => []);
			const successor = await owner.restart(
				replacement("new", owner),
				["c1", "c2", "c3", "c4", "c5"].flatMap(gateThenRead),
			);
			const commit = async (bytes: string, turn: string): Promise<Readout> => {
				fs.writeFileSync(target, bytes);
				await successor.prompt(turn);
				return readout(successor, proj);
			};
			const first = await commit(CLEAN_FILE, "c1");
			expect(first.gateText).toContain("changed outside pi-lens");
			const second = await commit(`${CLEAN_FILE}// again\n`, "c2");
			expect(second.gateText).toContain("changed outside pi-lens");
			const third = await commit(`${CLEAN_FILE}// again\n`, "c3");
			expect(third.gate, third.gateText).toBe("clear");
			expect(third.gateText).toContain(
				`not checked: ${toDisplayPath("src/target.ts")}`,
			);
			for (const turn of ["c4", "c5"]) {
				const back = await commit(BLOCKING_FILE, turn);
				expect(back.gate, back.gateText).toBe("blocking");
				expect(back.gateText).toContain(
					`Another session recorded a blocker in ${toDisplayPath("src/target.ts")}`,
				);
			}
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5968. The release speaks for the file on disk only:
	// the old bytes still staged are what the commit takes, and the staged check
	// judges them.
	it(
		"fixed on disk with the old bytes still staged: the staged check still refuses",
		async () => {
			const {
				proj,
				target,
				handle: owner,
			} = await raisedSession(fixture.root, "staged-old", () => []);
			const successor = await owner.restart(replacement("new", owner), [
				step(bash(STAGE)),
				...gateThenRead("c1"),
				...["c2", "c3"].flatMap(gateThenRead),
			]);
			await successor.prompt("c1");
			fs.writeFileSync(target, CLEAN_FILE);
			await successor.prompt("c2");
			expect(readout(successor, proj).gateText).toContain(
				"changed outside pi-lens",
			);
			await successor.prompt("c3");
			expect(readout(successor, proj).gateText).toContain(
				"the staged change adds blocking findings that HEAD does not have",
			);
			expect(readout(successor, proj).gateText).not.toContain("not checked:");
		},
		GRID_TIMEOUT_MS,
	);
});

describe("#5950 grid row 5: the record read by a live secondary session", () => {
	// RECURRENCE GUARDED: #5968. P raised the blocker and stays live; S, a
	// second pi session in the same project, commits after the file was fixed
	// outside pi. P's in-memory entry refused every commit of S, quoting the
	// `debugger` line the file no longer holds, while P lived AND after it ended.
	it(
		"X10 live secondary: file fixed outside pi: one refusal naming the file, then the commit runs and says it is unchecked (P live, then ended)",
		async () => {
			const {
				proj,
				target,
				handle: primary,
			} = await raisedSession(fixture.root, "x10-outside", () => []);
			const secondary = await openGridSession(
				fixture.root,
				proj,
				["c1", "c2", "c3"].flatMap(gateThenRead),
			);
			expect(sessionId(secondary)).not.toBe(sessionId(primary));
			fs.writeFileSync(target, CLEAN_FILE);
			await expectOneRefusal(secondary, proj);
			await primary.dispose();
			await secondary.prompt("c3");
			expectAgreement(readout(secondary, proj), "clear", "P ended: ");
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5968, for a session that only ever reads the stored
	// record: P ended before the later one started.
	it(
		"a session started after the owner ended: one refusal, then the commit runs",
		async () => {
			const {
				proj,
				target,
				handle: primary,
			} = await raisedSession(fixture.root, "x10-later", () => []);
			await primary.dispose();
			fs.writeFileSync(target, CLEAN_FILE);
			const later = await openGridSession(
				fixture.root,
				proj,
				["c1", "c2"].flatMap(gateThenRead),
			);
			await expectOneRefusal(later, proj);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5968 (the fix path). The secondary's own clean write
	// ends the primary's entry for that file in every reader, while the primary
	// still lives.
	it(
		"X10 live secondary: file fixed by the secondary's own write: every reader clears",
		async () => {
			const {
				proj,
				target,
				handle: primary,
			} = await raisedSession(fixture.root, "x10-tool", () => []);
			const secondary = await openGridSession(fixture.root, proj, [
				step(readTarget(target)),
				step(writeTarget(target, CLEAN_FILE)),
				endTurn("fixed"),
				...gateThenRead("check"),
			]);
			await secondary.prompt("fix by a write");
			await secondary.prompt("check");
			const out = readout(secondary, proj);
			expect(sessionId(secondary)).not.toBe(sessionId(primary));
			expectAgreement(out, "clear");
			expect(out.record?.hasBlockers).not.toBe(true);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: D3 of #5999, for a live and then an ended owner. The
	// file is still broken and staged: the entry refuses S's commit while P
	// lives and keeps refusing it after P ended.
	it(
		"X10 live secondary: file still broken and staged: P's entry refuses the commit, live and ended (D3)",
		async () => {
			const { proj, handle: primary } = await raisedSession(
				fixture.root,
				"x10-staged",
				() => [],
			);
			const secondary = await openGridSession(fixture.root, proj, [
				step(bash(STAGE)),
				...gateThenRead("c1"),
				...gateThenRead("c2"),
				...gateThenRead("c3"),
			]);
			const owner = sessionId(primary);
			for (const turn of ["c1", "c2"]) {
				await secondary.prompt(turn);
				const out = readout(secondary, proj);
				expect(out.gate, `${turn} (P live): ${out.gateText}`).toBe("blocking");
				expectOwnedBy(out, owner);
			}
			await primary.dispose();
			await secondary.prompt("c3");
			const out = readout(secondary, proj);
			expect(out.gate, `c3 (P ended): ${out.gateText}`).toBe("blocking");
			expectOwnedBy(out, owner);
		},
		GRID_TIMEOUT_MS,
	);
});

describe("#5950 grid row 5: the record read by a new activation of the same session", () => {
	for (const how of ["reload", "resume"] as const) {
		// RECURRENCE GUARDED: #5932 / #5968's reload row. The session id survives
		// a reload or a resume, but the activation's in-memory entry does not,
		// and the file was fixed outside pi meanwhile. Pinned as master answers
		// it: ONE refusal that names the re-check, with
		// no reader claiming a blocker, then the next commit runs and the record
		// is gone. The design keeps this row unchanged through S5.
		it(
			`X13 ${how}: file fixed outside pi: one refusal naming the re-check, then clear`,
			async () => {
				const { proj, target, handle } = await raisedSession(
					fixture.root,
					`x13-${how}`,
					() => [],
				);
				const next = await handle.restart(
					how === "reload"
						? { reason: "reload" }
						: { reason: "resume", sessionFile: handle.sessionFile() ?? "" },
					[...gateThenRead("c1"), ...gateThenRead("c2")],
				);
				expect(sessionId(next)).toBe(sessionId(handle));
				fs.writeFileSync(target, CLEAN_FILE);

				await next.prompt("c1");
				const first = readout(next, proj);
				expect(first.gate, first.gateText).toBe("blocking");
				expect(first.gateText).toContain("changed outside pi-lens");
				expectReadersSilent(first);

				await next.prompt("c2");
				const second = readout(next, proj);
				expectAgreement(second, "clear");
				expect(second.record?.hasBlockers).not.toBe(true);
			},
			GRID_TIMEOUT_MS,
		);
	}
});
