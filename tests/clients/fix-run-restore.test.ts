/**
 * #3598: `cargo clippy --fix` rewrites every fixable file of the crate, but the
 * pipeline's hold on pi's file-mutation queue covers only the edited target.
 * An agent edit to a SIBLING file that lands while clippy runs was erased by
 * clippy's later write (the tool had read the file before the edit).
 *
 * The real `runPipeline` and its Rust autofix path run, and the real
 * `handleToolResult` delivers the agent's edit. Only the process boundary is
 * faked: `cargo clippy --fix` is a gated double that rewrites sibling files at
 * a moment the test chooses, so each interleaving is pinned with gates rather
 * than timers.
 *
 * Recurrence guarded: an agent edit erased by a whole-package fixer that pi's
 * queue cannot see (#3541's remainder), and the same edit lost silently when
 * the capture itself was already overwritten.
 */
import { CHECKED_BY_FIXTURE } from "../support/dispatch-verdict.js";
import * as fs from "node:fs";
import * as path from "node:path";
// pi's real per-file queue, the one its `edit`/`write` tools run under.
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import * as latencyLogger from "../../clients/latency-logger.js";
import type { BiomeClient } from "../../clients/biome-client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	type PipelineContext,
	type PipelineDeps,
	runPipeline,
} from "../../clients/pipeline.js";
import type { RuffClient } from "../../clients/ruff-client.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { _resetAgentNudgeForTests } from "../../clients/agent-nudge.js";
import { takeAgentNudge } from "../support/agent-nudges.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { HOOK_WALL_BUDGET_MS } from "../../clients/hook-budgets.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import {
	beginFixRun,
	expectationFromToolInput,
	FIX_RUN_MAX_FILE_BYTES,
	noteAgentCallEnd,
	noteAgentCallStart,
	noteAgentMutation,
	runWithFixRestore,
} from "../../clients/fix-run-restore.js";
import {
	setHostFileMutationQueueLoader,
	withHostFileMutationQueues,
} from "../../clients/file-mutation-queue.js";
import { pathBirthtimeMs } from "../../clients/path-birth.js";
import { getProcessSingleton } from "../../clients/process-singletons.js";
import { beginScope } from "../../clients/session-scope.js";
import {
	type MutationBridgeDeps,
	recordMutationOutcome,
	recordMutationThroughSeam,
} from "../../clients/mutation-bridge.js";
import { countFileLines } from "../../clients/read-guard-tool-lines.js";
import { TestRunnerClient } from "../../clients/test-runner-client.js";
import { waitFor } from "./interleaving-kit.js";
import { setupTestEnvironment } from "./test-utils.js";

const fake = vi.hoisted(() => ({
	/** The body of the fake `cargo clippy --fix`; it runs where clippy would. */
	clippy: undefined as undefined | ((cwd: string) => Promise<number>),
	/** The body of the fake `dart fix --apply`. */
	dartFix: undefined as undefined | ((cwd: string) => Promise<number>),
	/** What `dart fix` was spawned with: the argv and the directory it ran in. */
	dartFixCalls: [] as Array<{ args: readonly string[]; cwd?: string }>,
}));

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/safe-spawn.js")>();
	return {
		...actual,
		safeSpawnAsync: vi.fn(
			async (
				command: string,
				args: readonly string[],
				options?: Parameters<typeof actual.safeSpawnAsync>[2],
			) => {
				if (command === "cargo" && args[0] === "--version") {
					return { stdout: "cargo 1.82.0", stderr: "", status: 0 };
				}
				// Only the fixer is the gated double. A lint-only `cargo clippy`
				// (the rust-clippy dispatch runner, which the #4483 pre-edit
				// capture also runs at an agent edit's tool_call) answers clean.
				if (
					command === "cargo" &&
					args[0] === "clippy" &&
					args.includes("--fix")
				) {
					const status = (await fake.clippy?.(options?.cwd ?? "")) ?? 0;
					return { stdout: "", stderr: "", status };
				}
				if (command === "cargo" && args[0] === "clippy") {
					return { stdout: "", stderr: "", status: 0 };
				}
				if (command === "dart" && args[0] === "--version") {
					return { stdout: "Dart SDK version: 3.5.0", stderr: "", status: 0 };
				}
				if (command === "dart" && args[0] === "fix") {
					fake.dartFixCalls.push({ args: [...args], cwd: options?.cwd });
					const status = (await fake.dartFix?.(options?.cwd ?? "")) ?? 0;
					return { stdout: "", stderr: "", status };
				}
				return actual.safeSpawnAsync(command, [...args], options);
			},
		),
	};
});

vi.mock("../../clients/dispatch/integration.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/dispatch/integration.js")
	>()),
	dispatchLintWithResult: vi.fn(),
	computeCascadeForFile: vi.fn().mockResolvedValue(undefined),
}));
import { dispatchLintWithResult } from "../../clients/dispatch/integration.js";

import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";

function gate() {
	let open!: () => void;
	const p = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { p, open };
}

/** The registry of runs whose restore has not ended (`fix-run-restore.ts`). */
function activeFixRuns(): Set<unknown> {
	return getProcessSingleton<{ active: Set<unknown> }>(
		"fix-run-restore",
		2,
		() => ({ active: new Set() }),
	).active;
}

/**
 * The restore ends after the pipeline's result (#3830), so a test that reads
 * what it wrote, or the notice it queued, waits for the registry to empty and
 * then lets the notice's promise chain run.
 */
