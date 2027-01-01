// flake-shape: raw-timer-wait — two edits must lie further apart than the 50 ms file-time tolerance; the file time is the real clock.
/**
 * #4483 witness (ADR 0007): on a file's first write in a session, a linter
 * error the file already had is not a STOP blocker.
 *
 * Recurrence it prevents: the delta baseline exists only after a file's first
 * dispatch, so the first write called every linter error in the file new and
 * stopped the agent on errors it never touched (#4481's remainder after
 * #4482). Language servers keep that first-write behaviour by the
 * maintainer's scope (2026-10-15).
 *
 * Real: `index.ts`'s registered handlers (session_start, turn_start,
 * tool_call, tool_result, turn_end), the read guard, `runPipeline`,
 * `dispatchForFile` with the real `shellcheck` and `lsp` runners,
 * `RuntimeCoordinator` and the git-guard gate. Doubled only at the process
 * boundaries: `clients/safe-spawn.js` (shellcheck) and the LSP service behind
 * `clients/lsp/capabilities.js`, whose `touchFile` reports error 2304 on each
 * `BAD_CALL` line of the bytes it is handed.
 *
 * Every write goes through the host order: `tool_call` (the bytes on disk are
 * still the old ones), then the write, then `tool_result`.
 *
 * The `--no-delta` cell moved to tier 2 with the real flag, in
 * `tests/index-4483-no-delta-flag.test.ts` (#4937 L6).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";

const boundary = vi.hoisted(() => {
	const lsp = {
		enabled: false,
		diagnose: (content: string): unknown[] =>
			content.split("\n").flatMap((line, i): unknown[] => {
				// #6636 r5: another tool's copy at the same place.
				if (line.includes("XTOOL_SH"))
					return [
						{
							severity: 2,
							message: "LSP wording differs.",
							code: "SC2086",
							source: "ast-grep",
							serverId: "ast-grep",
							range: {
								start: { line: i, character: 0 },
								end: { line: i, character: 9 },
							},
						},
					];
				// #6636: a hint-tier row, which stays a warning.
				if (line.includes("WARN_CALL"))
					return [
						{
							severity: 2,
							message: "WARN_CALL is deprecated.",
							code: 6385,
							source: "ts",
							serverId: "typescript",
							range: {
								start: { line: i, character: 0 },
								end: { line: i, character: 9 },
							},
						},
					];
				return line.includes("BAD_CALL")
					? [
							{
								severity: 1,
								message: "Cannot find name 'BAD_CALL'.",
								code: 2304,
								source: "ts",
								serverId: "typescript",
								range: {
									start: { line: i, character: 0 },
									end: { line: i, character: 8 },
								},
							},
						]
					: [];
			}),
		touch: async (_file: string, content: string) => ({
			diags: lsp.diagnose(content),
		}),
	};
	/**
	 * shellcheck runs, by the bytes each read. Each hook is taken by the next
	 * run only: `onRun` runs after it read its bytes (a host write racing the
	 * capture), `settle` is awaited before it answers (other work landing
	 * while it is out), `copies` holds every run on a copy of the old text (the
	 * late answer), and `failNext` makes it exit 3 with no JSON (a run
	 * that reaches no verdict).
	 */
	const sh = {
		runs: [] as string[],
		onRun: undefined as ((file: string) => void) | undefined,
		settle: undefined as (() => Promise<void>) | undefined,
		failNext: false,
		copies: undefined as (() => Promise<void>) | undefined,
		/** Whether each golangci-lint run could start beside another. */
		parallel: [] as boolean[],
	};
	/**
	 * shellcheck's JSON for `text`: SC1072 on each `BAD_SH` line, and SC2154 on
	 * each line that reads `$VAR` while no line assigns `VAR=`, so an edit can
	 * cause an error at a line it never touched.
	 */
	function shellcheckJson(file: string, text: string) {
		const lines = text.split("\n");
		const assigned = lines.some((l) => l.startsWith("VAR="));
		const items = lines.flatMap((l, i) => {
			const at = { file, line: i + 1, endLine: i + 1, column: 1, endColumn: 2 };
			if (l.includes("BAD_SH"))
				return [
					{
						...at,
						level: "error",
						code: 1072,
						message: "Unexpected BAD_SH token",
					},
				];
			// #5910: a warning-level finding, which `--lens-warnings-as-errors`
			// promotes on an edited line.
			if (l.includes("WARN_SH"))
				return [
					{
						...at,
						level: "warning",
						code: 2086,
						message: "Double quote to prevent globbing and word splitting.",
					},
				];
			if (l.includes("INFO_SH"))
				return [
					{
						...at,
						level: "info",
						code: 2016,
						message: "Expressions don't expand in single quotes.",
					},
				];
			// #6636 r5: an unused value another tool restates.
			if (l.includes("XTOOL_SH"))
				return [
					{
						...at,
						level: "warning",
						code: 2086,
						message: "unused value XTOOL_SH.",
					},
				];
			// #6636 r4: two messages of one tool and rule at one place.
			if (l.includes("TWIN_SH"))
				return [
					{
						...at,
						level: "warning",
						code: 2086,
						message: "unused value TWIN_SH.",
					},
					{
						...at,
						level: "warning",
						code: 2086,
						message: "Double quote to prevent globbing and word splitting.",
					},
				];
			// #6636: a warning with a fix, for the fixable report.
			if (l.includes("FIX_SH"))
				return [
					{
						...at,
						level: "warning",
						code: 2006,
						message: "Use $(...) instead of legacy backticks.",
						fix: { replacements: [] },
					},
				];
			// #6636: a warning an edit of another line causes.
			if (l.includes("$LOOSE") && !lines.some((x) => x.startsWith("LOOSE=")))
				return [
					{
						...at,
						level: "warning",
						code: 2154,
						message: "LOOSE is referenced but not assigned.",
					},
				];
			if (l.includes("$VAR") && !assigned)
				return [
					{
						...at,
						level: "error",
						code: 2154,
						message: "VAR is referenced but not assigned.",
					},
				];
			return [];
		});
		return {
			stdout: JSON.stringify(items),
			stderr: "",
			status: items.length ? 1 : 0,
		};
	}
	/** A linter run that reports findings and still reaches no full verdict. */
	function partialLint(
		command: string,
		args: readonly string[],
		cwd: string,
	): { stdout: string; stderr: string; status: number } | undefined {
		const nodeFs = (
			process as unknown as {
				getBuiltinModule: (m: "node:fs") => typeof import("node:fs");
			}
		).getBuiltinModule("node:fs");
		const linesOf = (file: string) =>
			nodeFs.readFileSync(file, "utf8").split("\n");
		// golangci-lint: a compile error its package run cannot judge.
		if (/golangci-lint(\.exe)?$/i.test(command) && args[0] === "run") {
			sh.parallel.push(args.includes("--allow-parallel-runners"));
			const file = `${cwd}/main.go`;
			const Issues = linesOf(file).flatMap((line, i) => {
				const Text = line.includes("unused :=")
					? "declared and not used: unused"
					: line.includes("helper()")
						? "undefined: helper"
						: undefined;
				const Pos = { Filename: "main.go", Line: i + 1, Column: 2 };
				return Text
					? [{ FromLinter: "typecheck", Text, Severity: "error", Pos }]
					: [];
			});
			return { stdout: JSON.stringify({ Issues }), stderr: "", status: 1 };
		}
		return undefined;
	}
	const isDoubled = (c: string) =>
		/(^|[\\/])(shellcheck|golangci-lint)(\.exe)?$/i.test(c);
	function run(
		command: string,
		args: readonly string[] = [],
		options?: { cwd?: string },
	) {
		const partial = partialLint(command, args, options?.cwd ?? "");
		if (partial) return partial;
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
			const hook = sh.onRun;
			sh.onRun = undefined;
			hook?.(file);
			if (sh.failNext) {
				sh.failNext = false;
				return { stdout: "", stderr: "shellcheck: internal error", status: 3 };
			}
			return shellcheckJson(file, text);
		}
		// The fixture's `.git` is an empty directory, which real git answers with
		// "not a git repository" (the commit gate's staged-delta read, #5553).
		if (command === "git")
			return { stdout: "", stderr: "fatal: not a git repository", status: 128 };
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
	return { lsp, sh, isDoubled, run };
});

vi.mock("../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../clients/safe-spawn.js")>()),
	safeSpawn: boundary.run,
	safeSpawnAsync: async (
		command: string,
		args: readonly string[] = [],
		options?: { cwd?: string },
	) => {
		const result = boundary.run(command, args, options);
		if (!args.includes("--format")) return result;
		if (args.some((arg) => arg.includes("pi-lens-seed-")))
			await boundary.sh.copies?.();
		const settle = boundary.sh.settle;
		boundary.sh.settle = undefined;
		await settle?.();
		return result;
	},
	isCommandAvailableAsync: async (command: string) =>
		boundary.isDoubled(command),
	findCommandAsync: async (command: string) =>
		boundary.isDoubled(command) ? command : null,
}));

