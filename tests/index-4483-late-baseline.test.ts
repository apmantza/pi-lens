// flake-shape: real-process-spawn — a script changes a file in a real git checkout; its old text is git's HEAD.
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
 * An error on each line with `BAD`. Text that holds `OLD TEXT` is what a file
 * was before its first edit: each run on it adds a line to `asked`, and answers
 * once the file `release` exists. A run on `SLOW` text takes longer than the wait
 * for the old text, and adds a line when it is done.
 */
const OXLINT = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("Version: 1.0.0"); process.exit(0); }
const target = process.argv.at(-1);
const text = fs.readFileSync(target, "utf8");
const answer = () => {
	const diagnostics = text.split("\\n").flatMap((l, i) => l.includes("BAD") ? [{
		message: "Bad call", code: "eslint(no-bad)", severity: "error", causes: [], url: "", help: "",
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
		/** A reply that waits: the second run on the old text is out. */
		whenRunning: (reply: PiFauxReply, runs = 2): PiFauxReply =>
			io.after(async () => {
				await until(() => asked().length >= runs);
			}, reply),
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
			.filter((t) => t.startsWith("[pi-lens automated check")),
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
		expect(io.asked()).toHaveLength(2);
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
			io.whenRunning(step(commitAttempt()), 3),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
		]);
		await handle.prompt("edit it");
		expect(io.asked()).toEqual([
			expect.stringContaining("b.ts"),
			"the write's own run is done",
			expect.stringContaining("pi-lens-seed"),
		]);
		expect(blocked(said(handle).bash)).toEqual([true, false]);
	});

	// Four files may wait at a time, so a kept text must go when no check comes.
	it("drops the old text of an edit that failed, and its place is free", async () => {
		const names = [1, 2, 3, 4].map((n) => `src/f${n}.ts`);
		const io = project("failed", {
			...Object.fromEntries(names.map((name) => [name, OLD])),
			"src/b.ts": OLD,
		});
		const f1 = io.at("src/f1.ts");
		const b = io.at("src/b.ts");
		for (const name of names) fs.chmodSync(io.at(name), 0o444);
		const handle = await io.start([
			...names.flatMap((name) => [
				read(io.at(name)),
				write(io.at(name), edited(OLD)),
			]),
			read(b),
			write(b, edited(OLD)),
			io.whenRunning(step(commitAttempt()), 6),
			io.onceAnswered(step(commitAttempt()), 5),
			io.after(async () => fs.chmodSync(f1, 0o644), write(f1, edited(OLD))),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit them");
		const run = said(handle);
		expect((await io.lateRows()).map((row) => row.result)).toEqual([
			...names.map(() => "not-written"),
			"answered",
		]);
		expect(io.asked()).toHaveLength(6);
		expect(blocked(run.bash)).toEqual([true, false, true]);
		expect(run.writes[0]).toContain("EACCES");
		expect(run.bash[2]).toContain(UNKNOWN_AGE);
	});

	// #6776 lists an error outside the edited lines by itself, and the turn end
	// tells an error whose age came late.
	it("tells an error that a write already listed once", async () => {
		const text = `// OLD TEXT\ndebugger;\n${"//\n".repeat(30)}export const r = 1;\n`;
		const io = project("listed", { "src/b.ts": text });
		const b = io.at("src/b.ts");
		commitAll(io.proj);
		const editR = (from: number) =>
			step(
				fauxToolCall("edit", {
					path: b,
					edits: [{ oldText: `r = ${from}`, newText: `r = ${from + 1}` }],
				}),
			);
		const handle = await io.start([
			bash("sed -i -e 's/OLD TEXT/text/' src/b.ts"),
			read(b),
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
		expect(blocked(run.bash.slice(1))).toEqual([true, false]);
		expect(run.bash[0]).toContain("Debugger statement");
		expect(edits[0]).toContain("Still unfixed: 1 blocker");
		for (const text of edits.slice(1)) {
			expect(text).toContain("The same 1 error as before is still in");
			expect(text).not.toContain("Debugger statement");
		}
		expect(run.notes.join("\n")).not.toContain("Debugger statement");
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
		expect(io.asked()).toHaveLength(2);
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

	// Trap 3: one answer once settled the first write that waited, by that
	// write's rows.
	it("each file that waits is settled by its own answer", async () => {
		const io = project("each", { "src/b.ts": OLD, "src/d.ts": CLEAN });
		const [b, d] = [io.at("src/b.ts"), io.at("src/d.ts")];
		const handle = await io.start([
			read(b),
			read(d),
			write(b, edited(OLD)),
			write(d, edited(OLD)),
			write(b, edited(OLD, 3)),
			io.whenRunning(step(commitAttempt()), 4),
			io.onceAnswered(step(commitAttempt()), 2),
			write(d, edited(CLEAN, 3)),
			step(commitAttempt()),
			write(d, edited(OLD, 4)),
			step(commitAttempt()),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit them");
		await handle.prompt("go on");
		const run = said(handle);
		expect(blocked(run.bash)).toEqual([true, true, false, true]);
		expect(run.bash[1]).toContain("1 issue(s)");
		expect(run.bash[1]).not.toContain(UNKNOWN_AGE);
		// A later message has other news, and does not tell the old error again.
		expect(run.notes.length).toBeGreaterThan(1);
		expect(run.notes.filter((note) => note.includes(OLDER))).toHaveLength(1);
		expect(run.notes.join("\n")).toContain(
			`Still unfixed in ${toDisplayPath("src/d.ts")}: 1 blocker`,
		);
		expect(run.notes.join("\n")).toContain(
			`already in ${toDisplayPath("src/b.ts")} before`,
		);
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
		const handle = await io.start([
			read(b),
			write(b, edited(OLD)),
			endTurn(),
			endTurn(),
			endTurn(),
			step(commitAttempt()),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		await io.answer();
		await handle.prompt("and on");
		await handle.prompt("commit it");
		const run = said(handle);
		expect(run.notes.filter((note) => note.includes(OLDER))).toHaveLength(1);
		// The stored refusal names the error, and no reminder may repeat it.
		expect(run.notes.join("\n")).not.toContain(BLOCKER_REMINDER_HEADING);
		expect(blocked(run.bash)).toEqual([false]);
	});

	it("settles a file a script wrote", async () => {
		const io = project("script", { "src/b.ts": OLD });
		commitAll(io.proj);
		const handle = await io.start([
			bash("sed -i -e 's/OLD TEXT/text/' -e 's/r = 1/r = 2/' src/b.ts"),
			io.whenRunning(step(commitAttempt())),
			io.onceAnswered(step(commitAttempt())),
			endTurn(),
			endTurn(),
		]);
		await handle.prompt("edit it");
		await handle.prompt("go on");
		const run = said(handle);
		expect(run.bash[0]).toContain(UNKNOWN_AGE);
		expect(blocked(run.bash.slice(1))).toEqual([true, false]);
		expect(run.notes.join("\n")).toContain(OLDER);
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
		expect(io.asked()).toHaveLength(1);
	});

	it("holds the old text of four files at a time", async () => {
		const names = [1, 2, 3, 4, 5].map((n) => `src/f${n}.ts`);
		const io = project(
			"five",
			Object.fromEntries(names.map((name) => [name, OLD])),
		);
		const handle = await io.start([
			...names.flatMap((name) => [
				read(io.at(name)),
				write(io.at(name), edited(OLD)),
			]),
			session(),
			io.onceAnswered(step(commitAttempt()), 4),
			endTurn(),
		]);
		await handle.prompt("edit them");
		const run = said(handle);
		// One waiting run each for four files, and the fifth had its first only.
		expect(io.asked()).toHaveLength(9);
		expect(blocked(run.bash)).toEqual([true]);
		expect(run.bash[0]).toContain("1 issue(s)");
		expect(run.writes[4]).toContain("four files at a time");
	});
});
