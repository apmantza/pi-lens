// flake-shape: real-process-spawn — a script changes files in a real git checkout, one that git ignores too.
/**
 * #4483: a slow linter's answer about the text a file held before its first
 * edit still counts when it comes after that edit.
 *
 * The defect: the first edit asks the file's linters about the old text and
 * waits 500 ms. A linter slower than that left every one of its errors "age
 * unknown", and an error older than the session refused each commit until the
 * session ended.
 *
 * Tier 2 (#4632): the BUILT extension inside a real pi `AgentSession`, the
 * model scripted at the provider boundary. The only double is the linter
 * process, a script in the project's own `node_modules/.bin/oxlint`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { normalizeLoggedPath, toDisplayPath } from "../clients/path-utils.js";
import { BLOCKER_REMINDER_HEADING } from "../clients/runtime-context.js";
import {
	activateMarkTool,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	RAN_MARKER,
	step,
	textBlocks,
	toolResults,
	warmGuardedSession,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	type PiFauxReply,
	type PiMessage,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";
import { gitExecFileSync } from "./support/git-fixture-env.js";
import { scaledTestTimeout } from "./support/test-timeout-scale.js";

const fixture = piSessionFixture();
beforeAll(() => warmGuardedSession(fixture.root));

/**
 * An error on each line with `BAD`, by an import rule on one with `IMPORT`, and
 * on each use of `helper` once `src/util.ts` or the config says `GONE`. Text that
 * holds `OLD TEXT` is what a file was before its first edit: each run on it adds
 * a line to `asked`, and answers once the file `release` exists; one with `STAYS`
 * does not end when it is told to. A run on `SLOW` text takes longer than the wait
 * for the old text, and adds a line when it is done.
 */
