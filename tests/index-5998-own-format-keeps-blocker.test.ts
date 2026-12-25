/**
 * #5998: a write by pi-lens itself ends no blocker.
 *
 * RECURRENCE GUARDED: `retireInlineBlockersChangedOnDisk` (#5932) read the
 * deferred format's rewrite as an outside change, dropped the record, and the
 * next `git commit` passed over a live error, on the default configuration.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, so the edit,
 * the turn end, the `agent_settled` drain and the commit gate are the real
 * ones. The formatter is a scripted `node_modules/.bin/biome`, which the real
 * formatter resolution picks up from the project's manifest and lockfile; its
 * replacements come from `format.json`, so each case names what it rewrites.
 *
 * Lane: ubuntu Unit tests. The scripted formatter is a POSIX executable.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	CLEAN_FILE,
	GATE_BLOCK,
	GUARDED_FLAGS,
	MARKED_FILE,
	RAN_MARKER,
	type Received,
	activateMarkTool,
	commitAttempt,
	endTurn,
	markFalsePositive,
	raise,
	seed,
	step,
	textBlocks,
	toolResults,
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiSession,
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

/** The blocker at L3; the formatter has the ragged L1 and L4 to rewrite. */
const RAGGED =
	"const  a  =  1;\nexport function f() {\n\tdebugger;\n\treturn   a;\n}\n";

interface Script {
	/** Literal replacements, applied in order. */
	replace: Array<[from: string, to: string]>;
	/** Exit status once the file is written. */
	exit?: number;
}

const SPACING: Script = { replace: [["const  a  =  1;", "const a = 1;"]] };

/** A project whose own biome is the scripted one, seeded with a clean file. */
function project(name: string, script: Script) {
	const { proj, target } = seed(fixture.root, name, CLEAN_FILE);
	fs.writeFileSync(
		path.join(proj, "package.json"),
		'{"name":"p","version":"1.0.0","devDependencies":{"@biomejs/biome":"2.4.12"}}\n',
	);
	fs.writeFileSync(
		path.join(proj, "package-lock.json"),
		'{"name":"p","version":"1.0.0","lockfileVersion":3,"packages":{"node_modules/@biomejs/biome":{"version":"2.4.12"}}}\n',
	);
	fs.writeFileSync(
		path.join(proj, "biome.json"),
		'{"linter":{"enabled":false}}\n',
	);
	fs.writeFileSync(path.join(proj, "format.json"), JSON.stringify(script));
	const bin = path.join(proj, "node_modules", ".bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(
		path.join(bin, "biome"),
		[
			"#!/usr/bin/env node",
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			'if (args[0] !== "format") process.exit(0);',
			`const script = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(proj, "format.json"))}, "utf8"));`,
			"const file = args.at(-1);",
			'let text = fs.readFileSync(file, "utf8");',
			"for (const [from, to] of script.replace) text = text.replace(from, to);",
			"fs.writeFileSync(file, text);",
			"process.exit(script.exit ?? 0);",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { proj, target };
}

function open(
	proj: string,
	responses: readonly PiFauxReply[],
	flags: ReadonlyArray<[string, boolean]> = [],
): Promise<PiSession> {
	return startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map([...GUARDED_FLAGS, ["no-autoformat", false], ...flags]),
		responses,
	});
}

/**
 * Every real pi session in this file shares one block budget. The six-prompt
 * case measured 1.9 to 2.6 s alone and 5.0 to 6.2 s under shard-like load;
 * the sibling cases measured 2.6 to 4.8 s loaded. Sibling real-session files
 * budget 60 s.
 */
const SESSION_TIMEOUT_MS = 60_000;

const COMMIT = [step(commitAttempt(), "committing"), endTurn("committed")];

function lastCommit(handle: PiSession): Received | undefined {
	return toolResults(handle.requests.at(-1) ?? [], "bash").at(-1);
}

function expectBlocked(commit: Received | undefined): void {
	expect(commit?.text).toContain(GATE_BLOCK);
	expect(commit?.text).not.toContain(RAN_MARKER);
}

function expectRan(commit: Received | undefined): void {
	expect(commit?.text).not.toContain(GATE_BLOCK);
	expect(commit?.text).toContain(RAN_MARKER);
}

