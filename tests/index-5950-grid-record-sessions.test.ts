/**
 * #5950 grid, row 5 (slice S0 of #5999): a blocker the PERSISTED gate record
 * holds for a session other than the one that commits, by the exits that cross
 * a session: X8 /new and /fork (the owner ended), X10 a live secondary session
 * in the same project, X13 reload and resume (same session id, new activation).
 *
 * Each cell drives the BUILT extension in real pi `AgentSession`s (tier 2,
 * #4632), the model scripted at the provider boundary, and asserts what the
 * commit gate, `lens_diagnostics source=session` and the footer say
 * (`tests/support/blocker-grid.ts`). Green cells pass on master. The known
 * defect, #5968, is `knownDefect`: a file fixed OUTSIDE pi keeps
 * refusing another session's commit, quoting a blocker the file no longer
 * holds, because the record's owner is gone or elsewhere and nothing but a
 * pi-lens check by the committing session can retire its part.
 *
 * Expected outcomes follow the #5999 decisions (2026-12-10): D3, an ended
 * session's entries keep force over the files a commit stages (cells with a
 * still-broken staged file stay refused); and the identity rule on #5950, a
 * session's commit is judged by its own entries plus the files it stages, so a
 * file the commit does not stage, fixed outside, is not another session's
 * grounds to refuse it (the `knownDefect` cells; S5 flips them).
 *
 * Not driven in S0: the staged-and-fixed-outside cell (S5 turns today's
 * "allowed" into one refusal that names the re-check, D1), X9 (a crashed
 * owner: no shutdown handler runs, so it reads like /new here), and a second
 * pi process.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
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
	knownDefect,
	openGridSession,
	raisedSession,
	readout,
} from "./support/blocker-grid.js";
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

const STAGE = "git add -- src/target.ts; echo STAGED";

describe("#5950 grid row 5: the record read by a successor session", () => {
	for (const kind of ["new", "fork"] as const) {
		// RECURRENCE GUARDED: #5968. The file is fixed outside pi after its owner
		// session ended, and the successor commits without staging it. Today the
		// gate refuses twice (`session_mismatch`) while the successor's own
		// session read and footer hold no blocker and the file is clean on disk.
		knownDefect({
			cell: `X8 /${kind}: file fixed outside pi, commit stages nothing`,
			issue: "#5968",
			slice: "S5",
			run: async () => {
				const {
					proj,
					target,
					handle: owner,
				} = await raisedSession(fixture.root, `x8-${kind}-outside`, () => []);
				const successor = await owner.restart(replacement(kind, owner), [
					...gateThenRead("c1"),
					...gateThenRead("c2"),
				]);
				fs.writeFileSync(target, CLEAN_FILE);
				const outs: Readout[] = [];
				for (const turn of ["c1", "c2"]) {
					await successor.prompt(turn);
					outs.push(readout(successor, proj));
				}
				return {
					owner: sessionId(owner),
					successor: sessionId(successor),
					outs,
				};
			},
			holds: ({ owner, successor, outs }) => {
				expect(successor).not.toBe(owner);
				for (const out of outs) {
					// The record still belongs to the ended session, and the
					// successor's own readers hold nothing: the gate is the one
					// reader that disagrees.
					expectOwnedBy(out, owner);
					expectReadersSilent(out);
				}
			},
			agrees: ({ outs }) => {
				outs.forEach((out, i) => {
					expectAgreement(out, "clear", `c${i + 1}: `);
				});
			},
		});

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
	// RECURRENCE GUARDED: #5968, on the one case where `session_mismatch` is the
	// ONLY refusal. The D3 cells above are refused by the record's blockers
	// whether or not they stage, so nothing else reds that branch (removing it
	// leaves them green). Here the file is gone outside pi and nothing is
	// staged: the gate refuses (`session_mismatch`) while the successor's own
	// readers hold nothing. S5 flips it.
	knownDefect({
		cell: "X8 /new: file deleted outside pi, commit stages nothing",
		issue: "#5968",
		slice: "S5",
		run: async () => {
			const {
				proj,
				target,
				handle: owner,
			} = await raisedSession(fixture.root, "x8-new-deleted", () => []);
			const successor = await owner.restart(replacement("new", owner), [
				...gateThenRead("c1"),
			]);
			fs.rmSync(target);
			await successor.prompt("c1");
			return {
				owner: sessionId(owner),
				successor: sessionId(successor),
				out: readout(successor, proj),
			};
		},
		holds: ({ owner, successor, out }) => {
			expect(successor).not.toBe(owner);
			expectReadersSilent(out);
		},
		agrees: ({ out }) => {
			expectAgreement(out, "clear");
		},
	});
});

describe("#5950 grid row 5: the record read by a live secondary session", () => {
	// RECURRENCE GUARDED: #5968. P raised the blocker and stays live; S, a
	// second pi session in the same project, commits after the file was fixed
	// outside pi. Today S's commit is refused by P's in-memory entry (it quotes
	// the `debugger` line the file no longer holds) while P lives AND after P
	// ends; S's own readers hold no blocker.
	knownDefect({
		cell: "X10 live secondary: file fixed outside pi, commit stages nothing (P live, then ended)",
		issue: "#5968",
		slice: "S5",
		run: async () => {
			const {
				proj,
				target,
				handle: primary,
			} = await raisedSession(fixture.root, "x10-outside", () => []);
			const secondary = await openGridSession(fixture.root, proj, [
				...gateThenRead("c1"),
				...gateThenRead("c2"),
				...gateThenRead("c3"),
				...gateThenRead("c4"),
			]);
			fs.writeFileSync(target, CLEAN_FILE);
			const outs: Readout[] = [];
			for (const turn of ["c1", "c2"]) {
				await secondary.prompt(turn);
				outs.push(readout(secondary, proj));
			}
			await primary.dispose();
			for (const turn of ["c3", "c4"]) {
				await secondary.prompt(turn);
				outs.push(readout(secondary, proj));
			}
			return {
				primary: sessionId(primary),
				secondary: sessionId(secondary),
				outs,
			};
		},
		holds: ({ primary, secondary, outs }) => {
			expect(secondary).not.toBe(primary);
			for (const out of outs) {
				expectOwnedBy(out, primary);
				expectReadersSilent(out);
			}
		},
		agrees: ({ outs }) => {
			outs.forEach((out, i) => {
				expectAgreement(out, "clear", `c${i + 1}: `);
			});
		},
	});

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
		// it: ONE refusal that names the re-check (`file_content_changed`) with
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
				expect(first.gateText).toContain("file_content_changed");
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