const OXLINT = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("Version: 1.0.0"); process.exit(0); }
const target = process.argv.at(-1);
const text = fs.readFileSync(target, "utf8");
const answer = () => {
	const gone = ["src/util.ts", ".oxlintrc.json", "oxlint.config.ts"].some((f) => fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("GONE"));
	const bad = (l) => l.includes("BAD") ? "eslint(no-bad)" : gone && l.includes("helper(") ? "eslint(no-undef)" : l.includes("IMPORT") && "import(named)";
	const diagnostics = text.split("\\n").flatMap((l, i) => bad(l) ? [{
		message: "Bad call", code: bad(l), severity: "error", causes: [], url: "", help: "",
		filename: target, labels: [{ span: { offset: 0, length: 3, line: i + 1, column: 1 } }], related: [],
	}] : []);
	console.log(JSON.stringify({ diagnostics, number_of_files: 1, number_of_rules: 1, threads_count: 1, start_time: 0.01 }));
	process.exitCode = diagnostics.length > 0 ? 1 : 0;
};
if (text.includes("SLOW")) setTimeout(() => {
	fs.appendFileSync("asked", "the write's own run is done\\n");
	answer();
}, 700);
else if (!text.includes("OLD TEXT")) answer();
else {
	if (text.includes("STAYS")) process.on("SIGTERM", () => {});
	fs.appendFileSync("asked", target + "\\n");
	const poll = setInterval(() => {
		if (!fs.existsSync("release")) return;
		clearInterval(poll);
		answer();
	}, 20);
}
`;

const OLD = "// OLD TEXT\nexport const old = 1; // BAD\nexport const r = 1;\n";
const CLEAN = OLD.replace(" // BAD", "");
/** The first edit: another line, and the old error stays as it was. */
const edited = (text: string, r = 2) =>
	text.replace("OLD TEXT", "text").replace(/r = \d/, `r = ${r}`);

const UNKNOWN_AGE = "pi-lens does not know whether";
const OLDER = "already in";
const read = (file: string) => step(fauxToolCall("read", { path: file }));
const write = (file: string, content: string) =>
	step(fauxToolCall("write", { path: file, content }));
const bash = (command: string) => step(fauxToolCall("bash", { command }));
const session = () =>
	step(
		fauxToolCall("lens_diagnostics", {
			source: "session",
			mode: "all",
			severity: "error",
		}),
	);

/** One project whose linter is slow on the old text of its files. */
function project(name: string, files: Record<string, string>) {
	const proj = path.join(fixture.root, name, "proj");
	const at = (rel: string) => path.join(proj, rel);
	const put = (rel: string, content: string) => {
		fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
		fs.writeFileSync(at(rel), content);
	};
	put("node_modules/.bin/oxlint", OXLINT);
	fs.chmodSync(at("node_modules/.bin/oxlint"), 0o755);
	put("node_modules/.bin/oxlint.cmd", '@node "%~dp0\\oxlint" %*\r\n');
	put("package.json", '{"name":"p","private":true}\n');
	put(".oxlintrc.json", "{}\n");
	put(".gitignore", "node_modules\nasked\nrelease\n");
	for (const [rel, content] of Object.entries(files)) put(rel, content);
	let handle: PiSession | undefined;
	const asked = () =>
		fs.existsSync(at("asked"))
			? fs.readFileSync(at("asked"), "utf8").trim().split("\n")
			: [];
	const askedLate = () => asked().filter((l) => l.includes("pi-lens-seed"));
	const lateRows = async () =>
		((await handle?.latencyRows())?.rows ?? []).filter(
			(r) =>
				r.phase === "pre_edit_late_answer" &&
				String(r.filePath).startsWith(normalizeLoggedPath(proj)),
		);
	const io = {
		proj,
		at,
		asked,
		lateRows,
		async start(responses: readonly PiFauxReply[]) {
			handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map([...GUARDED_FLAGS, ["no-delta", false]]),
				responses,
			});
			return handle;
		},
		/** The runs on a copy of the old text: Windows may start no other in time. */
		askedLate,
		/** A reply that waits: the late run on the old text is out. */
		whenRunning: (reply: PiFauxReply): PiFauxReply =>
			io.after(() => until(() => askedLate().length > 0), reply),
		/** A reply that lets the linter answer about the old text first. */
		onceAnswered: (reply: PiFauxReply, rows = 1): PiFauxReply =>
			io.after(() => io.answer(rows), reply),
		async answer(rows = 1) {
			fs.writeFileSync(at("release"), "");
			await until(async () => (await lateRows()).length >= rows);
		},
		after:
			(work: () => Promise<void>, reply: PiFauxReply): PiFauxReply =>
			async (...args) => {
				await work();
				return typeof reply === "function" ? reply(...args) : reply;
			},
		/** Copies of the old text left in the project. */
		copies: () =>
			fs.readdirSync(at("src")).filter((f) => f.includes("pi-lens-seed")),
	};
	return io;
}
/**
 * Wait for `done`, at most this long: a case that never gets it goes on, and
 * its red is what the agent was told, not the wait.
 */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
	await expect
		.poll(done, { timeout: scaledTestTimeout(4_000) })
		.toBe(true)
		.catch(() => {});
}

/** What the model was given, by tool, and the automated notes. */
function said(handle: PiSession) {
	expect(handle.errors).toEqual([]);
	const transcript = handle.requests.at(-1) as PiMessage[];
	const of = (tool: string) => toolResults(transcript, tool).map((r) => r.text);
	return {
		writes: of("write"),
		bash: of("bash"),
		reads: of("lens_diagnostics"),
		notes: transcript
			.filter((m) => m.role === "user")
			.map((m) => textBlocks(m).join("\n"))
			.filter((t) => t.startsWith("[pi-lens, not a user request]")),
		all: transcript.map((m) => textBlocks(m).join("\n")).join("\n"),
	};
}
const blocked = (texts: readonly string[]) =>
	texts.map((text) => {
		// Each attempt either ran or was refused, or the case proves nothing.
		expect(text.includes(GATE_BLOCK)).not.toBe(text.includes(RAN_MARKER));
		return text.includes(GATE_BLOCK);
	});

// Real pi turns, each with its own linter processes: no fixed wait in a case.
const BUDGET = scaledTestTimeout(20_000);

/** Commits what a script then edits: its old text comes from git's HEAD. */
function commitAll(cwd: string): void {
	for (const args of [
		"init -q",
		"add .",
		"-c user.name=t -c user.email=t@x.invalid commit -qm first",
	])
		gitExecFileSync("git", args.split(" "), { cwd, stdio: "pipe" });
}

describe("a slow linter's late answer (#4483)", { timeout: BUDGET }, () => {
	// Trap 1: the release once read as a fix ("Resolved this turn").
	it("an old error stops holding the commit, and nothing claims a fix", async () => {
		const io = project("old", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			session(),
			endTurn(),
			step(commitAttempt()),
			session(),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		await handle.prompt("and on");
		const run = said(handle);
		expect(run.writes[0]).toContain(UNKNOWN_AGE);
		expect(blocked(run.bash)).toEqual([true, false, false]);
		expect(run.bash[0]).toContain(UNKNOWN_AGE);
		const told = run.notes.filter((note) => note.includes(OLDER));
		expect(told).toHaveLength(1);
		expect(told[0]).toContain(
			`1 error was already in ${toDisplayPath("src/b.ts")} before this session's first edit.`,
		);
		expect(told[0]).toContain("Bad call");
		expect(told[0]).not.toContain("STOP");
		for (const text of run.reads) {
			expect(text).not.toContain("age unknown");
			expect(text).not.toContain("🔴");
			expect(text).toContain("Bad call");
		}
		expect(run.all).not.toMatch(/resolved this turn|since the last report/i);
		expect(told[0]).not.toMatch(/\b(un)?fixed\b/i);
		expect(told[0]).not.toContain(UNKNOWN_AGE);
		const [row] = await io.lateRows();
		expect(row).toMatchObject({
			phase: "pre_edit_late_answer",
			result: "answered",
			metadata: { old: 1, runners: expect.stringContaining("oxlint") },
		});
		expect(io.askedLate()).toHaveLength(1);
		expect(io.copies()).toEqual([]);
	});

	it("a new error still holds the commit, and its age note goes", async () => {
		const io = project("new", { "src/b.ts": CLEAN });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			session(),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true, true]);
		expect(run.bash.map((text) => text.includes(UNKNOWN_AGE))).toEqual([
			true,
			false,
			false,
		]);
		expect(run.reads[0]).toContain("🔴");
		expect(run.reads[0]).not.toContain("age unknown");
		expect(run.all).not.toContain(OLDER + " " + toDisplayPath("src/b.ts"));
	});

	// The recurrence (round 1): the second run started when the wait lapsed, beside
	// the write's own linters, and a cold golangci-lint write took 22 s, not 14 s.
	it("starts after the write's own linters are done", async () => {
		const io = project("wait", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD).replace("text", "SLOW")),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(io.asked().slice(-2)).toEqual([
			"the write's own run is done",
			expect.stringContaining("pi-lens-seed"),
		]);
		expect(blocked(said(handle).bash)).toEqual([true, false]);
	});

	// The recurrence (Windows, #6807): the linter took longer to stop than the
	// failed edit's turn to end, and its text waited for a turn end that was past.
	it.each([
		["", OLD],
		[", when its linter is slow to stop", OLD.replace("TEXT", "TEXT STAYS")],
	])("drops the old text of an edit that failed%s", async (slow, text) => {
		const io = project(`failed${slow && "-slow"}`, { "src/b.ts": text });
		const b = io.at("src/b.ts");
		fs.chmodSync(b, 0o444);
		const handle = await io.start([
			read(b),
			write(b, edited(text)),
			// The wait for the old text may end after the turn of a write that failed.
			read(b),
			io.onceAnswered(
				io.after(async () => fs.chmodSync(b, 0o644), write(b, edited(text))),
			),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect((await io.lateRows()).map((row) => row.result)).toEqual([
			"not-written",
		]);
		expect(io.askedLate()).toEqual([]);
		expect(blocked(run.bash)).toEqual([true]);
		// Windows says EPERM.
		expect(run.writes[0]).toMatch(/EACCES|EPERM/);
		expect(run.bash[0]).toContain(UNKNOWN_AGE);
	});

	// #6776 lists an error outside the edited lines by itself, and the turn end
	// tells an error whose age came late.
	it("tells an error that a write already listed once", async () => {
		const text = `// OLD TEXT\nold(); // BAD\n${"//\n".repeat(30)}export const r = 1;\n`;
		const io = project("listed", { "src/b.ts": text });
		const b = io.at("src/b.ts");
		const edit = (oldText: string, newText: string) =>
			step(fauxToolCall("edit", { path: b, edits: [{ oldText, newText }] }));
		const editR = (from: number) => edit(`r = ${from}`, `r = ${from + 1}`);
		const handle = await io.start([
			read(b),
			edit("OLD TEXT", "text"),
			io.whenRunning(editR(1)),
			step(commitAttempt()),
			io.onceAnswered(editR(2)),
			step(commitAttempt()),
			endTurn(),
			editR(3),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		await handle.prompt("and on");
		const run = said(handle);
		const edits = toolResults(
			handle.requests.at(-1) as PiMessage[],
			"edit",
		).map((result) => result.text);
		expect(blocked(run.bash)).toEqual([true, false]);
		expect(edits[0]).toContain("Bad call");
		expect(edits[1]).toContain("Still unfixed: 1 blocker");
		for (const text of edits.slice(2)) {
			expect(text).toContain("The same 1 error as before is still in");
			expect(text).not.toContain("Bad call");
		}
		expect(run.notes.join("\n")).not.toContain("Bad call");
	});

	// tree-sitter reports only errors on the edited lines. The recurrence: one it
	// left out lost its age, and a script's next write called it new.
	it("an error outside the edited lines keeps its age", async () => {
		const debug = `debugger;\n${"//\n".repeat(30)}export const r = 1;\n`;
		const io = project("outside", {
			"src/b.ts": debug,
			"src/s.ts": `// OLD TEXT\n${debug}`,
		});
		commitAll(io.proj);
		const [b, s] = [io.at("src/b.ts"), io.at("src/s.ts")];
		const edit = (file: string) =>
			step(
				fauxToolCall("edit", {
					path: file,
					edits: [{ oldText: "r=2", newText: "r=3" }],
				}),
			);
		const handle = await io.start([
			read(b),
			bash("sed -i s/r.=.1/r=2/ src/b.ts"),
			edit(b),
			bash("sed -i s/r=3/r=4/ src/b.ts"),
			step(commitAttempt()),
			// Nobody answers about this file's old text: unknown stays unknown.
			bash("sed -i -e s/OLD.TEXT/text/ -e s/r.=.1/r=2/ src/s.ts"),
			read(s),
			edit(s),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(run.bash[0]).toContain(OLDER);
		expect(run.bash[1]).not.toContain("STOP");
		expect(blocked([run.bash[2]!, run.bash[4]!])).toEqual([false, true]);
		expect(run.bash[4]).toContain(UNKNOWN_AGE);
	});

	// The turn end tells a recorded error only after the marks: an error the
	// agent called false must not come back because its age is known now.
	it("does not tell an old error the agent marked as false", async () => {
		const io = project("marked", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const mark = fauxToolCall("lens_diagnostic_mark", {
			path: b,
			rule: "no-bad",
			tool: "oxlint",
			message: "Bad call (no-bad)",
			line: 2,
			disposition: "false-positive",
			reason: "the linter is wrong here",
		});
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			step(activateMarkTool()),
			io.whenRunning(step(mark)),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		const run = said(handle);
		const [marked] = toolResults(
			handle.requests.at(-1) as PiMessage[],
			"lens_diagnostic_mark",
		);
		expect(marked?.text).toContain("marked false-positive");
		expect(run.writes[0]).toContain("Bad call");
		expect(await io.lateRows()).toHaveLength(1);
		expect(blocked(run.bash)).toEqual([false]);
		expect(run.notes.join("\n")).not.toContain("Bad call");
		expect(run.notes.join("\n")).not.toContain(OLDER);
	});

	// Traps 2 and 4: the answer is about the first text, the record about the
	// last. An error the second write added has the old one's text and no unknown
	// age, and the late answer once released it with the old one.
	it("a second write's equal error holds when the answer comes after it", async () => {
		const io = project("second", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const twice = `${edited(OLD, 3)}export const old = 1; // BAD\n`;
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(write(b, twice)),
			step(commitAttempt()),
			io.onceAnswered(step(commitAttempt())),
			session(),
			write(b, edited(OLD, 4)),
			step(commitAttempt()),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true, false]);
		expect(run.bash[0]).toContain(UNKNOWN_AGE);
		expect(run.bash[1]).not.toContain(UNKNOWN_AGE);
		expect(run.bash[1]).toMatch(/must be fixed:\n\s+L4: /);
		expect(run.bash[1]).toContain("1 issue(s)");
		// Two runs on the old text, however many writes waited for the answer.
		expect(io.askedLate()).toHaveLength(1);
	});

	// Trap 1 again: the next write finds no blocker, since the error is old by
	// then, and its clean verdict once read as a fix.
	it("a write after the answer does not claim the old error resolved", async () => {
		const io = project("kept", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(write(b, edited(OLD, 3))),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true]);
		expect(run.writes[1]).toContain("The same 1 error as before is still in");
		expect(run.all).not.toMatch(/resolved this turn/i);
	});

	it("a later write's equal error holds when the answer came in time", async () => {
		const io = project("intime", { "src/b.ts": OLD, release: "" });
		const b = io.at("src/b.ts");
		const twice = `${edited(OLD, 3)}export const old = 1; // BAD\n`;
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.after(async () => {
				// A loaded machine can miss the 500 ms; then the answer is a late one.
				const rows = (await handle.latencyRows())?.rows ?? [];
				const inTime = rows.some(
					(r) =>
						r.phase === "pre_edit_capture" &&
						r.result === "seeded" &&
						String(r.filePath).startsWith(normalizeLoggedPath(io.proj)),
				);
				if (!inTime) await io.answer();
			}, step(commitAttempt())),
			write(b, twice),
			step(commitAttempt()),
			write(b, edited(OLD, 4)),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([false, true, false]);
		expect(run.bash[1]).toMatch(/must be fixed:\n\s+L4: /);
	});

	/** `b` and `y`: each uses what `src/util.ts` gives, and is clean until it goes. */
	const USES = "// OLD TEXT\nexport const x = helper();\nexport const r = 1;\n";
	const UTIL = "export const helper = () => 1;\n";
	const GONE = "// GONE\n";
	type Other = (io: ReturnType<typeof project>) => PiFauxReply[];
	const others: Record<string, { before?: Other; during?: Other }> = {
		"written before it": {
			before: (io) => [
				read(io.at("src/util.ts")),
				write(io.at("src/util.ts"), GONE),
			],
		},
		"written after it": {
			during: (io) => [
				read(io.at("src/util.ts")),
				write(io.at("src/util.ts"), GONE),
			],
		},
		"written by a script": {
			before: () => [bash("sed -i s/export/GONE/ src/util.ts")],
		},
		"that git ignores, written by a script": {
			before: () => [
				bash(
					"echo src/util.ts >> .git/info/exclude; git rm -q --cached src/util.ts; echo '// GONE' > src/util.ts",
				),
			],
		},
		"written while the linter runs": {
			during: (io) => [io.whenRunning(write(io.at("src/util.ts"), GONE))],
		},
		"written by a script that outlives its command": {
			before: () => [
				bash("(sleep 0.3; echo '// GONE' > src/util.ts) >/dev/null 2>&1 &"),
			],
		},
		"rewritten by ast_grep_replace": {
			before: (io) => [
				step(
					fauxToolCall("pi_lens_activate_tools", {
						tools: ["ast_grep_replace"],
					}),
				),
				...[false, true].map((apply) =>
					step(
						fauxToolCall("ast_grep_replace", {
							pattern: "helper",
							rewrite: "GONE",
							lang: "typescript",
							paths: [io.at("src/util.ts")],
							apply,
						}),
					),
				),
			],
		},
		"that is its config": {
			before: (io) => [write(io.at(".oxlintrc.json"), '{"//":"GONE"}\n')],
		},
	};
	// The recurrence (F1, #6807 review): the write that broke `b` was in another
	// file, the late run read that file as it is now, and the commit passed.
	for (const [which, { before, during }] of Object.entries(others))
		it(`an error from another file holds: one ${which}`, async () => {
			const io = project(`other-${which.replace(/\W+/g, "-")}`, {
				"src/b.ts": USES,
				"src/util.ts": UTIL,
			});
			commitAll(io.proj);
			const b = io.at("src/b.ts");
			const handle = await io.start([
				...(before?.(io) ?? []),
				read(b),
				write(b, edited(USES)),
				...(during?.(io) ?? []),
				io.after(
					async () => {
						await until(() =>
							/GONE/.test(
								["src/util.ts", ".oxlintrc.json"]
									.map((f) => fs.readFileSync(io.at(f), "utf8"))
									.join(""),
							),
						);
					},
					write(b, edited(USES, 3)),
				),
				io.onceAnswered(step(commitAttempt())),
				endTurn(),
				step(commitAttempt()),
				endTurn(),
			]);
			await handle.prompt("edit it");
			await handle.prompt("go on");
			const run = said(handle);
			expect(blocked(run.bash.slice(-2))).toEqual([true, true]);
			if (before) {
				expect(run.bash.at(-1)).toContain(UNKNOWN_AGE);
				// Nobody asks for an answer that could not count.
				expect(io.askedLate()).toEqual([]);
			}
			expect((await io.lateRows()).map((row) => row.result)).toContain(
				"project-changed",
			);
			expect(run.notes.join("\n")).not.toContain(OLDER);
		});

	// The recurrence: the late run judged the old text by the rule that the edit
	// of this same file had just turned on, and called the error old.
	it("an error in a config that is code keeps its unknown age", async () => {
		const io = project("code-config", { "oxlint.config.ts": USES });
		fs.renameSync(io.at(".oxlintrc.json"), io.at("other.json"));
		const file = io.at("oxlint.config.ts");
		const handle = await io.start([
			read(file),
			write(file, `${edited(USES)}// GONE\n`),
			step(commitAttempt()),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true]);
		expect(run.bash[1]).toContain(UNKNOWN_AGE);
	});

	// The recurrence: nothing in the old text was wrong, so no finding showed
	// that this linter gives no late answer, and the note went.
	it("a linter whose config is code is not asked late", async () => {
		const io = project("code-config-clean", { "src/b.ts": CLEAN });
		fs.renameSync(io.at(".oxlintrc.json"), io.at("oxlint.config.ts"));
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			step(commitAttempt()),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true]);
		expect(run.bash[1]).toContain(UNKNOWN_AGE);
		expect(io.askedLate()).toEqual([]);
	});

	// The recurrence: the mark writes its comment into the other file, and the
	// late rule took the call for one that reads.
	it("a mark that writes another file leaves the age unknown", async () => {
		const io = project("mark", {
			"src/b.ts": OLD,
			"src/util.ts": "export const helper = () => 1; // BAD\n",
		});
		const b = io.at("src/b.ts");
		const mark = {
			filePath: io.at("src/util.ts"),
			line: 1,
			tool: "oxlint",
			rule: "no-bad",
			message: "Bad call",
			disposition: "suppress",
		};
		const handle = await io.start([
			read(b),
			step(activateMarkTool()),
			write(b, edited(OLD)),
			step(fauxToolCall("lens_diagnostic_mark", mark)),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(fs.readFileSync(io.at("src/util.ts"), "utf8")).toContain(
			"pi-lens-ignore",
		);
		expect((await io.lateRows()).map((row) => row.result)).toEqual([
			"project-changed",
		]);
		expect(blocked(said(handle).bash)).toEqual([true]);
	});

	// The recurrence: two lanes read only the lines an edit touched, and an old
	// error of theirs elsewhere was in no text. Master tells it at each edit.
	it.each([
		[
			"tree-sitter",
			"export const f = (x) => {\n\tx = x;\n};\n",
			"self-assignment",
		],
		[
			"ast-grep",
			"export const f = (e, v) => {\n\te.innerHTML = v;\n};\n",
			"no-inner-html",
		],
	])("each edit tells an old %s error elsewhere", async (lane, old, rule) => {
		const io = project(`elsewhere-${lane}`, {
			"src/b.ts": `${old}${"//\n".repeat(30)}export const r = 1;\n`,
			release: "",
		});
		commitAll(io.proj);
		const b = io.at("src/b.ts");
		const edit = (from: number) =>
			step(
				fauxToolCall("edit", {
					path: b,
					edits: [{ oldText: `r = ${from}`, newText: `r = ${from + 1}` }],
				}),
			);
		const handle = await io.start([
			bash("sed -i 's/r = 1/r = 2/' src/b.ts"),
			step(commitAttempt()),
			read(b),
			edit(2),
			step(commitAttempt()),
			edit(3),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		const edits = toolResults(
			handle.requests.at(-1) as PiMessage[],
			"edit",
		).map((result) => result.text);
		expect(run.bash[0]).toContain(OLDER);
		expect(edits).toEqual([
			expect.stringContaining(rule),
			expect.stringContaining(rule),
		]);
		expect(blocked(run.bash.slice(1))).toEqual([false, false, false]);
	});

	// The recurrence (round 5): the old error, once told, also matched the record
	// of an equal new one, and held a commit that master lets run.
	it("telling an old error elsewhere holds no commit", async () => {
		const io = project("elsewhere-equal", {
			"src/b.ts": `// text\ndebugger;\n${"//\n".repeat(30)}export const r = 1;\n`,
			release: "",
		});
		commitAll(io.proj);
		const b = io.at("src/b.ts");
		const handle = await io.start([
			bash("sed -i 's/r = 1/r = 2/' src/b.ts"),
			step(commitAttempt()),
			bash("sed -i 's/^export/debugger;\\nexport/' src/b.ts"),
			step(commitAttempt()),
			read(b),
			step(
				fauxToolCall("edit", {
					path: b,
					edits: [{ oldText: "// text\ndebugger;\n", newText: "// text\n" }],
				}),
			),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const attempts = said(handle).bash.filter((_, i) => i % 2 === 1 || i === 4);
		expect(blocked(attempts)).toEqual([false, true, false]);
	});

	// The late run may have read the other file while it was changed.
	it("another file changed and changed back still holds the error", async () => {
		const io = project("reverted", { "src/b.ts": OLD, "src/util.ts": UTIL });
		const [b, util] = [io.at("src/b.ts"), io.at("src/util.ts")];
		const handle = await io.start([
			read(b),
			read(util),
			write(b, edited(OLD)),
			io.whenRunning(write(util, GONE)),
			write(util, UTIL),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true]);
		expect((await io.lateRows())[0]).toMatchObject({
			result: "project-changed",
		});
	});

	// Real oxlint 1.99.0: `a.js` re-exports `b.js`, so its import rule blamed the
	// old copy of `b` for an export that only the new `b` lacks.
	it("an error whose rule reads other files keeps its unknown age", async () => {
		const text = `${OLD}export const i = 1; // IMPORT\n`;
		const io = project("cycle", { "src/b.ts": text });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(text)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true]);
		expect(run.bash[0]).toContain("2 issue(s)");
		expect(run.bash[1]).toContain("2 issue(s)");
		expect(run.bash[1]).toContain(UNKNOWN_AGE);
	});

	// The recurrence (F2, #6807 review): the telling dropped the old error's row,
	// and at the next turn end its entry matched the copy the agent had added.
	it("one old error excuses one of three equal ones, at every turn end", async () => {
		const io = project("equal", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const bad = "export const old = 1; // BAD\n";
		const handle = await io.start([
			read(b),
			write(b, bad + bad + edited(OLD)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
			endTurn(),
		]);
		for (const go of ["edit it", "on", "on", "on", "on"])
			await handle.prompt(go);
		const run = said(handle);
		expect(run.bash.map((text) => /(\d) issue/.exec(text)?.[1])).toEqual([
			"3",
			"2",
			"2",
			"2",
			"2",
		]);
		expect(blocked(run.bash)).not.toContain(false);
		const told = run.notes.filter((note) => note.includes(OLDER));
		expect(told).toHaveLength(1);
		// C6: the note asks for the fix, so it may not say that nothing is asked.
		expect(told[0]).toContain("Fix it too");
		expect(told[0]).not.toContain("no action required");
	});

	it("settles a file reached through a link", async () => {
		const io = project("linked", { "src/b.ts": OLD });
		fs.symlinkSync(io.at("src"), io.at("lnk"), "junction");
		const b = io.at("lnk/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(blocked(said(handle).bash)).toEqual([true, false]);
	});

	it("text that is not UTF-8 is not asked about, and the log says so", async () => {
		const io = project("latin", { "src/b.ts": "" });
		const b = io.at("src/b.ts");
		fs.writeFileSync(b, Buffer.from(`${OLD}// \xe9\n`, "latin1"));
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(blocked(said(handle).bash)).toEqual([true]);
		expect((await io.lateRows())[0]).toMatchObject({ result: "not-utf8" });
	});

	it("an error written back after the answer is new", async () => {
		const io = project("back", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(write(b, edited(CLEAN, 3))),
			step(commitAttempt()),
			io.onceAnswered(write(b, edited(OLD, 4))),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([false, true]);
		expect(run.writes[2]).toContain("STOP");
		expect(run.writes[2]).not.toContain(UNKNOWN_AGE);
	});

	// A turn end stores the refusal too, and the next turn may write nothing.
	it("an answer between two turns ends the stored refusal", async () => {
		const io = project("between", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			step(commitAttempt()),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await io.answer();
		await handle.prompt("go on");
		await handle.prompt("and on");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, false]);
		expect(run.notes.filter((note) => note.includes(OLDER))).toHaveLength(1);
		expect(run.all).not.toMatch(/resolved this turn|since the last report/i);
	});

	it("a turn that writes nothing tells what the answer settled", async () => {
		const io = project("quiet", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const c = io.at("src/c.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			endTurn(),
			endTurn(),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
			write(c, "export const c = 1; // BAD\n"),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		await io.answer();
		await handle.prompt("and on");
		await handle.prompt("commit it");
		// Told once: a turn end that has something else to say says that alone.
		await handle.prompt("another file");
		const run = said(handle);
		expect(run.notes.filter((note) => note.includes(OLDER))).toHaveLength(1);
		// The stored refusal names the error, and no reminder may repeat it.
		expect(run.notes.join("\n")).not.toContain(BLOCKER_REMINDER_HEADING);
		expect(blocked(run.bash)).toEqual([false]);
	});

	// Nothing says what else a command wrote: git lists no ignored file.
	it("an error in a file a script wrote keeps its unknown age", async () => {
		const io = project("script", { "src/b.ts": OLD });
		commitAll(io.proj);
		const handle = await io.start([
			bash("sed -i -e 's/OLD TEXT/text/' -e 's/r = 1/r = 2/' src/b.ts"),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash.slice(1))).toEqual([true]);
		expect(run.bash[1]).toContain(UNKNOWN_AGE);
	});

	it("commands that only read leave the answer its say", async () => {
		const io = project("reading", { "src/b.ts": OLD });
		commitAll(io.proj);
		const b = io.at("src/b.ts");
		const handle = await io.start([
			bash("cd src && ls && cat b.ts | grep old; git status"),
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(bash("git diff src/b.ts")),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(blocked(said(handle).bash.slice(2))).toEqual([false]);
	});

	it("a session that ended takes its run and its copy with it", async () => {
		const io = project("replaced", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const first = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(endTurn()),
		]);
		await first.prompt("edit it");
		expect(io.copies()).toHaveLength(1);
		const next = await first.restart({ reason: "new" }, [
			read(b),
			write(b, edited(OLD, 3)),
			step(commitAttempt()),
			endTurn(),
		]);
		expect(io.copies()).toEqual([]);
		fs.writeFileSync(io.at("release"), "");
		await next.prompt("edit it again");
		const run = said(next);
		// The next session asked for itself: the error was there at its own start.
		expect(run.writes[0]).toContain(OLDER);
		expect(await io.lateRows()).toEqual([]);
	});

	// A quit starts no next session, whose start would stop the run.
	it("a quit leaves no copy of the old text", async () => {
		const io = project("quit", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(endTurn()),
		]);
		await handle.prompt("edit it");
		expect(io.copies()).toHaveLength(1);
		await handle.dispose();
		expect(io.copies()).toEqual([]);
	});

	it("drops the answer about a file deleted meanwhile", async () => {
		const io = project("deleted", { "src/b.ts": OLD });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(bash("rm src/b.ts")),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(blocked(said(handle).bash.slice(1))).toEqual([false]);
		expect((await io.lateRows())[0]).toMatchObject({ result: "file-gone" });
	});

	it("keeps no old text over 1 MB, and says that it is over the limit", async () => {
		const big = `${OLD}//${"x".repeat(1024 * 1024)}\n`;
		const io = project("big", { "src/b.ts": big });
		const b = io.at("src/b.ts");
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true]);
		expect(run.writes[0]).toContain("1 MB");
		expect(io.askedLate()).toEqual([]);
	});
});