describe.skipIf(process.platform === "win32")(
	"#5998: the deferred format keeps the blocker it did not check",
	{ timeout: SESSION_TIMEOUT_MS },
	() => {
		beforeAll(() => warmGuardedSession(fixture.root));

		/** Write `content`, settle (the drain formats), then attempt the commit. */
		async function formatThenCommit(
			name: string,
			script: Script,
			content = RAGGED,
			flags: ReadonlyArray<[string, boolean]> = [],
		) {
			const { proj, target } = project(name, script);
			const handle = await open(
				proj,
				[...raise(target, content), ...COMMIT],
				flags,
			);
			await handle.prompt("write the file");
			const formatted = fs.readFileSync(target, "utf8");
			await handle.prompt("commit it");
			expect(handle.errors).toEqual([]);
			return { formatted, commit: lastCommit(handle), handle, target, proj };
		}

		it("refuses the commit after the format rewrote another line", async () => {
			const { formatted, commit } = await formatThenCommit("spacing", SPACING);
			expect(formatted).toContain("const a = 1;");
			expectBlocked(commit);
			expect(commit?.text).toContain("L3:");
		});

		it("refuses the commit at the blocker's new line when the format moved it", async () => {
			const { formatted, commit } = await formatThenCommit("moved", {
				replace: [["const  a  =  1;", "const a =\n\t1;\n"]],
			});
			expect(formatted.split("\n")[4]).toBe("\tdebugger;");
			expectBlocked(commit);
			expect(commit?.text).toContain("L5:");
			expect(commit?.text).not.toContain("L3:");
		});

		it("refuses the commit when the format rewrote the blocker's own line", async () => {
			const { formatted, commit } = await formatThenCommit(
				"own-line",
				{ replace: [["debugger\n", "debugger;\n"]] },
				RAGGED.replace("debugger;", "debugger"),
			);
			expect(formatted).toContain("debugger;");
			expectBlocked(commit);
		});

		it("refuses the commit when the formatter wrote the file and then failed", async () => {
			const { formatted, commit } = await formatThenCommit("failed", {
				...SPACING,
				exit: 1,
			});
			expect(formatted).toContain("const a = 1;");
			expectBlocked(commit);
		});

		it("refuses the commit with the format in the write's own result", async () => {
			const { formatted, commit } = await formatThenCommit(
				"immediate",
				SPACING,
				RAGGED,
				[["immediate-format", true]],
			);
			expect(formatted).toContain("const a = 1;");
			expectBlocked(commit);
		});

		it("refuses the commit with no format", async () => {
			const { formatted, commit } = await formatThenCommit(
				"none",
				SPACING,
				RAGGED,
				[["no-autoformat", true]],
			);
			expect(formatted).toBe(RAGGED);
			expectBlocked(commit);
		});

		it("refuses the commit of the conversation resumed after the format", async () => {
			const { proj, target } = project("resumed", SPACING);
			const first = await open(proj, raise(target, RAGGED));
			await first.prompt("write the file");
			expect(fs.readFileSync(target, "utf8")).toContain("const a = 1;");
			const second = await first.restart(
				{ reason: "resume", sessionFile: first.sessionFile() ?? "" },
				COMMIT,
			);
			await second.prompt("commit it");
			expectBlocked(lastCommit(second));
			expect(second.errors).toEqual([]);
		});

		it("still tells the next turns about the blocker, at its new line, and still refuses", async () => {
			// The turn-end sweep compared the file with the bytes from before the
			// format, demoted the record as drift and retired it after 3 notices.
			const { proj, target } = project("turns", {
				replace: [["const  a  =  1;", "const a =\n\t1;\n"]],
			});
			const notes = path.join(proj, "src", "notes.ts");
			const handle = await open(proj, [
				...raise(target, RAGGED),
				...[1, 2, 3, 4].flatMap((n) => [
					step(writeTarget(notes, `export const note = ${n};\n`), "notes"),
					endTurn(`note ${n}`),
				]),
				...COMMIT,
			]);
			await handle.prompt("write the file");
			for (const n of [1, 2, 3, 4]) await handle.prompt(`note ${n}`);
			await handle.prompt("commit it");
			expectBlocked(lastCommit(handle));
			const user = handle.requests
				.flat()
				.filter((message) => message.role === "user")
				.flatMap((message) => textBlocks(message));
			const told = user.filter((text) =>
				text.includes("Still unfixed in src/target.ts"),
			);
			expect(told.join("\n")).toContain("(L5 ");
			expect(user.join("\n")).not.toContain("stale — re-run");
			expect(handle.errors).toEqual([]);
		});

		it("tells the new line at the next prompt, once", async () => {
			// #6599 review B2: the format moves the line after the turn end, so
			// the transcript still says L3, and no turn end has run since.
			const { proj, target } = project("reminded", {
				replace: [["const  a  =  1;", "const a =\n\t1;\n"]],
			});
			const handle = await open(proj, [
				...raise(target, RAGGED),
				endTurn("noted"),
				endTurn("noted again"),
			]);
			await handle.prompt("write the file");
			await handle.prompt("and now?");
			const lineTexts = () =>
				(handle.requests.at(-1) ?? [])
					.filter((message) => message.role === "user")
					.flatMap((message) => textBlocks(message))
					.filter((text) => text.includes("(L5 "));
			expect(lineTexts()).toHaveLength(1);
			expect(lineTexts()[0]).not.toContain("🔴 STOP");
			await handle.prompt("and now again?");
			expect(lineTexts()).toHaveLength(1);
			expect(handle.errors).toEqual([]);
		});

		it("lets the commit through once the agent fixed the formatted file", async () => {
			const { proj, target } = project("fixed", SPACING);
			const handle = await open(proj, [
				...raise(target, RAGGED),
				step(
					fauxToolCall("edit", {
						path: target,
						edits: [{ oldText: "\tdebugger;\n", newText: "" }],
					}),
					"fixing",
				),
				endTurn("fixed"),
				...COMMIT,
			]);
			await handle.prompt("write the file");
			await handle.prompt("fix it");
			await handle.prompt("commit it");
			expect(fs.readFileSync(target, "utf8")).not.toContain("debugger");
			expectRan(lastCommit(handle));
			expect(handle.errors).toEqual([]);
		});

		it("does not vouch for bytes somebody else wrote before the format", async () => {
			// The outside edit keeps its own rule (#5932): the record ends at the
			// gate, after the one refusal that asks for a re-check (D1 of #5999).
			// A format that stamped whatever it found would hold the commit over a
			// blocker the outside edit removed, at every attempt.
			const { proj, target } = project("outside", SPACING);
			const [read, write] = raise(target, RAGGED);
			const handle = await open(proj, [
				read as PiFauxReply,
				write as PiFauxReply,
				() => {
					fs.writeFileSync(target, RAGGED.replace("\tdebugger;\n", ""));
					return endTurn("turn 1 done") as Record<string, unknown>;
				},
				...COMMIT,
				...COMMIT,
			]);
			await handle.prompt("write the file");
			const formatted = fs.readFileSync(target, "utf8");
			expect(formatted).toContain("const a = 1;");
			expect(formatted).not.toContain("debugger");
			await handle.prompt("commit it");
			expect(lastCommit(handle)?.text).toContain(
				"changed outside pi-lens after pi-lens recorded a blocker in it",
			);
			await handle.prompt("commit it again");
			expectRan(lastCommit(handle));
			expect(handle.errors).toEqual([]);
		});

		/** Mark the blocker in the writing run, so its settle formats after. */
		async function markThenFormat(name: string, script: Script) {
			const { proj, target } = project(name, script);
			const notes = path.join(proj, "src", "notes.ts");
			const [read, write] = raise(target, MARKED_FILE);
			const handle = await open(proj, [
				read as PiFauxReply,
				write as PiFauxReply,
				step(activateMarkTool(), "activating the mark tool"),
				step(markFalsePositive(target), "marking"),
				// The turn end of a write judges the mark.
				step(writeTarget(notes, "export const note = 1;\n"), "notes"),
				endTurn("marked"),
				...COMMIT,
			]);
			await handle.prompt("write and mark the file");
			const formatted = fs.readFileSync(target, "utf8");
			await handle.prompt("commit it");
			expect(handle.errors).toEqual([]);
			return { formatted, commit: lastCommit(handle) };
		}

		it("keeps a marked blocker out of the gate when the format leaves its line alone", async () => {
			const { formatted, commit } = await markThenFormat("marked", {
				replace: [["digest(text: string)", "digest(\n\ttext: string,\n)"]],
			});
			expect(formatted).toContain("\ttext: string,");
			expectRan(commit);
		});

		it("brings a marked blocker back when the format changed the marked line", async () => {
			// A mark is bound to its line's text, so nobody judged the new text.
			const { formatted, commit } = await markThenFormat("marked-line", {
				replace: [['"md5"', "'md5'"]],
			});
			expect(formatted).toContain("'md5'");
			expectBlocked(commit);
		});
	},
);
