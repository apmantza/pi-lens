/**
 * #5950 grid, row 6 (slice S0 of #5999): a blocker ended by a `false-positive`
 * mark (`lens_diagnostic_mark`, exit X3), spelled three ways: the STOP block's
 * own form (path, line, message; no rule, no tool), the session read's form
 * (with the rule, no tool) and the full identity (`ts-weak-hash` from
 * `tree-sitter`), plus two marks that match nothing.
 *
 * Each cell drives the BUILT extension in a real pi `AgentSession` (tier 2,
 * #4632), the model scripted at the provider boundary, and asserts what the
 * commit gate, `lens_diagnostics source=session` and the footer say after the
 * mark, at the turn that marks and at the next one
 * (`tests/support/blocker-grid.ts`). Every cell is a plain test: the two
 * #5967 defects (the STOP-form mark opened the gate while the session read and
 * the footer kept the blocker, and a mark that matched nothing answered
 * "marked false-positive" while the gate stayed blocked) were flipped by S2 of
 * #5999 (one matcher for the widget and the dispatcher, a match count in the
 * answer).
 *
 * The weak-hash file is used because exactly one bundled runner reports it
 * (`MARKED_FILE`), so one mark names every blocker on the file.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	BLOCKER,
	MARKED_FILE,
	activateMarkTool,
	raise,
	step,
	warmGuardedSession,
} from "./support/pi-session-commit-gate.js";
import {
	GRID_TIMEOUT_MS,
	type Readout,
	expectAgreement,
	expectRaised,
	gridProject,
	lastResult,
	markCall,
	openGridSession,
	raisedSession,
	readThenGate,
	readout,
} from "./support/blocker-grid.js";
import { piSessionFixture } from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeAll(() => warmGuardedSession(fixture.root));

/** The mark spelled as the STOP block shows the blocker: no rule, no tool. */
const STOP_FORM = { line: BLOCKER.line, message: BLOCKER.message } as const;

/** The mark spelled with the full identity, tool included. */
const FULL_FORM = {
	line: BLOCKER.line,
	message: BLOCKER.message,
	rule: BLOCKER.rule,
	tool: BLOCKER.tool,
} as const;

/**
 * The mark spelled as `lens_diagnostics source=session` shows the blocker:
 * `L<n>: <message> [rule]`, so line, message and rule, with no tool.
 */
const SESSION_READ_FORM = {
	line: BLOCKER.line,
	message: BLOCKER.message,
	rule: BLOCKER.rule,
} as const;

/** A rule the file does not hold, with the right line and message. */
const WRONG_RULE = { ...FULL_FORM, rule: "no-such-rule", tool: "lsp" } as const;

/** Another message entirely, on the right line. */
const WRONG_MESSAGE = {
	line: BLOCKER.line,
	message: "some other message entirely",
} as const;

/**
 * #5709: a runner that prints its rule inside the message (`[<rule>] <text>`,
 * 19 runners) renders that way in the STOP block too. The project's own
 * ast-grep rule below takes its id as its category, so the bundled ast-grep
 * runner raises `[grid-5709] grid prefixed blocker` as a blocker through the
 * real dispatch, with no external binary.
 */
const PREFIXED_RULE = [
	"id: grid-5709",
	"language: TypeScript",
	"severity: error",
	"message: grid prefixed blocker",
	"metadata:",
	"  category: grid-5709",
	"rule:",
	"  pattern: gridMarker5709($A)",
	"",
].join("\n");
const PREFIXED_FILE =
	"declare function gridMarker5709(x: number): number;\nexport const v = gridMarker5709(1);\n";
/** The STOP block's line with the rule split out of the message (#5709). */
const PREFIX_SPLIT_FORM = {
	line: 2,
	rule: "grid-5709",
	message: "grid prefixed blocker",
} as const;

/**
 * #5367: a multi-line blocker (a tsc elaboration's shape), raised by a
 * project rule whose message has two lines. The STOP block shows its first
 * line, so that is the spelling a model marks.
 */
const ELABORATED_RULE = [
	"id: grid-5367",
	"language: TypeScript",
	"severity: error",
	"message: |-",
	"  grid elaborated blocker",
	"    the elaboration line",
	"metadata:",
	"  category: grid-5367",
	"rule:",
	"  pattern: gridMarker5367($A)",
	"",
].join("\n");
const ELABORATED_FILE =
	"declare function gridMarker5367(x: number): number;\nexport const v = gridMarker5367(1);\n";
