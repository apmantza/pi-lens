/**
 * #5950 grid, row 1 (slice S0 of #5999): a blocker born by the tool runner in
 * dispatch (the bundled `debugger-statement` rule, no external binary), by
 * every exit that needs neither a second session nor a mark.
 *
 * Each cell drives the BUILT extension in a real pi `AgentSession` (tier 2,
 * #4632), the model scripted at the provider boundary, and asserts that the
 * commit gate, `lens_diagnostics source=session` and the footer say the same
 * thing about the file (`tests/support/blocker-grid.ts`). A cell that passes on
 * master is pinned green. A cell that is a known defect is `knownDefect`
 * (it requires the decided outcome to fail today): it asserts the outcome
 * the maintainer decided on #5999
 * (2026-12-10; D1 a one-time refusal replaces the gate-first retire, D2 no
 * count retires a gating entry), names its issue and the slice that flips it,
 * and its assertion fails today with the disagreement quoted in its diff.
 *
 * Exit columns follow the blocker audit's X-codes: X1 fixed by a tool, X2 fixed
 * outside pi, X4 changed but still broken, X6 deleted, X7 renamed, X12
 * unreadable. X3 (marks) is row 6; X8, X10 and X13 (another session or
 * activation) are row 5. Not driven in S0: X5 (touch, import drift), X9
 * (crash), X11 (timeout), and the sources that need a language server or a
 * deferred runner (rows 2 to 4 of #5950).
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
	bash,
	expectAgreement,
	gateThenRead,
	knownDefect,
	raisedSession,
	readThenGate,
	readout,
} from "./support/blocker-grid.js";
import { piSessionFixture } from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeAll(() => warmGuardedSession(fixture.root));

/** The file as an editor outside pi leaves it: a comment line above the blocker. */
const EDITED_OUTSIDE = `// a comment an editor added\n${BLOCKING_FILE}`;

/** Where a renamed `src/target.ts` lands: beside it. */
function renamedPath(target: string): string {
	return path.join(path.dirname(target), "renamed.ts");
}

function holdsDebugger(file: string): boolean {
	return fs.readFileSync(file, "utf8").includes("debugger");
}

/** The record is gone, or no longer claims a blocker. */
function recordClear(out: ReturnType<typeof readout>): boolean {
	return out.record?.hasBlockers !== true;
}

