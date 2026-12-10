/**
 * #5950 grid, row 6 (slice S0 of #5999): a blocker ended by a `false-positive`
 * mark (`lens_diagnostic_mark`, exit X3), spelled two ways: the STOP block's own
 * form (path, line, message; no rule, no tool) and the full identity
 * (`ts-weak-hash` from `tree-sitter`), plus two marks that match nothing.
 *
 * Each cell drives the BUILT extension in a real pi `AgentSession` (tier 2,
 * #4632), the model scripted at the provider boundary, and asserts what the
 * commit gate, `lens_diagnostics source=session` and the footer say after the
 * mark, at the turn that marks and at the next one
 * (`tests/support/blocker-grid.ts`). The full-identity cell passes on master and
 * is pinned green. The two defects are `knownDefect` (`it.fails`), both #5967:
 * the STOP-form mark opens the gate while the session read and the footer keep
 * the blocker, and a mark that matches nothing answers "marked false-positive"
 * while the gate stays blocked. S3 of #5999 (one identity matcher, a match
 * count in the answer) flips both.
 *
 * The weak-hash file is used because exactly one bundled runner reports it
 * (`MARKED_FILE`), so one mark names every blocker on the file.
 *
 * Lane: ubuntu Unit tests.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
	BLOCKER,
	MARKED_FILE,
	activateMarkTool,
	step,
	warmGuardedSession,
} from "./support/pi-session-commit-gate.js";
import {
	GRID_TIMEOUT_MS,
	type Readout,
	expectAgreement,
	knownDefect,
	lastResult,
	markCall,
	raisedSession,
	readThenGate,
	readout,
} from "./support/blocker-grid.js";
import { piSessionFixture } from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeAll(() => warmGuardedSession(fixture.root));

/** The mark spelled as the STOP block shows the blocker: no rule, no tool. */
const STOP_FORM = { line: BLOCKER.line, message: BLOCKER.message } as const;

/** The mark spelled with the identity `lens_diagnostics` reports. */
const FULL_FORM = {
	line: BLOCKER.line,
	message: BLOCKER.message,
	rule: BLOCKER.rule,
	tool: BLOCKER.tool,
} as const;

/** A rule the file does not hold, with the right line and message. */
const WRONG_RULE = { ...FULL_FORM, rule: "no-such-rule", tool: "lsp" } as const;

/** Another message entirely, on the right line. */
const WRONG_MESSAGE = {
	line: BLOCKER.line,
	message: "some other message entirely",
} as const;

interface MarkRun {
	/** What `lens_diagnostic_mark` answered. */
	readonly answer: string;
	/** The readers at the turn that marked and at the next turn. */
	readonly turns: readonly [Readout, Readout];
}

/**
 * Raise a weak-hash blocker, then in turn 2 activate the mark tool, mark it in
 * `form`, read the session, and attempt the commit; in turn 3 read and commit
 * again after the turn end.
 */
async function markAndCheck(
	name: string,
	form: Record<string, unknown>,
): Promise<MarkRun> {
	const { proj, handle } = await raisedSession(
		fixture.root,
		name,
		(target) => [
			step(activateMarkTool()),
			step(markCall(target, form)),
			...readThenGate("t2"),
			...readThenGate("t3"),
		],
		MARKED_FILE,
	);
	await handle.prompt("mark, read, commit");
	const first = readout(handle, proj);
	const answer = lastResult(handle, "lens_diagnostic_mark")?.text ?? "";
	await handle.prompt("read, commit");
	return { answer, turns: [first, readout(handle, proj)] };
}

const claimsMarked = (answer: string): boolean =>
	/marked false-positive/.test(answer);

describe("#5950 grid row 6: marks", () => {
	// RECURRENCE GUARDED: #4698 / #5709 (a mark must open the gate AND leave
	// the readers quiet). The full identity is the one form every reader
	// matches today: the gate opens, and neither the session read nor the
	// footer claims the blocker, at the marking turn and at the next.
	it(
		"X3 marked in full form: every reader releases the blocker",
		async () => {
			const run = await markAndCheck("x3-full", FULL_FORM);
			expect(claimsMarked(run.answer)).toBe(true);
			run.turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
		GRID_TIMEOUT_MS,
	);

	// #5967. The model marks the blocker exactly as the STOP block shows it.
	// Today the gate opens at once, but the session read ("1 blocking") and the
	// footer (`●1E`) keep the row at both turns, because the widget matches
	// only the full identity. Decided on #5999 (S3): one matcher for every
	// reader, so a mark that opens the gate releases the session read and the
	// footer with it.
	knownDefect({
		cell: "X3 marked in STOP form (path, line, message): the gate opens, the readers keep the blocker",
		issue: "#5967",
		slice: "S3",
		run: () => markAndCheck("x3-stop", STOP_FORM),
		holds: ({ answer, turns }) => {
			expect(claimsMarked(answer)).toBe(true);
			// The gate is the reader that honours the mark today.
			for (const out of turns) expect(out.gate).toBe("clear");
		},
		agrees: ({ turns }) => {
			turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
	});

	// #5967 (the mark's own answer, audit invariant I7). A mark with a rule the
	// file does not hold matches no row: the gate stays blocked, yet the tool
	// answers "marked false-positive". Decided on #5999 (S3): a mark answers
	// with the number of rows it matched, so "marked" and a refusing gate can
	// not both stand.
	for (const [name, form] of [
		["wrong rule", WRONG_RULE],
		["wrong message", WRONG_MESSAGE],
	] as const) {
		knownDefect({
			cell: `X3 mark with a ${name}: the answer claims a mark the gate does not honour`,
			issue: "#5967",
			slice: "S3",
			run: () => markAndCheck(`x3-${name.replace(" ", "-")}`, form),
			holds: ({ turns }) => {
				// Every reader keeps the blocker, consistently: the mark took nowhere.
				turns.forEach((out, i) => {
					expectAgreement(out, "blocking", `t${i + 2}: `);
				});
			},
			agrees: ({ answer, turns }) => {
				for (const out of turns) {
					expect(
						claimsMarked(answer),
						`${answer} | gate: ${out.gateText}`,
					).toBe(out.gate === "clear");
				}
			},
		});
	}
});