import extension from "../index.js";
import { resetDegradationLedger } from "../clients/degradation-ledger.js";
import {
	askLateAnswers,
	stopLateAnswers,
	capturePreEditLinterFindings,
	dispatchLintWithResult,
	resetDispatchBaselines,
} from "../clients/dispatch/integration.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../clients/latency-logger.js";
import { CacheManager } from "../clients/cache-manager.js";
import { withoutUnknownNotes } from "../clients/dispatch/earlier-look.js";
import { exportWidgetState } from "../clients/widget-state.js";
import {
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../clients/dispatch/collect-later-tier.js";
import biomeRunner from "../clients/dispatch/runners/biome-check.js";
import eslintRunner from "../clients/dispatch/runners/eslint.js";
import oxlintRunner from "../clients/dispatch/runners/oxlint.js";
import shellcheckRunner from "../clients/dispatch/runners/shellcheck.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "./clients/test-utils.js";
import { makeSessionStartEvent } from "./support/host-event-factory.js";
import { createPiMock, makeCtx } from "./support/pi-mock.js";
import { useGlobalConfig } from "./support/global-config.js";
import { installLspServiceDouble } from "./support/lsp-service-seam.js";
import {
	MAX_LATE_AUX_REARMS,
	markPendingAuxiliaryCoverage,
} from "../clients/lsp/pending-aux-coverage.js";
import { ageNow } from "../clients/dispatch/pre-edit-seed.js";
import { stampLineHashes } from "../clients/line-alignment.js";
import { settlePendingRunnerFindingsForTests } from "../clients/dispatch/pending-runner-findings.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";

const checkWrite = (file: string) =>
	dispatchLintWithResult(
		file,
		tmpDir,
		{ getFlag: () => undefined },
		undefined,
		undefined,
		{ writeIndex: 1 },
	);

/** Long enough for a late run that did not wait to start or to settle. */
async function fewReads(file: string): Promise<void> {
	for (let i = 0; i < 200; i++) await fs.promises.readFile(file);
}

/**
 * #4483: shellcheck was too slow for the capture of `s.target`, and the turn has
 * ended while the write's check still runs, until `checked`.
 */
async function tooSlow(
	s: { target: string },
	onAsked: () => Promise<void> = async () => {},
) {
	/** The next shellcheck run: `out` once it started, until `answer`. */
	const held = () => {
		let answer = (): void => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const out = new Promise<void>((running) => {
			boundary.sh.settle = () => {
				running();
				return answered;
			};
		});
		return { out, answer };
	};
	const controller = new AbortController();
	const old = held();
	const capture = capturePreEditLinterFindings(
		s.target,
		tmpDir,
		{ getFlag: () => undefined },
		{ isCurrent: () => true },
		controller.signal,
	);
	await old.out;
	controller.abort();
	const own = held();
	old.answer();
	expect(await capture).toEqual({ outcome: "discarded", reason: "aborted" });
	let asked = 0;
	boundary.sh.copies = async () => {
		asked += 1;
		await onAsked();
	};
	// The check can outlast the turn: a tool result waits 10 s for it.
	let checked = (): void => {};
	const pipeline = new Promise<void>((resolve) => {
		checked = resolve;
	});
	askLateAnswers(() => pipeline);
	return {
		held,
		checked,
		asked: () => asked,
		async write() {
			const written = checkWrite(s.target);
			await own.out;
			own.answer();
			return written;
		},
	};
}

// Recurrence prevented (#6790 review F6): each of these reads as "the linter
// answered about the old text, so this is new" or as "nobody was asked" when
// its condition in the capture is gone.
describe("a linter the capture got no verdict from", () => {
	const pi = { getFlag: () => undefined };
	const found = (runnerId: string, filePath: string) => ({
		status: "failed" as const,
		semantic: "blocking" as const,
		diagnostics: [
			{
				id: runnerId + ":SC1072:1",
				message: "Unexpected BAD_SH token",
				filePath,
				line: 1,
				column: 1,
				severity: "error" as const,
				semantic: "blocking" as const,
				tool: runnerId,
				runnerId,
				rule: "SC1072",
			},
		],
	});

	async function originAfter(
		capture: (file: string, root: string) => Promise<unknown>,
		reporter: typeof oxlintRunner,
		setUp: () => void,
	) {
		const env = setupTestEnvironment("pi-lens-4483-unknown-");
		resetDispatchBaselines();
		try {
			const file = path.join(env.tmpDir, "a.js");
			fs.writeFileSync(file, "BAD_SH\n");
			setUp();
			await capture(file, env.tmpDir);
			vi.restoreAllMocks();
			for (const runner of [eslintRunner, oxlintRunner, biomeRunner])
				vi.spyOn(runner, "run").mockResolvedValue(
					(runner === reporter
						? found(runner.id, file)
						: {
								status: "skipped",
								semantic: "none",
								diagnostics: [],
							}) as never,
				);
			const result = await dispatchLintWithResult(file, env.tmpDir, pi);
			return result.blockers.map((d) => d.originUnknown);
		} finally {
			vi.restoreAllMocks();
			resetDispatchBaselines();
			env.cleanup();
		}
	}
	const silent = (runner: typeof oxlintRunner) =>
		vi.spyOn(runner, "run").mockResolvedValue({
			status: "skipped",
			semantic: "none",
			diagnostics: [],
		} as never);

	// The fallback group ends at oxlint's clean answer, so biome never ran.
	it("counts a fallback linter that did not run as not answering", async () => {
		expect(
			await originAfter(
				(file, root) =>
					capturePreEditLinterFindings(file, root, pi, {
						isCurrent: () => true,
					}),
				biomeRunner,
				() => {
					silent(eslintRunner);
					vi.spyOn(oxlintRunner, "run").mockResolvedValue({
						status: "succeeded",
						semantic: "none",
						diagnostics: [],
					} as never);
					silent(biomeRunner);
				},
			),
		).toEqual(["no-answer"]);
	});

	const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
	it.for([
		["unreadable", false, async (): Promise<"unreadable"> => "unreadable"],
		[
			"copy-unwritable",
			true,
			async (): Promise<{ content: string }> => ({ content: "BAD_SH\n" }),
		],
	] as const)("asked but got no bytes (%s)", async (cell, context) => {
		const [skip, lock, before] = cell;
		context.skip(lock && !canLock);
		let dir = "";
		try {
			expect(
				await originAfter(
					async (file, root) => {
						dir = root;
						if (lock) fs.chmodSync(dir, 0o555);
						const outcome = await capturePreEditLinterFindings(
							file,
							root,
							pi,
							{ isCurrent: () => true },
							undefined,
							false,
							before,
						);
						if (lock) fs.chmodSync(dir, 0o755);
						expect(outcome).toEqual({ outcome: "skipped", reason: skip });
					},
					oxlintRunner,
					() => {},
				),
			).toEqual(["no-answer"]);
		} finally {
			if (lock && fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
		}
	});
});

let tmpDir = "";
const originalTestMode = process.env.PI_LENS_TEST_MODE;

beforeAll(() => {
	tmpDir = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-4483-witness-")),
	);
});
afterAll(() => removeTempDirSync(tmpDir));
beforeEach(async () => {
	// Always the double: with `enabled` off it supports no file, so no real
	// language server is ever spawned for the shell cells.
	await installLspServiceDouble({
		supportsLSP: () => boundary.lsp.enabled,
		hasLSP: async () => boundary.lsp.enabled,
		touchFile: boundary.lsp.touch,
	});
	// The cells together write more than one log file holds: a rotation in the
	// middle of a cell moved the row it reads into the backup (#6790, shuffled).
	clearLatencyLog();
	await flushLatencyLog();
	process.env.PI_LENS_TEST_MODE = "0";
	// Each cell is a separate session but shares this temporary project. A
	// blocker intentionally left by one cell must not become the next cell's
	// cross-session `turn-end-findings` record and make its commit probe fail
	// closed; production keeps that record until fresh evidence replaces it.
	new CacheManager(false).clearCache("turn-end-findings", tmpDir);
	boundary.lsp.enabled = false;
	boundary.sh.runs = [];
	boundary.sh.parallel = [];
	boundary.sh.onRun = undefined;
	boundary.sh.settle = undefined;
	boundary.sh.copies = undefined;
	boundary.sh.failNext = false;
});
afterEach(() => {
	if (originalTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
	else process.env.PI_LENS_TEST_MODE = originalTestMode;
});

const scrub = (s: string) =>
	s
		.replaceAll(tmpDir, "<PROJECT>")
		.replace(/·\s*\d+ms/g, "· <MS>ms")
		.trim();

const text = (r: unknown) =>
	scrub(
		(
			((r as { content?: Array<{ text?: string }> } | undefined)?.content ??
				[]) as Array<{ text?: string }>
		)
			.map((p) => p.text ?? "")
			.join("\n"),
	);

/** The latency rows naming `file` with `phase` (or `result`) `name`. */
async function rows(
	file: string,
	name: string,
): Promise<Array<{ result?: string; metadata?: Record<string, unknown> }>> {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	// A row whose write was torn cannot be the row this witness names: red
	// rather than read a shorter trace as the answer.
	expect(read.skipped).toBe(0);
	return read.rows
		.filter(
			(r) => r.filePath === file && (r.phase === name || r.result === name),
		)
		.map((r) => ({
			result: r.result as string | undefined,
			metadata: r.metadata as Record<string, unknown> | undefined,
		}));
}

/**
 * One host session over one file that exists before the session starts.
 * `config` is the global config over the lens-guard default.
 */
async function openSession(
	name: string,
	file: string,
	before: string,
	config: Record<string, unknown> = {},
) {
	const target = path.join(tmpDir, file);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, before);
	setGlobalConfig({ guard: { enabled: true }, ...config });
	const pi = createPiMock();
	extension(pi.asExtensionAPI());
	// #4733 r5: every event carries this session's id. A shutdown with no id
	// left the first cell holding the primary registration, so every later cell
	// ran as its secondary and inherited the first cell's inline blockers.
	const sessionId = `pi-lens-4483-${name}`;
	const ctx = () => makeCtx({ cwd: tmpDir, sessionId });
	await pi.emit("session_start", makeSessionStartEvent(), ctx());
	await pi.emit("turn_start", {}, ctx());
	let call = 0;
	const read = async (file = target) => {
		const id = `${name}-read-${++call}`;
		await pi.emit(
			"tool_call",
			{ toolName: "read", toolCallId: id, input: { path: file } },
			ctx(),
		);
		await pi.emit(
			"tool_result",
			{
				toolName: "read",
				toolCallId: id,
				input: { path: file },
				content: [{ type: "text", text: fs.readFileSync(file, "utf8") }],
			},
			ctx(),
		);
	};
	return {
		target,
		async preflight() {
			await read();
			return pi.emit(
				"tool_call",
				{
					toolName: "edit",
					toolCallId: `${name}-preflight-${++call}`,
					input: {
						path: target,
						edits: [{ oldText: "echo a", newText: "echo b" }],
					},
				},
				ctx(),
			);
		},
		/** A host `write` of the whole file: tool_call, the write, tool_result. */
		async write(content: string): Promise<string> {
			await read();
			const id = `${name}-write-${++call}`;
			const input = { path: target, content };
			const verdict = (await pi.emit(
				"tool_call",
				{ toolName: "write", toolCallId: id, input },
				ctx(),
			)) as { block?: boolean } | undefined;
			expect(verdict?.block).not.toBe(true);
			fs.writeFileSync(target, content);
			return text(
				await pi.emit(
					"tool_result",
					{
						toolName: "write",
						toolCallId: id,
						input,
						content: [{ type: "text", text: "wrote" }],
					},
					ctx(),
				),
			);
		},
		/** A host `write` that creates the file: no read comes first. */
		async create(id: string, input: { path: string; content: string }) {
			await pi.emit(
				"tool_call",
				{ toolName: "write", toolCallId: id, input },
				ctx(),
			);
			fs.writeFileSync(input.path, input.content);
			await pi.emit(
				"tool_result",
				{
					toolName: "write",
					toolCallId: id,
					input,
					content: [{ type: "text", text: "wrote" }],
				},
				ctx(),
			);
		},
		/** A host `edit` replacing `oldText` with `newText`, once. */
		async edit(
			oldText: string,
			newText: string,
			file = target,
		): Promise<string> {
			await read(file);
			const id = `${name}-edit-${++call}`;
			const input = { path: file, edits: [{ oldText, newText }] };
			const verdict = (await pi.emit(
				"tool_call",
				{ toolName: "edit", toolCallId: id, input },
				ctx(),
			)) as { block?: boolean } | undefined;
			expect(verdict?.block).not.toBe(true);
			const old = fs.readFileSync(file, "utf8");
			const at = old.indexOf(oldText);
			expect(at).toBeGreaterThanOrEqual(0);
			const next = old.slice(0, at) + newText + old.slice(at + oldText.length);
			fs.writeFileSync(file, next);
			const firstLine = old.slice(0, at).split("\n").length;
			const changed = newText
				.split("\n")
				.map((l, i) => `+${firstLine + i} ${l}`);
			return text(
				await pi.emit(
					"tool_result",
					{
						toolName: "edit",
						toolCallId: id,
						input,
						details: { diff: changed.join("\n") },
						content: [{ type: "text", text: "edited" }],
					},
					ctx(),
				),
			);
		},
		/** A compaction took the tool results away, and left the messages. */
		forgetToolResults: () => pi.forgetToolResults(),
		/** `turn_end` once every deferred run settled: what it persists. */
		async turnEnd(): Promise<string> {
			await settlePendingRunnerFindingsForTests();
			await pi.emit("turn_end", {}, ctx());
			const record = new CacheManager(false).readCache<{ content?: string }>(
				"turn-end-findings",
				tmpDir,
			);
			return scrub(record?.data.content ?? "");
		},
		/** The last event of an agent run: the entry it adds, if any. */
		async idle(): Promise<string> {
			const result = (await pi.emit(
				"agent_before_settle",
				{ type: "agent_before_settle", outcome: "completed", entries: [] },
				ctx(),
			)) as { entries?: Array<{ content: string }> } | undefined;
			return scrub(result?.entries?.map((e) => e.content).join("\n") ?? "");
		},
		async commitBlocked(): Promise<boolean> {
			const v = ((await pi.emit(
				"tool_call",
				{ toolName: "bash", input: { command: 'git commit -m "wip"' } },
				ctx(),
			)) ?? {}) as { block?: boolean };
			return v.block === true;
		},
		async toolCall(toolName: string, input: Record<string, unknown>) {
			return pi.emit(
				"tool_call",
				{
					toolName,
					toolCallId: `${name}-tool-${++call}`,
					input,
				},
				ctx(),
			);
		},
		async end(): Promise<void> {
			await pi.emit("turn_end", {}, ctx());
			// Cells are independent host sessions. Shut this one down so a cell
			// that intentionally leaves a blocker cannot keep the shared runtime's
			// commit-gate latch armed for the next shuffled cell.
			await pi.emit(
				"session_shutdown",
				{ type: "session_shutdown", reason: "quit" },
				ctx(),
			);
		},
	};
}

/** The block for errors the file already held, its first row on `line`. */
const alreadyThere = (line: string) =>
	new RegExp(
		"already in \\S+ before this session's first edit[^\\n]*\\n {2}L" +
			line +
			": ",
	);

const OLD_ERROR = "#!/bin/sh\nBAD_SH\necho a\n";

const setGlobalConfig = useGlobalConfig();

/**
 * #6625: `requirePreExistingFixes` from the global config reaches the on-edit
 * block. Recurrence it prevents: a user who scoped old debt out of the task is
 * still told to fix it.
 */
describe("#6625 requirePreExistingFixes on the edit", () => {
	it.each([
		["asks for the fix by default", {}, true],
		[
			"lists the old error without asking when the setting is false",
			{ contextInjection: { requirePreExistingFixes: false } },
			false,
		],
	])("%s", async (_name, config, asks) => {
		const s = await openSession(
			`q${asks ? 1 : 2}`,
			"scripts/q.sh",
			OLD_ERROR,
			config,
		);
		const first = await s.edit("echo a", "echo b");
		expect(first).toMatch(alreadyThere("2"));
		expect(first).toContain("BAD_SH");
		expect(first.includes("Fix it too")).toBe(asks);
		const repeat = await s.edit("echo b", "echo c");
		expect(repeat).toContain("The same 1 error as before is still in");
		expect(repeat.includes("fix it too")).toBe(asks);
		await s.end();
	});
});

describe("#4483 witness: a linter blocks on the delta at a file's first write", () => {
	it("does not stop on a linter error the file had before its first edit (acceptance 1)", async () => {
		const s = await openSession("a1", "scripts/a1.sh", OLD_ERROR);
		const out = await s.edit("echo a", "echo b");
		expect(out).not.toContain("🔴 STOP");
		expect(out).not.toMatch(/clean/);
		expect(out).toMatch(
			/1 error was already in scripts\/a1\.sh before this session's first edit\. Fix it too; it does not block\.\n {2}L2: \[SC1072\] Unexpected BAD_SH token/,
		);
		expect(await s.commitBlocked()).toBe(false);
		// The capture read the bytes before the edit; the record says so.
		expect(boundary.sh.runs[0]).toBe(OLD_ERROR);
		const [capture] = await rows(s.target, "pre_edit_capture");
		expect(capture?.result).toBe("seeded");
		expect(capture?.metadata).toMatchObject({
			seeded: 1,
			runners: "shellcheck",
		});
		const dispatched = await rows(s.target, "dispatch_complete");
		expect(dispatched.at(-1)?.metadata).toMatchObject({
			preEditSeed: true,
			preExisting: 1,
			blockers: 0,
		});
		await s.end();
	});

	it("stops on a linter error the first edit caused at a line it did not change (acceptance 2)", async () => {
		const s = await openSession(
			"a2",
			"scripts/a2.sh",
			"#!/bin/sh\nVAR=1\necho $VAR\n",
		);
		const out = await s.edit("VAR=1", "OTHER=1");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain("L3: [SC2154] VAR is referenced but not assigned.");
		expect(out).not.toMatch(/already in|as before/);
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("OTHER=1", "VAR=1");
		await s.end();
	});

	it("does not stop on an old linter error moved by a whole-file write (acceptance 3)", async () => {
		const s = await openSession("a3", "scripts/a3.sh", OLD_ERROR);
		const out = await s.write("#!/bin/sh\necho first\nBAD_SH\necho a\n");
		expect(out).not.toContain("🔴 STOP");
		expect(out).toMatch(alreadyThere("3"));
		expect(await s.commitBlocked()).toBe(false);
		await s.end();
	});

	it("stops on the error a whole-file write caused and not on the old one beside it (acceptance 3 and 2)", async () => {
		const s = await openSession(
			"a32",
			"scripts/a32.sh",
			"#!/bin/sh\nBAD_SH\nVAR=1\necho $VAR\n",
		);
		const out = await s.write("#!/bin/sh\n# header\nBAD_SH\necho $VAR\n");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain("L4: [SC2154]");
		expect(out.split("already in")[0]).not.toContain("[SC1072]");
		expect(out).toMatch(alreadyThere("3"));
		expect(await s.commitBlocked()).toBe(true);
		await s.write("#!/bin/sh\nBAD_SH\nVAR=1\necho $VAR\n");
		await s.end();
	});

	it("still stops on a language-server error the file had before its first edit (acceptance 5)", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"a5",
			"src/a5.ts",
			"const a = 1;\nBAD_CALL();\nconst b = 2;\n",
		);
		const out = await s.edit("const b = 2;", "const b = 3;");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain("L2:");
		expect(out).not.toMatch(/already in|as before/);
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("BAD_CALL();\n", "");
		await s.end();
	});

	it("keeps an old linter error pre-existing on the second write, never as still unfixed", async () => {
		const s = await openSession("c6", "scripts/c6.sh", OLD_ERROR);
		await s.edit("echo a", "echo b");
		const runsAfterFirst = boundary.sh.runs.length;
		const out = await s.edit("echo b", "echo c");
		// Only the first write pays for a capture: the second runs the linter
		// once, for its own dispatch, and writes no capture record.
		expect(boundary.sh.runs.length).toBe(runsAfterFirst + 1);
		expect(await rows(s.target, "pre_edit_capture")).toHaveLength(1);
		expect(out).not.toContain("🔴 STOP");
		expect(out).not.toMatch(/Still unfixed/);
		// The first write named it and its line (#6599).
		expect(out).toMatch(/The same 1 error as before is still in/);
		expect(await s.commitBlocked()).toBe(false);
		await s.end();
	});

	it("stops on an old linter error the agent fixed and then wrote back", async () => {
		const s = await openSession("c7", "scripts/c7.sh", OLD_ERROR);
		await s.edit("echo a", "echo b");
		const fixed = await s.edit("BAD_SH", "echo ok");
		expect(fixed).not.toMatch(/already in|as before|STOP/);
		const back = await s.edit("echo ok", "BAD_SH");
		expect(back).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(back).toContain("L2: [SC1072]");
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("BAD_SH", "echo ok");
		await s.end();
	});

	it("stops on a second copy of an old linter error the first edit wrote", async () => {
		const s = await openSession("c12", "scripts/c12.sh", OLD_ERROR);
		const out = await s.edit("echo a", "BAD_SH");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toMatch(alreadyThere("(2|3)"));
		expect(await s.commitBlocked()).toBe(true);
		await s.write("#!/bin/sh\necho a\n");
		await s.end();
	});

	it("stops on an old linter error whose line the first edit changed", async () => {
		const s = await openSession("c13", "scripts/c13.sh", OLD_ERROR);
		const out = await s.edit("BAD_SH", "BAD_SH # still");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain("L2: [SC1072]");
		expect(out).not.toMatch(/already in|as before/);
		await s.write("#!/bin/sh\necho a\n");
		await s.end();
	});

	it("seeds nothing when the file changed while the capture ran, and asks again about the first text", async () => {
		const s = await openSession("c9", "scripts/c9.sh", OLD_ERROR);
		// Another writer lands while the capture's run is still out: the state
		// a capture the tool_call bound abandoned meets when it settles.
		boundary.sh.onRun = (file) =>
			fs.writeFileSync(file, "#!/bin/sh\nBAD_SH\necho a # raced\n");
		let answer!: () => void;
		const started = new Promise<void>((running) => {
			boundary.sh.copies = () =>
				new Promise<void>((resolve) => {
					answer = resolve;
					running();
				});
		});
		const out = await s.edit("echo a", "echo b");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain("L2: [SC1072]");
		const [capture] = await rows(s.target, "pre_edit_capture");
		expect(capture?.result).toBe("discarded");
		expect(capture?.metadata).toMatchObject({ reason: "bytes-changed" });
		expect(await s.commitBlocked()).toBe(true);
		askLateAnswers(async () => {});
		await started;
		answer();
		await expect
			.poll(() => rows(s.target, "pre_edit_late_answer"))
			.toEqual([
				{ result: "answered", metadata: expect.objectContaining({ old: 0 }) },
			]);
		// shellcheck may follow a `source` line, so its late answer names no error old.
		expect(await s.commitBlocked()).toBe(true);
		await s.write("#!/bin/sh\necho b\n");
		await s.end();
	});

	it("seeds nothing when the session that started the capture was replaced while it ran", async () => {
		const s = await openSession("c15", "scripts/c15.sh", OLD_ERROR);
		// A capture the tool_call bound abandoned that settles after the next
		// session_start: its session generation is no longer current.
		const outcome = await capturePreEditLinterFindings(
			s.target,
			tmpDir,
			{ getFlag: () => undefined },
			{ isCurrent: () => false },
		);
		expect(outcome).toEqual({
			outcome: "discarded",
			reason: "session-replaced",
		});
		expect(boundary.sh.runs).toEqual([OLD_ERROR]);
		// Its run read bytes the host is about to replace: the widget's runner
		// state never shows it.
		const shown = exportWidgetState().files.filter((f) =>
			f.filePath.endsWith("c15.sh"),
		);
		expect(shown.flatMap((f) => f.runners)).toEqual([]);
		await s.end();
	});

	it("seeds nothing when the file's first dispatch landed while the capture ran", async () => {
		const s = await openSession("c5", "scripts/c5.sh", OLD_ERROR);
		const pi = { getFlag: () => undefined };
		// The file's own dispatch records its delta baseline while the capture's
		// run is out and the bytes are unchanged (a no-op write, or a capture the
		// bound abandoned that settles late): the seed would arrive after the
		// file's first dispatch.
		boundary.sh.settle = async () => {
			await dispatchLintWithResult(s.target, tmpDir, pi);
		};
		const outcome = await capturePreEditLinterFindings(s.target, tmpDir, pi, {
			isCurrent: () => true,
		});
		expect(outcome).toEqual({
			outcome: "discarded",
			reason: "already-dispatched",
		});
		await s.end();
	});

	it("does not run a linter the observed tier moved off the write path at tool_call", async () => {
		const s = await openSession("c14", "scripts/c14.sh", OLD_ERROR);
		// shellcheck took longer than the collect-later threshold in this
		// project: the tool_call must not wait for it either.
		observeRunnerLatency({
			projectRoot: tmpDir,
			runnerId: "shellcheck",
			durationMs: 6_000,
		});
		try {
			await s.edit("echo a", "echo b");
			const [capture] = await rows(s.target, "pre_edit_capture");
			expect(capture?.result).toBe("skipped");
			expect(capture?.metadata).toMatchObject({ reason: "no-linter" });
			expect(boundary.sh.runs).not.toContain(OLD_ERROR);
			// Nobody asked it about the old text: its answer reads as it always did.
			const end = await s.turnEnd();
			expect(end).toContain("SC1072");
			expect(end).not.toContain("does not know whether");
		} finally {
			resetObservedRunnerLatency();
			await s.end();
		}
	});

	it("abandons at 500 ms and aborts its capture signal", async () => {
		// #4543: foreground bounds must cancel the actual runner work.
		resetDegradationLedger();
		await flushLatencyLog();
		const priorRecords = fs.existsSync(getLatencyLogPath())
			? fs
					.readFileSync(getLatencyLogPath(), "utf8")
					.split("\n")
					.filter((line) => line.includes('"pre-edit-capture-incomplete"'))
					.length
			: 0;
		const s = await openSession(
			"deadline-r2",
			"scripts/deadline-r2.sh",
			OLD_ERROR,
		);
		const { spawnAbortScope } = await import("../clients/safe-spawn.js");
		let signal: AbortSignal | undefined;
		let release: (() => void) | undefined;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		boundary.sh.settle = () =>
			new Promise<void>((resolve) => {
				release = resolve;
				signal = spawnAbortScope.getStore();
				signal?.addEventListener("abort", () => resolve(), { once: true });
				entered();
			});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let finished = false;
			const call = s.preflight().then(() => {
				finished = true;
			});
			await started;
			await vi.advanceTimersByTimeAsync(499);
			expect(finished).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await call;
			expect(signal?.aborted).toBe(true);
		} finally {
			release?.();
			vi.useRealTimers();
		}
		const [capture] = await rows(s.target, "pre_edit_capture");
		expect(capture?.result).toBe("abandoned");
		expect(
			fs
				.readFileSync(getLatencyLogPath(), "utf8")
				.split("\n")
				.filter((line) => line.includes('"pre-edit-capture-incomplete"')),
		).toHaveLength(priorRecords + 1);
		// Pin the raw measuring run behind this budget (12/14 seeded).
		const measured = JSON.parse(
			fs.readFileSync(
				new URL("./fixtures/pre-edit-capture/500ms.json", import.meta.url),
				"utf8",
			),
		);
		expect(
			measured.filter(
				(row: { capture: { result: string } }) =>
					row.capture.result === "seeded",
			),
		).toHaveLength(12);
		expect(
			new Set(
				measured.map(
					(row: { capture: { budgetMs: number } }) => row.capture.budgetMs,
				),
			),
		).toEqual(new Set([capture?.metadata?.budgetMs]));
		await s.end();
	});

	it("bounds distinct captures and refuses a seed after cancellation", async () => {
		// #4543 M1: distinct abandoned files must not retain unlimited children.
		resetDegradationLedger();
		await flushLatencyLog();
		const priorRecords = fs.existsSync(getLatencyLogPath())
			? fs
					.readFileSync(getLatencyLogPath(), "utf8")
					.split("\n")
					.filter((line) => line.includes('"pre-edit-capture-incomplete"'))
					.length
			: 0;
		const s = await openSession("r2", "scripts/r2.sh", OLD_ERROR);
		const releases: (() => void)[] = [];
		const pending: Promise<unknown>[] = [];
		const controllers: AbortController[] = [];
		try {
			for (let i = 0; i < 4; i++) {
				const file = path.join(tmpDir, `r2-${i}.sh`);
				fs.writeFileSync(file, OLD_ERROR);
				let entered!: () => void;
				const started = new Promise<void>((resolve) => {
					entered = resolve;
				});
				boundary.sh.settle = () =>
					new Promise<void>((resolve) => {
						releases.push(resolve);
						entered();
					});
				const controller = new AbortController();
				controllers.push(controller);
				pending.push(
					capturePreEditLinterFindings(
						file,
						tmpDir,
						{ getFlag: () => undefined },
						{ isCurrent: () => true },
						controller.signal,
					),
				);
				await started;
			}
			const fifth = await capturePreEditLinterFindings(
				s.target,
				tmpDir,
				{ getFlag: () => undefined },
				{ isCurrent: () => true },
			);
			expect(fifth).toEqual({ outcome: "skipped", reason: "capacity" });
			await capturePreEditLinterFindings(
				s.target,
				tmpDir,
				{ getFlag: () => undefined },
				{ isCurrent: () => true },
			);
			await flushLatencyLog();
			const records = fs
				.readFileSync(getLatencyLogPath(), "utf8")
				.split("\n")
				.filter((line) => line.includes('"pre-edit-capture-incomplete"'));
			expect(records).toHaveLength(priorRecords + 1);
			controllers.forEach((c) => c.abort());
		} finally {
			releases.forEach((release) => release());
		}
		expect(await Promise.all(pending)).toEqual(
			Array.from({ length: 4 }, () => ({
				outcome: "discarded",
				reason: "aborted",
			})),
		);
		await s.end();
	});

	it("discards a late completion after the first-write capture signal aborts", async () => {
		// #4543 recurrence: `if (captureSignal.aborted)` -> `if (false)` survived
		// because the abandonment witness only proved that the caller stopped
		// waiting; it did not let a signal-ignoring runner complete and inspect
		// the real store after that completion.
		const s = await openSession(
			"late-abort-r3",
			"scripts/late-abort-r3.sh",
			OLD_ERROR,
		);
		const controller = new AbortController();
		let release!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		boundary.sh.settle = () =>
			new Promise<void>((resolve) => {
				release = resolve;
				entered();
			});

		const capture = capturePreEditLinterFindings(
			s.target,
			tmpDir,
			{ getFlag: () => undefined },
			{ isCurrent: () => true },
			controller.signal,
		);
		await started;
		// Only the late answer may settle the age, and it never comes here.
		let answer = (): void => {};
		const late = new Promise<void>((resolve) => {
			answer = resolve;
		});
		boundary.sh.copies = () => late;
		controller.abort();
		release();
		expect(await capture).toEqual({ outcome: "discarded", reason: "aborted" });

		// Observe the production FactStore through dispatch: an installed seed
		// would turn this old blocker into pre-existing and leave no blocker.
		const result = await dispatchLintWithResult(s.target, tmpDir, {
			getFlag: () => undefined,
		});
		expect(result.blockers).toHaveLength(1);
		answer();
		await s.end();
	});

	// The recurrence (#4483): a write whose check outlasted its 10 s bound left
	// no baseline, so the next write's capture read the agent's own text and told
	// the agent's own error as older than the session.
	it("never takes an edited file's text for its old one", async () => {
		const clean = "#!/bin/sh\necho a\n";
		const s = await openSession("twice", "scripts/twice.sh", clean);
		const pi = { getFlag: () => undefined };
		const current = { isCurrent: () => true };
		let answer = (): void => {};
		const late = new Promise<void>((resolve) => {
			answer = resolve;
		});
		boundary.sh.copies = () => late;
		const controller = new AbortController();
		boundary.sh.settle = async () => controller.abort();
		expect(
			await capturePreEditLinterFindings(
				s.target,
				tmpDir,
				pi,
				current,
				controller.signal,
			),
		).toEqual({ outcome: "discarded", reason: "aborted" });
		fs.writeFileSync(s.target, OLD_ERROR);
		expect(
			await capturePreEditLinterFindings(s.target, tmpDir, pi, current),
		).toEqual({ outcome: "skipped", reason: "already-dispatched" });
		const result = await dispatchLintWithResult(s.target, tmpDir, pi);
		expect(result.blockers).toHaveLength(1);
		answer();
		await s.end();
	});

	// Seen under load: the write's own check starts in the moment the bound
	// lapses, and a linter in flight reads as `collect-later`. The late run then
	// left out the very linter that owed the answer, and its error stayed of
	// unknown age.
	it.for(["its own check was slow", "another file's check runs it"])(
		"asks the slow linter again once the write's own check has run it (%s)",
		async (now) => {
			const s = await openSession("beside", "scripts/beside.sh", OLD_ERROR);
			const { write, held, checked, asked } = await tooSlow(s);
			await write();
			if (now === "its own check was slow") {
				// Past 5 s a linter leaves the write path; the question stays.
				onTestFinished(resetObservedRunnerLatency);
				observeRunnerLatency({
					projectRoot: tmpDir,
					runnerId: "shellcheck",
					durationMs: 6_000,
				});
				await fewReads(s.target);
				expect(asked()).toBe(0);
				checked();
			} else {
				const beside = held();
				const other = path.join(path.dirname(s.target), "other.sh");
				fs.writeFileSync(other, OLD_ERROR);
				const otherWrite = checkWrite(other);
				await beside.out;
				checked();
				await fewReads(s.target);
				expect(asked()).toBe(0);
				beside.answer();
				await otherWrite;
			}
			await expect
				.poll(() => rows(s.target, "pre_edit_late_answer"))
				.toEqual([
					{
						result: "answered",
						metadata: expect.objectContaining({
							runners: expect.stringContaining("shellcheck"),
						}),
					},
				]);
			await s.end();
		},
	);

	// Recurrence prevented (#4483): a copy of the old text written for a session
	// that is gone, or its answer taken for the next session's.
	it.for(["waits", "runs"])(
		"asks and settles nothing for a session that ended while it %s",
		async (at) => {
			const s = await openSession(
				`ended-${at}`,
				`scripts/ended-${at}.sh`,
				OLD_ERROR,
			);
			const { write, checked, asked } = await tooSlow(s, async () => {
				if (at === "runs") stopLateAnswers();
			});
			const { blockers } = await write();
			if (at === "waits") stopLateAnswers();
			// A copy written after the end stays if the host exits at that moment.
			const written = new Set<string | null>();
			const watcher = fs.watch(path.dirname(s.target), (_, name) =>
				written.add(name),
			);
			onTestFinished(() => watcher.close());
			checked();
			if (at === "runs") await expect.poll(asked).toBe(1);
			await fewReads(s.target);
			expect(asked()).toBe(at === "runs" ? 1 : 0);
			if (at === "waits") expect([...written]).toEqual([]);
			expect(blockers.map((d) => d.originUnknown)).toEqual(["no-answer"]);
			const stored = stampLineHashes(blockers, OLD_ERROR, () => true);
			const { sessionFacts } =
				await import("../clients/dispatch/session-facts.js");
			expect(ageNow(sessionFacts, s.target, stored)).toBeUndefined();
			await s.end();
		},
	);

	// A late answer releases a hold, so it may only judge the old text itself.
	it.for([
		// The bound lapsed before the capture read a byte (a cold start): by then
		// the file can hold the agent's text.
		["read after the bound lapsed", true, Buffer.from(OLD_ERROR)],
		// The copy is written as UTF-8, so it would not hold these bytes.
		[
			"that is not UTF-8",
			false,
			Buffer.concat([Buffer.from(OLD_ERROR), Buffer.from([0x23, 0xe9, 0x0a])]),
		],
	] as const)(
		"asks nobody again about text %s",
		async ([name, lapsed, text]) => {
			const s = await openSession(
				`again-${lapsed}`,
				`scripts/again-${lapsed}.sh`,
				OLD_ERROR,
			);
			fs.writeFileSync(s.target, text);
			const controller = new AbortController();
			if (lapsed) controller.abort();
			boundary.sh.settle = async () => controller.abort();
			let copies = 0;
			boundary.sh.copies = async () => {
				copies += 1;
			};
			expect(
				await capturePreEditLinterFindings(
					s.target,
					tmpDir,
					{ getFlag: () => undefined },
					{ isCurrent: () => true },
					controller.signal,
				),
				name,
			).toEqual({ outcome: "discarded", reason: "aborted" });
			boundary.sh.settle = undefined;
			await dispatchLintWithResult(s.target, tmpDir, {
				getFlag: () => undefined,
			});
			askLateAnswers(async () => {});
			// A run on a copy would have started and answered before this one ends.
			await dispatchLintWithResult(s.target, tmpDir, {
				getFlag: () => undefined,
			});
			await new Promise((resolve) => setImmediate(resolve));
			expect(copies).toBe(0);
			expect(
				(await rows(s.target, "pre_edit_late_answer")).map((r) => r.result),
			).toEqual(name === "that is not UTF-8" ? ["not-utf8"] : []);
			await s.end();
		},
	);

	it("session reset cancels held captures before their unchanged bytes can seed", async () => {
		// #4543: clearing the facts alone let old work install into the new session.
		const s = await openSession("reset-r2", "scripts/reset-r2.sh", OLD_ERROR);
		let release!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		boundary.sh.settle = () =>
			new Promise<void>((resolve) => {
				release = resolve;
				entered();
			});
		const capture = capturePreEditLinterFindings(
			s.target,
			tmpDir,
			{ getFlag: () => undefined },
			{ isCurrent: () => true },
		);
		await started;
		resetDispatchBaselines();
		release();
		expect(await capture).toEqual({ outcome: "discarded", reason: "aborted" });
		expect(
			await capturePreEditLinterFindings(
				s.target,
				tmpDir,
				{ getFlag: () => undefined },
				{ isCurrent: () => true },
			),
		).toMatchObject({ outcome: "seeded", seeded: 1 });
		await s.end();
	});

	it("starts no second capture of a file while one is still running", async () => {
		const s = await openSession("c10", "scripts/c10.sh", OLD_ERROR);
		const pi = { getFlag: () => undefined };
		const current = { isCurrent: () => true };
		let release: () => void = () => {};
		let started: () => void = () => {};
		const running = new Promise<void>((resolve) => {
			started = resolve;
		});
		// The first capture's linter run is still out: the state a capture the
		// tool_call bound abandoned leaves for the file's next write.
		boundary.sh.settle = () =>
			new Promise<void>((resolve) => {
				release = resolve;
				started();
			});
		const first = capturePreEditLinterFindings(s.target, tmpDir, pi, current);
		await running;
		const second = await capturePreEditLinterFindings(
			s.target,
			tmpDir,
			pi,
			current,
		);
		expect(second).toEqual({ outcome: "skipped", reason: "in-flight" });
		expect(boundary.sh.runs).toHaveLength(1);
		release();
		expect(await first).toMatchObject({ outcome: "seeded", seeded: 1 });
		await s.end();
	});

	it("keeps an old linter error pre-existing across a write where its linter reached no verdict", async () => {
		const s = await openSession("c8", "scripts/c8.sh", OLD_ERROR);
		await s.edit("echo a", "echo b");
		boundary.sh.failNext = true;
		await s.edit("echo b", "echo c");
		const out = await s.edit("echo c", "echo d");
		expect(out).not.toContain("🔴 STOP");
		// The first write named it and its line (#6599).
		expect(out).toMatch(/The same 1 error as before is still in/);
		await s.end();
	});

	it("keeps another session's saved section for a linter blocker the seed calls pre-existing (#4733 r5 G3)", async () => {
		// RECURRENCE GUARDED: #4733 r5 G3. The seed re-classified a blocker the
		// linter still reports as pre-existing, the write then read as a whole-file
		// clean verdict, and another session's saved section for that blocker left
		// the record: the commit ran on a blocker shellcheck still reported.
		const s = await openSession("g3", "scripts/g3.sh", OLD_ERROR);
		const section = `${s.target}: 🔴 STOP — 1 issue(s) must be fixed:\n  L2: [shellcheck] SC1072`;
		new CacheManager(false).writeCache(
			"turn-end-findings",
			{
				content: section,
				blockerContent: section,
				blockingFiles: [s.target],
				hasBlockers: true,
				affectedFiles: [s.target],
				sessionId: "an-earlier-session",
				projectSeqStart: 0,
				projectSeqEnd: 0,
				fileSeqByPath: {},
				fileContentHashes: {},
				consumed: true,
			},
			tmpDir,
		);
		const out = await s.edit("echo a", "echo b");
		expect(out).toMatch(alreadyThere("2"));
		expect(
			new CacheManager(false).readCache<{ blockerContent?: string }>(
				"turn-end-findings",
				tmpDir,
				Number.POSITIVE_INFINITY,
			)?.data?.blockerContent ?? "",
		).toContain(section);
		expect(await s.commitBlocked()).toBe(true);
		await s.end();
	});

	it("keeps a recorded blocker recorded when a later seed finds the same error", async () => {
		const s = await openSession("c18", "scripts/c18.sh", "#!/bin/sh\necho a\n");
		const first = await s.edit("echo a", "BAD_SH");
		expect(first).toContain("🔴 STOP");
		expect(await s.commitBlocked()).toBe(true);
		// The delta baseline is gone while the inline record holds the blocker:
		// the state a baseline evicted from the bounded session facts (and its
		// tombstone with it) leaves. The next write captures a seed again.
		resetDispatchBaselines();
		const out = await s.edit("#!/bin/sh", "#!/bin/sh -e");
		expect(out).not.toMatch(/already in|as before/);
		expect(out).toMatch(/Still unfixed: 1 blocker reported earlier \(L2\b/);
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("BAD_SH", "echo a");
		await s.end();
	});
});