describe("#5950 grid row 1: tool runner blocker, fixed or gone", () => {
	// RECURRENCE GUARDED: the #5790 / #5932 shape, a retire that reaches one
	// reader. A blocker fixed by a pi tool write must leave the gate, the
	// session read, the footer and the persisted record in the same call.
	it(
		"X1 fixed by a tool write: every reader clears",
		async () => {
			const { proj, handle } = await raisedSession(
				fixture.root,
				"x1-write",
				(target) => [
					step(readTarget(target)),
					step(writeTarget(target, CLEAN_FILE)),
					endTurn("fixed"),
					...gateThenRead("check"),
				],
			);
			await handle.prompt("fix by a write");
			await handle.prompt("check");
			const out = readout(handle, proj);
			expectAgreement(out, "clear");
			expect(recordClear(out)).toBe(true);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #4509 (a retire that depended on the writer being a
	// pi tool). A fix by a shell command inside the session is still this
	// session's own observation.
	it(
		"X1 fixed by a bash command in the session: every reader clears",
		async () => {
			const { proj, handle } = await raisedSession(
				fixture.root,
				"x1-bash",
				(target) => {
					const clean = path.join(fixture.root, "x1-bash", "clean.ts");
					fs.writeFileSync(clean, CLEAN_FILE);
					return [
						step(
							bash(
								`cp ${JSON.stringify(clean)} ${JSON.stringify(target)}; echo FIXED`,
							),
						),
						...gateThenRead("check"),
					];
				},
			);
			await handle.prompt("fix by bash and check");
			const out = readout(handle, proj);
			expectAgreement(out, "clear");
			expect(recordClear(out)).toBe(true);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5932 (a file fixed outside pi kept gating its own
	// session). Pinned as master answers it today, "allowed at once". D1 of
	// #5999 replaces that with one refusal that names the re-check and then
	// allows. The cell has ONE checkpoint, so S4 rewrites it to expect one
	// refusal then clear (a change of expectation, not a flip to `it`). S4's PR
	// reds on this cell until it is rewritten to the D1 outcome.
	it(
		"X2 fixed outside pi, same session: allowed at once today (D1 turns it into one refusal in S4)",
		async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x2-same",
				() => gateThenRead("check"),
			);
			fs.writeFileSync(target, CLEAN_FILE);
			await handle.prompt("check");
			const out = readout(handle, proj);
			expectAgreement(out, "clear");
			expect(recordClear(out)).toBe(true);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #3190 / #5948 B1 (a delete that left the gate memo
	// stale and kept refusing a commit for a file that no longer exists).
	it(
		"X6 file deleted: every reader clears",
		async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x6-delete",
				() => gateThenRead("check"),
			);
			fs.rmSync(target);
			await handle.prompt("check");
			const out = readout(handle, proj);
			expectAgreement(out, "clear");
			expect(recordClear(out)).toBe(true);
		},
		GRID_TIMEOUT_MS,
	);
});

describe("#5950 grid row 1: tool runner blocker, changed but still broken", () => {
	// RECURRENCE GUARDED: a blocker that follows an in-session edit through
	// the bash tool must keep gating at its new line; the gate, the session
	// read and the footer agree at three consecutive checkpoints (D2 of #5999:
	// no count of reads retires it).
	it(
		"X4 edited by a bash command in the session: every reader keeps the blocker",
		async () => {
			const { proj, handle } = await raisedSession(
				fixture.root,
				"x4-sed",
				(target) => [
					step(
						bash(
							`sed -i '1i // a note' ${JSON.stringify(target)}; echo EDITED`,
						),
					),
					...gateThenRead("t2"),
					...gateThenRead("t3"),
					...gateThenRead("t4"),
				],
			);
			for (const turn of ["t2", "t3", "t4"]) {
				await handle.prompt(turn);
				const out = readout(handle, proj);
				expectAgreement(out, "blocking", `${turn}: `);
				expect(out.record).toEqual({
					sessionId: handle.session.sessionManager.getSessionId(),
					hasBlockers: true,
				});
			}
		},
		GRID_TIMEOUT_MS,
	);

	// #5998 (audit N2), gate first. The file changes outside pi and still
	// holds the blocker; the commit comes before any other look at the tree.
	// Today the gate retires the record at once (`no_record`, #5948 F2) while
	// the session read and the footer re-observe the blocker at its new line.
	// Decided on #5999: D1, the gate refuses (the file changed since checked)
	// until an observation decides, so the three readers agree.
	knownDefect({
		cell: "X4 edited outside pi, still broken, gate first",
		issue: "#5998",
		slice: "S4",
		run: async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x4-outside-gate-first",
				() => gateThenRead("check"),
			);
			fs.writeFileSync(target, EDITED_OUTSIDE);
			await handle.prompt("check");
			return { holds: holdsDebugger(target), out: readout(handle, proj) };
		},
		holds: ({ holds, out }) => {
			expect(holds).toBe(true);
			// The two readers that already re-observe the blocker.
			expect(out.session).toBe("blocking");
			expect(out.footer).toBe("blocking");
		},
		agrees: ({ out }) => expectAgreement(out, "blocking"),
	});

	// #5998 (audit N2), look first. A bash result looks at the tree before the
	// commit: the gate refuses once at the stale line, the turn-end sweep
	// demotes the record as self-drift, and the cap retires it, so a later
	// commit passes with the blocker in the file. Decided on #5999: D2, no
	// count retires a gating entry, so every checkpoint agrees "blocking".
	knownDefect({
		cell: "X4 edited outside pi, still broken, look first (three checkpoints)",
		issue: "#5998",
		slice: "S4",
		run: async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x4-outside-look-first",
				() => [
					step(bash("echo LOOK")),
					...gateThenRead("t2"),
					...gateThenRead("t3"),
					...gateThenRead("t4"),
				],
			);
			fs.writeFileSync(target, EDITED_OUTSIDE);
			const outs = [];
			for (const turn of ["t2", "t3", "t4"]) {
				await handle.prompt(turn);
				outs.push(readout(handle, proj));
			}
			return { holds: holdsDebugger(target), outs };
		},
		holds: ({ holds, outs }) => {
			expect(holds).toBe(true);
			// The first checkpoint is right today: it refuses at the stale line.
			expectAgreement(outs[0], "blocking", "t2: ");
		},
		agrees: ({ outs }) => {
			outs.forEach((out, i) => {
				expectAgreement(out, "blocking", `t${i + 2}: `);
			});
		},
	});

	// #5967 (audit N4). An unreadable file: the footer's own stat rule drops
	// the row on any stat failure while the gate and the session read keep the
	// record. Decided on #5999 (D2, T17 of the design): an observation that
	// cannot read retires nothing, so the footer keeps the row.
	knownDefect({
		cell: "X12 file unreadable (EACCES on its directory), still recorded",
		issue: "#5967 N4",
		slice: "S4",
		skip: process.platform === "win32" || process.getuid?.() === 0,
		run: async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x12-eacces",
				() => readThenGate("check"),
			);
			const dir = path.dirname(target);
			fs.chmodSync(dir, 0o000);
			try {
				await handle.prompt("check");
			} finally {
				fs.chmodSync(dir, 0o755);
			}
			return { holds: holdsDebugger(target), out: readout(handle, proj) };
		},
		holds: ({ holds, out }) => {
			expect(holds).toBe(true);
			// The readers that keep the record today.
			expect(out.gate).toBe("blocking");
			expect(out.session).toBe("blocking");
		},
		agrees: ({ out }) => expectAgreement(out, "blocking"),
	});
});

