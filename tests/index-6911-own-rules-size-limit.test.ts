/**
 * #6911: pi-lens's own rules skip a file over 1 MB.
 *
 * Recurrence it prevents: every write of a large file parsed and walked it on
 * the main thread (3 to 9 s on the reporter's 2.5 MB file), and a blocker the
 * rules recorded before the file grew over a limit stayed pending with no run
 * that could retire it.
 *
 * Real: the built extension in a pi `AgentSession` (write pipeline, dispatch,
 * the linters on the host, the commit gate). Scripted only at the model.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	GATE_BLOCK,
	GUARDED_FLAGS,
	RAN_MARKER,
	commitAttempt,
	endTurn,
	openGuardedSession,
	seed,
	step,
	textBlocks,
	toolResults,
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
// The "other checker" is the repository's own oxlint, wherever the runner's
// PATH came from: a run without `node_modules/.bin` on it finds no linter.
beforeAll(() => {
	vi.stubEnv(
		"PATH",
		path.resolve("node_modules/.bin") + path.delimiter + process.env.PATH,
	);
	return warmGuardedSession(fixture.root);
});
afterAll(() => {
	vi.unstubAllEnvs();
});

const LIMIT = 1024 * 1024;
const NOT_CHECKED = "pi-lens rules not checked: too large (over 1 MB)";

/** Short lines of `export const`, so the file is not taken for generated. */
const padTo = (bytes: number): string => {
	let out = "";
	for (let i = 0; out.length < bytes; i++)
		out += "export const p" + i + ' = "' + "x".repeat(100) + '";\n';
	return out;
};

const EMPTY_CATCH =
	"export function g() {\n\ttry {\n\t\ta();\n\t} catch (e) {}\n}";

const edit = (target: string, oldText: string, newText: string) =>
	step(fauxToolCall("edit", { path: target, edits: [{ oldText, newText }] }));
const read = (target: string) =>
	step(fauxToolCall("read", { path: target, limit: 8 }));

/** The same session with delta on, the default a real host runs. */
async function runDelta(
	proj: string,
	turns: ReturnType<typeof step>[][],
): Promise<{
	edits: string[];
	writes: string[];
	commits: string[];
	reads: string[];
	notes: string[];
}> {
	const session = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map([...GUARDED_FLAGS, ["no-delta", false]]),
		responses: turns.flatMap((calls) => [...calls, endTurn()]),
	});
	try {
		for (let i = 0; i < turns.length; i++) await session.prompt("turn");
		const last = session.requests.at(-1) ?? [];
		expect(session.errors).toEqual([]);
		const of = (tool: string) => toolResults(last, tool).map((r) => r.text);
		return {
			edits: of("edit"),
			writes: of("write"),
			commits: of("bash"),
			reads: of("lens_diagnostics"),
			notes: last
				.filter((m) => m.role === "user")
				.map((m) => textBlocks(m).join("\n"))
				.filter((t) => t.startsWith("[pi-lens, not a user request]")),
		};
	} finally {
		await session.dispose();
	}
}

async function run(
	proj: string,
	turns: ReturnType<typeof step>[][],
): Promise<{ edits: string[]; commits: string[] }> {
	const session = await openGuardedSession(
		fixture.root,
		proj,
		turns.flatMap((calls) => [...calls, endTurn()]),
	);
	try {
		for (let i = 0; i < turns.length; i++) await session.prompt("turn");
		const last = session.requests.at(-1) ?? [];
		expect(session.errors).toEqual([]);
		return {
			edits: toolResults(last, "edit").map((r) => r.text),
			commits: toolResults(last, "bash").map((r) => r.text),
		};
	} finally {
		await session.dispose();
	}
}