/**
 * #6418 witness: the pi adapter's `tool_call` handler builds `getFlag` as
 * `(name, filePath) => getLensFlag(name, filePath)`. Dropping the forwarded
 * path there makes the pre-edit capture's flag reads resolve at the root, so a
 * nested project's `astGrep.enabled=false` no longer retires the auxiliary for
 * its own file. The ast-grep napi substitute logs one phase row per substitute
 * run: the root file (default enabled) has it, the nested disabled file must
 * not, and the nested read is the only witness that separates the two paths.
 */
describe("#6418 witness: the adapter's tool_call getFlag forwards the target file", () => {
	it("resolves a nested project's auxiliary switch through the adapter getFlag", async () => {
		const { loadDispatchIntegration } =
			await import("../clients/dispatch/lazy.js");
		const { loadSg } =
			await import("../clients/dispatch/runners/ast-grep-napi.js");
		await loadDispatchIntegration();
		await loadSg();
		await installLspServiceDouble({
			supportsLSP: () => boundary.lsp.enabled,
			hasLSP: async () => boundary.lsp.enabled,
			touchFile: boundary.lsp.touch,
			hasServerPublishedForFileRoot: async () => false,
		});
		const s = await openSession(
			"flag-6418",
			"flag-6418/root.html",
			"<p>root</p>\n",
		);
		const dir = path.join(tmpDir, "flag-6418");
		const pkg = path.join(dir, "pkg");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(
			path.join(pkg, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		const nestedFile = path.join(pkg, "nested.html");
		fs.writeFileSync(nestedFile, "<p>nested</p>\n");
		try {
			const rootFile = s.target;
			resetObservedRunnerLatency();
			await s.toolCall("ast_grep_replace", {
				apply: true,
				paths: [rootFile],
			});
			resetObservedRunnerLatency();
			await s.toolCall("ast_grep_replace", {
				apply: true,
				paths: [nestedFile],
			});
			expect(
				(await rows(rootFile, "astgrep_napi_substitute_floor")).length,
			).toBeGreaterThan(0);
			expect(await rows(nestedFile, "astgrep_napi_substitute_floor")).toEqual(
				[],
			);
		} finally {
			await s.end();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

/**
 * #5910 review: under `--lens-warnings-as-errors` a linter warning on the
 * edited line of a file's first write is judged as #4483 judges a linter
 * error there. The capture reads the bytes before the edit with the same
 * toggle, so the seed holds the warning that line already had.
 */
describe("#5910 witness: a first write's pre-existing linter warning", () => {
	const WARNINGS_AS_ERRORS = { warningsAsErrors: { enabled: true } };

	// The edit's span covers the warning's line, whose text it left as it was:
	// a host edit names every line of its new text.
	it("keeps a warning a line in the edit's span had before the first edit advisory", async () => {
		const s = await openSession(
			"w1",
			"scripts/w1.sh",
			"#!/bin/sh\necho a\necho c WARN_SH\necho INFO_SH\n",
			WARNINGS_AS_ERRORS,
		);
		const out = await s.edit(
			"echo a\necho c WARN_SH",
			"echo b\necho c WARN_SH",
		);
		expect(out).not.toContain("🔴 STOP");
		expect(out).toMatch(alreadyThere("3"));
		expect(await s.commitBlocked()).toBe(false);
		// The warning is seeded; the info finding, never promoted, is not.
		const [capture] = await rows(s.target, "pre_edit_capture");
		expect(capture?.metadata).toMatchObject({ seeded: 1 });
		await s.end();
	});

	it("seeds no warning while the toggle is off", async () => {
		const s = await openSession(
			"w4",
			"scripts/w4.sh",
			"#!/bin/sh\necho a\necho c WARN_SH\n",
		);
		const out = await s.edit(
			"echo a\necho c WARN_SH",
			"echo b\necho c WARN_SH",
		);
		expect(out).not.toContain("🔴 STOP");
		const [capture] = await rows(s.target, "pre_edit_capture");
		expect(capture?.result).toBe("seeded");
		expect(capture?.metadata).toMatchObject({ seeded: 0 });
		await s.end();
	});

	// #4483 judges a rewritten line as the agent's, so the seed cannot excuse
	// a warning on it: its text is not the text the capture read.
	it("blocks a warning on a line the first edit rewrote", async () => {
		const s = await openSession(
			"w3",
			"scripts/w3.sh",
			"#!/bin/sh\necho a WARN_SH\n",
			WARNINGS_AS_ERRORS,
		);
		const out = await s.edit("echo a WARN_SH", "echo b WARN_SH");
		expect(out).toContain("🔴 STOP");
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("echo b WARN_SH", "echo b");
		await s.end();
	});

	it("blocks a warning the first edit introduced on the edited line", async () => {
		const s = await openSession(
			"w2",
			"scripts/w2.sh",
			"#!/bin/sh\necho a\n",
			WARNINGS_AS_ERRORS,
		);
		const out = await s.edit("echo a", "echo a WARN_SH");
		expect(out).toContain("🔴 STOP");
		expect(out).toContain("Double quote to prevent globbing");
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("echo a WARN_SH", "echo a");
		await s.end();
	});

	// G3 (PR #5909 verify r4, refs #5910): the first edit leaves the old
	// warning's line alone, so the warning stays advisory and its linter
	// answers. A later write covers the warning's line with its text unchanged.
	// Recurrence: the seed matched blocking findings only, so the answered run
	// retired the advisory warning's entry and the later write blocked on it.
	it("keeps a seeded warning pre-existing while its linter reports it advisory, under a later edit that covers its line", async () => {
		const s = await openSession(
			"w5",
			"scripts/w5.sh",
			"#!/bin/sh\necho a\necho c WARN_SH\n",
			WARNINGS_AS_ERRORS,
		);
		// The first write reads the advisory warning, the second holds it back.
		const first = await s.edit("echo a", "echo b");
		expect(first).not.toContain("🔴 STOP");
		expect(first).not.toContain("already in");
		expect(await s.edit("echo b", "echo x")).not.toContain("🔴 STOP");
		const out = await s.edit(
			"echo x\necho c WARN_SH",
			"echo x\necho z\necho c WARN_SH",
		);
		expect(out).not.toContain("🔴 STOP");
		expect(out).toMatch(alreadyThere("4"));
		expect(await s.commitBlocked()).toBe(false);
		await s.end();
	});

	// A whole-file write covers every line; the line above moves the warning,
	// so the delta calls it new.
	it("keeps a seeded warning pre-existing while its linter reports it advisory, under a later whole-file write", async () => {
		const s = await openSession(
			"w6",
			"scripts/w6.sh",
			"#!/bin/sh\necho a\necho c WARN_SH\n",
			WARNINGS_AS_ERRORS,
		);
		const first = await s.edit("echo a", "echo b");
		expect(first).not.toContain("🔴 STOP");
		expect(first).not.toContain("already in");
		const out = await s.write("#!/bin/sh\necho b\necho z\necho c WARN_SH\n");
		expect(out).not.toContain("🔴 STOP");
		expect(out).toMatch(alreadyThere("4"));
		expect(await s.commitBlocked()).toBe(false);
		await s.end();
	});

	// G3: the seed still forgets a warning its linter stopped reporting, so
	// one the agent writes back on that line later is the agent's.
	it("blocks a seeded warning the agent fixed and then wrote back", async () => {
		const s = await openSession(
			"w7",
			"scripts/w7.sh",
			"#!/bin/sh\necho a\necho c WARN_SH\n",
			WARNINGS_AS_ERRORS,
		);
		expect(await s.edit("echo c WARN_SH", "echo c")).not.toContain("🔴 STOP");
		const out = await s.edit("echo c", "echo c WARN_SH");
		expect(out).toContain("🔴 STOP");
		expect(await s.commitBlocked()).toBe(true);
		await s.edit("echo c WARN_SH", "echo c");
		await s.end();
	});
});

/** shellcheck moves off the write path, as a measured slow run would do. */
function slowShellcheck(): void {
	observeRunnerLatency({
		projectRoot: tmpDir,
		runnerId: "shellcheck",
		durationMs: 60_000,
	});
}

const cannotTell = (n: number) =>
	`pi-lens cannot tell whether ${n} more note${n === 1 ? " is" : "s are"} new; not listed.`;
/** #6636: with no finding listed above it, the count has no "more". */
const cannotTellAlone = (n: number) =>
	`pi-lens cannot tell whether ${n} note${n === 1 ? " is" : "s are"} new; not listed.`;

/**
 * #6625: the rows of a run that answers at turn end obey delta. Recurrence it
 * prevents: the dogfood of 4.9.0, where turn end listed rows the file held
 * before the edit as news.
 */
describe("#6625 late linter rows obey delta", () => {
	afterEach(() => resetObservedRunnerLatency());

	it("first edit, runner absent from the seed: lists the edited line's row and counts the rest", async () => {
		const s = await openSession(
			"l1",
			"scripts/l1.sh",
			"#!/bin/sh\nWARN_SH\necho a\n",
		);
		slowShellcheck();
		await s.edit("echo a", "echo INFO_SH");
		const out = await s.turnEnd();
		expect(out).toContain("l1.sh:3:1 [SC2016]");
		expect(out).not.toContain("[SC2086]");
		expect(out).toContain(cannotTell(1));
		await s.end();
		const late = (await rows(tmpDir, "late_runner_findings")).at(-1);
		expect(late?.metadata).toMatchObject({ deltaOld: 0, deltaUnknown: 1 });
	});

	it("second edit: leaves out what the last write's run already reported", async () => {
		const s = await openSession(
			"l2",
			"scripts/l2.sh",
			"#!/bin/sh\nWARN_SH\necho a\n",
		);
		await s.edit("echo a", "echo b");
		slowShellcheck();
		await s.edit("echo b", "echo INFO_SH");
		const out = await s.turnEnd();
		expect(out).toContain("l2.sh:3:1 [SC2016]");
		expect(out).not.toContain("[SC2086]");
		expect(out).not.toContain("cannot tell");
		await s.end();
		const late = (await rows(tmpDir, "late_runner_findings")).at(-1);
		expect(late?.metadata).toMatchObject({ deltaOld: 1, deltaUnknown: 0 });
	});

	it("whole-file write of an existing file: lists nothing as new", async () => {
		const s = await openSession("l3", "scripts/l3.sh", "#!/bin/sh\necho a\n");
		slowShellcheck();
		await s.write("#!/bin/sh\nWARN_SH\nINFO_SH\n");
		const out = await s.turnEnd();
		expect(out).not.toContain("[SC2086]");
		expect(out).not.toContain("[SC2016]");
		expect(out).toContain(cannotTellAlone(2));
		await s.end();
	});

	it("new file: every row is new", async () => {
		const s = await openSession("l4", "scripts/l4.sh", "#!/bin/sh\n");
		fs.rmSync(s.target);
		slowShellcheck();
		const id = "l4-create";
		const input = { path: s.target, content: "#!/bin/sh\nWARN_SH\n" };
		await s.create(id, input);
		const out = await s.turnEnd();
		expect(out).toContain("l4.sh:2:1 [SC2086]");
		expect(out).not.toContain("cannot tell");
		await s.end();
	});

	it("created file, second write: an unchanged line's row is not new", async () => {
		// RECURRENCE GUARDED: the note that the file did not exist outlives its
		// first write, and would call every later late row new.
		const s = await openSession("l7", "scripts/l7.sh", "#!/bin/sh\n");
		fs.rmSync(s.target);
		slowShellcheck();
		await s.create("l7-create", {
			path: s.target,
			content: "#!/bin/sh\nWARN_SH\necho a\n",
		});
		await s.turnEnd();
		slowShellcheck();
		await s.edit("echo a", "echo INFO_SH");
		const out = await s.turnEnd();
		expect(out).toContain("l7.sh:3:1 [SC2016]");
		expect(out).not.toContain("[SC2086]");
		await s.end();
	});

	it("only old rows: turn end says nothing of the run", async () => {
		const s = await openSession(
			"l8",
			"scripts/l8.sh",
			"#!/bin/sh\nWARN_SH\necho a\n",
		);
		await s.edit("echo a", "echo b");
		slowShellcheck();
		await s.edit("echo b", "echo c");
		expect(await s.turnEnd()).not.toContain("shellcheck");
		await s.end();
	});

	// #6623 G3. RECURRENCE GUARDED: the second edit makes the first one's run
	// outdated, and the next run cannot place the first edit's row, so a new
	// warning was only counted. The gap is past the file-time tolerance (50 ms),
	// inside which both runs still count and the case passed by luck.
	const PAST_TOLERANCE_MS = 200;
	it.each([
		{ how: "one warning", old: 0 },
		{ how: "with equal old ones, which stay counted", old: 2 },
	])(
		"two edits while one run is pending: the next run lists the first edit's row ($how)",
		async ({ old }) => {
			const name = `l5-${old}`;
			const s = await openSession(
				name,
				`scripts/${name}.sh`,
				`#!/bin/sh\n${"WARN_SH\n".repeat(old)}echo a\necho c\n`,
			);
			slowShellcheck();
			await s.edit("echo a", "echo WARN_SH");
			await settlePendingRunnerFindingsForTests();
			await new Promise((done) => setTimeout(done, PAST_TOLERANCE_MS));
			slowShellcheck();
			await s.edit("echo c", "echo d\necho INFO_SH");
			const out = await s.turnEnd();
			expect(out).toContain(`${name}.sh:${old + 2}:1 [SC2086]`);
			expect(out).toContain(`${name}.sh:${old + 4}:1 [SC2016]`);
			expect(out.match(/:1 \[SC2086\]/g)).toHaveLength(1);
			if (old) expect(out).toContain(cannotTell(old));
			else expect(out).not.toContain("cannot tell");
			// Told once: the next run only counts it.
			slowShellcheck();
			await s.edit("echo d", "echo e");
			expect(await s.turnEnd()).not.toContain("SC2086");
			await s.end();
		},
	);

	it("a row names its rule once", async () => {
		const s = await openSession("l9", "scripts/l9.sh", "#!/bin/sh\necho a\n");
		slowShellcheck();
		await s.edit("echo a", "echo WARN_SH");
		expect(await s.turnEnd()).toMatch(/:2:1 \[SC2086\] Double quote/);
		await s.end();
	});

	it("a late blocker is untouched by delta", async () => {
		const s = await openSession(
			"l6",
			"scripts/l6.sh",
			"#!/bin/sh\nBAD_SH\necho a\n",
		);
		slowShellcheck();
		await s.write("#!/bin/sh\nBAD_SH\necho b\n");
		const out = await s.turnEnd();
		expect(out).toContain("Unexpected BAD_SH token");
		expect(out).not.toContain("cannot tell");
		await s.end();
	});
});

/**
 * #6625 round 3. pi-lens relabels an opengrep error to a warning in a project
 * with no semgrep config, so that it does not block. Recurrence it prevents:
 * delta read the relabel as the severity, and an old scanner error was never
 * told.
 */
describe("#6625 a scanner's error is told whatever its age", () => {
	/** What the server adds to each message; its own words can change. */
	let reworded = "";
	/** The server now reports its warnings as errors. */
	let raised = false;
	/** The server has not answered yet. */
	let silent = false;
	/** opengrep's rows for `text`, by marker. */
	const scan = (text: string): unknown[] =>
		text.split("\n").flatMap((line, i): unknown[] => {
			const severity = line.includes("SCAN_ERR")
				? 1
				: line.includes("SCAN_WARN")
					? raised
						? 1
						: 2
					: undefined;
			return severity === undefined
				? []
				: [
						{
							severity,
							message:
								(line.match(/says \w+/)?.[0] ?? "untrusted input") + reworded,
							code: "rule-x",
							source: "Semgrep",
							serverId: "opengrep",
							range: {
								start: { line: i, character: 0 },
								end: { line: i, character: 4 },
							},
						},
					];
		});
	const diagnose = boundary.lsp.diagnose;
	beforeEach(async () => {
		boundary.lsp.diagnose = scan;
		await installLspServiceDouble({
			supportsLSP: () => boundary.lsp.enabled,
			hasLSP: async () => boundary.lsp.enabled,
			touchFile: boundary.lsp.touch,
			readCachedDiagnosticsForServers: async (file: string) =>
				new Map([
					[
						"opengrep",
						{
							diags: (silent
								? []
								: scan(fs.readFileSync(file, "utf8"))) as never,
							publishedAt: silent ? undefined : Date.now(),
						},
					],
				]),
		});
	});
	afterEach(() => {
		reworded = "";
		raised = false;
		silent = false;
		boundary.lsp.diagnose = diagnose;
	});

	/** opengrep still owes the file an answer when the edit returns. */
	const late = (file: string) =>
		markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 1);
	const SCANNED = "#!/bin/sh\necho a\necho b # SCAN_ERR\n";
	const FULL = ":3:1 [Semgrep:rule-x] untrusted input";
	const SHORT =
		/The same 1 error as before is still in \S+ \(L3 Semgrep:rule-x\)/;
	const QUIET = { contextInjection: { requirePreExistingFixes: false } };

	it("on the edit: in full with its rule, then one short line, and no block", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("e1", "scripts/e1.sh", SCANNED);
		const first = await s.edit("echo a", "echo c");
		expect(first).toContain(
			"ℹ 1 error in scripts/e1.sh does not block:\n  L3: [Semgrep:rule-x] untrusted input",
		);
		expect(first).not.toMatch(/STOP|clean/);
		expect(await s.commitBlocked()).toBe(false);
		const second = await s.edit("echo c", "echo d");
		expect(second).toMatch(SHORT);
		expect(second).toContain("; fix it too.");
		expect(second).not.toContain("untrusted input");
		await s.end();
	});

	it("on the edit: does not ask for the fix when the setting is false", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("e2", "scripts/e2.sh", SCANNED, QUIET);
		expect(await s.edit("echo a", "echo c")).toContain("untrusted input");
		const second = await s.edit("echo c", "echo d");
		expect(second).toMatch(SHORT);
		expect(second).not.toContain("fix it");
		await s.end();
	});

	it("on the edit: tells a second equal error in full, and a warning not at all", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("e3", "scripts/e3.sh", SCANNED);
		await s.edit("echo a", "echo c # SCAN_WARN says less");
		const out = await s.edit(
			"echo c # SCAN_WARN says less",
			"echo d # SCAN_ERR",
		);
		expect(out).toContain("L2: [Semgrep:rule-x] untrusted input");
		expect(out).toMatch(SHORT);
		await s.end();
	});

	it("on the edit: the rows past the ten it prints are told in full next", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"e4",
			"scripts/e4.sh",
			"#!/bin/sh\necho a\n" + "echo b # SCAN_ERR\n".repeat(12),
		);
		const first = await s.edit("echo a", "echo c");
		expect(first).toContain("ℹ 12 errors in scripts/e4.sh do not block:");
		expect(first).toContain("... and 2 more");
		const second = await s.edit("echo c", "echo d");
		expect(second).toContain("ℹ 2 errors in scripts/e4.sh do not block:");
		expect(second).toContain("The same 10 errors as before are still in");
		await s.end();
	});

	it("with 12 repeated errors, a second turn end is silent and the next edit counts 12", async () => {
		// RECURRENCE GUARDED: #6623. All repeated rows count as told by the
		// decision on #6641, so a short line names the count of all twelve.
		boundary.lsp.enabled = true;
		const s = await openSession(
			"r12",
			"scripts/r12.sh",
			"#!/bin/sh\necho a\n" + "echo b # SCAN_ERR\n".repeat(12),
		);
		const other = path.join(path.dirname(s.target), "r12-other.sh");
		const noise = async (n: number) => {
			await s.create(`r12-o${n}`, { path: other, content: `echo ${n}\n` });
			late(s.target);
		};
		await noise(0);
		const first = await s.turnEnd();
		const lines = Array.from({ length: 12 }, (_, i) => i + 3);
		for (const line of lines)
			expect(first).toContain(
				`scripts/r12.sh:${line}:1 [Semgrep:rule-x] untrusted input`,
			);
		// A second turn end on the same write tells nothing.
		await noise(1);
		expect(await s.turnEnd()).not.toContain("r12.sh");
		// The next edit prints one short line with the count of all twelve.
		const edit = await s.edit("echo a", "echo c");
		expect(edit).toContain("The same 12 errors as before are still in");
		expect(edit).toContain("+7 more");
		expect(edit).not.toContain("untrusted input");
		// Every repeated row was counted as told: the next turn end is silent
		// and no error is told in full twice.
		await noise(2);
		const after = await s.turnEnd();
		expect(after).not.toContain("r12.sh");
		const full = `${first}\n${edit}\n${after}`.match(
			/r12\.sh:\d+:1 \[Semgrep:rule-x\] untrusted input/g,
		);
		expect(full).toHaveLength(12);
		await s.end();
	});

	it("on the edit: one the agent put back is told in full again", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("e5", "scripts/e5.sh", SCANNED);
		await s.edit("echo a", "echo c");
		await s.edit("echo b # SCAN_ERR", "echo b");
		const out = await s.edit("echo b", "echo b # SCAN_ERR");
		expect(out).toContain("L3: [Semgrep:rule-x] untrusted input");
		await s.end();
	});

	it("on the edit: --lens-warnings-as-errors names it once, as the blocker", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"e6",
			"scripts/e6.sh",
			"#!/bin/sh\necho a\necho b\n",
			{ warningsAsErrors: { enabled: true } },
		);
		const out = await s.edit("echo a", "echo a # SCAN_ERR");
		expect(out).toContain("🔴 STOP");
		expect(out.match(/untrusted input/g)).toHaveLength(1);
		expect(await s.commitBlocked()).toBe(true);
		const next = await s.edit("echo b", "echo c");
		expect(next).not.toContain("not block");
		expect(next).not.toContain("The same 1 error as before is still in");
		await s.edit("echo a # SCAN_ERR", "echo a");
		await s.end();
	});

	it("on the edit: an old one still shows under --lens-warnings-as-errors", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("e7", "scripts/e7.sh", SCANNED, {
			warningsAsErrors: { enabled: true },
		});
		const first = await s.edit("echo a", "echo c");
		expect(first).toContain("L3: [Semgrep:rule-x] untrusted input");
		expect(await s.edit("echo c", "echo d")).toMatch(SHORT);
		expect(await s.commitBlocked()).toBe(false);
		await s.end();
	});

	it("at idle: a second equal error of unknown age starts its own request", async () => {
		const s = await openSession("i4", "scripts/i4.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.idle()).toContain(FULL);
		await s.write(SCANNED + "echo z # SCAN_ERR\n");
		late(s.target);
		const out = await s.idle();
		expect(out).toContain(":4:1 [Semgrep:rule-x] untrusted input");
		expect(out).toMatch(SHORT);
		await s.end();
	});

	it("at turn end: in full, then one short line", async () => {
		const s = await openSession("t1", "scripts/t1.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		const first = await s.turnEnd();
		expect(first).toContain(FULL);
		expect(first).not.toContain("cannot tell");
		expect(await s.commitBlocked()).toBe(false);
		await s.edit("echo c", "echo d");
		late(s.target);
		const second = await s.turnEnd();
		expect(second).toMatch(SHORT);
		// pi-lens cannot say that the file had it before, so it asks for nothing.
		expect(second).not.toContain("fix it");
		expect(second).not.toContain("untrusted input");
		await s.end();
	});

	it("at idle: three edits of other lines start one request and list the error once", async () => {
		const s = await openSession(
			"i1",
			"scripts/i1.sh",
			"#!/bin/sh\necho a\necho b # SCAN_ERR\necho x\n",
		);
		const told: string[] = [];
		for (const [from, to] of [
			["echo a", "echo c"],
			["echo x", "echo y"],
			["echo c", "echo d"],
		] as const) {
			await s.edit(from, to);
			late(s.target);
			told.push(await s.idle());
		}
		expect(told.map((t) => t.includes(FULL))).toEqual([true, false, false]);
		expect(told.filter((t) => t !== "")).toHaveLength(1);
		await s.end();
	});

	it("at idle: an error the edit told in full starts no request", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("i2", "scripts/i2.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.idle()).toBe("");
		await s.end();
	});

	it("at idle: a new error starts a request that names the old one in one line", async () => {
		const s = await openSession("i3", "scripts/i3.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.idle()).toContain(FULL);
		await s.edit("echo c", "echo d # SCAN_ERR says more");
		late(s.target);
		const out = await s.idle();
		expect(out).toContain(":2:1 [Semgrep:rule-x] says more");
		expect(out).toMatch(SHORT);
		await s.end();
	});

	it("a new warning at the place and rule of an old one is new", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"span-first",
			"scripts/span-first.sh",
			"#!/bin/sh\necho a # SCAN_WARN says old\necho b\n",
		);
		await s.edit("echo b", "echo c");
		boundary.lsp.enabled = false;
		await s.edit(
			"echo a # SCAN_WARN says old",
			"echo n # SCAN_WARN says new\necho a # SCAN_WARN says old",
		);
		late(s.target);
		const out = await s.turnEnd();
		expect(out).toContain(":2:1 [Semgrep:rule-x] says new");
		await s.end();
	});

	it("a reworded warning on a line no edit named is not told as new", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"w2b",
			"scripts/w2b.sh",
			"#!/bin/sh\necho a # SCAN_WARN\necho b\n",
		);
		await s.edit("echo b", "echo c");
		boundary.lsp.enabled = false;
		reworded = " (see docs)";
		await s.edit("echo c", "echo d");
		late(s.target);
		const out = await s.turnEnd();
		expect(out).toContain(cannotTellAlone(1));
		expect(out).not.toContain("see docs");
		await s.end();
	});

	it("only old scanner warnings: turn end says nothing of the answer", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"w3b",
			"scripts/w3b.sh",
			"#!/bin/sh\necho a # SCAN_WARN\necho b\n",
		);
		await s.edit("echo b", "echo c");
		await s.edit("echo c", "echo d");
		late(s.target);
		expect(await s.turnEnd()).not.toContain("opengrep");
		await s.end();
	});

	// #6636 + #6623: an old warning on a line the edit did not write stays in
	// the panel only, also when it arrives in a late answer; the new warning and
	// the old error are told once, and a turn end with no edit repeats none.
	it("a late answer after a first edit: new warning and old error once, old warning in the panel only", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"pair-late",
			"scripts/pair-late.sh",
			"#!/bin/sh\necho a # SCAN_WARN says old\necho b # SCAN_ERR says old\necho c\n",
		);
		const panel = () =>
			exportWidgetState()
				.files.filter((f) => path.resolve(f.filePath) === s.target)
				.flatMap((f) => (f.diagnostics ?? []).map((d) => `${d.line}:${d.rule}`))
				.sort();
		const edit = await s.edit("echo c", "echo d # SCAN_WARN says new");
		expect(edit).toContain("L3: [Semgrep:rule-x] says old");
		expect(edit).not.toContain("L2: [Semgrep:rule-x]");
		// #6776: the listed error does not silence the write's own new warning,
		// and it is not counted as a warning itself.
		expect(edit).toContain("Shell: 1 new warning, no blockers");
		expect(edit).toContain("L4: says new");
		expect(
			(await rows(s.target, "dispatch_complete")).at(-1)?.metadata,
		).toMatchObject({ heldBackNotes: 1, totalDiagnostics: 2 });
		expect(panel()).toEqual([
			"2:Semgrep:rule-x",
			"3:Semgrep:rule-x",
			"4:Semgrep:rule-x",
		]);
		late(s.target);
		const first = await s.turnEnd();
		expect(panel()).toEqual([
			"2:Semgrep:rule-x",
			"3:Semgrep:rule-x",
			"4:Semgrep:rule-x",
		]);
		expect(first).toContain(":4:1 [Semgrep:rule-x] says new");
		expect(first.match(/says new/g)).toHaveLength(1);
		// The edit told the old error once; the late answer does not repeat it.
		expect(first).not.toContain("says old");
		expect(first).not.toContain(":2:1 [Semgrep:rule-x]");
		expect(first).toContain(cannotTell(1));
		const next = await s.turnEnd();
		expect(next).not.toContain("opengrep");
		expect(next).not.toContain("rule-x");
		expect(next).not.toContain("cannot tell");
		await s.end();
	});

	// #6623 F7. RECURRENCE GUARDED: the told row had no severity, so a warning
	// the scanner now reports as an error was never told as one.
	it.each(["turnEnd", "idle"] as const)(
		"a warning the scanner now calls an error is told again (%s)",
		async (told) => {
			const s = await openSession(
				`r-${told}`,
				`scripts/r-${told}.sh`,
				"#!/bin/sh\necho a\n",
			);
			/** Another file's write, so the turn end reads late answers. */
			const other = path.join(path.dirname(s.target), `r-other-${told}.sh`);
			const next = async (n: number) => {
				await s.create(`o${n}`, { path: other, content: `echo ${n}\n` });
				late(s.target);
				return s[told]();
			};
			await s.edit("echo a", "echo a # SCAN_WARN");
			late(s.target);
			expect(await s[told]()).toContain("opengrep found 1 warning:");
			expect(await next(1)).not.toContain("untrusted input");
			raised = true;
			expect(await next(2)).toMatch(
				/opengrep found 1 error:\n.*:2:1 \[Semgrep:rule-x\] untrusted input/,
			);
			expect(await next(3)).not.toContain("untrusted input");
			await s.end();
		},
	);

	it("a told warning of a cut answer is told again as an error", async () => {
		// RECURRENCE GUARDED: the kept answer named its told rows by the relabelled
		// severity, so opengrep's error read as the warning told before.
		const s = await openSession("r3", "scripts/r3.sh", "#!/bin/sh\necho a\n");
		await s.edit(
			"echo a",
			Array.from(
				{ length: 40 },
				(_, i) => `echo b # SCAN_WARN says w${i}w`,
			).join("\n"),
		);
		late(s.target);
		expect(await s.turnEnd()).toContain("says w0w");
		raised = true;
		const other = path.join(path.dirname(s.target), "r3-other.sh");
		await s.create("r3-0", { path: other, content: "echo 1\n" });
		const out = await s.turnEnd();
		expect(out).toContain("opengrep found 40 errors");
		expect(out).toContain("says w0w");
		await s.end();
	});

	it("at turn end: a new warning the cap cut is told in full after the next edit", async () => {
		// RECURRENCE GUARDED: the agent's edit makes the cut rows unplaced, and
		// the next message only counted what nobody had read.
		const s = await openSession("c1", "scripts/c1.sh", "#!/bin/sh\necho a\n");
		reworded = " word".repeat(40);
		await s.edit(
			"echo a",
			[
				"echo a",
				...Array.from(
					{ length: 40 },
					(_, i) => `echo b # SCAN_WARN says w${i}w`,
				),
			].join("\n"),
		);
		late(s.target);
		const first = await s.turnEnd();
		expect(first).toContain("of 40 here, the rest comes next)");
		expect(first).not.toContain("says w9w");
		await s.edit("echo a", "echo c");
		late(s.target);
		const second = await s.turnEnd();
		expect(second).toContain("says w5w");
		// The rows the first message told are old news now: counted.
		expect(second).not.toContain("says w0w");
		await s.end();
	});

	it("one session: an old error, an old warning, new warnings and a cut answer", async () => {
		// RECURRENCE GUARDED: the join of #6623 and #6625. Two records of what was
		// told let one message print an error's short line and its full text, and
		// the short line stood last, where the cap cut it.
		boundary.lsp.enabled = true;
		const s = await openSession(
			"join",
			"scripts/join.sh",
			"#!/bin/sh\necho a\necho b # SCAN_ERR says bad\necho c # SCAN_WARN says meh\n",
		);
		const first = await s.edit("echo a", "echo d");
		boundary.lsp.enabled = false;
		const added = Array.from(
			{ length: 20 },
			(_, i) => `echo n # SCAN_WARN says n${i}n`,
		);
		await s.edit("echo d", ["echo e", ...added].join("\n"));
		late(s.target);
		const told = (text: string) => text.match(/says n\d+n/g) ?? [];
		const turns = [await s.turnEnd()];
		// A message is cut by its length and each row holds the file's path, so a
		// longer temporary directory needs more messages (review of #6790).
		for (const edit of ["ef", "fg", "gh", "hi", "ij", "jk"]) {
			if (turns.flatMap(told).length >= added.length) break;
			await s.edit("echo " + edit[0], "echo " + edit[1]);
			late(s.target);
			turns.push(await s.turnEnd());
		}
		if (process.env.JOIN_PRINT)
			console.log([first, ...turns].join("\n=====\n"));
		expect(first).toContain("L3: [Semgrep:rule-x] says bad");
		for (const turn of turns) {
			expect(turn).toMatch(/The same 1 error as before is still in/);
			expect(turn).not.toContain("says bad");
			expect(turn).not.toContain("says meh");
		}
		expect(turns[0]).toContain(`(${told(turns[0]).length} of 20 here`);
		// Each new warning once, though the edit between made the rest unplaced.
		expect(turns.flatMap(told)).toEqual(
			added.map((line) => /says \w+/.exec(line)?.[0]),
		);
		await s.end();
	});

	const LONG = " word".repeat(30);
	/** The lines whose rows a message prints. */
	const lines = (text: string) =>
		[...text.matchAll(/\.sh:(\d+):1 \[/g)].map((match) => Number(match[1]));

	// #6623 G1. RECURRENCE GUARDED: a cut row was remembered by its text alone,
	// so its equals counted as cut too: each message printed the same first rows
	// and the rest was never told. With no edit the checker may not run again:
	// the rows left of its answer took the short line of those already told.
	it.each(["an edit between", "no edit between", "one answer only"])(
		"40 equal errors: each is told in full once, %s",
		async (how) => {
			const name = `q-${how.slice(0, 3).trim()}`;
			const s = await openSession(
				name,
				`scripts/${name}.sh`,
				`#!/bin/sh\necho a0\n${"echo b # SCAN_ERR\n".repeat(40)}`,
			);
			reworded = LONG;
			const other = path.join(path.dirname(s.target), `${name}-other.sh`);
			await s.edit("echo a0", "echo a1");
			const told: number[] = [];
			// #6623 round 7: whole rows only, so the growing repeated short line
			// leaves fewer listed rows per message than the old partial-row rule.
			for (let n = 1; n < 20; n += 1) {
				if (n === 1 || how !== "one answer only") late(s.target);
				told.push(...lines(await s.turnEnd()));
				if (how === "an edit between") await s.edit(`a${n}`, `a${n + 1}`);
				else await s.create(`${name}-${n}`, { path: other, content: `${n}\n` });
			}
			expect(told).toEqual(Array.from({ length: 40 }, (_, i) => i + 3));
			await s.edit("echo a", "echo z");
			late(s.target);
			expect(await s.turnEnd()).toMatch(/The same 40 errors as before are/);
			await s.end();
		},
	);

	it("12 new warnings equal to 30 old ones: each new one is told once", async () => {
		const row = "echo b # SCAN_WARN\n";
		const s = await openSession(
			"q-warn",
			"scripts/q-warn.sh",
			`#!/bin/sh\n${row.repeat(15)}echo a0\n${row.repeat(15)}`,
		);
		reworded = LONG;
		await s.edit("echo a0", `echo a1\n${row.repeat(12).trimEnd()}`);
		const told: number[] = [];
		let all = "";
		for (let n = 0; n < 6; n += 1) {
			late(s.target);
			const out = await s.turnEnd();
			told.push(...lines(out).map((line) => line - n));
			all += out;
			// Each edit moves every row by one line.
			await s.edit("#!/bin/sh", `#!/bin/sh\necho m${n}`);
		}
		expect(told).toEqual(Array.from({ length: 12 }, (_, i) => i + 18));
		// The first turn lists four rows, so its count is "more"; the last lists
		// none, so its count has no "more" (#6636).
		expect(all).toContain(cannotTell(38));
		expect(all).toContain(cannotTellAlone(42));
		await s.end();
	});

	// #6623 G2. RECURRENCE GUARDED: a short line counted as the error's text. A
	// compaction took the full text away, and the error was silent or short.
	it("a short line alone does not count: the error is told in full again", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession("g2", "scripts/g2.sh", SCANNED);
		expect(await s.edit("echo a", "echo c")).toContain("untrusted input");
		boundary.lsp.enabled = false;
		const other = path.join(path.dirname(s.target), "g2-other.sh");
		const again = async (n: number) => {
			await s.create(`g2-${n}`, { path: other, content: `echo ${n}\n` });
			late(s.target);
			return s.turnEnd();
		};
		// The full text is there to read: short, and short again.
		for (const [from, to] of [
			["echo c", "echo d"],
			["echo d", "echo e"],
		] as const) {
			await s.edit(from, to);
			late(s.target);
			expect(await s.turnEnd()).toMatch(SHORT);
		}
		expect(await again(1)).not.toContain("rule-x");
		s.forgetToolResults();
		expect(await again(2)).toContain(FULL);
		expect(await again(3)).not.toContain("rule-x");
		await s.end();
	});

	// #6623 G4. RECURRENCE GUARDED: "no action required" stood above an error,
	// and above "fix it too".
	it("the heading asks for nothing only when no error is below it", async () => {
		const s = await openSession("g4", "scripts/g4.sh", SCANNED);
		const heading = async (from: string, to: string) => {
			await s.edit(from, to);
			late(s.target);
			return (await s.turnEnd()).split("\n")[0];
		};
		expect(await heading("echo a", "echo c")).toBe("ℹ️ Advisory:");
		expect(await heading("echo c", "echo d")).toBe("ℹ️ Advisory:");
		// #6869: a warning alone carries no heading and asks for nothing.
		expect(await heading("echo b # SCAN_ERR", "echo b # SCAN_WARN")).toBe(
			"opengrep found 1 warning:",
		);
		await s.end();
	});

	it("a short line names the file once", async () => {
		const s = await openSession("g5", "scripts/g5.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		await s.turnEnd();
		await s.edit("echo c", "echo d");
		late(s.target);
		expect((await s.turnEnd()).match(/g5\.sh/g)).toHaveLength(1);
		await s.end();
	});

	// RECURRENCE GUARDED: the transcript still shows an error's full text after
	// the error is gone, so its return read as "the same error as before".
	it.each(["turnEnd", "idle"] as const)(
		"an error that was fixed and comes back is told in full (%s)",
		async (told) => {
			const s = await openSession(`b-${told}`, `scripts/b-${told}.sh`, SCANNED);
			await s.write(SCANNED + "echo x\n");
			late(s.target);
			expect(await s[told]()).toContain(FULL);
			await s.write("#!/bin/sh\necho a\necho b\n");
			late(s.target);
			expect(await s[told]()).not.toContain("SCAN");
			await s.write(SCANNED);
			late(s.target);
			// At idle it has had its request, so turn end tells it.
			const back = (await s[told]()) || (await s.turnEnd());
			expect(back).toContain(FULL);
			expect(back).not.toContain("as before");
			await s.write(SCANNED + "echo y\n");
			late(s.target);
			expect(await s.turnEnd()).toMatch(SHORT);
			await s.end();
		},
	);

	it("equal errors that come back are told in full, also those the cap cut", async () => {
		// RECURRENCE GUARDED: the rows left of the answer took the short line of
		// texts told before the fix.
		const bad = `#!/bin/sh\n${"echo b # SCAN_ERR\n".repeat(8)}`;
		const s = await openSession("b-eq", "scripts/b-eq.sh", bad);
		reworded = LONG;
		const other = path.join(path.dirname(s.target), "b-eq-other.sh");
		let n = 0;
		const rest = async () => {
			await s.create(`b-eq-${++n}`, { path: other, content: `${n}\n` });
			return s.turnEnd();
		};
		const all = Array.from({ length: 8 }, (_, i) => i + 2);
		for (const back of [false, true]) {
			await s.write(back ? bad : `${bad}echo x\n`);
			late(s.target);
			const first = await s.turnEnd();
			const second = await rest();
			expect([...lines(first), ...lines(second)]).toEqual(all);
			await s.write("#!/bin/sh\n");
			late(s.target);
			await s.turnEnd();
		}
		await s.end();
	});

	it("at idle: an error held for the next turn end outlives the re-arm limit", async () => {
		// RECURRENCE GUARDED: holding the read answer cost a re-arm, and at the
		// limit the pair was dropped with the error untold.
		boundary.lsp.enabled = true;
		const s = await openSession("h2", "scripts/h2.sh", SCANNED, QUIET);
		await s.edit("echo a", "echo c");
		boundary.lsp.enabled = false;
		await s.edit("echo c", "echo d");
		late(s.target);
		silent = true;
		const other = path.join(path.dirname(s.target), "h2-other.sh");
		const next = async (n: number) => {
			await s.create(`h2-${n}`, { path: other, content: `echo ${n}\n` });
			return s.turnEnd();
		};
		for (let n = 0; n < MAX_LATE_AUX_REARMS; n += 1) await next(n);
		silent = false;
		expect(await s.idle()).toBe("");
		expect(await next(99)).toMatch(SHORT);
		await s.end();
	});

	it("at idle: a count of unplaced warnings waits for the next turn end", async () => {
		const s = await openSession(
			"h3",
			"scripts/h3.sh",
			"#!/bin/sh\necho a\necho b # SCAN_WARN\n",
		);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.idle()).toBe("");
		expect(await s.turnEnd()).toContain(cannotTellAlone(1));
		await s.end();
	});

	it("two files with one error text are two errors", async () => {
		// RECURRENCE GUARDED: an id with no file calls the second file's error
		// "the same as before", and the agent never reads it.
		const s = await openSession("f1", "scripts/f1.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.turnEnd()).toContain(FULL);
		const other = path.join(path.dirname(s.target), "f2.sh");
		await s.create("f2-0", { path: other, content: SCANNED });
		await s.create("f2-1", { path: other, content: `${SCANNED}echo z\n` });
		late(other);
		const out = await s.turnEnd();
		expect(out).toContain(`scripts/f2.sh${FULL}`);
		expect(out).not.toContain("as before");
		await s.end();
	});

	it("a file created while four captures run is still new", async () => {
		// RECURRENCE GUARDED: at the capture limit the file's absence was not
		// noted, so its own warnings were only counted.
		const s = await openSession("k1", "scripts/k1.sh", "#!/bin/sh\necho a\n");
		const releases: (() => void)[] = [];
		const controllers: AbortController[] = [];
		const pending: Promise<unknown>[] = [];
		const settle = boundary.sh.settle;
		const made = path.join(path.dirname(s.target), "k1-made.sh");
		try {
			for (let i = 0; i < 4; i += 1) {
				const file = path.join(tmpDir, `k1-${i}.sh`);
				fs.writeFileSync(file, OLD_ERROR);
				const controller = new AbortController();
				controllers.push(controller);
				await new Promise<void>((entered) => {
					boundary.sh.settle = () =>
						new Promise<void>((resolve) => {
							releases.push(resolve);
							entered();
						});
					pending.push(
						capturePreEditLinterFindings(
							file,
							tmpDir,
							{ getFlag: () => undefined },
							{ isCurrent: () => true },
							controller.signal,
						),
					);
				});
			}
			boundary.sh.settle = settle;
			await s.create("k1-made", {
				path: made,
				content: "#!/bin/sh\necho a # SCAN_WARN\n",
			});
		} finally {
			boundary.sh.settle = settle;
			for (const controller of controllers) controller.abort();
			for (const release of releases) release();
			await Promise.all(pending);
		}
		late(made);
		expect(await s.turnEnd()).toContain(
			"k1-made.sh:2:1 [Semgrep:rule-x] untrusted input",
		);
		await s.end();
	});

	it("at idle: what starts no request is told at the next turn end", async () => {
		const s = await openSession("h1", "scripts/h1.sh", SCANNED);
		await s.edit("echo a", "echo c");
		late(s.target);
		expect(await s.idle()).toContain(FULL);
		await s.edit("echo c", "echo d");
		late(s.target);
		expect(await s.idle()).toBe("");
		const out = await s.turnEnd();
		expect(out).toMatch(SHORT);
		expect(out).not.toContain("untrusted input");
		await s.end();
	});

	it("an error replaced by one of its rule is told in full when it returns", async () => {
		// RECURRENCE GUARDED: #6599's A, B, A: the short line names the rule and
		// the line, which A and B share.
		const s = await openSession(
			"aba",
			"scripts/aba.sh",
			"#!/bin/sh\necho a\necho b # SCAN_ERR says one\n",
		);
		const out: string[] = [];
		for (const [from, to] of [
			["echo a", "echo c"],
			["says one", "says two"],
			["says two", "says one"],
			["echo c", "echo d"],
		] as const) {
			await s.edit(from, to);
			late(s.target);
			out.push(await s.turnEnd());
		}
		expect(out.map((t) => /says \w+|The same 1 error/.exec(t)?.[0])).toEqual([
			"says one",
			"says two",
			"says one",
			"The same 1 error",
		]);
		await s.end();
	});

	it("at turn end: a row the message cap cut is told in full the next time", async () => {
		const errors = Array.from(
			{ length: 40 },
			(_, i) => `echo b # SCAN_ERR says w${i}w`,
		);
		const s = await openSession(
			"t2",
			"scripts/t2.sh",
			["#!/bin/sh", "echo a", ...errors, ""].join("\n"),
		);
		reworded = " word".repeat(40);
		await s.edit("echo a", "echo c");
		late(s.target);
		const first = await s.turnEnd();
		expect(first).toContain("says w0w");
		// #6623 round 7: w3's row is cut after its place and rule, so the
		// message ends before the row and the next message carries it whole.
		const row = "says w4w" + reworded;
		expect(first).not.toContain("says w3w");
		expect(first).not.toContain("says w4w");
		await s.edit("echo c", "echo d");
		late(s.target);
		const second = await s.turnEnd();
		expect(second).toContain("says w3w" + reworded);
		expect(second).toContain(row);
		expect(second).not.toContain("says w0w");
		await s.end();
	});

	// #6623 round 7 H1. RECURRENCE GUARDED: the cap counted a row as told once
	// its place and rule were printed, so the rest of its text never came and
	// the next message called it the same error as before.
	it(
		"CUT: each of four new errors arrives whole once across message lengths",
		{ timeout: 120_000 },
		async () => {
			const missed: string[] = [];
			for (let pad = 0; pad <= 200; pad += 4) {
				const name = `cut-err-${pad}`;
				const s = await openSession(
					name,
					`scripts/${name}.sh`,
					"#!/bin/sh\necho a\n",
				);
				const long = " " + "k".repeat(150 + pad) + " END";
				await s.edit(
					"echo a",
					[
						"echo a",
						...[0, 1, 2, 3].map((i) => `echo b # SCAN_ERR says w${i}w`),
					].join("\n"),
				);
				reworded = long;
				late(s.target);
				const all: string[] = [];
				for (let turn = 0; turn < 5; turn += 1) {
					all.push(await s.turnEnd());
					if (turn < 4) {
						await s.edit(
							turn ? `echo a${turn - 1}` : "echo a",
							`echo a${turn}`,
						);
						late(s.target);
					}
				}
				const text = all.join("\n");
				const counts = [0, 1, 2, 3].map(
					(i) => text.split(`says w${i}w${long}`).length - 1,
				);
				const places = [0, 1, 2, 3].map(
					(i) => text.split(`:${i + 3}:1 [Semgrep:rule-x]`).length - 1,
				);
				if (counts.some((n) => n !== 1) || places.some((n) => n !== 1))
					missed.push(`${pad}:${counts.join()}/${places.join()}`);
				await s.end();
			}
			expect(missed).toEqual([]);
		},
	);

	it(
		"CUT: each of four new warnings arrives whole once across message lengths",
		{ timeout: 120_000 },
		async () => {
			const missed: string[] = [];
			for (let pad = 0; pad <= 200; pad += 4) {
				const name = `cut-warn-${pad}`;
				const s = await openSession(
					name,
					`scripts/${name}.sh`,
					"#!/bin/sh\necho a\n",
				);
				const long = " " + "k".repeat(150 + pad) + " END";
				await s.edit(
					"echo a",
					[
						"echo a",
						...[0, 1, 2, 3].map((i) => `echo b # SCAN_WARN says w${i}w`),
					].join("\n"),
				);
				reworded = long;
				late(s.target);
				const all: string[] = [];
				for (let turn = 0; turn < 5; turn += 1) {
					all.push(await s.turnEnd());
					if (turn < 4) {
						await s.edit(
							turn ? `echo a${turn - 1}` : "echo a",
							`echo a${turn}`,
						);
						late(s.target);
					}
				}
				const text = all.join("\n");
				const counts = [0, 1, 2, 3].map(
					(i) => text.split(`says w${i}w${long}`).length - 1,
				);
				const places = [0, 1, 2, 3].map(
					(i) => text.split(`:${i + 3}:1 [Semgrep:rule-x]`).length - 1,
				);
				if (counts.some((n) => n !== 1) || places.some((n) => n !== 1))
					missed.push(`${pad}:${counts.join()}/${places.join()}`);
				await s.end();
			}
			expect(missed).toEqual([]);
		},
	);

	it(
		"CUT: an error longer than a message is cut again after each write, never as the short line",
		{ timeout: 120_000 },
		async () => {
			// RECURRENCE GUARDED: #6623 G2. The clipped first row counted as full,
			// so the next write called it "the same error as before" while the
			// transcript never held its full text.
			const s = await openSession(
				"cut-big",
				"scripts/cut-big.sh",
				"#!/bin/sh\necho a\n",
			);
			const long = " " + "k".repeat(3000) + " END";
			await s.edit(
				"echo a",
				[
					"echo a",
					...[0, 1, 2].map((i) => `echo b # SCAN_ERR says w${i}w`),
				].join("\n"),
			);
			reworded = long;
			late(s.target);
			const all: string[] = [];
			for (let turn = 0; turn < 6; turn += 1) {
				all.push(await s.turnEnd());
				if (turn < 5) {
					await s.edit(turn ? `echo a${turn - 1}` : "echo a", `echo a${turn}`);
					late(s.target);
				}
			}
			for (const turn of all) {
				expect(turn).toMatch(/:\d+:1 \[Semgrep:rule-x\] says w\dw /);
				expect(turn).not.toContain(" END");
				expect(turn).not.toMatch(/The same \d+ errors? as before/);
			}
			// #6623 round 10: each row longer than a message is cut in its own
			// turn by place and rule, one per message, within the row count.
			const firstThree = all.slice(0, 3).join("\n");
			for (const i of [0, 1, 2])
				expect(firstThree).toContain(`[Semgrep:rule-x] says w${i}w `);
			await s.end();
		},
	);
});

