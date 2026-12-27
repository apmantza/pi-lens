/**
 * #4483 witness (ADR 0007), the `--no-delta` half: with the delta switched off
 * nothing reads a file's bytes before its first edit, so a linter error the
 * file already had is reported as the blocker it is.
 *
 * Recurrence it prevents: the pre-edit capture seeds the delta baseline, and
 * `--no-delta` reports every finding anyway. A capture that still ran under the
 * flag would spend a linter run on bytes nothing compares against; one that
 * did not run when the flag was OFF would stop the agent on errors it never
 * touched (#4481's remainder). This file moved off the pi double with the
 * `no-delta` case of `tests/index-4483-first-write-seed-witness.test.ts`
 * (#4937 L6): the flag is pi's own `--no-delta`, handed to `extensionFlagValues`
 * and applied after the factory exactly as the CLI does (#4913), not a global
 * config key standing in for it.
 *
 * Tier 2, inline-factory mode. Real: the extension in a real pi session, pi's
 * own `read` and `edit` tools, `tool_call` and `tool_result` in pi's order, the
 * read guard, `runPipeline`, `dispatchForFile` with the real `shellcheck`
 * runner. Doubled only at the process boundary: `clients/safe-spawn.js`
 * (shellcheck) and the LSP service, off. The `vi.mock` is why the file needs
 * the inline mode: a spawn the extension makes from its own module copy would
 * never reach it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => {
	/** shellcheck runs, by the bytes each read. */
	const sh = { runs: [] as string[] };
	const isDoubled = (c: string) =>
		/(^|[\\/])(shellcheck|ruff)(\.exe)?$/i.test(c);
	/** ruff's JSON: F821 on each `BAD_PY` line. */
	function ruffJson(file: string, text: string) {
		const items = text.split("\n").flatMap((l, i) =>
			l.includes("BAD_PY")
				? [
						{
							code: "F821",
							filename: file,
							message: "Undefined name `BAD_PY`",
							location: { row: i + 1, column: 1 },
							end_location: { row: i + 1, column: 2 },
							fix: null,
						},
					]
				: [],
		);
		return {
			stdout: JSON.stringify(items),
			stderr: "",
			status: items.length ? 1 : 0,
		};
	}
	function run(command: string, args: readonly string[] = []) {
		if (isDoubled(command) && args.includes("check") && args.includes("json")) {
			const file = args.find((arg) => arg.endsWith(".py")) ?? "";
			const nodeFs = (
				process as unknown as {
					getBuiltinModule: (m: "node:fs") => typeof import("node:fs");
				}
			).getBuiltinModule("node:fs");
			return ruffJson(file, nodeFs.readFileSync(file, "utf8"));
		}
		if (isDoubled(command) && args.includes("--format")) {
			const file = args[args.length - 1] ?? "";
			const nodeFs = (
				process as unknown as {
					getBuiltinModule: (m: "node:fs") => typeof import("node:fs");
				}
			).getBuiltinModule("node:fs");
			const text = nodeFs.existsSync(file)
				? nodeFs.readFileSync(file, "utf8")
				: "";
			sh.runs.push(text);
			const items = text.split("\n").flatMap((line, i) =>
				line.includes("BAD_SH")
					? [
							{
								file,
								line: i + 1,
								endLine: i + 1,
								column: 1,
								endColumn: 2,
								level: "error",
								code: 1072,
								message: `Unexpected ${line}`,
							},
						]
					: [],
			);
			return {
				stdout: JSON.stringify(items),
				stderr: "",
				status: items.length ? 1 : 0,
			};
		}
		if (isDoubled(command))
			return { stdout: "version: 0.10.0", stderr: "", status: 0 };
		return {
			stdout: "",
			stderr: "",
			status: null,
			error: Object.assign(new Error(`spawn ${command} ENOENT`), {
				code: "ENOENT",
			}),
			failure: "spawn" as const,
			spawnFailure: { kind: "tool-not-found" as const },
		};
	}
	return { sh, isDoubled, run };
});

vi.mock("../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../clients/safe-spawn.js")>()),
	safeSpawn: boundary.run,
	safeSpawnAsync: async (command: string, args: readonly string[] = []) =>
		boundary.run(command, args),
	isCommandAvailableAsync: async (command: string) =>
		boundary.isDoubled(command),
	findCommandAsync: async (command: string) =>
		boundary.isDoubled(command) ? command : null,
}));

import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../clients/latency-logger.js";
import { installLspServiceDouble } from "./support/lsp-service-seam.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";
import {
	endTurn,
	readTarget,
	step,
	toolResults,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

const OLD_ERROR = "#!/bin/sh\nBAD_SH\necho a\n";

/** Always the double, with no language server: the shell cells need none. */
async function noLanguageServer() {
	await installLspServiceDouble({
		supportsLSP: () => false,
		hasLSP: async () => false,
		touchFile: async () => ({ diags: [] }),
	});
}

/**
 * One session over a shell script that already carries a linter error, and one
 * `edit` of a line the error is not on. `noDelta` is pi's `--no-delta`.
 */
async function editOnce(slug: string, noDelta: boolean) {
	boundary.sh.runs = [];
	await noLanguageServer();
	const cwd = path.join(fixture.root, slug, "proj");
	const target = path.join(cwd, "scripts", `${slug}.sh`);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, OLD_ERROR);
	const handle = await startPiSession({
		root: fixture.root,
		cwd,
		flags: new Map([
			["lens-guard", true],
			["no-delta", noDelta],
		]),
		inlineFactory: async () => (await import("../index.js")).default,
		responses: [
			step(readTarget(target)),
			step(
				fauxToolCall("edit", {
					path: target,
					edits: [{ oldText: "echo a", newText: "echo b" }],
				}),
			),
			endTurn(),
		],
	});
	await handle.prompt("edit it");
	expect(handle.errors).toEqual([]);
	const edits = toolResults(handle.requests.at(-1) ?? [], "edit");
	expect(edits).toHaveLength(1);
	/** The latency rows naming this file with `phase` (or `result`) `name`. */
	const rows = async (name: string) => {
		// The latency logger keeps its own queue, which `latencyRows`' writer
		// flush does not reach; inline mode shares the module, so the test drains it.
		await flushLatencyLog();
		const read = readNdjsonRows(getLatencyLogPath());
		// A torn row cannot be the row this witness names.
		expect(read.skipped).toBe(0);
		return read.rows.filter(
			(r) => r.filePath === target && (r.phase === name || r.result === name),
		);
	};
	return { out: edits[0]?.text ?? "", rows };
}