describe("#5950 grid row 1: tool runner blocker, renamed", () => {
	// RECURRENCE GUARDED: a rename the session made itself (bash `mv`) must
	// carry the blocker to the new path in every reader: the gate and the
	// footer name it, and the session read lists it under the new file beside
	// its "1 changed file omitted as stale" note for the old one.
	it(
		"X7 renamed by a bash command: every reader keeps the blocker at the new path",
		async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x7-bash",
				(from) => [
					step(
						bash(
							`mv ${JSON.stringify(from)} ${JSON.stringify(renamedPath(from))}; echo MOVED`,
						),
					),
					...gateThenRead("t2"),
					...gateThenRead("t3"),
				],
			);
			await handle.prompt("rename and check");
			expect(holdsDebugger(renamedPath(target))).toBe(true);
			const out = readout(handle, proj);
			expectAgreement(out, "blocking", "t2: ");
			expect(out.sessionText).toContain("src/renamed.ts");
			await handle.prompt("check again");
			expect(readout(handle, proj).gate).toBe("blocking");
		},
		GRID_TIMEOUT_MS,
	);

	// ACCEPTED RESIDUAL (#4535, #3226): an unobserved rename is a delete of the
	// old path and an unobserved write of the new one, and an unauthored first
	// look never births a blocker. Pinned so the day #4535 publishes disk
	// changes, this cell flips on purpose: today every reader is silent while
	// the renamed file still holds the statement.
	it(
		"X7 renamed outside pi: accepted residual #4535, every reader is silent",
		async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x7-outside",
				() => [...gateThenRead("t2"), ...gateThenRead("t3")],
			);
			const renamed = renamedPath(target);
			fs.renameSync(target, renamed);
			await handle.prompt("check");
			expect(holdsDebugger(renamed)).toBe(true);
			expectAgreement(readout(handle, proj), "clear");
		},
		GRID_TIMEOUT_MS,
	);
});