/**
 * #6636. Recurrence: a file's first edit has no delta snapshot, so the turn-end
 * text and `mode=delta` called every old warning of the file introduced, and the
 * second edit dropped them from the panel or, with a line added above, told them
 * all again.
 */
describe("#6636 a file's old warnings are not told as new", () => {
	const REPORTS = {
		actionableWarnings: { enabled: true },
		turnSummary: { enabled: true },
	};
	const SH = [
		"#!/bin/sh",
		"echo a",
		"echo near WARN_SH",
		"echo INFO_SH",
		"echo m",
		"echo n",
		"echo o",
		"echo far WARN_SH",
		"echo far FIX_SH",
		"echo z",
		"",
	].join("\n");
	const SH_OLD = ["3:SC2086", "4:SC2016", "8:SC2086", "9:SC2006"];
	const TS = [
		"const a = 1;",
		"const q = 2; // WARN_CALL",
		"const r = 3;",
		"const t = 4;",
		"const u = 5;",
		"const v = 6; // WARN_CALL",
		"",
	].join("\n");

	type Row = { line?: number; rule?: string };
	type Session = Awaited<ReturnType<typeof openSession>>;
	const at = (d: Row) => [d.line, d.rule].join(":");

	/** What each reader says of the write, once its turn ended. */
	async function readers(s: Session) {
		const cache = new CacheManager(false);
		const turn = await s.turnEnd();
		const report = (name: string) => {
			const files =
				cache.readCache<{ files?: Array<{ warnings: Row[] }> }>(name, tmpDir)
					?.data.files ?? [];
			cache.clearCache(name, tmpDir);
			// The notice of a tool that did not run has no rule.
			return files.flatMap((f) => f.warnings.filter((w) => w.rule).map(at));
		};
		cache.clearCache("turn-end-findings", tmpDir);
		return {
			told: [
				...report("code-quality-warnings"),
				...report("actionable-warnings"),
			].sort(),
			turn,
			panel: exportWidgetState()
				.files.filter((f) => path.resolve(f.filePath) === s.target)
				.flatMap((f) => (f.diagnostics ?? []).map(at))
				.sort(),
		};
	}
	const quiet = (panel: string[]) => ({ told: [], turn: "", panel });
	const open = (name: string, before: string, ext = "sh", config = REPORTS) =>
		openSession(name, "scripts/" + name + "." + ext, before, config);

	it("first edit of another line: told nowhere, all in the panel", async () => {
		const s = await open("old-first", SH);
		const edit = await s.edit("echo a", "echo b");

		expect(edit).not.toContain("warning");
		expect(await readers(s)).toEqual(quiet(SH_OLD));
		expect(
			(await rows(s.target, "dispatch_complete")).at(-1)?.metadata,
		).toMatchObject({ heldBackNotes: 4, totalDiagnostics: 0 });
		await s.end();
	});

	it("first edit of a warning's line: only that one is told", async () => {
		const s = await open("old-own", SH);
		await s.edit("echo far WARN_SH", "echo FAR WARN_SH");

		const seen = await readers(s);
		expect(seen.told).toEqual(["8:SC2086"]);
		expect(seen.turn).toContain("ℹ️ 1 new warning in");
		expect(seen.panel).toEqual(SH_OLD);
		await s.end();
	});

	it("whole-file write of an existing file: told nowhere", async () => {
		const s = await open("old-whole", SH);
		await s.write(SH.replace("echo a", "echo b"));

		expect(await readers(s)).toEqual(quiet(SH_OLD));
		await s.end();
	});

	it("new file: every one is told", async () => {
		const s = await open("old-other", "echo x\n");
		s.target = path.join(tmpDir, "scripts", "old-new.sh");
		await s.create("old-new", { path: s.target, content: SH });

		expect((await readers(s)).told).toEqual([...SH_OLD].sort());
		await s.end();
	});

	it("later edits: the panel keeps them, and a line added above tells none", async () => {
		const s = await open("old-later", SH);
		await s.edit("echo a", "echo b");
		await readers(s);
		await s.edit("echo b", "echo c");
		expect(await readers(s)).toEqual(quiet(SH_OLD));

		await s.edit("echo c", "echo c\necho d");
		expect(await readers(s)).toEqual(
			quiet(["10:SC2006", "4:SC2086", "5:SC2016", "9:SC2086"]),
		);
		await s.end();
	});

	// The linter's own run before the edit, or the last write's, says the warning
	// was not there.
	it.each([
		["first", 0],
		["second", 1],
	])(
		"%s edit causes a warning five lines away: it is told",
		async (name, before) => {
			const s = await open(
				"caused-" + name,
				"#!/bin/sh\nLOOSE=1\necho a\necho b\necho c\necho d\necho $LOOSE\n",
			);
			if (before) await s.edit("echo a", "echo aa");
			await readers(s);
			await s.edit("LOOSE=1", "echo x");

			expect((await readers(s)).told).toEqual(["7:SC2154"]);
			await s.end();
		},
	);

	// A run that reached no verdict says nothing of what the file held.
	it("a linter that failed before the edit, or on the last write, makes nothing new", async () => {
		const s = await open("old-failed", SH);
		boundary.sh.failNext = true;
		await s.edit("echo a", "echo b");
		expect(await readers(s)).toEqual(quiet(SH_OLD));
		await s.end();

		const later = await open("old-failed-later", SH);
		const runsBefore = boundary.sh.runs.length;
		// #6636 r4: the first run is the pre-edit capture; fail the write's own
		// run, so the next edit recovers from a last write that gave no answer.
		let shellcheckRuns = 0;
		boundary.sh.onRun = function failSecondRun() {
			shellcheckRuns++;
			if (shellcheckRuns === 1) {
				boundary.sh.onRun = failSecondRun;
				return;
			}
			boundary.sh.failNext = true;
		};
		await later.edit("echo a", "echo b");
		expect(shellcheckRuns).toBe(2);
		expect(boundary.sh.runs.slice(runsBefore)).toEqual([
			SH,
			SH.replace("echo a", "echo b"),
		]);
		const dispatches = await rows(later.target, "dispatch_complete");
		expect(dispatches.map((r) => r.metadata?.preEditCapture === true)).toEqual([
			true,
			false,
		]);
		const write = dispatches.at(-1)?.metadata as {
			runners?: Array<{
				id: string;
				status: string;
				skipReason?: string;
			}>;
			totalDiagnostics?: number;
		};
		// The write's own run, not the pre-edit capture, gave no answer: a fault
		// skip carries no skipReason and the write reported nothing.
		expect(write.runners?.find((r) => r.id === "shellcheck")).toMatchObject({
			status: "skipped",
		});
		expect(
			write.runners?.find((r) => r.id === "shellcheck")?.skipReason,
		).toBeUndefined();
		expect(write.totalDiagnostics).toBe(0);
		await readers(later);
		await later.edit("echo b", "echo c");
		expect(await readers(later)).toEqual(quiet(SH_OLD));
		await later.end();
	});

	it("first edit adds a second copy of an old warning: the copy is told", async () => {
		const s = await open("old-copy", SH);
		await s.edit("echo z", "echo far WARN_SH");

		expect((await readers(s)).told).toEqual(["10:SC2086"]);
		await s.end();
	});

	// #6636 r3: a same-text copy added above the old one is the written line;
	// the old occurrence shifted down is held.
	it("first edit adds a same-text copy above an old warning: the copy's line is told", async () => {
		const s = await open("old-copy-above", SH);
		await s.edit("echo o", "echo far WARN_SH\necho o");

		expect((await readers(s)).told).toEqual(["7:SC2086"]);
		await s.end();
	});

	// Recurrence: what answered on one file was stored for every file.
	it("an edit of another file between two edits changes no answer", async () => {
		const s = await open("two-files", "LOOSE=1\necho a\necho b\necho $LOOSE\n");
		await s.edit("echo a", "echo b");
		const other = path.join(tmpDir, "scripts", "two-files.ts");
		fs.writeFileSync(other, TS);
		boundary.lsp.enabled = true;
		await s.edit("const a = 1;", "const b = 1;", other);
		boundary.lsp.enabled = false;
		await readers(s);
		await s.edit("LOOSE=1", "echo x");

		expect((await readers(s)).told).toEqual(["4:SC2154"]);
		await s.end();
	});

	// Recurrence: the panel took the old row and the blocker kept for it.
	it("an old warning that is a recorded blocker is one row of the panel", async () => {
		const s = await openSession(
			"old-raised",
			"scripts/old-raised.sh",
			"echo a\necho b\n",
			{
				...REPORTS,
				warningsAsErrors: { enabled: true },
			},
		);
		expect(await s.edit("echo a", "echo a WARN_SH")).toContain("STOP");
		await s.edit("echo b", "echo c");

		expect((await readers(s)).panel).toEqual(["1:SC2086"]);
		await s.end();
	});

	// #6636 r4: one kept blocker must not drop a different message of its
	// tool and rule at the same place from the panel.
	it("a held-back warning beside a kept blocker's message is in the panel", async () => {
		const s = await open("old-twin", SH);
		await s.edit("echo a", "echo b");
		await readers(s);
		expect(await s.edit("echo b", "echo TWIN_SH")).toContain("STOP");
		await readers(s);
		await s.edit("echo m", "echo m2");

		const seen = await readers(s);
		expect(seen.told).toEqual([]);
		expect(seen.panel.filter((row) => row === "2:SC2086")).toHaveLength(2);
		await s.end();
	});

	// #6636 r5: another tool's copy at a kept blocker's place is one row, not
	// two; the blocker's own tool keeps its distinct message (the case above).
	it("a held-back warning of another tool at a kept blocker's place is in one panel row", async () => {
		const s = await open("old-xtool", "#!/bin/sh\necho a\necho m\n");
		await s.edit("echo a", "echo b");
		await readers(s);
		expect(await s.edit("echo b", "echo XTOOL_SH")).toContain("STOP");
		await readers(s);
		boundary.lsp.enabled = true;
		boundary.sh.failNext = true;
		await s.edit("echo m", "echo m2");

		const seen = await readers(s);
		expect(seen.told).toEqual([]);
		expect(seen.panel).toEqual(["2:SC2086"]);
		await s.end();
	});

	it("a language server's: the first edit tells the edited line's, a line added above none", async () => {
		boundary.lsp.enabled = true;
		const s = await open("old-server", TS, "ts");
		await s.edit("const v = 6;", "const w = 6;");
		expect(await readers(s)).toMatchObject({
			told: ["6:ts:6385"],
			panel: ["2:ts:6385", "6:ts:6385"],
		});

		await s.edit("const a = 1;", "const a = 1;\nconst b = 1;");
		expect(await readers(s)).toMatchObject({
			told: [],
			panel: ["3:ts:6385", "7:ts:6385"],
		});
		await s.end();
	});

	it("a language server silent on one write tells no old ones on the next", async () => {
		boundary.lsp.enabled = true;
		const s = await open("old-silent", TS, "ts");
		const answer = boundary.lsp.touch;
		boundary.lsp.touch = async () => ({ diags: [], inconclusive: true });
		await installLspServiceDouble({
			supportsLSP: () => true,
			hasLSP: async () => true,
			touchFile: (file: string, content: string) =>
				boundary.lsp.touch(file, content),
		});
		await s.edit("const a = 1;", "const b = 1;");
		await readers(s);
		boundary.lsp.touch = answer;
		await s.edit("const b = 1;", "const c = 1;");

		expect(await readers(s)).toMatchObject({
			told: [],
			panel: ["2:ts:6385", "6:ts:6385"],
		});
		await s.end();
	});

	it("delta off: every one is told, near the edit or not", async () => {
		const s = await openSession("old-off", "scripts/old-off.sh", SH, {
			...REPORTS,
			delta: { enabled: false },
		});
		await s.edit("echo a", "echo b");

		expect((await readers(s)).told).toEqual([...SH_OLD].sort());
		await s.end();
	});
});

