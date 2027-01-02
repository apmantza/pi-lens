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
	RAN_MARKER,
	commitAttempt,
	endTurn,
	openGuardedSession,
	seed,
	step,
	toolResults,
	warmGuardedSession,
} from "./support/pi-session-commit-gate.js";
import { fauxToolCall, piSessionFixture } from "./support/pi-session.js";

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
});