async function restoreSettled(): Promise<void> {
	await waitFor(
		() => activeFixRuns().size,
		(size) => size === 0,
		{ timeoutMs: 3000 },
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
}

const ORIGINAL = "pub fn f() { let x = 1; }\n";
const TOOL_FIXED = "pub fn f() { let _x = 1; }\n";
const KIND = "fix-run-agent-edit-overwritten";

// File level, so the three describes that never install a service keep the
// "no service" answer the former `getLSPService: vi.fn()` gave them; the first
// describe's own hook installs the double over it.
beforeEach(async () => {
	await installLspServiceDouble(null);
});

// This file drives the real `runPipeline` / `handleToolResult` from several
// describes, so the autofix trust gate (#5851) must see a trusted project.
beforeEach(() => {
	setProjectTrustState("trusted");
});
afterEach(() => {
	resetProjectTrust();
});

describe("whole-package fixer restores agent edits (#3598)", () => {
	let tmpDir: string;
	let cleanup: () => void;
	let srcDir: string;
	let mainRs: string;
	let previousDebounce: string | undefined;

	beforeEach(async () => {
		notices = [];
		resetDegradationLedger();
		_resetAgentNudgeForTests();
		previousDebounce = process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = "0";
		// `{ rootMarker: false }`: this describe drives the real `runPipeline` and
		// `handleToolResult`, so a fixture that carries the shared `.git` marker is
		// a *project root* to the LSP seam, and every case booted the auxiliary
		// language servers (`opengrep lsp`, `typos-lsp`) against a root it does not
		// assert anything about: 53 pairs of children for this file, and with them
		// the neighbours it starved in CI (#4574: the census file beside it ran
		// 4.5-5.5 s against a 5000 ms budget, master 0.9-2.4 s). The cell asserts no
		// root resolution, and its Rust root comes from the `Cargo.toml` markers it
		// writes below, not from `.git`.
		const env = setupTestEnvironment("pi-lens-fix-run-restore-", {
			rootMarker: false,
		});
		tmpDir = env.tmpDir;
		cleanup = env.cleanup;
		const crateDir = path.join(tmpDir, "crate");
		srcDir = path.join(crateDir, "src");
		fs.mkdirSync(srcDir, { recursive: true });
		fs.writeFileSync(
			path.join(crateDir, "Cargo.toml"),
			'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n',
		);
		fs.writeFileSync(
			path.join(tmpDir, "Cargo.toml"),
			'[workspace]\nmembers = ["crate"]\n',
		);
		mainRs = path.join(srcDir, "main.rs");
		fs.writeFileSync(mainRs, "mod a;\nmod b;\nfn main() {}\n");
		fs.writeFileSync(path.join(srcDir, "a.rs"), ORIGINAL);
		fs.writeFileSync(path.join(srcDir, "b.rs"), ORIGINAL);
		await installLspServiceDouble({
			supportsLSP: vi.fn().mockReturnValue(true),
			hasLSP: vi.fn().mockResolvedValue(true),
		});
		vi.mocked(dispatchLintWithResult).mockReset();
		vi.mocked(dispatchLintWithResult).mockResolvedValue({
			diagnostics: [],
			blockers: [],
			warnings: [],
			baselineWarningCount: 0,
			fixed: [],
			resolvedCount: 0,
			output: "",
			blockerOutput: "",
			verdict: CHECKED_BY_FIXTURE,
			hasBlockers: false,
		});
	});

	afterEach(() => {
		fake.clippy = undefined;
		fake.dartFix = undefined;
		fake.dartFixCalls.length = 0;
		if (previousDebounce === undefined)
			delete process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		else process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = previousDebounce;
		cleanup();
	});

	function pipelineDeps(): PipelineDeps {
		return {
			biomeClient: {
				isSupportedFile: () => true,
				ensureAvailable: async () => false,
				fixFileAsync: async () => ({ success: true, changed: false, fixed: 0 }),
			} as unknown as BiomeClient,
			ruffClient: {
				isPythonFile: () => false,
				ensureAvailable: async () => false,
			} as unknown as RuffClient,
			testRunnerClient: new TestRunnerClient(),
			getFormatService: () => ({}) as never,
			fixedThisTurn: new Set(),
		} as PipelineDeps;
	}

	/** The loss notices the pipeline handed to its host (the advisory queue's seam). */
	let notices: string[] = [];
	const noticeText = () => notices.join("\n");

	function pipelineContext(filePath: string): PipelineContext {
		return {
			filePath,
			cwd: tmpDir,
			toolName: "write",
			// #5851: the package-wide writers these cells fake (rust-clippy,
			// dart-analyze) also need the explicit opt-in when trusted.
			getFlag: (name) => name === "lens-package-wide-autofix",
			dbg: () => {},
			onFixRunLoss: (notice) => notices.push(notice),
		};
	}

	/** `runPipeline`, then the restore it detached from its result (#3830). */
	async function runPipelineSettled(
		...args: Parameters<typeof runPipeline>
	): Promise<Awaited<ReturnType<typeof runPipeline>>> {
		const result = await runPipeline(...args);
		await restoreSettled();
		return result;
	}

	/**
	 * The agent's own `edit` of `file`, delivered the way pi delivers it: the
	 * host tool writes the file, then the real tool_result handler runs.
	 * `write` is separate from `deliver` so a test can put the fixer's write
	 * between the two.
	 */
	function agentEdit(
		file: string,
		newText: string,
		kind: "edit" | "write" = "edit",
		isError = false,
		opts: {
			/** The bytes the host tool leaves on disk (default `newText\n`). */
			bytes?: string;
			/** The executed tool input (default: a one-edit `edit`, or a `write`). */
			input?: Record<string, unknown>;
			/** Correlates `start` and `deliver`, as pi's tool_call/tool_result do. */
			toolCallId?: string;
			/** A write runs the immediate autofix: leave it on for a test about it. */
			autofix?: boolean;
			/** An `edit` of a file the agent never read is blocked at tool_call. */
			skipReadGuard?: boolean;
		} = {},
	) {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "fix-run-restore" });
		runtime.beginTurn();
		const input =
			opts.input ??
			(kind === "write"
				? { path: file, content: `${newText}\n` }
				: { path: file, edits: [{ oldText: "let x = 1;", newText }] });
		return {
			runtime,
			write: () => fs.writeFileSync(file, opts.bytes ?? `${newText}\n`),
			/** pi's tool_call for this edit: the host tool is about to run. */
			start: async () => {
				return runHandlerExpectingNoThrow(() =>
					handleToolCall({
						event: {
							toolCallId: opts.toolCallId,
							toolName: kind,
							input,
						},
						ctx: { cwd: tmpDir },
						lensEnabled: true,
						getFlag: (flag: string) =>
							flag === "no-lsp" ||
							(opts.skipReadGuard === true && flag === "no-read-guard"),
						dbg: () => {},
						runtime,
						cacheManager: new CacheManager(false),
						ensureLSPConfigInitialized: async () => {},
						updateLspStatus: () => {},
						resetLSPService: () => {},
					} as never),
				);
			},
			deliver: async () => {
				await handleToolResult({
					event: {
						toolCallId: opts.toolCallId,
						toolName: kind,
						input,
						details: {},
						content: [{ type: "text", text: "ok" }],
						...(isError && { isError: true }),
					},
					// A write runs the immediate autofix, which would start a second
					// fake clippy inside this delivery.
					getFlag: (flag: string) =>
						(kind === "write" && !opts.autofix && flag === "no-autofix") ||
						// #5851: an autofix-carrying write opts the package-wide
						// writers in, the way the host wiring resolves the project flag.
						(opts.autofix === true && flag === "lens-package-wide-autofix"),
					dbg: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					biomeClient: {},
					ruffClient: {},
					testRunnerClient: {},
					resetLSPService: () => {},
					agentBehaviorRecord: () => [],
					formatBehaviorWarnings: () => "",
				} as unknown as Parameters<typeof handleToolResult>[0]);
			},
		};
	}

	function overwrittenCount(): number {
		return (
			getDegradationSummary().find((group) => group.kind === KIND)?.count ?? 0
		);
	}

	it("keeps an agent edit to a sibling file that landed during the run", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		proceed.open();
		const result = await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(result.changedFiles ?? []).not.toContain(aRs);
		expect(overwrittenCount()).toBe(1);
	}, 10000);

	// #4320 r3 (G4): the restore rewrites the agent's file through a temp file
	// and a rename, so the file gets a new inode born now. Without the carried
	// birth its next first open told the language server Created, and every
	// cached finding of that server under the root was dropped and re-checked.
	it("keeps the restored file's path birth across its atomic rewrite", async (ctx) => {
		const aRs = path.join(srcDir, "a.rs");
		const born = fs.statSync(aRs);
		if (!(born.birthtimeMs > 0)) ctx.skip("filesystem reports no birth time");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		proceed.open();
		await run;

		const restored = fs.statSync(aRs);
		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(restored.ino).not.toBe(born.ino);
		expect(pathBirthtimeMs(restored)).toBe(born.birthtimeMs);
	}, 10000);

	it("leaves the tool's fix on a sibling the agent did not edit", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const bRs = path.join(srcDir, "b.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			fs.writeFileSync(bRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		proceed.open();
		const result = await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(fs.readFileSync(bRs, "utf-8")).toBe(TOOL_FIXED);
		expect(result.changedFiles).toContain(bRs);
	});

	it("does not rewrite a sibling the agent edited and the tool did not touch", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		// A fixed old mtime: any rewrite after this moves it.
		fs.utimesSync(aRs, 1_000_000, 1_000_000);
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(fs.statSync(aRs).mtimeMs).toBe(1_000_000_000);
		expect(overwrittenCount()).toBe(0);
	});

	it("leaves a file the tool created alone", async () => {
		const created = path.join(srcDir, "generated.rs");
		const started = gate();
		const created$ = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			fs.writeFileSync(created, "let x = 1;\n// created by the tool\n");
			created$.open();
			await proceed.p;
			fs.writeFileSync(created, "// tool rewrote its own file\n");
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		await created$.p;
		// The agent edits the tool's new file during the run. It was not in the
		// pre-run set, so nothing is captured and the tool's rewrite stands.
		const edit = agentEdit(created, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(created, "utf-8")).toBe(
			"// tool rewrote its own file\n",
		);
		expect(overwrittenCount()).toBe(0);
	});

	it("restores the agent edit even when the tool exits nonzero after writing", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 101;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(overwrittenCount()).toBe(1);
	});

	/**
	 * #6543: a restore puts a file back only inside the session's writable roots,
	 * the rule every other writer of source files already follows.
	 */
	describe("the workspace rule for a restored edit (#6543)", () => {
		let outsideDir: string;
		let cleanupOutside: () => void;
		beforeEach(() => {
			const env = setupTestEnvironment("pi-lens-fix-run-elsewhere-", {
				rootMarker: false,
			});
			outsideDir = env.tmpDir;
			cleanupOutside = env.cleanup;
		});
		afterEach(() => cleanupOutside());

		/** The writers the guard refused, by its rows' reasons (a long path is cut in the subject). */
		const refusals = () =>
			getDegradationSummary()
				.filter((group) => group.kind === "adopted-root-writer-skipped")
				.flatMap((group) => group.latestReasons)
				.map((row) => row.reason.split(" ")[0]);

		/** A run over the crate; `during` happens after the agent edits `file`. */
		async function editDuringRun(
			file: string,
			during: () => void,
			{
				target,
				sessionRoot,
				cwd,
			}: { target: string; sessionRoot: string; cwd?: string } = {
				target: mainRs,
				sessionRoot: tmpDir,
			},
		) {
			const started = gate();
			const proceed = gate();
			fake.dartFix = fake.clippy = async () => {
				started.open();
				await proceed.p;
				return 0;
			};
			const run = runPipelineSettled(
				{
					...pipelineContext(target),
					cwd: cwd ?? sessionRoot,
					projectRoot: sessionRoot,
				},
				pipelineDeps(),
			);
			await started.p;
			const edit = agentEdit(file, "let AGENT = 1;");
			edit.runtime.projectRoot = sessionRoot;
			edit.write();
			await edit.deliver();
			during();
			proceed.open();
			await run;
		}

		it.skipIf(process.platform === "win32")(
			"does not restore into a folder that moved out of the workspace, and names the file",
			async () => {
				const partDir = path.join(srcDir, "part");
				fs.mkdirSync(partDir);
				const cRs = path.join(partDir, "c.rs");
				fs.writeFileSync(cRs, ORIGINAL);
				const moved = path.join(outsideDir, "part");

				await editDuringRun(cRs, () => {
					fs.renameSync(partDir, moved);
					fs.symlinkSync(moved, partDir);
					fs.writeFileSync(path.join(moved, "c.rs"), "outside\n");
				});

				expect(fs.readFileSync(path.join(moved, "c.rs"), "utf-8")).toBe(
					"outside\n",
				);
				expect(noticeText()).toContain("c.rs");
				expect(noticeText()).toContain("cannot confirm your edit survived");
				expect(refusals()).toEqual(["fix-run-restore"]);
				expect(
					getDegradationSummary().find((group) => group.kind === KIND)
						?.latestReasons[0]?.reason,
				).toContain("0 restored, 0 lost, 1 possibly lost");
			},
		);

		it.skipIf(process.platform === "win32")(
			"restores into a folder that moved within the workspace",
			async () => {
				const partDir = path.join(srcDir, "part");
				fs.mkdirSync(partDir);
				const cRs = path.join(partDir, "c.rs");
				fs.writeFileSync(cRs, ORIGINAL);
				const moved = path.join(tmpDir, "shared");

				await editDuringRun(cRs, () => {
					fs.renameSync(partDir, moved);
					fs.symlinkSync(moved, partDir);
					fs.writeFileSync(path.join(moved, "c.rs"), TOOL_FIXED);
				});

				expect(fs.readFileSync(path.join(moved, "c.rs"), "utf-8")).toBe(
					"let AGENT = 1;\n",
				);
				expect(noticeText()).toBe("");
				expect(refusals()).toEqual([]);
			},
		);

		it.skipIf(process.platform === "win32")(
			"leaves a file that now names one outside the workspace as it is",
			async () => {
				const aRs = path.join(srcDir, "a.rs");
				const target = path.join(outsideDir, "a.rs");
				fs.writeFileSync(target, "outside\n");

				await editDuringRun(aRs, () => {
					fs.rmSync(aRs);
					fs.symlinkSync(target, aRs);
				});

				expect(fs.readFileSync(target, "utf-8")).toBe("outside\n");
				expect(fs.lstatSync(aRs).isSymbolicLink()).toBe(true);
				expect(noticeText()).toContain("a.rs");
			},
		);

		it.each([
			["crate", "Cargo.toml", "rs"],
			["Dart package", "pubspec.yaml", "dart"],
		])(
			"does not restore a %s file above a session opened in a subfolder, and names it",
			async (_label, manifest, extension) => {
				const pkgDir = path.join(tmpDir, "outer");
				const sessionRoot = path.join(pkgDir, "src");
				fs.mkdirSync(sessionRoot, { recursive: true });
				fs.writeFileSync(path.join(pkgDir, manifest), "name: outer\n");
				const target = path.join(sessionRoot, `main.${extension}`);
				const sibling = path.join(pkgDir, `other.${extension}`);
				fs.writeFileSync(target, ORIGINAL);
				fs.writeFileSync(sibling, ORIGINAL);

				await editDuringRun(
					sibling,
					() => fs.writeFileSync(sibling, TOOL_FIXED),
					{ target, sessionRoot },
				);

				expect(fs.readFileSync(sibling, "utf-8")).toBe(TOOL_FIXED);
				expect(noticeText()).toContain(path.basename(sibling));
				expect(refusals()).toEqual(["fix-run-restore"]);
			},
		);

		/**
		 * The fence is the session root, not the run's cwd: a package below the
		 * session holds a file that moved out of it and stayed in the session.
		 * Passing `cwd` where `sessionRoot` belongs refuses this restore (#6543 r2).
		 */
		it.skipIf(process.platform === "win32").each([
			["crate", "Cargo.toml", "rs"],
			["Dart package", "pubspec.yaml", "dart"],
		])(
			"restores a %s file into a folder that moved out of its package but stayed in the session",
			async (_label, manifest, extension) => {
				const pkgDir = path.join(tmpDir, "pkg");
				const libDir = path.join(pkgDir, "lib");
				fs.mkdirSync(libDir, { recursive: true });
				fs.writeFileSync(path.join(pkgDir, manifest), "name: pkg\n");
				const target = path.join(libDir, `main.${extension}`);
				fs.writeFileSync(target, ORIGINAL);
				const partDir = path.join(libDir, "part");
				fs.mkdirSync(partDir);
				const file = path.join(partDir, `c.${extension}`);
				fs.writeFileSync(file, ORIGINAL);
				const moved = path.join(tmpDir, "shared");

				await editDuringRun(
					file,
					() => {
						fs.renameSync(partDir, moved);
						fs.symlinkSync(moved, partDir);
						fs.writeFileSync(path.join(moved, `c.${extension}`), TOOL_FIXED);
					},
					{ target, sessionRoot: tmpDir, cwd: pkgDir },
				);

				expect(
					fs.readFileSync(path.join(moved, `c.${extension}`), "utf-8"),
				).toBe("let AGENT = 1;\n");
				expect(noticeText()).toBe("");
				expect(refusals()).toEqual([]);
			},
		);
	});

	it("records exactly one degradation for a run that overwrote several edits", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const bRs = path.join(srcDir, "b.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			fs.writeFileSync(bRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		for (const file of [aRs, bRs]) {
			const edit = agentEdit(file, "let AGENT = 1;");
			edit.write();
			await edit.deliver();
		}
		proceed.open();
		await run;

		expect(overwrittenCount()).toBe(1);
		expect(fs.readFileSync(aRs, "utf-8")).toBe("let AGENT = 1;\n");
		expect(fs.readFileSync(bRs, "utf-8")).toBe("let AGENT = 1;\n");
	});

	it("reports a lost edit by file name when the tool wrote before the capture", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		// The agent's host tool wrote a.rs; the fixer then wrote its stale-based
		// content; only THEN does pi-lens's tool_result read the file.
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
		expect(noticeText()).toContain("a.rs");
		expect(noticeText()).toContain("re-apply");
		expect(overwrittenCount()).toBe(1);
	});

	// Recurrence: AGENTS.md shape 53. The notice is delivered from a detached
	// promise chain (#3830), so a host callback that throws would be an unhandled
	// rejection, which kills the pi host. It is a debug line instead.
	it("survives a loss-notice callback that throws", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};
		const dbg = vi.fn();
		const run = runPipelineSettled(
			{
				...pipelineContext(mainRs),
				dbg,
				onFixRunLoss: () => {
					throw new Error("advisory queue exploded");
				},
			},
			pipelineDeps(),
		);
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		await run;

		expect(dbg).toHaveBeenCalledWith(
			expect.stringContaining(
				"fix-run loss notice failed: advisory queue exploded",
			),
		);
	});

	it("warns at agent_end when the deferred fix run overwrote an edit it could not restore", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
		const notify = vi.fn();

		const drain = handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify,
			dbg: () => {},
			runtime,
			cacheManager: { addModifiedRange: vi.fn() } as never,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
		});
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		await drain;

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("a.rs"),
			"warning",
		);
		// The agent, not only the UI, is told: the next `context` call of THIS
		// session carries it, and another session's call (#3748) does not.
		expect(takeAgentNudge(beginScope({ role: "secondary" }))).toBeUndefined();
		const nudge = takeAgentNudge(runtime.sessionScope);
		expect(nudge?.messages[0]?.content).toContain("a.rs");
	});

	// Recurrence: #5114 verify r2 F5. A concurrent secondary (#473) shares the
	// coordinator, whose scope is the primary's; the drain queued the loss
	// notice there, so the secondary's own context never carried it. The
	// caller names the session (`advisoryScope`), as tool_result does.
	it("tells a concurrent secondary, not the primary, about its own lost edit (#5108 F5)", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(
			mainRs,
			tmpDir,
			"edit",
			tmpDir,
			"autofix",
			"pi-5108-secondary",
		);
		const secondary = beginScope({ role: "secondary" });

		const drain = handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify: () => {},
			dbg: () => {},
			runtime,
			cacheManager: { addModifiedRange: vi.fn() } as never,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
			currentSessionId: "pi-5108-secondary",
			sessionRole: "concurrent-secondary",
			advisoryScope: secondary.capture(),
		} as never);
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		await drain;

		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
		const nudge = takeAgentNudge(secondary);
		expect(nudge?.messages[0]?.content).toContain("a.rs");
	});

	// Recurrence: #3915 review. The loss notice runs in the promise `bounded()`
	// awaits, so a `notify` that throws there rejected the whole agent_end drain
	// (or, once the deadline had fired, was swallowed by the boxed handler) and
	// left no trace of the lost notice. The failure is a degradation record.
	it("records a degradation when the loss notice's notify throws (#3915)", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");

		const drain = handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify: () => {
				throw new Error("notify exploded");
			},
			dbg: () => {},
			runtime,
			cacheManager: { addModifiedRange: vi.fn() } as never,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
		});
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		await drain;

		expect(
			takeAgentNudge(runtime.sessionScope)?.messages[0]?.content,
		).toContain("a.rs");
		const group = getDegradationSummary().find(
			(candidate) => candidate.kind === "fix-run-loss-notice-failed",
		);
		expect(group?.count).toBe(1);
		expect(group?.latestReasons.at(-1)?.reason).toContain("notify exploded");
	});

	// Recurrence: #5891 r4 (Greptile P1). The deferred sibling-file notice ran
	// before the drain recorded its writes, so a host `notify` that threw there
	// skipped the write record of every changed file and requeued the finished
	// fix as `autofix-failed`. The notice now shares the loss notice's seam.
	it("records the fixer's sibling write and fails nothing when the sibling notice's notify throws", async () => {
		const bRs = path.join(srcDir, "b.rs");
		fake.clippy = async () => {
			fs.writeFileSync(bRs, TOOL_FIXED);
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
		const cacheManager = new CacheManager(false);

		const summary = await handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify: () => {
				throw new Error("notify exploded");
			},
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
		});
		await restoreSettled();

		expect(fs.readFileSync(bRs, "utf-8")).toBe(TOOL_FIXED);
		expect(summary?.failed).toEqual([]);
		// The sibling write reached the saved worklist, not only the call to it.
		const saved = cacheManager.readTurnState(tmpDir);
		expect(Object.keys(saved.files)).toContain("crate/src/b.rs");
		expect(
			saved.files["crate/src/b.rs"]?.modifiedRanges.length,
		).toBeGreaterThan(0);
		expect(
			takeAgentNudge(runtime.sessionScope)?.messages[0]?.content,
		).toContain("b.rs");
		const group = getDegradationSummary().find(
			(candidate) => candidate.kind === "fix-run-loss-notice-failed",
		);
		expect(group?.latestReasons.at(-1)?.reason).toBe(
			"the deferred autofix sibling-change notice failed: notify exploded",
		);
	});

	// Recurrence: #5891 r5 (CodeRabbit ALcJN). Both drain notices recorded
	// under one (kind, drained file) key, so a loss notice that failed after
	// the sibling notice had failed for the same file left no record.
	it("records each failed drain notice for one file, sibling and loss", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const bRs = path.join(srcDir, "b.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(bRs, TOOL_FIXED);
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
		const cacheManager = new CacheManager(false);

		const drain = handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify: () => {
				throw new Error("notify exploded");
			},
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
		});
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		proceed.open();
		const summary = await drain;
		await restoreSettled();

		expect(summary?.failed).toEqual([]);
		// The sibling write reached the saved worklist, not only the call to it.
		const saved = cacheManager.readTurnState(tmpDir);
		expect(Object.keys(saved.files)).toContain("crate/src/b.rs");
		expect(
			saved.files["crate/src/b.rs"]?.modifiedRanges.length,
		).toBeGreaterThan(0);
		const group = getDegradationSummary().find(
			(candidate) => candidate.kind === "fix-run-loss-notice-failed",
		);
		expect(group?.latestReasons.map((entry) => entry.reason).sort()).toEqual([
			"the deferred autofix loss notice failed: notify exploded",
			"the deferred autofix sibling-change notice failed: notify exploded",
		]);
	});

	// Recurrence: #3915 verify round 2 (F6). The case above never fires the
	// bound, so the post-bound path where a throwing notify was swallowed with
	// no record was proven only by probe. This variant holds a.rs past the bound.
	it(
		"records the loss-notice failure once when the bound fired first (#3915)",
		// The arming wait is 10s times PI_LENS_TEST_TIMEOUT_SCALE; the budget scales
		// with it, and the 5s default would cut the wait.
		{ timeout: scaledTestTimeout(60_000) },
		async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const held = gate();
			const release = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				return 0;
			};
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = tmpDir;
			runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
			let settled = false;
			let holder: Promise<void> | undefined;
			const previousTestMode = process.env.PI_LENS_TEST_MODE;
			await latencyLogger.flushLatencyLog();
			const logPath = latencyLogger.getLatencyLogPath();
			const fromByte = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
			const drain = handleAgentEnd({
				ctxCwd: tmpDir,
				getFlag: (name: string) =>
					name === "no-lsp" || name === "lens-package-wide-autofix",
				notify: () => {
					throw new Error("notify exploded");
				},
				dbg: () => {},
				runtime,
				cacheManager: { addModifiedRange: vi.fn() } as never,
				biomeClient: {} as never,
				ruffClient: {} as never,
				getFormatService: () =>
					({
						recordRead: () => {},
						formatFile: async (filePath: string) => ({
							filePath,
							formatters: [],
							anyChanged: false,
							allSucceeded: true,
						}),
					}) as never,
			}).then(() => {
				settled = true;
			});
			try {
				// These assertions read the real sink, suppressed by default in Vitest.
				process.env.PI_LENS_TEST_MODE = "0";
				await started.p;
				const edit = agentEdit(aRs, "let AGENT = 1;");
				edit.write();
				fs.writeFileSync(aRs, TOOL_FIXED);
				await edit.deliver();
				holder = withFileMutationQueue(aRs, async () => {
					held.open();
					await release.p;
				});
				await held.p;
				// Fake only the timer APIs. Keep fs and setImmediate real.
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				proceed.open();
				// A real queue witness: the drain released its target hold.
				await withFileMutationQueue(mainRs, async () => {});
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(settled).toBe(false);
				// The bound is armed after the drain's real I/O (the fixer's restore),
				// which no production event announces. Recurrence: #4850, where a
				// 100-turn spin ended before that I/O did on a loaded CI host. Wait on
				// real time instead: `setTimeout` is faked here, so the kit's wait
				// yields on `setImmediate`, and its deadline reads the real clock.
				await waitFor(
					() => vi.getTimerCount(),
					(count) => count > 0,
					{
						timeoutMs: 10_000,
						yieldControl: () =>
							new Promise<void>((resolve) => setImmediate(resolve)),
					},
				);
				expect(vi.getTimerCount()).toBeGreaterThan(0);
				await vi.advanceTimersByTimeAsync(
					HOOK_WALL_BUDGET_MS.agent_settled - 1,
				);
				expect(settled).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(settled).toBe(true);
				vi.useRealTimers();
				release.open();
				await holder;
				await drain;
				await restoreSettled();
				expect(
					getDegradationSummary().find(
						(candidate) => candidate.kind === "fix-run-loss-notice-failed",
					)?.count,
				).toBe(1);
				await latencyLogger.flushLatencyLog();
				const read = readNdjsonRows(logPath, fromByte);
				expect(read.skipped).toBe(0);
				const rows = read.rows.filter((row) => {
					const meta = row.metadata as Record<string, unknown> | undefined;
					return (
						row.phase === "degradation_ledger" &&
						meta?.kind === "fix-run-loss-notice-failed"
					);
				});
				expect(rows).toHaveLength(1);
			} finally {
				if (previousTestMode === undefined)
					delete process.env.PI_LENS_TEST_MODE;
				else process.env.PI_LENS_TEST_MODE = previousTestMode;
				vi.useRealTimers();
				proceed.open();
				release.open();
				await holder;
				await drain;
				await restoreSettled();
			}
		},
	);

	it("does not hand a lost-edit advisory to the session that replaced the drain's own (#3748)", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
		const notify = vi.fn();

		const drain = handleAgentEnd({
			ctxCwd: tmpDir,
			getFlag: (name: string) =>
				name === "no-lsp" || name === "lens-package-wide-autofix",
			notify,
			dbg: () => {},
			runtime,
			cacheManager: { addModifiedRange: vi.fn() } as never,
			biomeClient: {} as never,
			ruffClient: {} as never,
			getFormatService: () =>
				({
					recordRead: () => {},
					formatFile: async (filePath: string) => ({
						filePath,
						formatters: [],
						anyChanged: false,
						allSucceeded: true,
					}),
				}) as never,
		});
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		fs.writeFileSync(aRs, TOOL_FIXED);
		await edit.deliver();
		// `/new` lands while the drain awaits its fixer.
		runtime.resetForSession();
		proceed.open();
		await drain;

		expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
	});

	it("reports a lost write when the tool overwrote it before the capture", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const write = agentEdit(aRs, "let AGENT = 1;", "write");
		write.write();
		// The tool's stale-based bytes contain none of the agent's content.
		fs.writeFileSync(aRs, TOOL_FIXED);
		await write.deliver();
		proceed.open();
		await run;

		expect(noticeText()).toContain("a.rs");
		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
	});

	it("does not capture or report an edit the host tool failed", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		// The tool fixed a.rs; the agent's edit of it then failed (nothing written).
		fs.writeFileSync(aRs, TOOL_FIXED);
		const failed = agentEdit(aRs, "let AGENT = 1;", "edit", true);
		await failed.deliver();
		proceed.open();
		await run;

		expect(noticeText()).not.toContain("re-apply");
		expect(overwrittenCount()).toBe(0);
		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
	});

	// --- Round 2 (#3741 review): the restore never writes over content newer
	// than the capture, and never recreates a file absent at restore time. ---

	it("restores an edit to a CRLF file whose multi-line newText the host normalised to LF", async () => {
		// F1: pi's edit tool matches in LF and writes the file back in its
		// original line endings, so the input's newText never appears in the
		// bytes on disk verbatim.
		const aRs = path.join(srcDir, "a.rs");
		fs.writeFileSync(aRs, "pub fn f() {\r\n    let x = 1;\r\n}\r\n");
		const agentBytes =
			"pub fn f() {\r\n    let a = 1;\r\n    let b = 2;\r\n}\r\n";
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, "pub fn f() {\r\n    let _x = 1;\r\n}\r\n");
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let a = 1;\n    let b = 2;", "edit", false, {
			bytes: agentBytes,
		});
		edit.write();
		await edit.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe(agentBytes);
		expect(noticeText()).not.toContain("re-apply");
		expect(overwrittenCount()).toBe(1);
	});

	it("still reports a CRLF edit the tool overwrote before the capture", async () => {
		const aRs = path.join(srcDir, "a.rs");
		fs.writeFileSync(aRs, "pub fn f() {\r\n    let x = 1;\r\n}\r\n");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let a = 1;\n    let b = 2;", "edit", false, {
			bytes: "pub fn f() {\r\n    let a = 1;\r\n    let b = 2;\r\n}\r\n",
		});
		edit.write();
		fs.writeFileSync(aRs, "pub fn f() {\r\n    let _x = 1;\r\n}\r\n");
		await edit.deliver();
		proceed.open();
		await run;

		expect(noticeText()).toContain("a.rs");
	});

	it("does not recreate a file the agent deleted after its edit", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		fs.rmSync(aRs);
		proceed.open();
		await run;

		expect(fs.existsSync(aRs)).toBe(false);
		expect(overwrittenCount()).toBe(0);
	});

	it("does not recreate the old path of a file the agent renamed after its edit", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const renamed = path.join(srcDir, "a2.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		fs.renameSync(aRs, renamed);
		proceed.open();
		await run;

		expect(fs.existsSync(aRs)).toBe(false);
		expect(fs.readFileSync(renamed, "utf-8")).toBe("let AGENT = 1;\n");
	});

	it("does not restore an older capture over a newer edit whose tool_result is late", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const first = agentEdit(aRs, "let ONE = 1;");
		first.write();
		await first.deliver();
		// The second edit's host tool has started and written; pi has not yet
		// delivered its tool_result when the fixer run settles.
		const second = agentEdit(aRs, "let TWO = 1;", "write", false, {
			toolCallId: "late-2",
		});
		await second.start();
		second.write();
		proceed.open();
		await run;
		await second.deliver();

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let TWO = 1;\n");
		expect(noticeText()).toContain("a.rs");
		// #3830: the skip is counted once, so an operator can see how often a
		// newer edit won.
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "fix-run-restore-skipped-newer-edit",
			)?.count,
		).toBe(1);
	});

	it("restores after a second edit whose tool_result was delivered", async () => {
		// The in-flight mark ends at the tool_result: a delivered edit is captured.
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const second = agentEdit(aRs, "let TWO = 1;", "write", false, {
			toolCallId: "delivered-2",
		});
		await second.start();
		second.write();
		await second.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let TWO = 1;\n");
		expect(overwrittenCount()).toBe(1);
	});

	it("does not treat a blocked edit as in flight", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const first = agentEdit(aRs, "let ONE = 1;");
		first.write();
		await first.deliver();
		// pi-lens's read guard refuses an edit of a file this session never read:
		// the host tool never runs and no tool_result follows.
		const blocked = agentEdit(aRs, "let TWO = 1;", "edit", false, {
			toolCallId: "blocked-2",
		});
		const verdict = await blocked.start();
		expect(verdict).toMatchObject({ block: true });
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		expect(noticeText()).not.toContain("cannot confirm");
	});

	// Recurrence: #4185 round 1 F2. #4138 attributes reads at tool_call, and the
	// same branch noted the call in flight, so a read of the sibling during the
	// run stopped the restore: the tool's bytes stayed on disk and the agent's
	// edit was reported possibly lost. A read changes no bytes.
	it("does not treat an in-flight read as an in-flight mutation", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const first = agentEdit(aRs, "let ONE = 1;");
		first.write();
		await first.deliver();
		// pi's tool_call for a read of the sibling; its tool_result has not come.
		await runHandlerExpectingNoThrow(() =>
			handleToolCall({
				event: { toolCallId: "read-2", toolName: "read", input: { path: aRs } },
				ctx: { cwd: tmpDir },
				lensEnabled: true,
				getFlag: (flag: string) =>
					flag === "no-lsp" || flag === "no-complexity",
				dbg: () => {},
				runtime: first.runtime,
				cacheManager: new CacheManager(false),
				ensureLSPConfigInitialized: async () => {},
				updateLspStatus: () => {},
				resetLSPService: () => {},
			} as never),
		);
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		expect(noticeText()).not.toContain("cannot confirm");
	});

	it("does not write over a newer edit that lands while the restore is reading", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "let ONE = 1;");
		edit.write();
		await edit.deliver();
		// The boundary double: a newer edit lands right after the restore's read.
		const realRead = fs.promises.readFile;
		let armed = true;
		const spy = vi
			.spyOn(fs.promises, "readFile")
			.mockImplementation(async (...args: Parameters<typeof realRead>) => {
				const bytes = await realRead(...args);
				if (armed && String(args[0]) === aRs) {
					armed = false;
					fs.writeFileSync(aRs, "let NEWER = 1;\n");
				}
				return bytes;
			});
		try {
			proceed.open();
			await run;
			expect(fs.readFileSync(aRs, "utf-8")).toBe("let NEWER = 1;\n");
			expect(noticeText()).toContain("a.rs");
		} finally {
			spy.mockRestore();
		}
	});

	it("names a bridged edit as possibly lost, since nothing verifies its bytes", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		fs.writeFileSync(aRs, "let BRIDGED = 1;\n");
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "fix-run-restore-possibly" });
		runtime.beginTurn();
		recordMutationThroughSeam(
			{ filePath: aRs, kind: "edit" },
			{
				getRuntime: () => runtime as never,
				getCacheManager: () => new CacheManager(false),
				getProjectRoot: () => tmpDir,
				getDispatchCwd: () => tmpDir,
				countFileLines,
				isRecordable: () => true,
				dbg: () => {},
			},
		);
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let BRIDGED = 1;\n");
		expect(noticeText()).toContain("a.rs");
	});

	/**
	 * #5551: the agent_end drain records its own format and fix writes through
	 * the bridge's body as a `drain` writer. Recurrence it prevents: before the
	 * fold the drain never reached `noteAgentMutation`, and the fold's default
	 * writer does, so a drain record during a running fixer was captured as
	 * the agent's and restored over the fixer's output, with a loss notice.
	 */
	it("leaves a drain's write to the fixer: it is pi-lens's, not the agent's", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		fs.writeFileSync(aRs, "let DRAINED = 1;\n");
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "fix-run-restore-drain" });
		runtime.beginTurn();
		recordMutationOutcome(
			{ filePath: aRs, kind: "write", consumer: "deferred-format" },
			{
				getRuntime: () => runtime as never,
				getCacheManager: () => new CacheManager(false),
				getProjectRoot: () => tmpDir,
				getDispatchCwd: () => tmpDir,
				countFileLines,
				isRecordable: () => true,
				dbg: () => {},
			},
			{ writer: "drain", source: "format" },
		);
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
		expect(noticeText()).not.toContain("a.rs");
	});

	it("reports a deletion-only edit the tool overwrote before the capture", async () => {
		// The edit's newText is empty, so only the removed oldText can prove it.
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		const edit = agentEdit(aRs, "", "edit", false, {
			bytes: "pub fn f() {  }\n",
		});
		edit.write();
		fs.writeFileSync(aRs, `${ORIGINAL}// tool\n`);
		await edit.deliver();
		proceed.open();
		await run;

		expect(noticeText()).toContain("a.rs");
	});

	it("records one cost row for the pre-run hash", async () => {
		const spy = vi.spyOn(latencyLogger, "logLatency");
		try {
			fake.clippy = async () => 0;
			await runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			const rows = spy.mock.calls
				.map(([row]) => row)
				.filter((row) => row.phase === "fix_run_hash");
			expect(rows).toHaveLength(1);
			// main.rs, a.rs and b.rs are the crate's Rust files.
			expect(rows[0]?.metadata).toMatchObject({
				tool: "rust-clippy",
				files: 3,
				bytes:
					Buffer.byteLength("mod a;\nmod b;\nfn main() {}\n") +
					2 * ORIGINAL.length,
			});
			expect(typeof rows[0]?.durationMs).toBe("number");
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps an edit recorded through the mutation bridge that landed during the run", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		// An observed or third-party producer: no tool input, so the capture is
		// taken unverified, and it still survives the fixer's later write.
		fs.writeFileSync(aRs, "let BRIDGED = 1;\n");
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "fix-run-restore-bridge" });
		runtime.beginTurn();
		const deps: MutationBridgeDeps = {
			getRuntime: () => runtime as never,
			getCacheManager: () => new CacheManager(false),
			getProjectRoot: () => tmpDir,
			getDispatchCwd: () => tmpDir,
			countFileLines,
			isRecordable: () => true,
			dbg: () => {},
		};
		expect(
			recordMutationThroughSeam({ filePath: aRs, kind: "edit" }, deps),
		).toBe(true);
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe("let BRIDGED = 1;\n");
		expect(overwrittenCount()).toBe(1);
	});

	it("does not restore over a fix when the delivered edit left the bytes unchanged", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const started = gate();
		const proceed = gate();
		fake.clippy = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
		await started.p;
		// An edit whose result equals the pre-run bytes is not a change to protect.
		const edit = agentEdit(aRs, "let x = 1;");
		fs.writeFileSync(aRs, ORIGINAL);
		await edit.deliver();
		proceed.open();
		await run;

		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
		expect(overwrittenCount()).toBe(0);
	});

	it("leaves the tool's fix over an agent edit that landed before the run", async () => {
		const aRs = path.join(srcDir, "a.rs");
		const edit = agentEdit(aRs, "let AGENT = 1;");
		edit.write();
		await edit.deliver();
		fake.clippy = async () => {
			fs.writeFileSync(aRs, TOOL_FIXED);
			return 0;
		};

		await runPipelineSettled(pipelineContext(mainRs), pipelineDeps());

		expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
		expect(overwrittenCount()).toBe(0);
	});

	it("keeps an agent edit to a Dart sibling during dart fix --apply", async () => {
		const libDir = path.join(tmpDir, "pkg", "lib");
		fs.mkdirSync(libDir, { recursive: true });
		fs.writeFileSync(
			path.join(tmpDir, "pkg", "pubspec.yaml"),
			"name: fixture\nenvironment:\n  sdk: ^3.5.0\n",
		);
		// The agreement evidence is anchored at the pipeline cwd (#3005 fixture
		// recurrence, as the Cargo.toml above).
		fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: root\n");
		const mainDart = path.join(libDir, "main.dart");
		const aDart = path.join(libDir, "a.dart");
		fs.writeFileSync(mainDart, "void main() {}\n");
		fs.writeFileSync(aDart, "int a() => 1;\n");
		const started = gate();
		const proceed = gate();
		fake.dartFix = async () => {
			started.open();
			await proceed.p;
			fs.writeFileSync(aDart, "int a() => 1; // tool\n");
			return 0;
		};

		const run = runPipelineSettled(pipelineContext(mainDart), pipelineDeps());
		await started.p;
		fs.writeFileSync(aDart, "int a() => AGENT;\n");
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "fix-run-restore-dart" });
		runtime.beginTurn();
		await handleToolResult({
			event: {
				toolName: "write",
				input: { path: aDart, content: "int a() => AGENT;\n" },
				details: {},
				content: [{ type: "text", text: "ok" }],
			},
			getFlag: (flag: string) => flag === "no-autofix",
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
		} as unknown as Parameters<typeof handleToolResult>[0]);
		proceed.open();
		const result = await run;

		expect(fs.readFileSync(aDart, "utf-8")).toBe("int a() => AGENT;\n");
		expect(overwrittenCount()).toBe(1);
		// #3914 r1 F5: the restored sibling is the agent's change, not the fixer's
		// (`tryDartFix` hands the diff its `agentEdited`, as `tryRustClippyFix` does).
		expect(result.changedFiles ?? []).not.toContain(aDart);
	});

	// #3780 (#3741 survivors, pipeline.ts `tryDartFix`): the Dart run is pinned
	// by what it is spawned with and what it hashes, not only by the restore
	// outcome. The restore test above keys the double on `args[0] === "fix"`
	// alone, so a dropped `--apply`, a dropped cwd, or a run that hashed every
	// file of the package (its pubspec.yaml too) all kept it green.
	it("spawns `dart fix --apply` in the pubspec directory and hashes only its .dart files", async () => {
		const pkgDir = path.join(tmpDir, "pkg");
		const libDir = path.join(pkgDir, "lib");
		fs.mkdirSync(libDir, { recursive: true });
		fs.writeFileSync(
			path.join(pkgDir, "pubspec.yaml"),
			"name: fixture\nenvironment:\n  sdk: ^3.5.0\n",
		);
		fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: root\n");
		const mainDart = path.join(libDir, "main.dart");
		fs.writeFileSync(mainDart, "void main() {}\n");
		fs.writeFileSync(path.join(libDir, "a.dart"), "int a() => 1;\n");
		const spy = vi.spyOn(latencyLogger, "logLatency");
		try {
			fake.dartFix = async () => 0;
			await runPipelineSettled(pipelineContext(mainDart), pipelineDeps());

			expect(fake.dartFixCalls).toEqual([
				{ args: ["fix", "--apply"], cwd: pkgDir },
			]);
			const rows = spy.mock.calls
				.map(([row]) => row)
				.filter((row) => row.phase === "fix_run_hash");
			expect(rows).toHaveLength(1);
			// main.dart and a.dart; the package's pubspec.yaml is not a Dart file.
			expect(rows[0]?.metadata).toMatchObject({
				tool: "dart-analyze",
				files: 2,
			});
		} finally {
			spy.mockRestore();
		}
	});

	// #3780 (#3741 survivors, pipeline.ts `autofixLostFiles` / `autofixPossiblyLostFiles`
	// initial values): an autofix phase that never ran (deferred to agent_end)
	// lost nothing, so the tool result carries no loss notice.
	it("appends no fix-run loss notice when the autofix phase was deferred", async () => {
		const result = await runPipelineSettled(
			{ ...pipelineContext(mainRs), autofixMode: "deferred" },
			pipelineDeps(),
		);

		expect(result.output).not.toContain("auto-fix run");
		expect(noticeText()).toBe("");
	});

	/**
	 * #3830: the restore runs under pi's queue for the sibling, the way the
	 * agent's own `edit` does. pi's queue is the real one; the interleavings are
	 * pinned by parking the restore's own filesystem calls.
	 */
	describe("the restore and pi's per-file queue (#3830)", () => {
		beforeEach(() => {
			setHostFileMutationQueueLoader(async () => ({ withFileMutationQueue }));
		});
		afterEach(() => {
			setHostFileMutationQueueLoader(undefined);
			vi.restoreAllMocks();
		});

		/** pi's edit tool shape: a read-modify-write inside the file's queue. */
		function agentAppend(file: string, line: string) {
			let wrote = false;
			const done = withFileMutationQueue(file, async () => {
				fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}${line}`);
				wrote = true;
			});
			return { done, wrote: () => wrote };
		}

		/**
		 * Resolves once every queue call made before it has registered: pi chains
		 * registrations through one promise, so a call on another path registers
		 * after them, and a call whose file is free has run by then.
		 */
		function afterQueueRegistration(): Promise<void> {
			return withFileMutationQueue(
				path.join(tmpDir, "registration-barrier"),
				async () => {},
			);
		}

		/** Parks the first atomic write of `target` between its staging write and its rename. */
		function parkRenameOf(target: string) {
			const parked = gate();
			const resume = gate();
			const realRename = fs.promises.rename;
			let armed = true;
			vi.spyOn(fs.promises, "rename").mockImplementation(
				async (...args: Parameters<typeof realRename>) => {
					if (armed && String(args[1]) === target) {
						armed = false;
						parked.open();
						await resume.p;
					}
					return realRename(...args);
				},
			);
			return { parked: parked.p, resume: resume.open };
		}

		/** Runs `after` once, right after the restore's first read of `target` returns. */
		function afterFirstReadOf(target: string, after: () => void) {
			const realRead = fs.promises.readFile;
			let armed = true;
			vi.spyOn(fs.promises, "readFile").mockImplementation(
				async (...args: Parameters<typeof realRead>) => {
					const bytes = await realRead(...args);
					if (armed && String(args[0]) === target) {
						armed = false;
						after();
					}
					return bytes;
				},
			);
		}

		// Recurrence: defect 2 of #3741 (the stated residual). The restore's
		// compare and write ran outside pi's queue, so an agent edit that landed
		// between them was overwritten by the older capture, and the report said
		// "restored".
		it("an agent edit made while the restore writes survives it", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let ONE = 1;");
			first.write();
			await first.deliver();
			const park = parkRenameOf(aRs);
			proceed.open();
			await park.parked;
			// The agent's next edit of a.rs, through pi's queue, while the restore
			// is between its compare and its write.
			const late = agentAppend(aRs, "// AGENT-LATE\n");
			await afterQueueRegistration();
			const enteredWhileRestoring = late.wrote();
			park.resume();
			await run;
			await late.done;

			expect(fs.readFileSync(aRs, "utf-8")).toBe(
				"let ONE = 1;\n// AGENT-LATE\n",
			);
			expect(enteredWhileRestoring).toBe(false);
		});

		// Recurrence: window A of #3830. `finish()` deregistered the run before
		// `settle` read any file, so an agent edit whose tool_call came after the
		// tool exited was neither in flight nor captured, and the restore wrote
		// the older capture over it while the report said "restored". This pins
		// the NEWER edit only: an older edit the tool erased and a later capture
		// replaced is window C, still open (#3914 r1 F3).
		it("an edit whose tool_call comes after the tool exited is not overwritten", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const bRs = path.join(srcDir, "b.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				fs.writeFileSync(bRs, TOOL_FIXED);
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			for (const file of [aRs, bRs]) {
				const edit = agentEdit(file, "let ONE = 1;");
				edit.write();
				await edit.deliver();
			}
			// The restore is busy with a.rs when the agent's next edit of b.rs runs
			// from tool_call to tool_result.
			const parked = gate();
			const resume = gate();
			const realRead = fs.promises.readFile;
			let armed = true;
			vi.spyOn(fs.promises, "readFile").mockImplementation(
				async (...args: Parameters<typeof realRead>) => {
					if (armed && String(args[0]) === aRs) {
						armed = false;
						parked.open();
						await resume.p;
					}
					return realRead(...args);
				},
			);
			proceed.open();
			await parked.p;
			const second = agentEdit(bRs, "let TWO = 1;", "write", false, {
				toolCallId: "after-exit-2",
			});
			await second.start();
			second.write();
			await second.deliver();
			resume.open();
			await run;

			expect(fs.readFileSync(bRs, "utf-8")).toBe("let TWO = 1;\n");
			expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		});

		// Recurrence: window B of #3830. A call that is already in flight when
		// the fixer registers has no capture yet; restore must name it rather than
		// silently skipping the file before checking the in-flight set.
		it("reports an uncaptured edit whose tool_call began before the fixer run", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				toolWrote.open();
				return 0;
			};
			const early = agentEdit(aRs, "let EARLY = 1;", "write", false, {
				toolCallId: "before-fix-run",
			});
			await early.start();
			early.write();
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await toolWrote.p;
			await run;
			await restoreSettled();
			await early.deliver();

			expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
			expect(noticeText()).toContain("a.rs");
		});

		it("does not report an uncaptured edit that landed after the tool write", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				toolWrote.open();
				return 0;
			};
			const late = agentEdit(aRs, "let LATE = 1;", "write", false, {
				toolCallId: "after-tool-write",
			});
			await late.start();
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await toolWrote.p;
			late.write();
			await run;
			await restoreSettled();
			await late.deliver();

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let LATE = 1;\n");
			expect(noticeText()).toBe("");
		});

		// Recurrence: window C of #3830 (verify r2, R2-1). Edit 1 is captured as
		// verified, the fixer overwrites it, then edit 2 lands on the fixer's
		// bytes: a later capture used to replace the only evidence of edit 1.
		it("reports a verified earlier edit the fixer erased before a later edit started", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const second = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await toolWrote.p;
				await second.p;
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let FIRST = 1;");
			first.write();
			await first.deliver();
			fs.writeFileSync(aRs, TOOL_FIXED);
			toolWrote.open();
			const later = agentEdit(aRs, "let SECOND = 2;", "edit", false, {
				toolCallId: "c-second",
			});
			await later.start();
			later.write();
			await later.deliver();
			second.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let SECOND = 2;\n");
			expect(noticeText()).toContain("a.rs");
			expect(noticeText()).toContain("cannot confirm");
		});

		// Recurrence: round-1 F3 on the C fix. A fixer that rewrote the file
		// AROUND edit 1 (edit 1 still present) is not an erasure: displaced means
		// the disk no longer verifies the capture's own write, not that its bytes
		// differ.
		it("does not report an earlier edit the fixer's rewrite kept", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const second = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await toolWrote.p;
				await second.p;
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let FIRST = 1;");
			first.write();
			await first.deliver();
			fs.writeFileSync(aRs, "let FIRST = 1;\n// tool-fmt\n");
			toolWrote.open();
			const later = agentEdit(aRs, "let SECOND = 2;", "edit", false, {
				toolCallId: "c-kept-second",
				bytes: "let FIRST = 1;\n// tool-fmt\nlet SECOND = 2;\n",
			});
			await later.start();
			later.write();
			await later.deliver();
			second.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe(
				"let FIRST = 1;\n// tool-fmt\nlet SECOND = 2;\n",
			);
			expect(noticeText()).toBe("");
			expect(overwrittenCount()).toBe(0);
		});

		// Recurrence: window C of #3830, an earlier capture whose bytes already
		// contradict its stated write (verdict `overwritten`) is named even when
		// nothing displaced it afterwards.
		it("reports an earlier capture when a later agent capture replaces it", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const second = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await toolWrote.p;
				await second.p;
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let FIRST = 1;", "edit", false, {
				bytes: "let FIRST-ACTUAL = 1;\n",
			});
			first.write();
			await first.deliver();
			fs.writeFileSync(aRs, TOOL_FIXED);
			toolWrote.open();
			const later = agentEdit(aRs, "let SECOND = 2;");
			later.write();
			await later.deliver();
			second.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let SECOND = 2;\n");
			expect(noticeText()).toContain("a.rs");
		});

		// Recurrence: verify r2 R2-2. Two calls in flight on one file: the fixer
		// erased call A's edit and call B landed on the fixer's bytes. B's stated
		// write is on disk, A's is not; one verified call must not hide the other.
		it("reports an in-flight edit the fixer erased when another in-flight call verifies", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				toolWrote.open();
				return 0;
			};
			const callA = agentEdit(aRs, "let A = 1;", "edit", false, {
				toolCallId: "p7-a",
				skipReadGuard: true,
			});
			const callB = agentEdit(aRs, "let _B = 1;", "edit", false, {
				toolCallId: "p7-b",
				skipReadGuard: true,
				bytes: "pub fn f() { let _B = 1; }\n",
			});
			await callA.start();
			await callB.start();
			callA.write();
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await toolWrote.p;
			callB.write();
			await run;
			await restoreSettled();

			await callA.deliver();
			await callB.deliver();

			expect(fs.readFileSync(aRs, "utf-8")).toBe(
				"pub fn f() { let _B = 1; }\n",
			);
			expect(noticeText()).toContain("a.rs");
		});

		// Recurrence: the same hole one step later (state table row 8). Call B was
		// delivered and its capture equals disk, so only the in-flight rule sees
		// that call A's edit is gone.
		it("reports an in-flight edit the fixer erased when a later call is already captured", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const toolWrote = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				toolWrote.open();
				return 0;
			};
			const callA = agentEdit(aRs, "let A = 1;", "edit", false, {
				toolCallId: "p7b-a",
				skipReadGuard: true,
			});
			const callB = agentEdit(aRs, "let _B = 1;", "edit", false, {
				toolCallId: "p7b-b",
				skipReadGuard: true,
				bytes: "pub fn f() { let _B = 1; }\n",
			});
			await callA.start();
			await callB.start();
			callA.write();
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await toolWrote.p;
			callB.write();
			await callB.deliver();
			await run;
			await restoreSettled();

			await callA.deliver();

			expect(noticeText()).toContain("a.rs");
		});

		// Recurrence: the model's SiblingRestoreQueuedSilentLate search, trace 1.
		// Both results arrive during the run, in order, on the same bytes: call
		// A's capture is `overwritten` (its edit is gone), and call B's capture of
		// the identical bytes used to replace it without a record.
		it("reports an overwritten capture a later capture of identical bytes replaces", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			const toolWrote = gate();
			const delivered = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				toolWrote.open();
				await delivered.p;
				return 0;
			};
			const callA = agentEdit(aRs, "let A = 1;", "edit", false, {
				toolCallId: "p7c-a",
				skipReadGuard: true,
			});
			const callB = agentEdit(aRs, "let _B = 1;", "edit", false, {
				toolCallId: "p7c-b",
				skipReadGuard: true,
				bytes: "pub fn f() { let _B = 1; }\n",
			});
			await callA.start();
			await callB.start();
			callA.write();
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await toolWrote.p;
			callB.write();
			await callA.deliver();
			await callB.deliver();
			delivered.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe(
				"pub fn f() { let _B = 1; }\n",
			);
			expect(noticeText()).toContain("a.rs");
			expect(noticeText()).toContain("could not restore it");
		});

		// Guard for the `every`: two in-flight calls whose writes are both on disk
		// leave nothing to report.
		it("does not report two in-flight edits that are both on disk", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				return 0;
			};
			const callA = agentEdit(aRs, "let A = 1;", "edit", false, {
				toolCallId: "p9-a",
				skipReadGuard: true,
				bytes: "let A = 1;\nlet B = 1;\n",
			});
			const callB = agentEdit(aRs, "let B = 1;", "edit", false, {
				toolCallId: "p9-b",
				skipReadGuard: true,
				bytes: "let A = 1;\nlet B = 1;\n",
			});
			await callA.start();
			await callB.start();
			callA.write();
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			proceed.open();
			await run;
			await restoreSettled();

			await callA.deliver();
			await callB.deliver();

			expect(noticeText()).toBe("");
		});

		it("does not report sequential verified edits when the tool never touched the sibling", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let FIRST = 1;");
			first.write();
			await first.deliver();
			// pi sends a tool_call before every edit, so the displaced rule runs.
			const second = agentEdit(aRs, "let SECOND = 2;", "edit", false, {
				toolCallId: "p3-second",
			});
			await second.start();
			second.write();
			await second.deliver();
			proceed.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let SECOND = 2;\n");
			expect(noticeText()).toBe("");
			expect(overwrittenCount()).toBe(0);
		});

		// Recurrence: verify r3 R3-2 (probe Q4), state table row 18. Two of the
		// agent's own edits overlap and their calls are parallel, the way pi sends
		// a batch: call 2 replaces the region edit 1 added and lands before its
		// tool_result is delivered, so at call 3's tool_call the disk no longer
		// verifies capture 1. That is the agent's own later write, not the fixer,
		// and every edit is on disk at the end. The pre-round-4 displaced rule
		// marked the capture anyway and the supersede rule then named the file
		// (`0 restored, 0 lost, 1 possibly lost`), a false alarm the sequential
		// spelling of the same two edits never produced.
		it("does not report an earlier edit a later own call superseded before its result", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let A = 1;", "edit", false, {
				toolCallId: "q4-1",
				skipReadGuard: true,
			});
			await first.start();
			first.write();
			await first.deliver();
			const second = agentEdit(aRs, "let B = 1;", "edit", false, {
				toolCallId: "q4-2",
				skipReadGuard: true,
				input: {
					path: aRs,
					edits: [{ oldText: "let A = 1;", newText: "let B = 1;" }],
				},
				bytes: "let B = 1;\n",
			});
			await second.start();
			second.write();
			// Call 3's tool_call reaches pi-lens before call 2's result: the disk
			// already holds call 2's bytes, so capture 1 no longer verifies.
			const third = agentEdit(aRs, "let B = 1;\n// three", "edit", false, {
				toolCallId: "q4-3",
				skipReadGuard: true,
				input: {
					path: aRs,
					edits: [{ oldText: "let B = 1;", newText: "let B = 1;\n// three" }],
				},
				bytes: "let B = 1;\n// three\n",
			});
			await third.start();
			await second.deliver();
			third.write();
			await third.deliver();
			proceed.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let B = 1;\n// three\n");
			expect(noticeText()).toBe("");
			expect(overwrittenCount()).toBe(0);
		});

		// Recurrence: the #3844 review's forced-mtime probe. The re-stat compared
		// mtime, size and inode, and an in-place edit keeps the inode, so a
		// same-size edit inside one mtime tick passed it and was overwritten
		// (`restored: 1`). The write compares bytes.
		it("skips the write, and records it, when a same-size edit with the same mtime landed after the read", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			// One whole second: the mtime the tool leaves and the later edit sets are
			// equal to the bit, as two writes inside one filesystem tick are.
			const TICK = 1_700_000_000;
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				fs.utimesSync(aRs, TICK, TICK);
				return 0;
			};
			const run = runPipelineSettled(pipelineContext(mainRs), pipelineDeps());
			await started.p;
			const first = agentEdit(aRs, "let ONE = 1;");
			first.write();
			await first.deliver();
			const NEWER = "pub fn f() { let _y = 2; }\n";
			expect(NEWER.length).toBe(TOOL_FIXED.length);
			afterFirstReadOf(aRs, () => {
				fs.writeFileSync(aRs, NEWER);
				fs.utimesSync(aRs, TICK, TICK);
			});
			proceed.open();
			await run;

			expect(fs.readFileSync(aRs, "utf-8")).toBe(NEWER);
			expect(noticeText()).toContain("a.rs");
			const skipped = getDegradationSummary().find(
				(group) => group.kind === "fix-run-restore-skipped-newer-edit",
			);
			expect(skipped?.count).toBe(1);
			expect(skipped?.latestReasons[0]?.reason).toContain(
				"restore left 1 file(s) alone",
			);
		});

		// Recurrence: the lock-order cycle of #3830. The restore's `settle` ran
		// inside the target F's hold. A queue entry for the sibling S taken there
		// waits behind an LSP multi-path edit that holds S and waits for F (the
		// edit's keys are sorted, and S sorts first): the edit waits for the
		// pipeline, the pipeline for the restore, the restore for the edit. The
		// restore takes S's entry only after the pipeline has left F.
		it("does not deadlock with an LSP multi-path edit that holds the sibling and waits for the target", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const events: string[] = [];
			setHostFileMutationQueueLoader(async () => ({
				withFileMutationQueue: async <T>(
					file: string,
					fn: () => Promise<T>,
				): Promise<T> =>
					withFileMutationQueue(file, async () => {
						events.push(`enter ${path.basename(file)}`);
						try {
							return await fn();
						} finally {
							events.push(`exit ${path.basename(file)}`);
						}
					}),
			}));
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			let settled = false;
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps()).then(
				(result) => {
					settled = true;
					return result;
				},
			);
			await started.p;
			const first = agentEdit(aRs, "let ONE = 1;");
			first.write();
			await first.deliver();
			// a.rs sorts before main.rs: the edit holds a.rs and waits for main.rs,
			// which the pipeline holds while clippy runs.
			let lspRan = false;
			const lsp = withHostFileMutationQueues([mainRs, aRs], async () => {
				lspRan = true;
			});
			await waitFor(
				() => events,
				(seen) => seen.includes("enter a.rs"),
			);
			proceed.open();
			await waitFor(
				() => settled,
				(done) => done,
				{ timeoutMs: 3000 },
			);
			await lsp;
			await run;
			await restoreSettled();

			expect(lspRan).toBe(true);
			expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		});

		// Recurrence: the same cycle at the second caller. The `agent_end` drain
		// holds the target F while its fixer runs, and awaits the restore after
		// releasing it. An await moved under that hold survived the whole suite
		// (#3914 r1, F1).
		it("does not deadlock the agent_end drain with an LSP multi-path edit that holds the sibling", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const events: string[] = [];
			setHostFileMutationQueueLoader(async () => ({
				withFileMutationQueue: async <T>(
					file: string,
					fn: () => Promise<T>,
				): Promise<T> =>
					withFileMutationQueue(file, async () => {
						events.push(`enter ${path.basename(file)}`);
						try {
							return await fn();
						} finally {
							events.push(`exit ${path.basename(file)}`);
						}
					}),
			}));
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = tmpDir;
			runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
			let settled = false;
			const drain = handleAgentEnd({
				ctxCwd: tmpDir,
				getFlag: (name: string) =>
					name === "no-lsp" || name === "lens-package-wide-autofix",
				notify: vi.fn(),
				dbg: () => {},
				runtime,
				cacheManager: { addModifiedRange: vi.fn() } as never,
				biomeClient: {} as never,
				ruffClient: {} as never,
				getFormatService: () =>
					({
						recordRead: () => {},
						formatFile: async (filePath: string) => ({
							filePath,
							formatters: [],
							anyChanged: false,
							allSucceeded: true,
						}),
					}) as never,
			}).then(() => {
				settled = true;
			});
			await started.p;
			const first = agentEdit(aRs, "let ONE = 1;");
			first.write();
			await first.deliver();
			let lspRan = false;
			const lsp = withHostFileMutationQueues([mainRs, aRs], async () => {
				lspRan = true;
			});
			await waitFor(
				() => events,
				(seen) => seen.includes("enter a.rs"),
			);
			proceed.open();
			await waitFor(
				() => settled,
				(done) => done,
				{ timeoutMs: 3000 },
			);
			await lsp;
			await drain;
			await restoreSettled();

			expect(lspRan).toBe(true);
			expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		});

		// #3915: a real sibling queue holder can outlive the hook. The wait
		// must end without cancelling restore or losing its eventual notice.
		it.each([
			"deadline",
			"abort",
			"fast",
			"possibly-lost",
			"clean",
			"session-replaced",
		] as const)(
			"bounds the deferred restore wait and delivers loss once (%s)",
			async (mode) => {
				const aRs = path.join(srcDir, "a.rs");
				const bRs = path.join(srcDir, "b.rs");
				const started = gate();
				const proceed = gate();
				const held = gate();
				const release = gate();
				const controller = new AbortController();
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = tmpDir;
				const retiredScopeId = runtime.sessionScope.scopeId;
				runtime.deferMutation(mainRs, tmpDir, "edit", tmpDir, "autofix");
				const notify = vi.fn();
				fake.clippy = async () => {
					started.open();
					await proceed.p;
					fs.writeFileSync(aRs, TOOL_FIXED);
					return 0;
				};
				await latencyLogger.flushLatencyLog();
				const logPath = latencyLogger.getLatencyLogPath();
				const fromByte = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
				let settled = false;
				const drain = handleAgentEnd({
					signal: controller.signal,
					ctxCwd: tmpDir,
					getFlag: (name) =>
						name === "no-lsp" || name === "lens-package-wide-autofix",
					notify,
					dbg: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					biomeClient: {} as never,
					ruffClient: {} as never,
					getFormatService: () => ({}) as never,
				}).then(() => {
					settled = true;
				});
				let holder: Promise<void> | undefined;
				const previousTestMode = process.env.PI_LENS_TEST_MODE;
				try {
					// These assertions read the real sink, suppressed by default in Vitest.
					process.env.PI_LENS_TEST_MODE = "0";
					await started.p;
					const saved = agentEdit(aRs, "let SAVED = 1;");
					saved.write();
					await saved.deliver();
					if (mode !== "clean") {
						const lost = agentEdit(bRs, "let LOST = 1;");
						lost.write();
						if (mode === "possibly-lost") noteAgentMutation(bRs);
						fs.writeFileSync(bRs, TOOL_FIXED);
						if (mode !== "possibly-lost") await lost.deliver();
					}
					holder = withFileMutationQueue(aRs, async () => {
						held.open();
						await release.p;
					});
					await held.p;
					// Fake only the timer APIs. Keep fs and setImmediate real.
					vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
					proceed.open();
					// A real queue witness: the drain released its target hold.
					await withFileMutationQueue(mainRs, async () => {});
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(settled).toBe(false);
					expect(notify).not.toHaveBeenCalled();
					expect(activeFixRuns().size).toBeGreaterThan(0);
					if (mode === "abort") {
						controller.abort();
					} else if (mode !== "fast") {
						await vi.advanceTimersByTimeAsync(
							HOOK_WALL_BUDGET_MS.agent_settled - 1,
						);
						expect(settled).toBe(false);
						await vi.advanceTimersByTimeAsync(1);
					}
					if (mode !== "fast") {
						await new Promise<void>((resolve) => setImmediate(resolve));
						// This assertion is RED before the fix, without a test timeout.
						expect(settled).toBe(true);
						expect(fs.readFileSync(aRs, "utf8")).toBe(TOOL_FIXED);
						expect(notify).not.toHaveBeenCalled();
						expect(activeFixRuns().size).toBeGreaterThan(0);
					}
					if (mode === "session-replaced") runtime.resetForSession();
					vi.useRealTimers();
					release.open();
					await holder;
					await drain;
					await restoreSettled();
					expect(fs.readFileSync(aRs, "utf8")).toBe("let SAVED = 1;\n");
					expect(fs.readFileSync(bRs, "utf8")).toBe(
						mode === "possibly-lost"
							? "let LOST = 1;\n"
							: mode === "clean"
								? ORIGINAL
								: TOOL_FIXED,
					);
					if (mode === "clean") {
						expect(notify).not.toHaveBeenCalled();
					} else {
						expect(notify).toHaveBeenCalledTimes(1);
						expect(notify).toHaveBeenCalledWith(
							expect.stringContaining("b.rs"),
							"warning",
						);
						if (mode === "possibly-lost") {
							expect(notify).toHaveBeenCalledWith(
								expect.stringContaining("cannot confirm your edit survived"),
								"warning",
							);
						}
					}
					const nudge = takeAgentNudge(runtime.sessionScope);
					if (mode === "clean" || mode === "session-replaced") {
						expect(nudge).toBeUndefined();
					} else {
						expect(nudge?.messages).toHaveLength(1);
						expect(nudge?.messages[0]?.content).toContain("b.rs");
						if (mode === "possibly-lost")
							expect(nudge?.messages[0]?.content).toContain(
								"cannot confirm your edit survived",
							);
					}
					expect(takeAgentNudge(runtime.sessionScope)).toBeUndefined();
					await latencyLogger.flushLatencyLog();
					const read = readNdjsonRows(logPath, fromByte);
					expect(read.skipped).toBe(0);
					const boundRows = read.rows.filter((row) => {
						const meta = row.metadata as Record<string, unknown> | undefined;
						return (
							row.phase === "degradation_ledger" &&
							meta?.kind === "hook-await-exceeded" &&
							meta.subject === "agent_settled:deferred-autofix-restore"
						);
					});
					expect(boundRows).toHaveLength(
						mode === "abort" || mode === "fast" ? 0 : 1,
					);
					if (mode === "session-replaced") {
						const droppedRows = read.rows.filter((row) => {
							const meta = row.metadata as Record<string, unknown> | undefined;
							return (
								row.phase === "degradation_ledger" &&
								meta?.kind === "agent-advisory-dropped" &&
								meta.subject === `scope-retired:${retiredScopeId}`
							);
						});
						expect(droppedRows).toHaveLength(1);
						expect(
							getDegradationSummary().find(
								(group) => group.kind === "agent-advisory-dropped",
							)?.count,
						).toBe(1);
					}
					const restoreRows = read.rows.filter(
						(row) => row.phase === "fix_run_restore",
					);
					expect(restoreRows).toHaveLength(1);
					const meta = restoreRows[0]?.metadata as Record<string, unknown>;
					expect(meta.restored).toBe(mode === "possibly-lost" ? 2 : 1);
					expect(meta.lost).toBe(
						mode === "clean" || mode === "possibly-lost" ? 0 : 1,
					);
					expect(meta.possiblyLost).toBe(mode === "possibly-lost" ? 1 : 0);
					expect(activeFixRuns().size).toBe(0);
				} finally {
					if (previousTestMode === undefined)
						delete process.env.PI_LENS_TEST_MODE;
					else process.env.PI_LENS_TEST_MODE = previousTestMode;
					vi.useRealTimers();
					proceed.open();
					release.open();
					await holder;
					await drain;
					await restoreSettled();
				}
			},
		);

		// Recurrence: `TargetHold` of formal/dispatch-pipeline/SiblingRestore.tla
		// (#4393). The pipeline takes the target F's queue entry before the
		// whole-package fixer starts (#3506) and keeps it while the fixer runs;
		// the lock-order cycle of the two tests above exists only because of that
		// hold. Removing the acquire before `beginFixRun` left every other test
		// green: the deadlock tests pass trivially with no hold, and no test
		// asserted that F's own edits wait for the fixer. Two code sites decide
		// it, `tryRustClippyFix` and `tryDartFix` (clients/pipeline.ts), one test
		// each: the Dart site's acquire survived the Rust test alone (#4432 r1 F1).
		async function expectTargetHeldWhileFixerRuns(
			target: string,
			setFixer: (body: () => Promise<number>) => void,
		) {
			const started = gate();
			const proceed = gate();
			setFixer(async () => {
				started.open();
				await proceed.p;
				return 0;
			});
			const run = runPipelineSettled(pipelineContext(target), pipelineDeps());
			await started.p;
			const edit = agentAppend(target, "// AGENT_EDIT\n");
			await afterQueueRegistration();
			expect(edit.wrote()).toBe(false);
			proceed.open();
			await run;
			await edit.done;
			// No-drop: once the pipeline releases F, the edit lands.
			expect(edit.wrote()).toBe(true);
			expect(fs.readFileSync(target, "utf-8")).toContain("// AGENT_EDIT");
		}

		it("TargetHold (#3506): an agent edit of the target made while a whole-package fixer runs waits for the pipeline", async () => {
			await expectTargetHeldWhileFixerRuns(mainRs, (body) => {
				fake.clippy = body;
			});
		});

		it("TargetHold (#3506): an agent edit of a Dart target made while dart fix --apply runs waits for the pipeline", async () => {
			const libDir = path.join(tmpDir, "pkg", "lib");
			fs.mkdirSync(libDir, { recursive: true });
			fs.writeFileSync(
				path.join(tmpDir, "pkg", "pubspec.yaml"),
				"name: fixture\nenvironment:\n  sdk: ^3.5.0\n",
			);
			// The agreement evidence is anchored at the pipeline cwd (#3005 fixture
			// recurrence, as the Cargo.toml above).
			fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: root\n");
			const mainDart = path.join(libDir, "main.dart");
			fs.writeFileSync(mainDart, "void main() {}\n");
			await expectTargetHeldWhileFixerRuns(mainDart, (body) => {
				fake.dartFix = body;
			});
		});

		// Recurrence: #3914 r1, F2. The handler awaited the restore at its end, so
		// F's own diagnostics and blockers waited for whoever held a sibling's
		// queue entry (another pipeline's hold, an LSP edit): on master the restore
		// was unqueued and F never waited on S.
		it("settles F's result while a third party holds the sibling's queue entry", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			let settled = false;
			const run = runPipeline(pipelineContext(mainRs), pipelineDeps()).then(
				(result) => {
					settled = true;
					return result;
				},
			);
			await started.p;
			const first = agentEdit(aRs, "let ONE = 1;");
			first.write();
			await first.deliver();
			const release = gate();
			const entered = gate();
			const holder = withFileMutationQueue(aRs, async () => {
				entered.open();
				await release.p;
			});
			await entered.p;
			proceed.open();
			await waitFor(
				() => settled,
				(done) => done,
				{ timeoutMs: 3000 },
			);
			// The restore is still waiting for the sibling, and F is long done.
			expect(fs.readFileSync(aRs, "utf-8")).toBe(TOOL_FIXED);
			release.open();
			await holder;
			await run;
			await restoreSettled();

			expect(fs.readFileSync(aRs, "utf-8")).toBe("let ONE = 1;\n");
		});

		// Recurrence: #3830's loss notice moved off the tool result. The restore
		// ends after the pipeline returned, so the notice reaches the agent through
		// the host's advisory queue, wired in `handleToolResult`.
		it("queues the loss notice as an advisory for the session that dispatched the write", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			const edit = agentEdit(mainRs, "let MAIN = 1;", "write", false, {
				autofix: true,
			});
			edit.write();
			const delivery = edit.deliver();
			await started.p;
			// The tool erased this edit before pi-lens captured it: a stale write.
			const sibling = agentEdit(aRs, "let AGENT = 1;");
			sibling.write();
			fs.writeFileSync(aRs, TOOL_FIXED);
			await sibling.deliver();
			proceed.open();
			await delivery;
			await restoreSettled();

			const nudge = takeAgentNudge(edit.runtime.sessionScope);
			expect(nudge?.messages[0]?.content).toContain("a.rs");
		});

		// Recurrence: #3914 r2, F6. `onFixRunLoss` closes over the `writeSession`
		// the tool_result handler captured at entry (#3568), not the session
		// current when the restore ends. A `/new` between the write's dispatch and
		// the restore's notice retires the notice with its own session; it must
		// never reach the successor (the `agent_end` twin is #3748).
		it("does not hand the loss notice to the session that replaced the write's own (#3748)", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			const edit = agentEdit(mainRs, "let MAIN = 1;", "write", false, {
				autofix: true,
			});
			edit.write();
			const delivery = edit.deliver();
			await started.p;
			// The tool erased this edit before pi-lens captured it: a stale write.
			const sibling = agentEdit(aRs, "let AGENT = 1;");
			sibling.write();
			fs.writeFileSync(aRs, TOOL_FIXED);
			await sibling.deliver();
			// Hold the sibling's queue entry so the restore cannot end before /new.
			const release = gate();
			const entered = gate();
			const holder = withFileMutationQueue(aRs, async () => {
				entered.open();
				await release.p;
			});
			await entered.p;
			proceed.open();
			await delivery;
			// `/new` lands after the write's handler returned, while its detached
			// restore still waits for the sibling.
			edit.runtime.resetForSession();
			release.open();
			await holder;
			await restoreSettled();

			expect(takeAgentNudge(edit.runtime.sessionScope)).toBeUndefined();
		});

		// Recurrence: #3914 r2, C3. The loss notice was attached after dispatch, so
		// a dispatch throw ended the pipeline before the detached restore could
		// report the lost edit. Attaching it right after the fix run keeps the
		// notice (the ledger row always landed; the agent was not told).
		it("queues the loss notice when dispatch throws after a lossy fix", async () => {
			const aRs = path.join(srcDir, "a.rs");
			const started = gate();
			const proceed = gate();
			fake.clippy = async () => {
				started.open();
				await proceed.p;
				fs.writeFileSync(aRs, TOOL_FIXED);
				return 0;
			};
			const edit = agentEdit(mainRs, "let MAIN = 1;", "write", false, {
				autofix: true,
			});
			edit.write();
			const delivery = edit.deliver();
			await started.p;
			// The tool erased this edit before pi-lens captured it: a stale write.
			const sibling = agentEdit(aRs, "let AGENT = 1;");
			sibling.write();
			fs.writeFileSync(aRs, TOOL_FIXED);
			await sibling.deliver();
			// The sibling's pipeline has settled; the next dispatch is the write's.
			vi.mocked(dispatchLintWithResult).mockRejectedValueOnce(
				new Error("dispatch exploded"),
			);
			proceed.open();
			await delivery;
			await restoreSettled();

			const nudge = takeAgentNudge(edit.runtime.sessionScope);
			expect(nudge?.messages[0]?.content).toContain("a.rs");
		});
	});
});

describe("what a native write or edit says it wrote (#3598)", () => {
	it("reads a write's content, an edit's oldText/newText pairs, and the legacy single-edit shape", () => {
		expect(expectationFromToolInput({ content: "abc" }, "write")).toEqual({
			content: "abc",
		});
		expect(
			expectationFromToolInput(
				{ edits: [{ newText: "one" }, { newText: "" }, { newText: "two" }] },
				"edit",
			),
		).toEqual({
			edits: [{ newText: "one" }, { newText: "" }, { newText: "two" }],
		});
		expect(
			expectationFromToolInput({ oldText: "a", newText: "legacy" }, "edit"),
		).toEqual({ edits: [{ oldText: "a", newText: "legacy" }] });
		expect(expectationFromToolInput({ edits: [] }, "edit")).toBeUndefined();
		expect(expectationFromToolInput({}, "write")).toBeUndefined();
	});
});

describe("fix-run registry (#3598)", () => {
	const activeRuns = activeFixRuns;

	it("removes a completed pre-run call before carrying calls into a run", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-pending-end-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		try {
			noteAgentCallStart("ended-before-run", sibling, {
				content: "fn agent() {}\n",
			});
			noteAgentCallEnd("ended-before-run");
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					fs.writeFileSync(sibling, "fn agent() {}\n");
					noteAgentMutation(sibling, { content: "fn agent() {}\n" });
					fs.writeFileSync(sibling, "fn tool() {}\n");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.restored).toEqual([sibling]);
			expect(report.possiblyLost).toEqual([]);
		} finally {
			noteAgentCallEnd("ended-before-run");
			env.cleanup();
		}
	});

	// Recurrence: verify r2 R2-4 (survivors N6/N7). A file whose superseded
	// capture and final capture both say "lost" (or both "possibly lost") is one
	// name in the report, so the run's degradation count is one file, not two.
	it.each([
		["overwritten", { content: "fn expected() {}\n" }, "lost"],
		["unverifiable", undefined, "possiblyLost"],
	] as const)(
		"names a file once when two %s captures both account for it",
		async (_verdict, expected, list) => {
			const env = setupTestEnvironment("pi-lens-fix-run-dedupe-");
			const sibling = path.join(env.tmpDir, "a.rs");
			fs.writeFileSync(sibling, "fn a() {}\n");
			try {
				const { restoring } = await runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [sibling],
						sessionRoot: env.tmpDir,
					},
					async () => {
						fs.writeFileSync(sibling, "fn one() {}\n");
						noteAgentMutation(sibling, expected);
						fs.writeFileSync(sibling, "fn two() {}\n");
						noteAgentMutation(sibling, expected);
					},
					async () => {},
				);
				const report = await restoring;
				expect(report[list]).toEqual([sibling]);
			} finally {
				env.cleanup();
			}
		},
	);

	// Recurrence: the displaced rule's unreadable branch. A file the agent
	// removed itself (the fixer never deletes) is not an erased edit, so the
	// rewrite that follows names nothing and the restore never recreates it.
	it("does not name an earlier edit the agent itself removed before writing again", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-removed-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					fs.writeFileSync(sibling, "fn one() {}\n");
					noteAgentMutation(sibling, { content: "fn one() {}\n" });
					fs.rmSync(sibling);
					noteAgentCallStart("removed-then-written", sibling, {
						content: "fn two() {}\n",
					});
					fs.writeFileSync(sibling, "fn two() {}\n");
					noteAgentMutation(sibling, { content: "fn two() {}\n" });
					noteAgentCallEnd("removed-then-written");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report).toEqual({
				restored: [],
				lost: [],
				possiblyLost: [],
				agentEdited: [sibling],
			});
			expect(fs.readFileSync(sibling, "utf-8")).toBe("fn two() {}\n");
		} finally {
			noteAgentCallEnd("removed-then-written");
			env.cleanup();
		}
	});

	// Recurrence: state table row 19, the width of the round-4 accounting clause
	// (verify r3 R3-2). An in-flight own call explains only the region its own
	// stated write names: the fixer erased edit 1, the agent's next edit landed
	// in a DISJOINT region on the fixer's bytes, so the erasure is still the
	// fixer's and must be named. The verify's prescribed remedy ("skip the
	// displaced mark while another call is in flight on the file") goes silent
	// here.
	it("reports an erased earlier edit when the landed own call names a disjoint region", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-disjoint-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\nfn b() {}\n");
		// An append: its own `oldText` survives inside its `newText`, so the only
		// way the disk can contradict it is the missing text, never a reappearance.
		const edit1 = {
			edits: [{ oldText: "fn b() {}", newText: "fn b() {}\n// one" }],
		};
		const disjoint = {
			edits: [{ oldText: "fn a() {}", newText: "fn a2() {}" }],
		};
		const edit3 = {
			edits: [{ oldText: "fn b() {}", newText: "fn b() {}\n// three" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row19-1", sibling, edit1);
					fs.writeFileSync(sibling, "fn a() {}\nfn b() {}\n// one\n");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row19-1");
					// The agent's own next call begins while the disk still verifies
					// the capture, so nothing is displaced here ...
					noteAgentCallStart("row19-own", sibling, disjoint);
					// ... the fixer then erases edit 1 ...
					fs.writeFileSync(sibling, "fn a() {}\nfn b() {}\n");
					// ... and the own edit lands on the fixer's bytes, in a region
					// edit 1 never touched. Its result is still pending.
					fs.writeFileSync(sibling, "fn a2() {}\nfn b() {}\n");
					// A third call begins: the own call accounts for its own region
					// only, so edit 1's erasure is still the fixer's.
					noteAgentCallStart("row19-3", sibling, edit3);
					fs.writeFileSync(sibling, "fn a2() {}\nfn b() {}\n// three\n");
					noteAgentMutation(sibling, edit3);
					noteAgentCallEnd("row19-3");
					// The disjoint call is blocked at the host, so it leaves the
					// in-flight set without a capture and the name is the displaced
					// rule's alone, not the in-flight rule's.
					noteAgentCallEnd("row19-own");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
			expect(report.lost).toEqual([]);
		} finally {
			for (const id of ["row19-1", "row19-own", "row19-3"])
				noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 20, the landed precondition of the accounting
	// clause. An in-flight own call whose stated write is NOT on disk explains
	// nothing about the bytes, so a fixer that erased edit 1 while that call
	// waited is still named.
	it("reports an erased earlier edit when the in-flight own call has not landed", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-unlanded-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const edit3 = {
			edits: [{ oldText: "fn a() {}", newText: "fn three() {}" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row20-1", sibling, edit1);
					fs.writeFileSync(sibling, "fn one() {}\n");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row20-1");
					// The agent's own next call begins; the host has not run it yet.
					noteAgentCallStart("row20-own", sibling, {
						edits: [{ oldText: "fn one() {}", newText: "fn own() {}" }],
					});
					// The fixer erases edit 1 before that write ever lands.
					fs.writeFileSync(sibling, "fn fixed() {}\n");
					noteAgentCallStart("row20-3", sibling, edit3);
					fs.writeFileSync(sibling, "fn three() {}\n");
					noteAgentMutation(sibling, edit3);
					noteAgentCallEnd("row20-3");
					noteAgentCallEnd("row20-own");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			for (const id of ["row20-1", "row20-own", "row20-3"])
				noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 21, row 18 spelled with whole-file writes. A
	// landed `write` IS the disk, so it accounts for every contradiction of an
	// earlier capture: the agent's own newer whole-file write superseded it, and
	// the sequential spelling of the same two writes was already quiet.
	it("does not report an earlier edit a later own whole-file write replaced", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-ownwrite-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const whole = { content: "fn own() {}\n" };
		const edit3 = {
			edits: [
				{ oldText: "fn own() {}", newText: "fn own() {}\nfn three() {}" },
			],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row21-1", sibling, edit1);
					fs.writeFileSync(sibling, "fn one() {}\n");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row21-1");
					noteAgentCallStart("row21-own", sibling, whole);
					fs.writeFileSync(sibling, "fn own() {}\n");
					// A third call begins while the write's result is still pending.
					noteAgentCallStart("row21-3", sibling, edit3);
					noteAgentMutation(sibling, whole);
					noteAgentCallEnd("row21-own");
					fs.writeFileSync(sibling, "fn own() {}\nfn three() {}\n");
					noteAgentMutation(sibling, edit3);
					noteAgentCallEnd("row21-3");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report).toEqual({
				restored: [],
				lost: [],
				possiblyLost: [],
				agentEdited: [sibling],
			});
		} finally {
			for (const id of ["row21-1", "row21-own", "row21-3"])
				noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 24, the second axis of the round-4 accounting
	// clause. The disk contradicts a capture two ways: its added text is gone,
	// and the text it removed is back (a stale fixer rewrite). An own call whose
	// stated write names only the first does not account for the second, so the
	// erasure is still named.
	it("reports an earlier edit when the disk holds its removed text again", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-reappeared-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const own = { edits: [{ oldText: "fn one() {}", newText: "fn own() {}" }] };
		const edit3 = {
			edits: [{ oldText: "fn own() {}", newText: "fn three() {}" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row24-1", sibling, edit1);
					fs.writeFileSync(sibling, "fn one() {}\n");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row24-1");
					// The agent's own next edit replaces edit 1's text ...
					noteAgentCallStart("row24-own", sibling, own);
					fs.writeFileSync(sibling, "fn own() {}\n");
					// ... and a stale fixer rewrite puts edit 1's removed text back.
					fs.writeFileSync(sibling, "fn own() {}\nfn a() {}\n");
					noteAgentCallStart("row24-3", sibling, edit3);
					fs.writeFileSync(sibling, "fn three() {}\nfn a() {}\n");
					noteAgentMutation(sibling, edit3);
					noteAgentCallEnd("row24-3");
					noteAgentCallEnd("row24-own");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			for (const id of ["row24-1", "row24-own", "row24-3"])
				noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 25. The accounting clause reads the OTHER calls
	// on the file: the call being registered has not run yet, so its own stated
	// write is no evidence about the disk. A whole-file `write` of the bytes the
	// fixer left verifies against them at once, and would vouch for itself.
	it("reports an erased earlier edit when the starting call is a no-op write of the fixer's bytes", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-selfwrite-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const fixerBytes = "fn fixed() {}\n";
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row25-1", sibling, edit1);
					fs.writeFileSync(sibling, "fn one() {}\n");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row25-1");
					fs.writeFileSync(sibling, fixerBytes);
					noteAgentCallStart("row25-2", sibling, { content: fixerBytes });
					fs.writeFileSync(sibling, fixerBytes);
					noteAgentMutation(sibling, { content: fixerBytes });
					noteAgentCallEnd("row25-2");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			for (const id of ["row25-1", "row25-2"]) noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 26. A whole-file capture the disk contradicts
	// has no region to match an `edit` against, so only another whole-file write
	// accounts for it: an own edit that landed in one region vouches for that
	// region alone, not for the rest of the written content the fixer dropped.
	it("reports an erased whole-file write when the landed own call is an edit", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-ownedit-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const whole = { content: "fn one() {}\nfn b() {}\n" };
		const own = { edits: [{ oldText: "fn b() {}", newText: "fn b2() {}" }] };
		const edit3 = {
			edits: [{ oldText: "fn b2() {}", newText: "fn b2() {}\n// three" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row26-1", sibling, whole);
					fs.writeFileSync(sibling, "fn one() {}\nfn b() {}\n");
					noteAgentMutation(sibling, whole);
					noteAgentCallEnd("row26-1");
					// The own call begins while the disk is still the capture ...
					noteAgentCallStart("row26-own", sibling, own);
					// ... the fixer then drops the written content ...
					fs.writeFileSync(sibling, "fn fixed() {}\nfn b() {}\n");
					// ... and the own edit lands on the fixer's bytes, one region of
					// a whole file the capture vouched for. Its result is pending.
					fs.writeFileSync(sibling, "fn fixed() {}\nfn b2() {}\n");
					// A third call begins on those bytes.
					noteAgentCallStart("row26-3", sibling, edit3);
					fs.writeFileSync(sibling, "fn fixed() {}\nfn b2() {}\n// three\n");
					noteAgentMutation(sibling, edit3);
					noteAgentCallEnd("row26-3");
					noteAgentCallEnd("row26-own");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			for (const id of ["row26-1", "row26-own", "row26-3"])
				noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 27, which `SiblingRestoreOverlap.cfg` found.
	// pi delivers a batch's results AFTER its writes, so a later own edit can
	// replace this edit's region before this edit's own result arrives: the
	// capture is then taken from bytes that already contradict its stated write.
	// That is the agent's own doing, not the fixer's, and the sequential
	// spelling of the same two edits was always quiet.
	it("does not report an earlier edit whose result arrived after a later own edit replaced it", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-latenote-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const edit2 = {
			edits: [{ oldText: "fn one() {}", newText: "fn two() {}" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					// A parallel batch: both calls start, both writes land, and only
					// then the results are delivered, in order.
					noteAgentCallStart("row27-1", sibling, edit1);
					noteAgentCallStart("row27-2", sibling, edit2);
					fs.writeFileSync(sibling, "fn one() {}\n");
					fs.writeFileSync(sibling, "fn two() {}\n");
					noteAgentCallEnd("row27-1");
					noteAgentMutation(sibling, edit1);
					noteAgentCallEnd("row27-2");
					noteAgentMutation(sibling, edit2);
				},
				async () => {},
			);
			const report = await restoring;
			expect(report).toEqual({
				restored: [],
				lost: [],
				possiblyLost: [],
				agentEdited: [sibling],
			});
		} finally {
			for (const id of ["row27-1", "row27-2"]) noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// Recurrence: state table row 28, the out-of-order spelling TLC found in
	// `SiblingRestoreOverlap.cfg`: pi delivers a batch's results in any order, so
	// the own write that replaced edit 1's region can be CAPTURED already when
	// edit 1's own result arrives. That late result states a write the bytes
	// never held, and it must not downgrade the newer verified capture into an
	// `overwritten` one the supersede rule then blames on the fixer.
	it("does not report an earlier edit whose result arrived after the replacing edit's own", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-reordered-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		const edit1 = { edits: [{ oldText: "fn a() {}", newText: "fn one() {}" }] };
		const edit2 = {
			edits: [{ oldText: "fn one() {}", newText: "fn two() {}" }],
		};
		const edit3 = {
			edits: [{ oldText: "fn two() {}", newText: "fn three() {}" }],
		};
		try {
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					noteAgentCallStart("row28-1", sibling, edit1);
					noteAgentCallStart("row28-2", sibling, edit2);
					fs.writeFileSync(sibling, "fn one() {}\n");
					fs.writeFileSync(sibling, "fn two() {}\n");
					// Edit 2's result first, then edit 1's.
					noteAgentCallEnd("row28-2");
					noteAgentMutation(sibling, edit2);
					noteAgentCallEnd("row28-1");
					noteAgentMutation(sibling, edit1);
					// A third edit supersedes whatever capture is in hand.
					noteAgentCallStart("row28-3", sibling, edit3);
					fs.writeFileSync(sibling, "fn three() {}\n");
					noteAgentCallEnd("row28-3");
					noteAgentMutation(sibling, edit3);
				},
				async () => {},
			);
			const report = await restoring;
			expect(report).toEqual({
				restored: [],
				lost: [],
				possiblyLost: [],
				agentEdited: [sibling],
			});
		} finally {
			for (const id of ["row28-1", "row28-2", "row28-3"]) noteAgentCallEnd(id);
			env.cleanup();
		}
	});

	// State table row 11: an in-flight call on a file that cannot be read at the
	// restore cannot prove its write survived, so the file is named.
	it("names an uncaptured in-flight file that is unreadable at the restore", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-unreadable-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		try {
			noteAgentCallStart("unreadable-in-flight", sibling, {
				content: "fn agent() {}\n",
			});
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => fs.rmSync(sibling),
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
			expect(fs.existsSync(sibling)).toBe(false);
		} finally {
			noteAgentCallEnd("unreadable-in-flight");
			env.cleanup();
		}
	});

	// A call with no stated write cannot vouch for the file, so an in-flight
	// call of that kind names it (the in-flight rule's `verdictFor(.., undefined)`).
	it("names a file whose in-flight call states no write", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-nostate-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		try {
			noteAgentCallStart("no-stated-write", sibling);
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			noteAgentCallEnd("no-stated-write");
			env.cleanup();
		}
	});

	// Recurrence: verify r3 R3-3 K5 survived 66/66 as `callsOn(..).slice(0, 1)`,
	// because every two-call test registered the ERASED call first. Here the call
	// that verifies is registered first and the erased one second, so checking
	// only the first leaves the file unnamed (state table row 22).
	it("reports an erased in-flight edit registered after the call that verifies", async () => {
		const env = setupTestEnvironment("pi-lens-fix-run-callorder-");
		const sibling = path.join(env.tmpDir, "a.rs");
		fs.writeFileSync(sibling, "fn a() {}\n");
		try {
			// `callsOn` walks the run's insertion order: kept first, erased second.
			noteAgentCallStart("row22-kept", sibling, { content: "fn kept() {}\n" });
			noteAgentCallStart("row22-erased", sibling, {
				content: "fn erased() {}\n",
			});
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: env.tmpDir,
				},
				async () => {
					fs.writeFileSync(sibling, "fn kept() {}\n");
				},
				async () => {},
			);
			const report = await restoring;
			expect(report.possiblyLost).toEqual([sibling]);
		} finally {
			noteAgentCallEnd("row22-kept");
			noteAgentCallEnd("row22-erased");
			env.cleanup();
		}
	});

	it("records a bounded degradation when pre-run calls exceed the cap", () => {
		resetDegradationLedger();
		const ids = Array.from({ length: 257 }, (_, i) => `pending-cap-${i}`);
		try {
			for (const id of ids) noteAgentCallStart(id, `pending-cap/${id}.rs`);
			const cap = getDegradationSummary().find(
				(group) => group.kind === "fix-run-pending-call-cap",
			);
			expect(cap?.count).toBe(1);
		} finally {
			for (const id of ids) noteAgentCallEnd(id);
		}
	});

	it("unregisters the run when the fixer settles and when it throws", async () => {
		const before = activeRuns().size;
		const { restoring } = await runWithFixRestore(
			{
				tool: "rust-clippy",
				extension: ".rs",
				candidates: [],
				sessionRoot: process.cwd(),
			},
			async () => {
				expect(activeRuns().size).toBe(before + 1);
			},
			async () => {},
		);
		await restoring;
		expect(activeRuns().size).toBe(before);
		await expect(
			runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [],
					sessionRoot: process.cwd(),
				},
				async () => {
					throw new Error("spawn exploded");
				},
				async () => {},
			),
		).rejects.toThrow("spawn exploded");
		expect(activeRuns().size).toBe(before);
	});

	// Recurrence: window A of #3830. The run left `active` when the tool exited,
	// before the restore read any file. It now stays registered until the
	// restore ends, which waits for pi's queue entry of each sibling, and the
	// restore still runs when the tool throws.
	describe("while the restore waits for a sibling's queue entry (#3830)", () => {
		let dir: string;
		let cleanup: () => void;
		let sibling: string;
		beforeEach(() => {
			resetDegradationLedger();
			const env = setupTestEnvironment("pi-lens-fix-run-registry-");
			dir = env.tmpDir;
			cleanup = env.cleanup;
			sibling = path.join(dir, "a.rs");
			fs.writeFileSync(sibling, "fn a() {}\n");
			setHostFileMutationQueueLoader(async () => ({ withFileMutationQueue }));
		});
		afterEach(() => {
			setHostFileMutationQueueLoader(undefined);
			cleanup();
		});

		/** An agent edit of the sibling, in pi's queue, that holds it until `open`. */
		async function holdSibling() {
			const open = gate();
			const entered = gate();
			const holder = withFileMutationQueue(sibling, async () => {
				entered.open();
				await open.p;
			});
			await entered.p;
			return { release: open.open, holder };
		}

		/** The tool's run: an agent edit lands and is captured, then the tool writes. */
		const toolRun = async () => {
			fs.writeFileSync(sibling, "fn agent() {}\n");
			noteAgentMutation(sibling);
			fs.writeFileSync(sibling, "fn tool() {}\n");
		};

		it("stays registered until the restore has written, and then restores", async () => {
			const before = activeRuns().size;
			const held = await holdSibling();
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: dir,
				},
				toolRun,
				async () => {},
			);
			expect(activeRuns().size).toBe(before + 1);
			expect(fs.readFileSync(sibling, "utf-8")).toBe("fn tool() {}\n");
			held.release();
			await held.holder;
			const report = await restoring;
			expect(report.restored).toEqual([sibling]);
			expect(fs.readFileSync(sibling, "utf-8")).toBe("fn agent() {}\n");
			expect(activeRuns().size).toBe(before);
		});

		// Recurrence: #3914 r1 F4. The restore waits for the sibling's entry, and an
		// edit that lands meanwhile replaces the capture. A capture read before the
		// wait would write the older edit over the newer one.
		it("reads the capture inside the queue entry, after any wait for it", async () => {
			const held = await holdSibling();
			const { restoring } = await runWithFixRestore(
				{
					tool: "rust-clippy",
					extension: ".rs",
					candidates: [sibling],
					sessionRoot: dir,
				},
				toolRun,
				async () => {},
			);
			fs.writeFileSync(sibling, "fn edit2() {}\n");
			noteAgentMutation(sibling, { content: "fn edit2() {}\n" });
			held.release();
			await held.holder;
			const report = await restoring;

			expect(report.restored).toEqual([]);
			expect(fs.readFileSync(sibling, "utf-8")).toBe("fn edit2() {}\n");
		});

		// Recurrence: #3914 r1 C2. The restore waits for pi's queue entries, so the
		// wait is the number to watch; one row per run that had a capture.
		it("records one latency row for the restore, with the time it waited for the queue", async () => {
			let clock = 1_000;
			const rows: Array<{
				phase?: string;
				metadata?: Record<string, unknown>;
			}> = [];
			const latency = vi
				.spyOn(latencyLogger, "logLatency")
				.mockImplementation((row) => {
					rows.push(row as (typeof rows)[number]);
				});
			const held = await holdSibling();
			const now = vi.spyOn(Date, "now").mockImplementation(() => {
				clock += 7;
				return clock;
			});
			try {
				const { restoring } = await runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [sibling],
						sessionRoot: dir,
					},
					toolRun,
					async () => {},
				);
				held.release();
				await held.holder;
				await restoring;
			} finally {
				now.mockRestore();
				latency.mockRestore();
			}
			const restoreRows = rows.filter((row) => row.phase === "fix_run_restore");
			expect(restoreRows).toHaveLength(1);
			expect(restoreRows[0]?.metadata).toMatchObject({
				tool: "rust-clippy",
				files: 1,
				restored: 1,
				lost: 0,
				// The capture states nothing to check it against, so it is named.
				possiblyLost: 1,
			});
			expect(restoreRows[0]?.metadata?.queueWaitMs).toBeGreaterThan(0);
		});

		it("still restores when the tool throws", async () => {
			const before = activeRuns().size;
			const held = await holdSibling();
			await expect(
				runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [sibling],
						sessionRoot: dir,
					},
					async () => {
						await toolRun();
						throw new Error("spawn exploded");
					},
					async () => {},
				),
			).rejects.toThrow("spawn exploded");
			expect(activeRuns().size).toBe(before + 1);
			held.release();
			await held.holder;
			await waitFor(
				() => fs.readFileSync(sibling, "utf-8"),
				(bytes) => bytes === "fn agent() {}\n",
				{ timeoutMs: 2000 },
			);
			await waitFor(
				() => activeRuns().size,
				(size) => size === before,
				{ timeoutMs: 2000 },
			);
		});

		// Recurrence: the pipeline scans the project right after the tool (the
		// mtime-and-size diff of what the tool changed). A restore running during
		// that scan stages `<file>.tmp-*` beside the sibling and renames it, and the
		// scan can report the staging file, or the restored file, as the tool's.
		it("starts the restore after the caller's scan of the tool's changes, not during it", async () => {
			const realRead = fs.promises.readFile;
			let siblingReads = 0;
			const spy = vi
				.spyOn(fs.promises, "readFile")
				.mockImplementation(async (...args: Parameters<typeof realRead>) => {
					if (String(args[0]) === sibling) siblingReads += 1;
					return realRead(...args);
				});
			try {
				let readsDuringScan = -1;
				let seenDuringScan = "";
				const { restoring } = await runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [sibling],
						sessionRoot: dir,
					},
					toolRun,
					async () => {
						const readsBefore = siblingReads;
						// Let a restore that had started reach its queue registration; a queue
						// call on another path then registers after the restore's own, and a
						// free file's entry has run by then.
						await new Promise<void>((resolve) => setImmediate(resolve));
						await withFileMutationQueue(
							path.join(dir, "registration-barrier"),
							async () => {},
						);
						readsDuringScan = siblingReads - readsBefore;
						seenDuringScan = fs.readFileSync(sibling, "utf-8");
					},
				);
				await restoring;
				expect(readsDuringScan).toBe(0);
				expect(seenDuringScan).toBe("fn tool() {}\n");
				expect(fs.readFileSync(sibling, "utf-8")).toBe("fn agent() {}\n");
			} finally {
				spy.mockRestore();
			}
		});

		it("still restores when the caller's scan throws", async () => {
			await expect(
				runWithFixRestore(
					{
						tool: "rust-clippy",
						extension: ".rs",
						candidates: [sibling],
						sessionRoot: dir,
					},
					toolRun,
					async () => {
						throw new Error("scan exploded");
					},
				),
			).rejects.toThrow("scan exploded");
			await waitFor(
				() => fs.readFileSync(sibling, "utf-8"),
				(bytes) => bytes === "fn agent() {}\n",
				{ timeoutMs: 2000 },
			);
		});
	});
});

describe("fix-run hash scope (#3598)", () => {
	let dir: string;
	let cleanup: () => void;
	beforeEach(() => {
		resetDegradationLedger();
		const env = setupTestEnvironment("pi-lens-fix-run-scope-");
		dir = env.tmpDir;
		cleanup = env.cleanup;
	});
	afterEach(() => cleanup());

	it("covers only the tool's extension and records a cut set once", async () => {
		const rs = path.join(dir, "a.rs");
		const big = path.join(dir, "big.rs");
		const md = path.join(dir, "notes.md");
		fs.writeFileSync(rs, "fn a() {}\n");
		fs.writeFileSync(big, "x".repeat(FIX_RUN_MAX_FILE_BYTES + 1));
		fs.writeFileSync(md, "# not source\n");

		const run = await beginFixRun({
			tool: "rust-clippy",
			extension: ".rs",
			candidates: [rs, big, md],
			sessionRoot: dir,
		});
		const report = await run.finish().restore();

		expect(report).toEqual({
			restored: [],
			lost: [],
			possiblyLost: [],
			agentEdited: [],
		});
		const cut = getDegradationSummary().find(
			(group) => group.kind === "fix-run-scope-truncated",
		);
		// One file over the size cap; the markdown file was never a candidate.
		expect(cut?.count).toBe(1);
		expect(cut?.latestReasons[0]?.reason).toContain("1 of 2 .rs file(s)");
	});

	it("stops hashing at the byte budget", async () => {
		const files = ["a.rs", "b.rs", "c.rs"].map((name) => path.join(dir, name));
		for (const file of files) fs.writeFileSync(file, "12345678");

		const run = await beginFixRun({
			tool: "rust-clippy",
			extension: ".rs",
			candidates: files,
			sessionRoot: dir,
			byteBudget: 16,
		});
		await run.finish().restore();

		const cut = getDegradationSummary().find(
			(group) => group.kind === "fix-run-scope-truncated",
		);
		expect(cut?.latestReasons[0]?.reason).toContain("1 of 3 .rs file(s)");
	});
});