describe("#4483 witness: --no-delta, where every finding is reported anyway", () => {
	it("captures nothing and stops on the error the file had", async () => {
		const { out, rows } = await editOnce("no-delta", true);
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		// No run read the bytes before the edit.
		expect(boundary.sh.runs).not.toContain(OLD_ERROR);
		expect(await rows("pre_edit_capture")).toEqual([]);
	});

	it("is the flag that decides it: the same script without --no-delta seeds the capture and does not stop", async () => {
		// The control for the case above: same file, same script, same flags but
		// the one under test. A capture-count of zero is only evidence of the flag
		// when the same turn captures once the flag is off.
		const { out, rows } = await editOnce("delta", false);
		expect(out).not.toContain("🔴 STOP");
		expect(out).toMatch(
			/1 error was already in \S+ before this session's first edit\. Fix it too; it does not block\./,
		);
		// The capture read the bytes before the edit; the record says so.
		expect(boundary.sh.runs[0]).toBe(OLD_ERROR);
		const [capture] = await rows("pre_edit_capture");
		expect(capture?.result).toBe("seeded");
	});
});

describe("#6599: a file's old errors, told again", () => {
	it(
		"says the same only of the last full text, and only for the same findings",
		{
			// Three real sessions.
			timeout: 60_000,
		},
		async () => {
			// RECURRENCE GUARDED: with errors A, B, then A again, "the same 1 linter
			// error as before" followed B's text. A and B share line and rule here, so
			// the full lines read alike and only the finding tells them apart.
			await noLanguageServer();
			const cwd = path.join(fixture.root, "alternate", "proj");
			const target = path.join(cwd, "scripts", "old.sh");
			fs.mkdirSync(path.dirname(target), { recursive: true });
			const script = (error: string, n: number) =>
				`#!/bin/sh\nBAD_SH ${error}\necho ${n}\n`;
			/** The file changed while no session ran; one edit per prompt follows. */
			const reopened = (error: string, edits: number) => {
				fs.writeFileSync(target, script(error, 0));
				return [
					step(readTarget(target)),
					...Array.from({ length: edits }, (_, n) => [
						step(
							fauxToolCall("edit", {
								path: target,
								edits: [{ oldText: `echo ${n}`, newText: `echo ${n + 1}` }],
							}),
						),
						endTurn(),
					]).flat(),
				];
			};
			let handle = await startPiSession({
				root: fixture.root,
				cwd,
				flags: new Map([["no-delta", false]]),
				inlineFactory: async () => (await import("../index.js")).default,
				responses: reopened("one", 2),
			});
			await handle.prompt("p1");
			await handle.prompt("p2");
			handle = await handle.resume(reopened("two", 1));
			await handle.prompt("p3");
			handle = await handle.resume(reopened("one", 2));
			await handle.prompt("p4");
			await handle.prompt("p5");

			const told = toolResults(handle.requests.at(-1) ?? [], "edit").map(
				({ text }) => {
					const block = /\u2139 [^]*/.exec(text)?.[0] ?? "";
					if (block.startsWith("\u2139 The same 1 error")) return "same";
					return /already in [^]*SC1072/.test(block) ? "full" : block;
				},
			);
			expect(told).toEqual(["full", "same", "full", "full", "same"]);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#6599: the old errors of two packages' files", () => {
	it("names each file, never the same as before", async () => {
		// RECURRENCE GUARDED: #6599 review B1's class: the short line's topic was
		// the path under the package root, so packages/b/pkg/old.py read as
		// "the same as before" after packages/a/pkg/old.py.
		await noLanguageServer();
		const cwd = path.join(fixture.root, "twins");
		const targets = ["a", "b"].map((name) => {
			const root = path.join(cwd, "packages", name);
			fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
			fs.writeFileSync(path.join(root, "pyproject.toml"), "[project]\n");
			const target = path.join(root, "pkg", "old.py");
			fs.writeFileSync(target, "BAD_PY\nx = 1\n");
			return target;
		});
		const handle = await startPiSession({
			root: fixture.root,
			cwd,
			flags: new Map([["no-delta", false]]),
			inlineFactory: async () => (await import("../index.js")).default,
			responses: [
				...targets.flatMap((target) => [
					step(readTarget(target)),
					step(
						fauxToolCall("edit", {
							path: target,
							edits: [{ oldText: "x = 1", newText: "x = 2" }],
						}),
					),
				]),
				endTurn(),
			],
		});
		await handle.prompt("p");
		expect(handle.errors).toEqual([]);
		const texts = toolResults(handle.requests.at(-1) ?? [], "edit").map(
			({ text }) => text,
		);
		expect(texts).toHaveLength(2);
		for (const text of texts) expect(text).toContain("already in pkg/old.py");
	});
});
