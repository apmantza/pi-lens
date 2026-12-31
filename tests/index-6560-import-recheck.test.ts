/**
 * #6560: a blocker whose fix lands in an imported file.
 *
 * The defect: a type-aware oxlint error on `b.ts` went away when `a.ts` was
 * edited, and nothing asked oxlint about `b.ts` again. The turn-end note, the
 * session read and the commit gate kept naming it until `b.ts` was rewritten.
 *
 * Tier 2 (#4632): the BUILT extension inside a real pi `AgentSession`, the
 * model scripted at the provider boundary. The only double is the linter
 * process: a script in the project's own `node_modules/.bin/oxlint` that reads
 * `a.ts` to judge `b.ts`, as a type-aware rule does. The real oxlint is not in
 * this repo's install.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { normalizeLoggedPath, toDisplayPath } from "../clients/path-utils.js";
import {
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
	type PiMessage,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";
import { scaledTestTimeout } from "./support/test-timeout-scale.js";

const fixture = piSessionFixture();
beforeAll(() => warmGuardedSession(fixture.root));

/**
 * `// oxlint: <mode>` in `a.ts` picks the answer about a file that calls
 * `use(`: `unsafe <text>` reports each call, `advise <text>` does so as a
 * warning, `crash` ends with no report (as one run does while the file
 * `mute-once` is there; one run on text before the edit takes 700 ms while the
 * file `slow-old` is there),
 * `slow` waits for the file `release` and then finds nothing, and `ok` finds a
 * warning only.
 */
const OXLINT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.includes("--version")) { console.log("Version: 1.0.0"); process.exit(0); }
const target = process.argv.at(-1);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const lines = read(target).split("\\n");
const calls = lines.flatMap((text, i) => (text.includes("= use(") ? [i + 1] : []));
const mode = /\\/\\/ oxlint: (.*)/.exec(read(path.join(path.dirname(target), "a.ts")))?.[1] ?? "";
const answer = (found) => {
	const warns = mode === "ok" && calls.length > 0;
	const advise = mode.startsWith("advise ");
	const diagnostics = (warns ? [1] : found).map((line) => ({
		message: warns ? "Odd import" : "Unsafe call of " + mode.split(" ")[1],
		code: "typescript-eslint(no-unsafe-call)",
		severity: warns || advise ? "warning" : "error",
		causes: [],
		url: "",
		help: "",
		filename: target,
		labels: [{ span: { offset: 0, length: 3, line, column: 1 } }],
		related: [],
	}));
	console.log(JSON.stringify({ diagnostics, number_of_files: 1, number_of_rules: 1, threads_count: 1, start_time: 0.01 }));
	process.exitCode = found.length > 0 && !advise ? 1 : 0;
};
if (calls.length > 0 && !calls.includes(3) && fs.existsSync("slow-old"))
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
if (calls.length > 0 && fs.existsSync("mute-once")) {
	fs.rmSync("mute-once");
	process.exitCode = 101;
} else if (calls.length === 0) answer([]);
else if (mode === "crash") { console.error("panicked"); process.exitCode = 101; }
else if (mode === "slow") {
	const poll = setInterval(() => {
		if (!fs.existsSync("release")) return;
		clearInterval(poll);
		answer([]);
	}, 20);
} else answer(mode.includes(" ") ? calls : []);
`;

const a = (mode: string) =>
	`// oxlint: ${mode}\nexport const use = (v: string) => v;\n`;
const B_BEFORE = 'import { use } from "./a.ts";\n\nexport const r = "hi";\n';
const B_AFTER = B_BEFORE.replace('"hi"', 'use("hi")');

const session = () =>
	fauxToolCall("lens_diagnostics", {
		source: "session",
		mode: "all",
		severity: "error",
	});

/**
 * Turn: write `b.ts` with the unsafe call. Then edit only `a.ts`, once per mode
 * of `modes`, each time reading the session and trying to commit; a last turn
 * reads and tries once more.
 */