describe("#6911 own rules skip a file over 1 MB", () => {
	it(
		"says not checked, runs no own rule, and a linter's finding still blocks",
		{ timeout: 120_000 },
		async () => {
			const { proj, target } = seed(
				fixture.root,
				"over",
				"// MARK\n" + padTo(1_400_000),
			);
			const out = await run(proj, [
				[read(target), edit(target, "// MARK", EMPTY_CATCH)],
				[step(commitAttempt())],
			]);
			// Once for the file, not once per rule runner.
			expect(out.edits[0]?.split(NOT_CHECKED)).toHaveLength(2);
			expect(out.edits[0]).toContain("no-unused-vars");
			expect(out.edits[0]).not.toContain("Empty catch block");
			expect(out.commits[0]).toContain(GATE_BLOCK);
		},
	);

	it(
		"drops a blocker its rules recorded before the file grew, without calling it resolved, and finds it again on the way back",
		{ timeout: 120_000 },
		async () => {
			const head = EMPTY_CATCH.replace("catch (e)", "catch") + "\n// GROW\n";
			const { proj, target } = seed(
				fixture.root,
				"grows",
				head + padTo(LIMIT - head.length - 400),
			);
			expect(fs.statSync(target).size).toBeLessThanOrEqual(LIMIT);
			const grown = "// " + "y".repeat(800);
			const out = await run(proj, [
				[read(target), edit(target, "// GROW", "// GROW\n")],
				[step(commitAttempt())],
				[edit(target, "// GROW", grown)],
				[step(commitAttempt())],
				[edit(target, grown, "// GROW")],
			]);
			expect(out.edits[0]).toContain("Empty catch block");
			expect(out.commits[0]).toContain(GATE_BLOCK);
			expect(out.edits[1]).toContain(NOT_CHECKED);
			expect(out.edits[1]).not.toMatch(/resolved|✓|Empty catch/i);
			expect(out.commits[1]).toContain(RAN_MARKER);
			expect(out.commits[1]).not.toContain(GATE_BLOCK);
			expect(out.edits[2]).toContain("Empty catch block");
		},
	);

	it(
		"re-blocks a released blocker when the file shrinks back under delta, on an edit that leaves its line alone",
		{ timeout: 120_000 },
		async () => {
			const head = "// MARK\n// TAIL\n" + padTo(LIMIT - 400);
			const { proj, target } = seed(fixture.root, "shrinks-delta", head);
			const grown = "// " + "y".repeat(800);
			const out = await runDelta(proj, [
				[read(target), edit(target, "// MARK", "// MARK\ndebugger;")],
				[step(commitAttempt())],
				[edit(target, "// TAIL", `// TAIL\n${grown}`)],
				[step(commitAttempt())],
				[edit(target, `// TAIL\n${grown}`, "// TAIL")],
				[step(commitAttempt())],
				[
					step(
						fauxToolCall("lens_diagnostics", {
							source: "session",
							mode: "delta",
						}),
					),
					step(
						fauxToolCall("lens_diagnostics", {
							source: "session",
							mode: "all",
						}),
					),
					step(
						fauxToolCall("lens_diagnostics", {
							source: "session",
							mode: "full",
							refreshRunners: "none",
						}),
					),
				],
			]);
			expect(out.edits[0]).toContain("Debugger statement");
			expect(out.commits[0]).toContain(GATE_BLOCK);
			expect(out.edits[1]).toContain(NOT_CHECKED);
			expect(out.commits[1]).not.toContain(GATE_BLOCK);
			// The shrink edit did not touch the debugger's line: the released
			// blocker counts as new again, never as an old error that does not block.
			expect(out.edits[2]).toMatch(/Still unfixed.*debugger-statement/);
			expect(out.edits[2]).not.toContain("does not block");
			expect(out.commits[2]).toContain(GATE_BLOCK);
			expect(out.reads[0]).toContain("not a clean result");
			expect(out.reads[1]).toMatch(/debugger/i);
			expect(out.reads[2]).toContain("1 blocking error");
			expect(out.reads[2]).toContain("not a clean result");
			expect(out.notes.join("\n")).not.toContain("Resolved this turn");
		},
	);

	it(
		"re-blocks a released blocker when a whole-file write shrinks the file back",
		{ timeout: 120_000 },
		async () => {
			const small = "// MARK\ndebugger;\n";
			const { proj, target } = seed(
				fixture.root,
				"shrinks-write",
				small + padTo(LIMIT - small.length - 400),
			);
			const out = await runDelta(proj, [
				[read(target), edit(target, "debugger;", "debugger; // keep")],
				[step(commitAttempt())],
				[edit(target, "// MARK", `// MARK\n// ${"y".repeat(800)}`)],
				[step(commitAttempt())],
				[
					read(target),
					step(writeTarget(target, "// MARK\ndebugger; // keep\n")),
				],
				[step(commitAttempt())],
			]);
			expect(out.edits[0]).toContain("Debugger statement");
			expect(out.commits[0]).toContain(GATE_BLOCK);
			expect(out.edits[1]).toContain(NOT_CHECKED);
			expect(out.commits[1]).not.toContain(GATE_BLOCK);
			expect(out.writes[0]).toContain("Debugger statement");
			expect(out.writes[0]).not.toContain("does not block");
			expect(out.commits[2]).toContain(GATE_BLOCK);
		},
	);

	it(
		"keeps an error that existed before the first edit from blocking after a size round trip",
		{ timeout: 120_000 },
		async () => {
			const head = "// MARK\ndebugger;\n// TAIL\n" + padTo(LIMIT - 500);
			const { proj, target } = seed(fixture.root, "pre-size", head);
			const grown = "// " + "y".repeat(800);
			const out = await runDelta(proj, [
				[read(target), edit(target, "// MARK", "// MARK\n// note")],
				[step(commitAttempt())],
				[edit(target, "// TAIL", `// TAIL\n${grown}`)],
				[step(commitAttempt())],
				[edit(target, `// TAIL\n${grown}`, "// TAIL")],
				[step(commitAttempt())],
			]);
			for (const text of [out.edits[0], out.edits[1], out.edits[2]])
				expect(text).not.toContain("🔴 STOP");
			expect(out.edits[2]).not.toContain("Still unfixed");
			expect(out.commits[0]).not.toContain(GATE_BLOCK);
			expect(out.commits[2]).not.toContain(GATE_BLOCK);
		},
	);

	it(
		"keeps a file that is over the limit at its first write from blocking its pre-existing error when it shrinks",
		{ timeout: 120_000 },
		async () => {
			// Short: a longer one fills the model's context and the commit never runs.
			const tail = "// " + "y".repeat(2_000);
			const head = `// MARK\ndebugger;\n// PAD\n${tail}\n` + padTo(LIMIT - 500);
			const { proj, target } = seed(fixture.root, "over-first", head);
			const out = await runDelta(proj, [
				[read(target), edit(target, "// MARK", "// MARK\n// note")],
				[step(commitAttempt())],
				[edit(target, `// PAD\n${tail}`, "// PAD")],
				[step(commitAttempt())],
			]);
			expect(out.edits[0]).toContain(NOT_CHECKED);
			expect(out.commits[0]).not.toContain(GATE_BLOCK);
			// The own rules read the file for the first time here. Neither edit
			// touched the error's line, so it is told and holds nothing.
			expect(out.edits[1]).toMatch(/1 error in .* does not block/);
			expect(out.edits[1]).toContain("Debugger statement");
			expect(out.edits[1]).not.toContain("🔴 STOP");
			expect(out.commits[1]).not.toContain(GATE_BLOCK);
		},
	);
});