/**
 * #6636: a write's line never says "clean" over a warning it could not call old
 * or new. Recurrence it prevents: "✓ Shell clean" while the run held a warning
 * back as unknown, which the late message called "cannot tell".
 */
describe("#6636: a held warning of unknown newness is named on the write", () => {
	const line = "pi-lens cannot tell whether 1 more note is new; not listed.";
	// Nothing else is listed above it, so there is no "more" to count against.
	const lineAlone = "pi-lens cannot tell whether 1 note is new; not listed.";

	async function firstWrite(name: string, before: string, after: string) {
		boundary.lsp.enabled = true;
		const s = await openSession(name, "scripts/" + name + ".sh", before);
		const out = await s.write(after);
		await s.end();
		return out;
	}

	it("a warning nobody can place: not clean, and counted", async () => {
		const out = await firstWrite(
			"unknown-one",
			"#!/bin/sh\necho a # WARN_CALL\n",
			"#!/bin/sh\necho b # WARN_CALL\n",
		);
		expect(out).not.toContain("clean");
		expect(out).toContain("Shell: no blockers");
		expect(out).toContain(lineAlone);
		expect(out).not.toContain("more note");
	});

	// A row the write's place calls old is dropped as old, not as unknown.
	it("a row placed old is not among the unknown ones", () => {
		const row = (line: number) => ({ line }) as never;
		const marks = ["old", "unknown", undefined] as const;
		const split = withoutUnknownNotes(
			[row(1), row(2), row(3)],
			() => true,
			((result: { diagnostics: object[] }) => ({
				...result,
				diagnostics: result.diagnostics.map((d, i) => ({
					...d,
					lateDelta: marks[i],
				})),
			})) as never,
			undefined,
		);
		expect(split).toEqual({ kept: [row(3)], unknown: [row(2)] });
	});

	it("a warning known old: still clean", async () => {
		boundary.lsp.enabled = true;
		const s = await openSession(
			"known-old",
			"scripts/known-old.sh",
			"#!/bin/sh\nWARN_SH\necho a\n",
		);
		const out = await s.edit("echo a", "echo b");
		await s.end();
		expect(out).toContain("Shell clean");
		expect(out).not.toContain("cannot tell");
	});

	it("an info row of unknown newness is not counted", async () => {
		boundary.sh.failNext = true;
		const out = await firstWrite(
			"unknown-info",
			"#!/bin/sh\nINFO_SH\n",
			"#!/bin/sh\nINFO_SH\necho b\n",
		);
		expect(out).toContain("Shell clean");
		expect(out).not.toContain("cannot tell");
	});

	it("a new warning beside an unknown one: both named", async () => {
		const out = await firstWrite(
			"unknown-and-new",
			"#!/bin/sh\necho a # WARN_CALL\n",
			"#!/bin/sh\necho a # WARN_CALL\nWARN_SH\n",
		);
		expect(out).toContain("1 new warning, no blockers");
		expect(out).toContain(line);
	});
});