async function fixInImport(
	name: string,
	modes: string | readonly string[],
	{
		before = B_BEFORE,
		after = B_AFTER,
		initial = "unsafe value",
		flags = {},
		release = false,
		mute = false,
		warm = false,
		slow = false,
	}: {
		before?: string;
		after?: string;
		/** The mode of `a.ts` before its first edit. */
		initial?: string;
		flags?: Record<string, boolean>;
		/** Let a `slow` linter answer between the two turns. */
		release?: boolean;
		/** The linter gives no verdict on what `b.ts` held before its first edit. */
		mute?: boolean;
		/**
		 * Write another file first. The linter's answer on the old text has 500 ms;
		 * the session's first one also loads the linters and asks for a version,
		 * which took longer on Windows (run 52926529956).
		 */
		warm?: boolean;
		/**
		 * The linter is too slow on what `b.ts` held before its first edit. Its
		 * late answer comes before the first edit of `a.ts`.
		 */
		slow?: boolean;
	} = {},
) {
	const proj = path.join(fixture.root, name, "proj");
	const file = (rel: string, content: string) => {
		const at = path.join(proj, rel);
		fs.mkdirSync(path.dirname(at), { recursive: true });
		fs.writeFileSync(at, content);
		return at;
	};
	const bin = file("node_modules/.bin/oxlint", OXLINT);
	fs.chmodSync(bin, 0o755);
	file("node_modules/.bin/oxlint.cmd", '@node "%~dp0\\oxlint" %*\r\n');
	file("package.json", '{"name":"p","private":true}\n');
	if (mute) file("mute-once", "");
	if (slow) file("slow-old", "");
	file(".oxlintrc.json", "{}\n");
	const aFile = file("src/a.ts", a(initial));
	const bFile = file("src/b.ts", before);
	const cFile = file("src/c.ts", "export const c = 1;\n");
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map([...GUARDED_FLAGS, ...Object.entries(flags)]),
		responses: [
			...(warm
				? [
						step(fauxToolCall("read", { path: cFile })),
						step(
							fauxToolCall("write", {
								path: cFile,
								content: "export const c = 2;\n",
							}),
						),
					]
				: []),
			step(fauxToolCall("read", { path: aFile })),
			step(fauxToolCall("read", { path: bFile })),
			step(fauxToolCall("write", { path: bFile, content: after })),
			async (...args) => {
				if (slow)
					await expect
						.poll(
							async () =>
								(await rowsOfProject()).filter(
									(r) => r.phase === "pre_edit_late_answer",
								).length,
							{ timeout: scaledTestTimeout(4_000) },
						)
						.toBe(1);
				const reply = step(commitAttempt());
				return typeof reply === "function" ? reply(...args) : reply;
			},
			...[modes]
				.flat()
				.flatMap((mode) => [
					step(fauxToolCall("write", { path: aFile, content: a(mode) })),
					step(session()),
					step(commitAttempt()),
				]),
			endTurn(),
			step(session()),
			step(commitAttempt()),
			endTurn(),
		],
	});
	/** The latency log is shared by the cases of this file. */
	const rowsOfProject = async () =>
		(await handle.latencyRows()).rows.filter((r) =>
			String(r.filePath).startsWith(normalizeLoggedPath(proj)),
		);
	/** Every finished oxlint run the import change started on `b.ts`. */
	const rechecksOf = (rows: Awaited<ReturnType<typeof rowsOfProject>>) =>
		rows.filter(
			(r) =>
				r.type === "runner" &&
				r.runnerId === "oxlint" &&
				r.status !== "pending" &&
				String(r.filePath).endsWith("b.ts") &&
				(r.metadata as { importRecheck?: true } | undefined)?.importRecheck,
		);
	await handle.prompt("rename it");
	if (release) {
		fs.writeFileSync(path.join(proj, "release"), "");
		await expect
			.poll(async () => rechecksOf(await rowsOfProject()).length)
			.toBe(1);
	}
	await handle.prompt("go on");
	expect(handle.errors).toEqual([]);
	const transcript = handle.requests.at(-1) as PiMessage[];
	const rows = await rowsOfProject();
	const importEdit = transcript.reduce(
		(at, m, i) => (m.role === "toolResult" && m.toolName === "write" ? i : at),
		-1,
	);
	expect(importEdit).toBeGreaterThan(0);
	return {
		reads: toolResults(transcript, "lens_diagnostics").map((r) => r.text),
		commits: toolResults(transcript, "bash").map((r) => r.text),
		/** The first automated note after the import edit. */
		note:
			transcript
				.slice(importEdit)
				.filter((m) => m.role === "user")
				.map((m) => textBlocks(m).join("\n"))
				.find((t) => t.includes("automated check")) ?? "",
		rechecks: rechecksOf(rows),
		phases: rows.filter((r) => r.phase === "blocker_import_recheck"),
	};
}