/** The STOP block's line for it, first line only, no tool and no rule. */
const FIRST_LINE_FORM = {
	line: 2,
	message: "[grid-5367] grid elaborated blocker",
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

/** {@link markAndCheck} for a blocker a project rule raises (#5709, #5367). */
async function markRuleBlockerAndCheck(
	name: string,
	rule: { readonly id: string; readonly yaml: string; readonly file: string },
	form: Record<string, unknown>,
): Promise<MarkRun> {
	const { proj, target } = gridProject(fixture.root, name, "");
	const rules = path.join(proj, "rules", "ast-grep-rules", "rules");
	fs.mkdirSync(rules, { recursive: true });
	fs.writeFileSync(path.join(rules, `${rule.id}.yml`), rule.yaml);
	const handle = await openGridSession(fixture.root, proj, [
		...raise(target, rule.file),
		step(activateMarkTool()),
		step(markCall(target, form)),
		...readThenGate("t2"),
		...readThenGate("t3"),
	]);
	await handle.prompt("raise a blocker");
	await expectRaised(handle, proj);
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

	// RECURRENCE GUARDED: #5967. The model marks the blocker exactly as the
	// STOP block shows it. On master the gate opened at once, but the session
	// read ("1 blocking") and the footer (`●1E`) kept the row at both turns,
	// because the widget's mark reconcile matched only the full identity. The
	// widget now takes the dispatcher's spellings for a blocker
	// (`markSpellings` in `clients/widget-state.ts`), so every reader releases
	// it with the gate.
	it(
		"X3 marked in STOP form (path, line, message): every reader releases the blocker",
		async () => {
			const run = await markAndCheck("x3-stop", STOP_FORM);
			expect(claimsMarked(run.answer)).toBe(true);
			run.turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5967, the third displayed form: the session read
	// shows the rule but not the tool. On master the gate honoured it and the
	// widget did not.
	it(
		"X3 marked in the session read's form (line, message, rule): every reader releases the blocker",
		async () => {
			const run = await markAndCheck("x3-session-read", SESSION_READ_FORM);
			expect(claimsMarked(run.answer)).toBe(true);
			run.turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5967 review r1 F1, the #5709 spelling. The STOP
	// block prints `L2: [grid-5709] grid prefixed blocker`; a mark that splits
	// the prefix into `rule` opened the gate while the widget and the session
	// read kept the blocker, and the tool answered that it hid nothing.
	it(
		"X3 marked with the rule split out of a prefixed message (#5709): every reader releases the blocker",
		async () => {
			const run = await markRuleBlockerAndCheck(
				"x3-prefix",
				{ id: "grid-5709", yaml: PREFIXED_RULE, file: PREFIXED_FILE },
				PREFIX_SPLIT_FORM,
			);
			expect(claimsMarked(run.answer), run.answer).toBe(true);
			run.turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5967 review r2 F1, the #5367 spelling. The STOP
	// block shows the first line of a multi-line blocker; a mark of that line
	// opened the gate while the widget, which matched on its one-line copy of
	// the message, kept the blocker in the footer and the session read, and the
	// tool answered that it hid nothing.
	it(
		"X3 marked by the first line of a multi-line blocker (#5367): every reader releases the blocker",
		async () => {
			const run = await markRuleBlockerAndCheck(
				"x3-first-line",
				{ id: "grid-5367", yaml: ELABORATED_RULE, file: ELABORATED_FILE },
				FIRST_LINE_FORM,
			);
			expect(claimsMarked(run.answer), run.answer).toBe(true);
			run.turns.forEach((out, i) => {
				expectAgreement(out, "clear", `t${i + 2}: `);
			});
		},
		GRID_TIMEOUT_MS,
	);

	// RECURRENCE GUARDED: #5967 (the mark's own answer, audit invariant I7). A
	// mark with a rule or a message the file does not hold matches no row: the
	// gate stays blocked, and on master the tool still answered "marked
	// false-positive". It now counts the rows it names
	// (`countWidgetRowsNamedBy`) and says it matched nothing, so "marked" and a
	// refusing gate cannot both stand.
	for (const [name, form] of [
		["wrong rule", WRONG_RULE],
		["wrong message", WRONG_MESSAGE],
	] as const) {
		it(
			`X3 mark with a ${name}: the answer says it hides nothing, and every reader keeps the blocker`,
			async () => {
				const run = await markAndCheck(`x3-${name.replace(" ", "-")}`, form);
				run.turns.forEach((out, i) => {
					expectAgreement(out, "blocking", `t${i + 2}: `);
				});
				expect(claimsMarked(run.answer), run.answer).toBe(false);
				expect(run.answer).toContain("hides none");
			},
			GRID_TIMEOUT_MS,
		);
	}
});
