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
	toolResults,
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

/** What a run without authorship says when it still holds a blocker (#3226). */
const UNAUTHORED_LOOK = "withheld: the file changed while this call ran";

/** The one-time refusal's own words (D1 of #5999, `evaluateGitGuard`). */
const OUTSIDE_CHANGE_REFUSAL =
	"changed outside pi-lens after pi-lens recorded a blocker in it";

/** The project root of a cell's `src/target.ts`. */
function projectOf(target: string): string {
	return path.dirname(path.dirname(target));
}

/** `EDITED_OUTSIDE`, written beside the project so no look reads it. */
function editedCopy(projRoot: string): string {
	const copy = path.join(path.dirname(projRoot), "edited-outside.ts.txt");
	fs.writeFileSync(copy, EDITED_OUTSIDE);
	return copy;
}

/** One shell word holding `text` exactly, whatever quotes it carries. */
const shellWord = (text: string): string =>
	`'${text.replaceAll("'", `'\\''`)}'`;

/** A bash command whose write no prescan names: node copies `from` over `to`. */
function opaqueCopy(from: string, to: string): string {
	const script = `require("fs").copyFileSync(${JSON.stringify(from)}, ${JSON.stringify(to)})`;
	return `${shellWord(process.execPath)} -e ${shellWord(script)}`;
}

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
	// session) and D1 of #5999 (S4): the first commit after the outside change
	// is refused once, naming the re-check, while the session read and the
	// footer claim no blocker; the next commit goes through and every reader
	// is clear. Master allowed the first commit at once (#5948 F2).
	it(
		"X2 fixed outside pi, same session: one refusal that names the re-check, then clear",
		async () => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x2-same",
				() => [...gateThenRead("t2"), ...gateThenRead("t3")],
			);
			fs.writeFileSync(target, CLEAN_FILE);
			await handle.prompt("t2");
			const first = readout(handle, proj);
			expect(first.gate).toBe("blocking");
			expect(first.gateText).toContain(OUTSIDE_CHANGE_REFUSAL);
			expect(first.session).not.toBe("blocking");
			expect(first.footer).not.toBe("blocking");
			await handle.prompt("t3");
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
	// Master retired the record at once (`no_record`, #5948 F2), and the
	// commit's own bash result then re-observed the blocker for the session
	// read and the footer. Since S4 (D1) the gate refuses once and names the
	// re-check; the refused commit runs nothing, so nothing looks at the file,
	// and the session read and the footer say "not checked". The decided
	// outcome (every reader blocking) needs a re-check nobody runs here: the
	// remainder S4 names on #5998.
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
			// D1: the one refusal, which names the re-check.
			expect(out.gate).toBe("blocking");
			expect(out.gateText).toContain(OUTSIDE_CHANGE_REFUSAL);
		},
		agrees: ({ out }) => expectAgreement(out, "blocking"),
	});

	// RECURRENCE GUARDED: #5998 (audit N2), look first. A bash result looks at
	// the tree before the commit and still finds the blocker. On master the
	// gate refused once at the stale line, the turn-end sweep demoted the
	// record as self-drift (it never read the look), and the delivery cap
	// retired it, so a later commit passed with the blocker in the file.
	// Since S4 the look re-arms the record at the line and bytes it read
	// (`rearmOnReobservation`), so every checkpoint agrees "blocking" at L4.
	it(
		"X4 edited outside pi, still broken, look first: every reader keeps the blocker at three checkpoints (#5998)",
		async (context) => {
			const { proj, target, handle } = await raisedSession(
				fixture.root,
				"x4-outside-look-first",
				(file) => [
					// A command pi-lens cannot read the writes of edits the file, so
					// its bash recovery is the look: an observation without
					// authorship (#3226) that still finds the blocker. The edit is
					// made inside the command because recovery attributes a write at
					// most 150 ms before the call; an edit the test made before the
					// prompt missed that window under load, and the look never ran.
					step(bash(opaqueCopy(editedCopy(projectOf(file)), file))),
					endTurn("looked"),
					...gateThenRead("t2"),
					...gateThenRead("t3"),
					...gateThenRead("t4"),
				],
			);
			await handle.prompt("look");
			// The cell is about a look without authorship. On a loaded runner
			// the recovery can credit the command instead (an authored write,
			// the X4-in-session cell), and that run is not this cell's.
			const look = toolResults(handle.requests.at(-1) ?? [], "bash").at(-1);
			if (!look?.text.includes(UNAUTHORED_LOOK)) {
				context.skip(
					"the look was not an unauthored observation on this run (the recovery credited the command)",
				);
			}
			for (const turn of ["t2", "t3", "t4"]) {
				await handle.prompt(turn);
				const out = readout(handle, proj);
				// Under a loaded runner the look's dispatch can still be in flight
				// at t2 (the session read says "pending"): the gate then gives its
				// one refusal (D1) and no reader claims clear. The look lands
				// before t3, and from there every reader agrees.
				if (turn === "t2" && out.gateText.includes(OUTSIDE_CHANGE_REFUSAL)) {
					expect(out.session).not.toBe("clear");
					expect(out.footer).not.toBe("clear");
					continue;
				}
				expectAgreement(out, "blocking", `${turn}: `);
				// The gate quotes the line the look read, not the recorded one.
				expect(out.gateText).toContain("L4: Debugger statement");
			}
			expect(holdsDebugger(target)).toBe(true);
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5967 (audit N4). An unreadable file: the footer's
	// own stat rule dropped the row on any stat failure while the gate and the
	// session read kept the record. Decided on #5999 (D2, T17 of the design):
	// an observation that cannot read retires nothing, so the footer keeps the
	// row (`reconcileStaleWidgetFiles` asks `statFindingPath`).
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"X12 file unreadable (EACCES on its directory): every reader keeps the blocker (#5967 N4)",
		async () => {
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
			expect(holdsDebugger(target)).toBe(true);
			expectAgreement(readout(handle, proj), "blocking");
		},
		GRID_TIMEOUT_MS,
	);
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

	// #6746: a rename by another program keeps its blocker at the new path. Until
	// then this cell pinned silence as the accepted residual of #4535.
	it(
		"X7 renamed outside pi: the gate and the session read block on the new path",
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
			const out = readout(handle, proj);
			// The footer draws finished checks, and none has read the new path yet.
			expect(out).toMatchObject({ gate: "blocking", session: "blocking" });
			expect(out.sessionText).toContain(path.join("src", "renamed.ts"));
		},
		GRID_TIMEOUT_MS,
	);
});