const HELD = "Unsafe call of value";
/** How a blocker nothing re-checked reads (`unconfirmedBlockerNote`). */
const NOT_CHECKED = "oxlint gave no verdict";

// A case runs up to six real pi turns, and each edit starts a linter and a knip
// process (knip took 0.4 to 0.8 s of each turn). Nothing in it is a fixed wait:
// 3.9 s on a green CI run and 5.06 s on a red one, over the default 5 s (#3801).
const BUDGET = scaledTestTimeout(15_000);

describe("a blocker whose import changed (#6560)", { timeout: BUDGET }, () => {
	it("goes away on every surface once its linter answers clean", async () => {
		const run = await fixInImport("fixed", "ok");
		expect(run.commits[0]).toContain(GATE_BLOCK);
		expect(run.note).toContain(
			`Resolved this turn: ${toDisplayPath("src/b.ts")}`,
		);
		for (const text of [...run.reads, run.note]) {
			expect(text).not.toContain(HELD);
			// The check answers for the blockers; it raises no advice of its own.
			expect(text).not.toContain("Odd import");
			expect(text).not.toContain("no-unsafe-call");
		}
		for (const text of run.commits.slice(1)) expect(text).toContain(RAN_MARKER);
		// One run per import change, though more turns ended after it.
		expect(run.rechecks).toHaveLength(1);
		expect(run.phases).toHaveLength(1);
		expect(run.phases[0].metadata).toEqual({
			files: 1,
			runs: 1,
			waiting: 0,
			notStarted: 0,
		});
	});

	it("stays a confirmed blocker when the linter still reports it", async () => {
		const run = await fixInImport("still-real", "unsafe value");
		for (const text of run.commits) expect(text).toContain(GATE_BLOCK);
		for (const text of run.reads) {
			expect(text).toContain(HELD);
			expect(text).not.toContain(NOT_CHECKED);
		}
		expect(run.rechecks).toHaveLength(1);
	});

	it("blocks on the error the import change left in its place", async () => {
		// The delta filter pairs findings by id: it would hold back the new
		// message as already told, and the file would read clean.
		const run = await fixInImport("replaced", "unsafe other", {
			flags: { "no-delta": false },
		});
		for (const text of run.commits) expect(text).toContain(GATE_BLOCK);
		for (const text of run.reads) {
			expect(text).toContain("Unsafe call of other");
			expect(text).not.toContain(HELD);
		}
	});

	// The recurrence (review of #6560): an error an import change brings back
	// stood at the last write of `b.ts`. A re-check that asked "did that write
	// see it?" stayed quiet, and commits ran while the linter still reported it.
	it.each([true, false])(
		"blocks on an error that went away and came back (delta %s)",
		async (delta) => {
			const run = await fixInImport(
				`returned-${delta}`,
				["unsafe other", "unsafe value", "unsafe other", "ok"],
				{ flags: { "no-delta": !delta } },
			);
			expect(run.commits.map((text) => text.includes(GATE_BLOCK))).toEqual([
				true,
				true,
				true,
				true,
				// The linter finds nothing any more.
				false,
				false,
			]);
			expect(run.reads[1]).toContain(HELD);
			expect(run.reads[2]).toContain("Unsafe call of other");
			expect(run.rechecks).toHaveLength(4);
		},
	);

	it.each([
		["in-time", { warm: true }],
		// The recurrence (#4483): each 700 ms answer was thrown away, and the old
		// error was told as one the session may have made.
		["late", { slow: true }],
	])(
		"does not raise what the file held before (answer %s)",
		async (when, answer) => {
			const old = `${B_BEFORE}export const old = use("old");\n`;
			const run = await fixInImport(
				"pre-existing-" + when,
				["unsafe value", "unsafe other", "unsafe value"],
				{
					before: old,
					after: old.replace('r = "hi"', 'r = use("hi")'),
					flags: { "no-delta": false },
					...answer,
				},
			);
			expect(run.rechecks).toHaveLength(3);
			for (const text of run.commits)
				expect(text).not.toContain("does not know");
			for (const read of [run.reads[0], run.reads[2]]) {
				expect(read).toContain("L3");
				expect(read).toContain("🔴 1 blocking");
				expect(read).not.toMatch(/🔴 L4\b/);
			}
			for (const text of run.commits) expect(text).toContain(GATE_BLOCK);
		},
	);

	// The recurrence (#4483): a linter with no verdict on the old text read as
	// "the file was clean", and the re-check told the old error as new.
	it("keeps saying it does not know how old an error is", async () => {
		const old = B_BEFORE + 'export const old = use("old");\n';
		const run = await fixInImport(
			"unknown-age",
			["unsafe other", "unsafe value"],
			{
				before: old,
				after: old.replace('r = "hi"', 'r = use("hi")'),
				flags: { "no-delta": false },
				mute: true,
			},
		);
		expect(run.rechecks).toHaveLength(2);
		for (const text of run.commits) expect(text).toContain(GATE_BLOCK);
		// The rows come first; the sentence below them is what the cut drops.
		expect(run.commits[0]).toMatch(/must be fixed:\n\s+L3: Unsafe/);
		// The import edit caused the error in the middle: that one is new.
		expect(
			run.commits.map((text) => /pi-lens does not know whether L/.test(text)),
		).toEqual([true, false, true, true]);
	});

	it("keeps a blocker --lens-warnings-as-errors made of a warning", async () => {
		// The linter's copy is a warning, which records nothing: only counting it
		// as seen keeps the row.
		const run = await fixInImport("promoted", ["advise value", "ok"], {
			initial: "advise value",
			flags: { "no-delta": false, "lens-warnings-as-errors": true },
		});
		expect(run.commits.map((text) => text.includes(GATE_BLOCK))).toEqual([
			true,
			true,
			false,
			false,
		]);
		expect(run.rechecks).toHaveLength(2);
	});

	it("reads not checked, and still blocks, when the linter fails", async () => {
		const run = await fixInImport("crash", "crash");
		for (const text of run.commits) expect(text).toContain(GATE_BLOCK);
		// The write's result showed it in full, so the note names it in one line.
		expect(run.note).toContain(
			`Still unfixed in ${toDisplayPath("src/b.ts")}: 1 blocker`,
		);
		for (const text of run.reads) expect(text).toContain(HELD);
		for (const text of [...run.reads, run.note]) {
			expect(text).toContain(NOT_CHECKED);
			expect(text).not.toContain("still running");
		}
		expect(run.rechecks).toHaveLength(1);
	});

	it("does not hold the turn for a slow linter", async () => {
		const run = await fixInImport("slow", "slow", { release: true });
		expect(run.reads[0]).toContain(HELD);
		expect(run.reads[0]).toContain("still running");
		expect(run.commits[1]).toContain(GATE_BLOCK);
		// The late answer retires it: the next turn's commit runs.
		expect(run.commits[2]).toContain(RAN_MARKER);
	});
});