// RECURRENCE GUARDED: #4483. A linter slower than the capture's bound left no
// seed, and one that gave no verdict left an empty one. Both read as "the file
// was clean", so an error older than the session was told as the agent's own.
describe("#4483 a linter that said nothing of the old text", () => {
	const unknownAge = (why: string, lines = "L2 (shellcheck) is") =>
		"pi-lens does not know whether " +
		lines +
		" older than this session's first edit: " +
		why;
	const NO_VERDICT = "pi-lens has no verdict from it on the old text.";

	/** Hold the capture's linter until the bound aborts it. */
	const outlastTheBound = async () => {
		const { spawnAbortScope } = await import("../clients/safe-spawn.js");
		const aborted = () =>
			new Promise<void>((resolve) =>
				spawnAbortScope
					.getStore()
					?.addEventListener("abort", () => resolve(), { once: true }),
			);
		boundary.sh.settle = aborted;
		// The late answer never comes either.
		boundary.sh.copies = aborted;
	};

	it.each(["edit", "write"] as const)(
		"holds an old error of unknown age and says why, after a slow capture (%s)",
		async (how) => {
			const s = await openSession(
				"slow-" + how,
				"scripts/slow-" + how + ".sh",
				OLD_ERROR,
			);
			await outlastTheBound();
			const out =
				how === "edit"
					? await s.edit("echo a", "echo b")
					: await s.write("#!/bin/sh\nBAD_SH\necho b\n");
			expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
			expect(out).toContain(unknownAge(NO_VERDICT));
			expect(await s.commitBlocked()).toBe(true);
			// A later write still says it: the error did not turn new.
			expect(await s.edit("echo b", "echo c")).toContain(
				unknownAge(NO_VERDICT),
			);
			const end = await s.turnEnd();
			expect(end.split(unknownAge(NO_VERDICT))).toHaveLength(2);
			await s.end();
		},
	);

	// Recurrence prevented (#6790 review F1): a run that reported a finding and
	// reached no full verdict lost it from the record, so an error the file
	// already had blocked the commit.
	it.each([
		{
			linter: "golangci-lint",
			file: "go-partial/main.go",
			config: {
				"go.mod": "module x\n\ngo 1.23\n",
				".golangci.yml": 'version: "2"\nseverity:\n  default: error\n',
				"helper.go": "package main\n\nfunc helper() {}\n",
			},
			before:
				"package main\n\nfunc main() {\n\tunused := 1\n\thelper()\n\tprintln(1)\n}\n",
			from: "println(1)",
		},
		{
			linter: "shellcheck",
			file: "scripts/part.sh",
			config: {},
			before: "#!/bin/sh\nBAD_SH\necho a\n",
			from: "echo a",
		},
	])(
		"keeps what $linter did report on the old text old",
		async ({ linter, file, config, before, from }) => {
			const dir = path.join(tmpDir, path.dirname(file));
			fs.mkdirSync(dir, { recursive: true });
			for (const [name, content] of Object.entries(config))
				fs.writeFileSync(path.join(dir, name), content as string);
			// shellcheck has no such run of its own: flag the capture's.
			const real = shellcheckRunner.run.bind(shellcheckRunner);
			vi.spyOn(shellcheckRunner, "run").mockImplementationOnce(
				async (ctx) =>
					({
						...(await real(ctx)),
						inconclusive: true,
					}) as never,
			);
			const s = await openSession("partial-" + linter, file, before);
			const out = await s.edit(from, from + " # b");
			expect(out).toContain("before this session's first edit");
			expect(out).not.toContain("STOP");
			expect(out).not.toContain("does not know whether");
			expect(await s.commitBlocked()).toBe(false);
			// The recurrence: the run on the old text held golangci-lint's lock, the
			// write's own then ended with exit 3 and its errors were never told.
			if (linter === "golangci-lint")
				expect(boundary.sh.parallel).toEqual([true, true, false, false]);
			await s.end();
		},
	);

	it("says so of an answer that arrives after the write", async () => {
		const s = await openSession("slow-late", "scripts/sl.sh", OLD_ERROR);
		boundary.sh.failNext = true;
		// The capture's run shows how slow the linter is: the write's own run
		// is then collected at turn end.
		boundary.sh.onRun = () =>
			observeRunnerLatency({
				projectRoot: tmpDir,
				runnerId: "shellcheck",
				durationMs: 6_000,
			});
		try {
			expect(await s.edit("BAD_SH", "BAD_SH # b")).not.toContain("SC1072");
			expect(await s.turnEnd()).toContain(unknownAge(NO_VERDICT));
		} finally {
			resetObservedRunnerLatency();
			await s.end();
		}
	});

	it("says so when the linter answered in time with no verdict", async () => {
		const s = await openSession("mute", "scripts/mute.sh", OLD_ERROR);
		boundary.sh.failNext = true;
		const out = await s.edit("echo a", "echo b");
		expect(out).toContain("🔴 STOP — 1 issue(s) must be fixed:");
		expect(out).toContain(unknownAge(NO_VERDICT));
		const shown = exportWidgetState().files.find((f) =>
			f.filePath.endsWith("mute.sh"),
		);
		expect(shown?.diagnostics.map((d) => [d.heldNote, d.ageLabel])).toEqual([
			[undefined, "age unknown"],
		]);
		// One record for the file and linter, however many writes repeat it.
		await s.edit("echo b", "echo c");
		await flushLatencyLog();
		const records = fs
			.readFileSync(getLatencyLogPath(), "utf8")
			.split("\n")
			.filter(
				// Each case has its own log. The row cuts a long path's end.
				(line) => line.includes('"pre-edit-capture-incomplete"'),
			);
		expect(records).toHaveLength(1);
		await s.end();
	});

	it("calls new what a later edit adds or brings back", async () => {
		const s = await openSession("later", "scripts/later.sh", OLD_ERROR);
		boundary.sh.failNext = true;
		await s.edit("echo a", "echo b");
		const added = await s.edit("echo b", "echo b\nBAD_SH # mine");
		expect(added).toContain("L4: [SC1072]");
		expect(added).toContain(unknownAge(NO_VERDICT));
		await s.edit("BAD_SH\necho b", "echo b");
		const back = await s.edit("#!/bin/sh\n", "#!/bin/sh\nBAD_SH\n");
		expect(back).toContain("L2: [SC1072]");
		expect(back).not.toContain("does not know whether");
		await s.end();
	});

	it("says so for the fifth file at a time", async () => {
		const s = await openSession("fifth", "scripts/fifth.sh", OLD_ERROR);
		const releases: (() => void)[] = [];
		const held: Promise<unknown>[] = [];
		for (let i = 0; i < 4; i++) {
			const file = path.join(tmpDir, "fifth-" + i + ".sh");
			fs.writeFileSync(file, OLD_ERROR);
			await new Promise<void>((entered) => {
				boundary.sh.settle = () =>
					new Promise<void>((resolve) => {
						releases.push(resolve);
						entered();
					});
				held.push(
					capturePreEditLinterFindings(
						file,
						tmpDir,
						{ getFlag: () => undefined },
						{ isCurrent: () => true },
					),
				);
			});
		}
		try {
			expect(await s.edit("echo a", "echo b")).toContain(
				unknownAge(
					"pi-lens checks the old text of four files at a time, each up to 1 MB.",
				),
			);
		} finally {
			releases.forEach((release) => release());
			await Promise.all(held);
		}
		await s.end();
	});
});
