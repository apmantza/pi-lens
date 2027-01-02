/**
 * #2430 acceptance — an unknown tool with a `path` field reaches the pipeline.
 *
 * These cases drive the production entry points (`handleToolCall`,
 * `handleToolResult`) against a real `CacheManager`, a real
 * `RuntimeCoordinator` and a real mutation bridge, and assert on
 * `turn-state.json` and the change log. Nothing here imports a helper that
 * only the fix defines, so each case fails on an ASSERTION against pre-fix
 * code rather than on a missing module.
 */
import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import {
	forgetCascadePendingNeighbor,
	listCascadePendingNeighbors,
	noteCascadeWrite,
	recordDeliveredCascadeNeighbor,
} from "../../clients/cascade-format.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { classifyMutatingTool } from "../../clients/mutating-tool.js";
import {
	MUTATION_BRIDGE_KEY,
	registerMutationBridge,
} from "../../clients/mutation-bridge.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { toDisplayPath, toPosix } from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";
import { resolveLanguageRootForFile } from "../../clients/language-profile.js";
import {
	MUTATION_ATTRIBUTION_FILE,
	lookupLearnedMutatingTool,
	primePersistedMutationAttribution,
	resetMutationAttribution,
	shouldArmObservationForTool,
} from "../../clients/mutation-attribution.js";
import { PI_LENS_TOOL_NAMES } from "../../clients/tool-config.js";
import {
	_getFormatterResetStateForTests,
	clearFormatterCache,
	getFormattersForFile,
} from "../../clients/formatters.js";
import {
	_languagePolicyCacheCountsForTests,
	_resetLanguagePolicyCacheForTests,
	languagePolicyForFilePath,
} from "../../clients/language-policy-for-file.js";
import { createLensDiagnosticMarkTool } from "../../tools/lens-diagnostic-mark.js";
import {
	armObservedMutation,
	_observedMutationStateForTests,
	_setObservedTimeBoundsForTests,
	refreshObservedMutationLedger,
	resetObservedMutationNet,
	runObservedSettledSweep,
} from "../../clients/observed-mutation.js";
import { readChangesSince } from "../../clients/project-changes.js";
import { _resetFormatEventsPublishForTests } from "../../clients/format-events-publish.js";
import { countFileLines } from "../../clients/read-guard-tool-lines.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	evaluateGitGuard,
	syncGitGuardRecord,
} from "../../clients/git-guard.js";
import { setupTestEnvironment } from "./test-utils.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { waitFor } from "./interleaving-kit.js";

vi.mock("../../clients/pipeline.js", () => ({
	runPipeline: vi.fn(async () => ({
		output: "",
		hasBlockers: false,
		isError: false,
		fileModified: false,
	})),
}));

/** #5812 F2: a case fails the demand once to stand for clients not ready. */
const requestBootstrapClients = vi.hoisted(() =>
	vi.fn(async (): Promise<unknown> => ({ complexityClient: undefined })),
);
vi.mock("../../clients/bootstrap.js", () => ({
	loadBootstrapClients: async () => ({
		complexityClient: {
			isSupportedFile: () => false,
			analyzeFile: async () => null,
		},
		biomeClient: {},
		ruffClient: {},
		agentBehaviorClient: { recordToolCall: () => [], formatWarnings: () => "" },
	}),
	requestBootstrapClients,
}));

const SOURCE = ["const a = 1;", "const b = 2;", "const c = 3;", ""].join("\n");

/** What the mocked `runPipeline` resolves to once its gate is released. */
const PIPELINE_RESULT = {
	output: "",
	hasBlockers: false,
	isError: false,
	fileModified: false,
};

/**
 * Let the microtasks a resolved promise queued finish. One `setImmediate`
 * turn is enough ONLY for a continuation with no I/O left in it; a case that
 * waits for an observed settle (async `stat`/`readFile` on the thread pool)
 * waits on the event it asserts instead, through `waitFor` (#5885: a count of
 * 25 timer turns ended before a loaded runner's settle did).
 */
function drainMicrotasks(): Promise<void> {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

/** The dedupe decision `claimPipelineDispatch` logs for a joined duplicate. */
const DUPLICATE_JOINED = "skipping duplicate concurrent state";

/**
 * A `dbg` sink that counts the duplicates the dispatch claim joined. A case
 * that asserts "the second call did NOT open a pipeline" waits on this event:
 * it is the proof the second call reached its decision, which a gate count
 * alone cannot give (zero gates also reads as "not yet settled").
 */
function joinedDuplicates(): {
	dbg: (message: string) => void;
	count: () => number;
} {
	let count = 0;
	return {
		dbg: (message) => {
			if (message.includes(DUPLICATE_JOINED)) count += 1;
		},
		count: () => count,
	};
}

/**
 * Every gate `gatePipeline` has opened and not yet released. A case that fails
 * while its gate is held never reaches its `finally`, so `afterEach` releases
 * these instead (#5885).
 */
const openGates: Array<() => void> = [];

/**
 * A `runPipeline` double whose every call parks on its own gate until the case
 * releases it. Production-faithful on the axis these cases test: a real
 * pipeline is in flight for a while, and it is exactly that window in which
 * `inFlightPipelines` has to dedup a concurrent duplicate.
 */
function gatePipeline(runPipelineMock: {
	mockReset: () => void;
	mockImplementation: (impl: never) => void;
}): {
	gates: Array<() => void>;
	contexts: Array<Record<string, unknown>>;
	release: (from: number, to: number) => void;
} {
	const gates: Array<() => void> = [];
	const contexts: Array<Record<string, unknown>> = [];
	runPipelineMock.mockReset();
	runPipelineMock.mockImplementation((async (ctx: unknown) => {
		contexts.push(ctx as Record<string, unknown>);
		await new Promise<void>((resolve) => {
			gates.push(resolve);
			openGates.push(resolve);
		});
		return PIPELINE_RESULT;
	}) as never);
	return {
		gates,
		contexts,
		release: (from: number, to: number) => {
			for (let index = from; index < Math.min(to, gates.length); index += 1) {
				gates[index]();
			}
		},
	};
}

function ungatePipeline(runPipelineMock: {
	mockReset: () => void;
	mockImplementation: (impl: never) => void;
}): void {
	runPipelineMock.mockReset();
	runPipelineMock.mockImplementation((async () => PIPELINE_RESULT) as never);
}

/**
 * The bridge is a process-global, first-wins singleton, so it is mounted once
 * per test FILE (vitest's forks pool gives each file its own process) over
 * mutable holders the individual cases swap.
 */
let liveRuntime: RuntimeCoordinator | undefined;
let liveCacheManager: CacheManager | undefined;
let liveRoot = "";

if (!(MUTATION_BRIDGE_KEY in (globalThis as object))) {
	registerMutationBridge({
		getRuntime: () => liveRuntime as never,
		getCacheManager: () => liveCacheManager as never,
		getProjectRoot: () => liveRoot,
		getDispatchCwd: () => liveRoot,
		countFileLines,
		isRecordable: () => true,
		dbg: () => {},
	});
}

beforeEach(async () => {
	await installLspServiceDouble();
	// RECURRENCE GUARDED: #3493 (the dispatch-cap case, red on a loaded master)
	// and #5885 (the concurrent-dispatch case, same file). Every case here
	// asserts WHAT an observation saw, never how fast the machine is, yet the
	// arm's 200 ms capture timeout and the settle's 50 ms per-entry deadline
	// (200 ms outer) end an observation early on a loaded runner and the
	// verdict flips with no change in the code. The cases that pin the bounds
	// themselves live in observed-mutation-net.test.ts.
	_setObservedTimeBoundsForTests({ captureMs: 30_000, settleMs: 30_000 });
	resetObservedMutationNet();
	resetMutationAttribution();
	resetDegradationLedger();
});

afterEach(async () => {
	// RECURRENCE GUARDED: #5885. A case that failed while its gate was held
	// never reached its `finally`, so the next two cases parked on that gate.
	// Release every open gate and ungate the mock where every case ends.
	for (const release of openGates.splice(0)) release();
	const { runPipeline } = await import("../../clients/pipeline.js");
	ungatePipeline(vi.mocked(runPipeline));
	_setObservedTimeBoundsForTests({});
});

function patchEvent(
	filePath: string,
	toolCallId: string,
): Record<string, unknown> {
	// A tool pi-lens has never met: an unknown NAME, and an input shape no
	// adapter in `MUTATION_SHAPE_ADAPTERS` recognizes. The only thing the seam
	// can see is that it names a file.
	return {
		toolName: "patch_file",
		toolCallId,
		input: { path: filePath, patch: "@@ -2 +2 @@" },
		content: [{ type: "text", text: "patched" }],
	};
}

/**
 * An unknown tool that also states the text it replaced. The NAME is unknown
 * and the SHAPE is not one an adapter shipped in `MUTATION_SHAPE_ADAPTERS`
 * recognizes, so the call is unclassified until the observational net
 * attributes it — but its input carries the `oldText`/`newText` pair the
 * #2402 applied-edit records are built from, which is what makes the skip
 * path's partial-apply step observable (#2449 review round 4, S4).
 */
function retryEvent(
	filePath: string,
	toolCallId: string,
): Record<string, unknown> {
	return {
		toolName: "patch_retry",
		toolCallId,
		input: {
			path: filePath,
			patch: "@@ -2 +2 @@",
			oldText: "const a = 1;",
			newText: "const a = 9;",
		},
		content: [{ type: "text", text: "patched" }],
	};
}

function toolCallDeps(args: {
	event: Record<string, unknown>;
	cwd: string;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
}): Parameters<typeof handleToolCall>[0] {
	return {
		event: args.event,
		ctx: { cwd: args.cwd },
		lensEnabled: true,
		getFlag: (name: string) => name === "no-lsp",
		dbg: () => {},
		runtime: args.runtime,
		cacheManager: args.cacheManager,
		ensureLSPConfigInitialized: async () => {},
		updateLspStatus: () => {},
		resetLSPService: () => {},
	} as unknown as Parameters<typeof handleToolCall>[0];
}

function toolResultDeps(args: {
	event: Record<string, unknown>;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
}): Parameters<typeof handleToolResult>[0] {
	return {
		event: args.event,
		getFlag: (name: string) => name === "no-lsp",
		dbg: () => {},
		runtime: args.runtime,
		cacheManager: args.cacheManager,
		biomeClient: {},
		ruffClient: {},
		resetLSPService: () => {},
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
	} as unknown as Parameters<typeof handleToolResult>[0];
}

function newSession(tmpDir: string): {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
} {
	const cacheManager = new CacheManager(false);
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = tmpDir;
	runtime.setTelemetryIdentity({ sessionId: "s-2430" });
	runtime.beginTurn();
	liveRuntime = runtime;
	liveCacheManager = cacheManager;
	liveRoot = tmpDir;
	return { runtime, cacheManager };
}

describe("#4733 r5 G1: the observed path answers its own dispatch latch", () => {
	it("clears a crashed observed dispatch's latch when that file's next observed dispatch returns", async () => {
		// RECURRENCE GUARDED: #4733 r5 G1. Both callers of the shared dispatch
		// latch a crash, but only the classified chain answered it, so after an
		// unclassified tool's crash the refusal's "write it again" never worked
		// for that same tool: its next write took the observed path again.
		const env = setupTestEnvironment("pi-lens-4733-observed-latch-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const guarded = (name: string) =>
				name === "no-lsp" || name === "lens-guard";
			// Each call is a tool pi-lens has never met, so each takes the
			// observed path (a learned name would be classified).
			const observedWrite = async (toolName: string, next: string) => {
				const event = { ...patchEvent(filePath, `call-${toolName}`), toolName };
				await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						getFlag: guarded,
					}),
				);
				fs.writeFileSync(filePath, next);
				await handleToolResult({
					...toolResultDeps({ event, runtime, cacheManager }),
					getFlag: guarded,
				});
			};

			vi.mocked(runPipeline).mockRejectedValueOnce(
				new Error("runner exploded"),
			);
			await observedWrite("patch_one", SOURCE.replace("2", "22"));
			const refusal = evaluateGitGuard(runtime, cacheManager, env.tmpDir);
			expect(refusal.reason).toContain("(pipeline_crash)");
			expect(refusal.reason).toContain("observed.ts");

			await observedWrite("patch_two", SOURCE.replace("2", "23"));
			expect(evaluateGitGuard(runtime, cacheManager, env.tmpDir).block).toBe(
				false,
			);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#4737 r2: an observed edit's blocker gates the commit before turn_end", () => {
	it("refuses a commit on an observed edit's blocker, and a whole-file clean observed write reopens it", async () => {
		// RECURRENCE GUARDED: #4737 r2 (#4732). The observed path analysed the
		// write but never published the verdict, so a blocker an unknown tool's
		// edit raised did not stop `git commit` until turn_end, and #4732 sends
		// every tool that is not known read-only down that path.
		const env = setupTestEnvironment("pi-lens-4737-observed-gate-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const guarded = (name: string) =>
				name === "no-lsp" || name === "lens-guard";
			const observedWrite = async (
				toolName: string,
				next: string,
				result: Record<string, unknown>,
			) => {
				const event = { ...patchEvent(filePath, `call-${toolName}`), toolName };
				await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						getFlag: guarded,
					}),
				);
				fs.writeFileSync(filePath, next);
				vi.mocked(runPipeline).mockResolvedValueOnce(result as never);
				await handleToolResult({
					...toolResultDeps({ event, runtime, cacheManager }),
					getFlag: guarded,
				});
			};
			let commits = 0;
			const commitBlocked = async () => {
				const event = {
					toolName: "bash",
					toolCallId: `commit-${++commits}`,
					input: { command: 'git commit -m "wip"' },
				};
				const verdict = (await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						getFlag: guarded,
					}),
				)) as { block?: boolean } | undefined;
				return verdict?.block === true;
			};
			const summary =
				"🔴 STOP — 1 issue(s) must be fixed:\n  L2: eval() is banned";

			await observedWrite("patch_bad", SOURCE.replace("2", "eval(x)"), {
				...PIPELINE_RESULT,
				output: summary,
				hasBlockers: true,
				currentBlockerCount: 1,
				inlineBlockerSummary: summary,
				inlineBlockerSources: ["ast-grep-napi"],
				inlineBlockerLines: [2],
			});
			expect(await commitBlocked()).toBe(true);

			await observedWrite("patch_good", SOURCE, {
				...PIPELINE_RESULT,
				currentBlockerCount: 0,
				fileVerdictComplete: true,
			});
			expect(await commitBlocked()).toBe(false);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#4737 r2 F3: an observed clean run retires its own blocker without a whole-file verdict", () => {
	it("opens the commit gate and drops the file's section when the observed run that fixed it reached no whole-file verdict", async () => {
		// RECURRENCE GUARDED: #4737 r2 F3 (state-table row O3). The observed path
		// retires its own entry only as an authored run: the #4137 refusal keeps a
		// record an unauthored run read the same bytes of. The sha matters: with
		// none, that refusal cannot fire, so the caller's `authored: true` had no
		// witness and the row was proven only by reading the shared publisher.
		const env = setupTestEnvironment("pi-lens-4737-observed-retire-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const guarded = (name: string) =>
				name === "no-lsp" || name === "lens-guard";
			const observedWrite = async (
				toolName: string,
				next: string,
				result: Record<string, unknown>,
			) => {
				const event = { ...patchEvent(filePath, `call-${toolName}`), toolName };
				await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						getFlag: guarded,
					}),
				);
				fs.writeFileSync(filePath, next);
				vi.mocked(runPipeline).mockResolvedValueOnce(result as never);
				await handleToolResult({
					...toolResultDeps({ event, runtime, cacheManager }),
					getFlag: guarded,
				});
			};
			let commits = 0;
			const commitBlocked = async () => {
				const event = {
					toolName: "bash",
					toolCallId: `commit-${++commits}`,
					input: { command: 'git commit -m "wip"' },
				};
				const verdict = (await runHandlerExpectingNoThrow(() =>
					handleToolCall({
						...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						getFlag: guarded,
					}),
				)) as { block?: boolean } | undefined;
				return verdict?.block === true;
			};
			const section = () =>
				cacheManager
					.readCache<{ blockerContent?: string }>(
						"turn-end-findings",
						env.tmpDir,
						Number.POSITIVE_INFINITY,
					)
					?.data?.blockerContent?.includes(`${toDisplayPath(filePath)}:`) ??
				false;
			const summary =
				"🔴 STOP — 1 issue(s) must be fixed:\n  L2: eval() is banned";
			// One content identity for both results: the bytes the record is about.
			const fileContent = { size: 42, sha256: "a".repeat(64) };

			await observedWrite("patch_bad", SOURCE.replace("2", "eval(x)"), {
				...PIPELINE_RESULT,
				output: summary,
				hasBlockers: true,
				currentBlockerCount: 1,
				inlineBlockerSummary: summary,
				inlineBlockerSources: ["ast-grep-napi"],
				inlineBlockerLines: [2],
				inlineBlockerFileContent: fileContent,
			});
			expect(await commitBlocked()).toBe(true);
			expect(section()).toBe(true);

			// Clean, but no whole-file verdict (a server went unconfirmed).
			await observedWrite("patch_good", SOURCE, {
				...PIPELINE_RESULT,
				currentBlockerCount: 0,
				fileVerdictComplete: false,
				inlineBlockerFileContent: fileContent,
			});
			expect(await commitBlocked()).toBe(false);
			expect(section()).toBe(false);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#4737 r2 F3 git-guard display path", () => {
	it("renders the blocker record's file path natively on win32", () => {
		const env = setupTestEnvironment("pi-lens-4737-win32-display-");
		try {
			const runtime = new RuntimeCoordinator();
			runtime.setTelemetryIdentity({ sessionId: "win32-guard" });
			runtime.beginTurn();
			const cacheManager = new CacheManager(false);
			const file = path.join(env.tmpDir, "src", "observed.ts");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, SOURCE);
			runtime.blockers.recordInlineBlockers(
				file,
				"🔴 STOP — 1 issue(s) must be fixed:\\n  L2: eval() is banned",
			);
			withPlatform("win32", () => {
				syncGitGuardRecord(runtime, cacheManager, env.tmpDir, file);
				const record = cacheManager.readCache<{ blockerContent?: string }>(
					"turn-end-findings",
					env.tmpDir,
					Number.POSITIVE_INFINITY,
				);
				expect(record?.data?.blockerContent).toContain(
					`${toDisplayPath(file)}:`,
				);
			});
		} finally {
			env.cleanup();
		}
	});
});

describe("#2430 acceptance 1 — the FIRST call of an unknown tool lands in turn state", () => {
	it("observes the write and records it as an edit with the tool's own attribution", async () => {
		const env = setupTestEnvironment("pi-lens-2430-first-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const event = patchEvent(filePath, "call-2430-first");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);

			// The unknown tool executes and rewrites line 2.
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 3;", ""].join("\n"),
			);

			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			const turnState = cacheManager.readTurnState(env.tmpDir);
			const files = Object.keys(turnState.files ?? {});
			expect(files.length).toBeGreaterThan(0);
			expect(files.some((entry) => entry.includes("observed.ts"))).toBe(true);

			// The change log names the tool rather than collapsing onto agent-edit.
			expect(readChangesSince(env.tmpDir, 0)).toMatchObject([
				{ source: "agent-tool:patch_file" },
			]);

			// Deferred, never immediate — an unknown edit-shaped tool takes the
			// safe timing, so the agent_settled drain formats it.
			expect(runtime.pendingDeferredFormatCount).toBeGreaterThan(0);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#4139 pi-lens tool attribution boundary", () => {
	it("does not block LSP reads after two observed pi-tool renames", async () => {
		// #4139 F5: this must reach the read guard. The bootstrap mock includes
		// requestBootstrapClients because a thrown complexity lookup is caught as
		// "no opinion" before the guard, making the old witness vacuous.
		const env = setupTestEnvironment("pi-lens-4139-read-guard-");
		try {
			const filePath = path.join(env.tmpDir, "renamed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			for (const suffix of ["first", "second"]) {
				const event = {
					toolName: "lsp_navigation",
					toolCallId: `call-4139-rename-${suffix}`,
					input: { path: filePath, operation: "rename", apply: true },
					content: [{ type: "text", text: "renamed" }],
				};
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, `${SOURCE}const ${suffix} = 1;\n`);
				await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
			}

			const unreadPath = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unreadPath, SOURCE);
			for (const operation of [
				"hover",
				"references",
				"definition",
				"documentSymbol",
				"implementation",
			] as const) {
				const result = await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({
							event: {
								toolName: "lsp_navigation",
								toolCallId: `call-4139-${operation}`,
								input: { path: unreadPath, operation },
							},
							cwd: env.tmpDir,
							runtime,
							cacheManager,
						}),
					),
				);
				expect(result).toBeUndefined();
			}
			expect(
				getDegradationSummary().some(
					(entry) =>
						entry.kind === "tool-call-handler-throw" &&
						entry.latestReasons.some(
							(reason) => reason.subject === "lsp_navigation",
						),
				),
			).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("does not learn any pi-registered tool through the real call/result path", async () => {
		const env = setupTestEnvironment("pi-lens-4139-pi-tools-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			for (const [index, toolName] of PI_LENS_TOOL_NAMES.entries()) {
				const filePath = path.join(env.tmpDir, `${index}.ts`);
				fs.writeFileSync(filePath, SOURCE);
				const { runtime, cacheManager } = newSession(env.tmpDir);
				for (const suffix of ["first", "second"]) {
					const event = {
						toolName,
						toolCallId: `call-4139-${index}-${suffix}`,
						input: { path: filePath, operation: "rename", apply: true },
						content: [{ type: "text", text: "renamed" }],
					};
					await runHandlerExpectingNoThrow(() =>
						handleToolCall(
							toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						),
					);
					fs.writeFileSync(filePath, `${SOURCE}const ${suffix} = 1;\n`);
					await handleToolResult(
						toolResultDeps({ event, runtime, cacheManager }),
					);
				}
				expect(lookupLearnedMutatingTool(toolName)).toBeUndefined();
				const hover = {
					toolName,
					input: {
						path: path.join(env.tmpDir, "unread.ts"),
						operation: "hover",
					},
				};
				expect(classifyMutatingTool(hover)).toBeUndefined();
			}
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("records lens_diagnostic_mark suppress writes through the mutation bridge", async () => {
		const env = setupTestEnvironment("pi-lens-4139-mark-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "marked.ts");
			fs.writeFileSync(filePath, "const value = 1;\n");
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const emitted: Array<{ event: string; payload: unknown }> = [];
			wireBus(() => (event, payload) => {
				emitted.push({ event, payload });
			});
			const tool = createLensDiagnosticMarkTool(
				() => env.tmpDir,
				undefined,
				() => runtime.captureSessionGeneration(),
			);
			await tool.execute(
				"call-4139-mark",
				{
					filePath,
					line: 1,
					message: "known finding",
					rule: "rule-4139",
					disposition: "suppress",
				},
				undefined,
				undefined,
				{ cwd: env.tmpDir },
			);

			const turnState = cacheManager.readTurnState(env.tmpDir);
			expect(Object.keys(turnState.files ?? {})).toContain("marked.ts");
			expect(turnState.files["marked.ts"]?.modifiedRanges).toEqual([
				{ start: 1, end: 1 },
			]);
			expect(readChangesSince(env.tmpDir, 0)).toContainEqual(
				expect.objectContaining({ source: "agent-tool:lens_diagnostic_mark" }),
			);
			expect(emitted).toContainEqual(
				expect.objectContaining({
					event: "pilens:format:queued",
					payload: expect.objectContaining({ tool: "edit" }),
				}),
			);
			expect(runtime.pendingDeferredFormatCount).toBeGreaterThan(0);
		} finally {
			_resetFormatEventsPublishForTests();
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("drops a suppress write whose session is retired while it awaits", async () => {
		// #4139 F4 / #3763: a write that crosses session replacement must not
		// publish turn-state or deferred-format evidence into the new session.
		const env = setupTestEnvironment("pi-lens-4139-retired-mark-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "retired.ts");
			fs.writeFileSync(filePath, "const value = 1;\n");
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const tool = createLensDiagnosticMarkTool(
				() => env.tmpDir,
				undefined,
				() => runtime.captureSessionGeneration(),
			);
			const run = tool.execute(
				"call-4139-retired-mark",
				{
					filePath,
					line: 1,
					message: "known finding",
					rule: "rule-4139",
					disposition: "suppress",
				},
				undefined,
				undefined,
				{ cwd: env.tmpDir },
			);
			runtime.resetForSession();
			await run;

			expect(cacheManager.readTurnState(env.tmpDir).files).toEqual({});
			expect(runtime.pendingDeferredFormatCount).toBe(0);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("records the merged suppress comment and its adjacent source range", async () => {
		const env = setupTestEnvironment("pi-lens-4139-merged-mark-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "merged.ts");
			fs.writeFileSync(
				filePath,
				"const a = 0;\n// pi-lens-ignore: other\nconst value = 1;\n",
			);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const tool = createLensDiagnosticMarkTool(
				() => env.tmpDir,
				undefined,
				() => runtime.captureSessionGeneration(),
			);
			await tool.execute(
				"call-4139-merged-mark",
				{
					filePath,
					line: 3,
					message: "known finding",
					rule: "rule-4139",
					disposition: "suppress",
				},
				undefined,
				undefined,
				{ cwd: env.tmpDir },
			);

			expect(
				cacheManager.readTurnState(env.tmpDir).files["merged.ts"]
					?.modifiedRanges,
			).toEqual([{ start: 2, end: 3 }]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#5160 provider replays are display-only", () => {
	// RECURRENCE GUARDED: #5160. pi-cursor-sdk replays Cursor's native edit as a
	// display-only `cursor` tool call (id `cursor-replay-*`, input
	// {path, activityTitle, activitySummary}). Cursor's own write can land
	// while the replay card is pending, so tier-4 learning attributed `cursor`
	// as mutating (then persisted it) and the read guard refused every later
	// replay "Edit without read" although the file was already written.
	const replayEvent = (
		filePath: string,
		toolCallId: string,
	): Record<string, unknown> => ({
		toolName: "cursor",
		toolCallId,
		input: {
			path: filePath,
			activityTitle: "Cursor edit",
			activitySummary: "edited the file",
		},
		content: [{ type: "text", text: "Cursor edit" }],
	});
	type Session = { runtime: RuntimeCoordinator; cacheManager: CacheManager };
	const callOf = (
		event: Record<string, unknown>,
		env: { tmpDir: string },
		session: Session,
	) =>
		runHandlerExpectingNoThrow(() =>
			handleToolCall(
				toolCallDeps({
					event,
					cwd: env.tmpDir,
					runtime: session.runtime,
					cacheManager: session.cacheManager,
				}),
			),
		) as Promise<{ block?: boolean; reason?: string } | undefined>;
	/** One call whose target changes while it is pending, then its result. */
	const callWithWrite = async (
		event: Record<string, unknown>,
		filePath: string,
		env: { tmpDir: string },
		session: Session,
		suffix: string,
	) => {
		await callOf(event, env, session);
		fs.writeFileSync(filePath, `${SOURCE}const ${suffix} = 1;\n`);
		await handleToolResult(
			toolResultDeps({
				event,
				runtime: session.runtime,
				cacheManager: session.cacheManager,
			}),
		);
	};

	it("does not refuse a replay after earlier replays touched the file", async () => {
		const env = setupTestEnvironment("pi-lens-5160-replay-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "x.ts");
			fs.writeFileSync(filePath, SOURCE);
			const session = newSession(env.tmpDir);
			for (const suffix of ["one", "two"]) {
				await callWithWrite(
					replayEvent(filePath, `cursor-replay-${suffix}`),
					filePath,
					env,
					session,
					suffix,
				);
			}
			const unread = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unread, SOURCE);
			expect(
				await callOf(replayEvent(unread, "cursor-replay-three"), env, session),
			).toBeUndefined();
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("learns nothing from replays, in session or on disk", async () => {
		const env = setupTestEnvironment("pi-lens-5160-not-learned-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "x.ts");
			fs.writeFileSync(filePath, SOURCE);
			const session = newSession(env.tmpDir);
			for (const suffix of ["one", "two", "three"]) {
				await callWithWrite(
					replayEvent(filePath, `cursor-replay-${suffix}`),
					filePath,
					env,
					session,
					suffix,
				);
			}
			expect(lookupLearnedMutatingTool("cursor")).toBeUndefined();
			expect(
				fs.existsSync(
					path.join(getProjectDataDir(env.tmpDir), MUTATION_ATTRIBUTION_FILE),
				),
			).toBe(false);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("ignores a persisted cursor entry for a replay, and keys on the id rather than the name", async () => {
		const env = setupTestEnvironment("pi-lens-5160-persisted-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const dataDir = getProjectDataDir(env.tmpDir);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, MUTATION_ATTRIBUTION_FILE),
				fs.readFileSync(
					new URL(
						"../fixtures/mutation-attribution/observed-mutating-tools-v1-cursor.json",
						import.meta.url,
					),
				),
			);
			const session = newSession(env.tmpDir);
			primePersistedMutationAttribution(env.tmpDir);
			const unread = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unread, SOURCE);

			expect(
				await callOf(replayEvent(unread, "cursor-replay-a"), env, session),
			).toBeUndefined();
			// Narrowness: the rule is the replay id, not the name `cursor`. A call
			// of that name without the id is still the learned mutation it was.
			const real = await callOf(
				replayEvent(unread, "call-5160-real"),
				env,
				session,
			);
			expect(real?.block).toBe(true);
			expect(real?.reason).toContain("Edit without read");
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	const editEvent = (filePath: string, toolCallId: string) => ({
		toolName: "edit",
		toolCallId,
		input: {
			path: filePath,
			edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
		},
	});

	it("does not refuse a replayed built-in edit with no read", async () => {
		// RECURRENCE GUARDED: #5160 review r1 probe P1. pi-cursor-sdk replays
		// Cursor StrReplace as a native-looking `edit` card with a
		// `cursor-replay-` id; the file was written before it arrived, so the
		// read guard has nothing to protect.
		const env = setupTestEnvironment("pi-lens-5160-replay-edit-");
		try {
			const unread = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unread, SOURCE);
			const session = newSession(env.tmpDir);
			expect(
				await callOf(editEvent(unread, "cursor-replay-1-1"), env, session),
			).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	it("still refuses a real pi edit with no read, whatever near-miss id it carries", async () => {
		// RECURRENCE GUARDED: #5160 review F2. A prefix widened to `cursor-` or
		// matched with `includes` would exempt pi-cursor-sdk's real bridged
		// executions (`cursor-pi-bridge-*`) and any id that merely contains it.
		const env = setupTestEnvironment("pi-lens-5160-real-edit-");
		try {
			const unread = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unread, SOURCE);
			const session = newSession(env.tmpDir);
			for (const id of [
				"call-5160-edit",
				"cursor-pi-bridge-ab-t1",
				"xcursor-replay-x",
			]) {
				const verdict = await callOf(editEvent(unread, id), env, session);
				expect(verdict?.block, id).toBe(true);
				expect(verdict?.reason, id).toContain("Edit without read");
			}
		} finally {
			env.cleanup();
		}
	});

	it("still refuses a genuinely mutating learned tool with no read", async () => {
		const env = setupTestEnvironment("pi-lens-5160-learned-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "x.ts");
			fs.writeFileSync(filePath, SOURCE);
			const session = newSession(env.tmpDir);
			for (const suffix of ["one", "two"]) {
				await callWithWrite(
					patchEvent(filePath, `call-5160-patch-${suffix}`),
					filePath,
					env,
					session,
					suffix,
				);
			}
			expect(lookupLearnedMutatingTool("patch_file")).toBe("session");
			const unread = path.join(env.tmpDir, "unread.ts");
			fs.writeFileSync(unread, SOURCE);
			// The near-miss ids are pi-cursor-sdk's real bridged executions and an id
			// that merely contains the replay prefix (#5160 review F2).
			for (const id of [
				"call-5160-patch-three",
				"cursor-pi-bridge-ab-t1",
				"xcursor-replay-x",
			]) {
				const verdict = await callOf(patchEvent(unread, id), env, session);
				expect(verdict?.block, id).toBe(true);
				expect(verdict?.reason, id).toContain("Edit without read");
			}
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// RECURRENCE GUARDED: #5162 r3 (Greptile PRRT_kwDORt8rec6ycYW4, shape 65).
	// A replayed built-in edit or write skips the pre-write check, yet its
	// tool_result credited authorship as a checked own write: an existing
	// authorship was re-baselined over the current disk bytes, erasing the
	// evidence that another writer had changed the file.
	const writeEvent = (
		filePath: string,
		toolCallId: string,
		content: string,
	) => ({
		toolName: "write",
		toolCallId,
		input: { path: filePath, content },
	});
	const lines3 = (a: string, b: string, c: string) =>
		[`const a = ${a};`, `const b = ${b};`, `const c = ${c};`, ""].join("\n");
	/** The agent's earlier write, then a call and result with `onDisk` landing between them. */
	const afterAuthoredWrite = async (
		prefix: string,
		event: (filePath: string) => Record<string, unknown>,
		onDisk: (filePath: string) => void,
		before?: (filePath: string, session: Session) => void,
	) => {
		const env = setupTestEnvironment(prefix);
		const filePath = path.join(env.tmpDir, "authored.ts");
		fs.writeFileSync(filePath, SOURCE);
		const session = newSession(env.tmpDir);
		session.runtime.readGuard.recordWritten(filePath, {
			stampFileTime: false,
			toolCallId: "call-5160-authored",
		});
		before?.(filePath, session);
		const call = event(filePath);
		const verdict = await callOf(call, env, session);
		onDisk(filePath);
		await handleToolResult({
			...toolResultDeps({
				event: { ...call, content: [{ type: "text", text: "ok" }] },
				runtime: session.runtime,
				cacheManager: session.cacheManager,
			}),
			readGuard: session.runtime.readGuard,
		});
		const entry = (
			session.runtime.readGuard.exportAuthorship().entries ?? []
		).find((row) => row.filePath === toPosix(filePath));
		return { env, filePath, session, verdict, entry };
	};

	it("keeps another writer's change visible after a replayed built-in edit", async () => {
		const run = await afterAuthoredWrite(
			"pi-lens-5160-replay-edit-authorship-",
			(filePath) => editEvent(filePath, "cursor-replay-7-1"),
			// Another writer changed line 3; Cursor's own edit changed line 1.
			(filePath) => fs.writeFileSync(filePath, lines3("2", "2", "333")),
		);
		try {
			expect(run.verdict).toBeUndefined();
			expect(run.entry?.retired).toBe(true);
			const verdict = run.session.runtime.readGuard.checkEdit(
				run.filePath,
				[3, 3],
			);
			expect(verdict.action).toBe("block");
			expect(verdict.reason).toContain("File modified since your write");
		} finally {
			run.env.cleanup();
		}
	});

	it("keeps another writer's change visible after a replayed built-in write", async () => {
		const run = await afterAuthoredWrite(
			"pi-lens-5160-replay-write-authorship-",
			(filePath) =>
				writeEvent(filePath, "cursor-replay-7-2", lines3("2", "2", "3")),
			// Cursor wrote its content, then another writer changed line 3.
			(filePath) => fs.writeFileSync(filePath, lines3("2", "2", "333")),
		);
		try {
			expect(run.verdict).toBeUndefined();
			expect(run.entry?.retired).toBe(true);
			expect(run.entry?.toolCallId).toBe("call-5160-authored");
			expect(
				run.session.runtime.readGuard.exportAuthorship().written,
			).not.toContain(run.filePath);
		} finally {
			run.env.cleanup();
		}
	});

	it("still advances authorship for a real built-in edit after a read", async () => {
		// Control for the replay rule: a checked own edit re-baselines its
		// authorship over the bytes it wrote. Recurrence: the flag applied to
		// every built-in edit, retiring the agent's own authorship.
		const run = await afterAuthoredWrite(
			"pi-lens-5160-real-edit-authorship-",
			(filePath) => editEvent(filePath, "call-5160-real-edit"),
			(filePath) => fs.writeFileSync(filePath, lines3("2", "2", "3")),
			(filePath, session) =>
				session.runtime.readGuard.recordRead({
					filePath,
					requestedOffset: 1,
					requestedLimit: 4,
					effectiveOffset: 1,
					effectiveLimit: 4,
					expandedByLsp: false,
					turnIndex: session.runtime.turnIndex,
					writeIndex: 0,
					timestamp: Date.now(),
				}),
		);
		try {
			expect(run.verdict).toBeUndefined();
			expect(run.entry?.retired).toBeUndefined();
			expect(run.entry?.toolCallId).toBe("call-5160-real-edit");
		} finally {
			run.env.cleanup();
		}
	});

	it("gives a replay on a file with no authorship only a write's first credit", async () => {
		// Shape 65's writer rule: a producer with no pre-write check may still
		// create a first authorship (a write's whole file), never a first
		// UNKNOWN one (an edit's). Recurrence: the replay rule refused first
		// credits too, or let an edit replay create one.
		const env = setupTestEnvironment("pi-lens-5160-replay-first-credit-");
		try {
			const session = newSession(env.tmpDir);
			const edited = path.join(env.tmpDir, "edited.ts");
			const written = path.join(env.tmpDir, "written.ts");
			for (const [filePath, event] of [
				[edited, editEvent(edited, "cursor-replay-8-1")],
				[written, writeEvent(written, "cursor-replay-8-2", SOURCE)],
			] as const) {
				fs.writeFileSync(filePath, SOURCE);
				expect(await callOf(event, env, session)).toBeUndefined();
				await handleToolResult({
					...toolResultDeps({
						event: { ...event, content: [{ type: "text", text: "ok" }] },
						runtime: session.runtime,
						cacheManager: session.cacheManager,
					}),
					readGuard: session.runtime.readGuard,
				});
			}
			const entries =
				session.runtime.readGuard.exportAuthorship().entries ?? [];
			expect(entries.map((row) => row.filePath)).toEqual([toPosix(written)]);
			expect(entries[0]?.toolCallId).toBe("cursor-replay-8-2");
		} finally {
			env.cleanup();
		}
	});
});

describe("#2430 acceptance 2 — the SECOND call is classified without a snapshot", () => {
	it("classifies the same tool by name once one mutation has been observed", async () => {
		const env = setupTestEnvironment("pi-lens-2430-second-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "twice.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const first = patchEvent(filePath, "call-2430-a");
			// Before any observation the seam has no opinion at all: this is the
			// #2423 gap #2430 exists to close.
			expect(classifyMutatingTool(first)).toBeUndefined();

			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({
						event: first,
						cwd: env.tmpDir,
						runtime,
						cacheManager,
					}),
				),
			);
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			await handleToolResult(
				toolResultDeps({ event: first, runtime, cacheManager }),
			);

			const second = patchEvent(filePath, "call-2430-b");
			expect(classifyMutatingTool(second)).toMatchObject({
				toolName: "patch_file",
				kind: "edit",
				provenance: "learned",
			});
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2430 acceptance 2 — persistence is reachable on the PRODUCTION path", () => {
	it("persists after two real arm/settle cycles, and a fresh session classifies from disk", async () => {
		// #2449 review round 2, F2. The pre-round test for this criterion called
		// `noteObservedMutation` twice DIRECTLY, so it proved the counter and
		// nothing about the path — and the path could not reach two, because
		// `shouldArmObservationForTool` latched off the moment the tool became
		// session-learned. `PERSIST_AFTER_OBSERVATIONS = 2` was unreachable and
		// no attribution ever reached disk for the next session to adopt.
		//
		// Every step here goes through `handleToolCall`/`handleToolResult`.
		const env = setupTestEnvironment("pi-lens-2430-persist-path-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "persisted.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			for (const [index, body] of [
				`${SOURCE}const d = 4;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\n`,
			].entries()) {
				const event = patchEvent(filePath, `call-2430-persist-${index}`);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, body);
				await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
			}

			const attributionFile = path.join(
				getProjectDataDir(env.tmpDir),
				MUTATION_ATTRIBUTION_FILE,
			);
			expect(fs.existsSync(attributionFile)).toBe(true);
			expect(
				JSON.parse(fs.readFileSync(attributionFile, "utf-8")),
			).toMatchObject({
				version: 1,
				tools: [{ name: "patch_file", observations: 2 }],
			});

			// A FRESH session: nothing in memory, only the file on disk.
			resetMutationAttribution();
			resetObservedMutationNet();
			expect(
				classifyMutatingTool(patchEvent(filePath, "call-2430-fresh")),
			).toBeUndefined();

			primePersistedMutationAttribution(env.tmpDir);
			expect(
				classifyMutatingTool(patchEvent(filePath, "call-2430-fresh")),
			).toMatchObject({
				kind: "edit",
				provenance: "learned",
				source: "attribution:persisted",
			});
			// And a durably attributed tool is never watched again.
			expect(shouldArmObservationForTool("patch_file")).toBe(false);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#6721 pi's own tools are never learned", () => {
	// RECURRENCE GUARDED: #6721. Another program changed a file while a pi
	// `grep` of it ran, the net credited the change to `grep`, and the next
	// `grep` of an unread file was refused "Edit without read". Two such changes
	// saved the name for later sessions.
	it.each(["read", "grep", "find", "ls"])(
		"does not learn %s from another program's changes",
		async (toolName) => {
			const env = setupTestEnvironment(`pi-lens-6721-${toolName}-`);
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				const { runtime, cacheManager } = newSession(env.tmpDir);
				const eventFor = (filePath: string, id: string) => ({
					toolName,
					toolCallId: `call-6721-${toolName}-${id}`,
					input: { path: filePath, pattern: "const" },
					content: [{ type: "text", text: "const a = 1;" }],
				});
				const call = (event: Record<string, unknown>) =>
					runHandlerExpectingNoThrow(() =>
						handleToolCall(
							toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
						),
					);
				const filePath = path.join(env.tmpDir, "changed.ts");
				fs.writeFileSync(filePath, SOURCE);
				for (const suffix of ["one", "two"]) {
					const event = eventFor(filePath, suffix);
					await call(event);
					// The other program's write, while the call is running.
					fs.writeFileSync(filePath, `${SOURCE}const ${suffix} = 1;\n`);
					await handleToolResult(
						toolResultDeps({ event, runtime, cacheManager }),
					);
				}

				const unread = path.join(env.tmpDir, "unread.ts");
				fs.writeFileSync(unread, SOURCE);
				expect(await call(eventFor(unread, "three"))).toBeUndefined();
				expect(classifyMutatingTool(eventFor(unread, "four"))).toBeUndefined();
				expect(readChangesSince(env.tmpDir, 0)).toEqual([]);
				expect(
					fs.existsSync(
						path.join(getProjectDataDir(env.tmpDir), MUTATION_ATTRIBUTION_FILE),
					),
				).toBe(false);
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
				env.cleanup();
			}
		},
	);

	it("ignores a saved read entry in a new session, and still adopts an unknown tool's", async () => {
		const env = setupTestEnvironment("pi-lens-6721-saved-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const dataDir = getProjectDataDir(env.tmpDir);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.copyFileSync(
				new URL(
					"../fixtures/mutation-attribution/observed-mutating-tools-v1-pi-builtin.json",
					import.meta.url,
				),
				path.join(dataDir, MUTATION_ATTRIBUTION_FILE),
			);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			primePersistedMutationAttribution(env.tmpDir);
			const filePath = path.join(env.tmpDir, "plain.ts");
			fs.writeFileSync(filePath, SOURCE);
			const event = {
				toolName: "read",
				toolCallId: "call-6721-saved-read",
				input: { path: filePath },
				content: [{ type: "text", text: SOURCE }],
			};
			vi.mocked(runPipeline).mockClear();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			// The read changed nothing, so nothing is recorded or analysed.
			expect(readChangesSince(env.tmpDir, 0)).toEqual([]);
			expect(runPipeline).not.toHaveBeenCalled();
			// The same saved file still names a tool nobody declares.
			expect(lookupLearnedMutatingTool("patch_file")).toBe("persisted");
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2449 review round 3 — one receipt per physical edit", () => {
	it("records a provisionally-learned tool once, not once per half", async () => {
		// S2. A tool learned from ONE observation is classified by NAME from the
		// next call on, and is STILL armed — that second property is what makes
		// `PERSIST_AFTER_OBSERVATIONS = 2` reachable at all (round 2, F2). Both
		// halves then recorded the same edit: the settle replayed it through the
		// mutation bridge with measured ranges, and the classification chain
		// below recorded it AGAIN as a whole-file change. Three real edits
		// produced four change-log receipts, and the middle one was reported
		// twice with two different ranges.
		const env = setupTestEnvironment("pi-lens-2449-double-record-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "thrice.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			for (const [index, body] of [
				`${SOURCE}const d = 4;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\nconst f = 6;\n`,
			].entries()) {
				const event = patchEvent(filePath, `call-2449-double-${index}`);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, body);
				await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
			}

			// One physical edit, one receipt. Not one per bookkeeping path that
			// happened to be reachable.
			expect(
				readChangesSince(env.tmpDir, 0).map((change) => change.source),
			).toEqual([
				"agent-tool:patch_file",
				"agent-tool:patch_file",
				"agent-tool:patch_file",
			]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2449 review round 3 — the async settle never reorders registration", () => {
	it("keeps two same-path tool_results with different content as distinct pipelines", async () => {
		// T4. The settle stopped being synchronous (no sync filesystem work on
		// the tool_result path), so `handleToolResult` now YIELDS on a call that
		// has an armed observation. Everything the classified chain derives from
		// the file's post-result bytes therefore has to be read BEFORE that
		// yield: a racing tool_result for the same path rewrites the file while
		// the first call is awaiting, and the first call then registers under the
		// SECOND call's state hash — collapsing two distinct pipeline runs into
		// one (#1086's composite key, and the dedupe that rides on it).
		const env = setupTestEnvironment("pi-lens-2449-settle-order-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "race.ts");
			fs.writeFileSync(filePath, "export const z = 1;\n");
			// The armed observation watches an UNRELATED path that never moves,
			// so the settle finds nothing, replays nothing, and the classified
			// chain below still runs — which is what puts the ordering under
			// test rather than the skip.
			const watched = path.join(env.tmpDir, "watched.ts");
			fs.writeFileSync(watched, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();

			// #6721: `edit` is never watched, so an unknown name arms; the settle
			// finds the baseline by call id. Unarmed, nothing yields and no race runs.
			expect(
				await armObservedMutation({
					toolCallId: "call-race-a",
					toolName: "patch_file",
					targetPath: watched,
					cwd: env.tmpDir,
					sessionGeneration: runtime.sessionGeneration,
					turnIndex: runtime.turnIndex,
				}),
			).toMatchObject({ armed: true });

			const editEvent = (toolCallId: string): Record<string, unknown> => ({
				toolName: "edit",
				toolCallId,
				input: { path: filePath },
				content: [{ type: "text", text: "edited" }],
			});

			const first = handleToolResult(
				toolResultDeps({
					event: editEvent("call-race-a"),
					runtime,
					cacheManager,
				}),
			);
			// Synchronously, before the first call can resume from its settle.
			fs.writeFileSync(filePath, "export const z = 2;\n");
			const second = handleToolResult(
				toolResultDeps({
					event: editEvent("call-race-b"),
					runtime,
					cacheManager,
				}),
			);
			await Promise.all([first, second]);

			// Two distinct post-result states, two pipeline runs.
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(2);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2430 — the net does not arm for a classified tool", () => {
	it("takes no snapshot for a plain `write`, so the hot path is unchanged", async () => {
		const env = setupTestEnvironment("pi-lens-2430-hotpath-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "written.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const statSpy = vi.spyOn(fs.promises, "stat");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({
						event: {
							toolName: "write",
							toolCallId: "call-2430-write",
							input: { path: filePath, content: SOURCE },
						},
						cwd: env.tmpDir,
						runtime,
						cacheManager,
					}),
				),
			);
			const observedStats = statSpy.mock.calls.length;
			statSpy.mockRestore();

			// The seam classifies `write`, so `armObservedMutation` is never
			// reached and the snapshot's stat storm never happens. Anything above
			// a handful here means the net armed for a classified tool.
			expect(observedStats).toBeLessThan(4);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2430 item 3 — the settled sweep is wired ahead of the deferred drain", () => {
	it("runs the sweep before the drain and re-baselines after it", () => {
		// A source-level wiring assertion, for the same reason
		// `tests/index-loop-block-wiring.test.ts` uses one: `agent_settled` is a
		// host event this suite cannot fire, and the ORDER is the contract —
		// a sweep after the drain would queue every drifted file one whole run
		// late.
		const indexSource = fs.readFileSync(
			path.join(import.meta.dirname, "..", "..", "index.ts"),
			"utf-8",
		);
		// #3521: both now take the settle's branch epoch as a second argument
		// (#3620: the sweep also its lineage, so its call wraps).
		const sweepAt = indexSource.indexOf("await runObservedSettledSweepSafely(");
		const drainAt = indexSource.indexOf("await runDeferredMutationDrain(ctx)");
		// #3576: the refresh runs through the settle's session guard.
		const refreshAt = indexSource.indexOf(
			"() => refreshObservedLedgerSafely(ctx)",
		);
		expect(sweepAt).toBeGreaterThan(-1);
		expect(drainAt).toBeGreaterThan(sweepAt);
		expect(refreshAt).toBeGreaterThan(drainAt);
	});
});

describe("#2449 review round 4 — the observed-settle return skips only duplicates", () => {
	it("keeps the applied-edit records, mutation receipt and cachedExports refresh", async () => {
		// S4. Round 3 (S2) added an early return so a provisionally-learned tool
		// did not record the same physical edit twice. It was labelled "skipped turn
		// tracking" and skipped considerably more than that. Three of the steps
		// below it have NO counterpart in `recordMutationThroughSeam`, so nothing
		// else ran them:
		//
		//   - the #2402 applied-edit records, so an identical retry escalated
		//     through the oldText-not-found ladder instead of being recognized;
		//   - `recordMutationToolReceipt`, the write→edit ordering state;
		//   - the `cachedExports` refresh, so the pre-write STOP check kept firing
		//     on names the edit had just removed.
		const env = setupTestEnvironment("pi-lens-2449-narrow-skip-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "narrowed.ts");
			const withStale = `export const staleName = 1;\n${SOURCE}`;
			fs.writeFileSync(filePath, withStale);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			// Non-vacuity: neither the NAME tier nor the SHAPE tier can classify
			// this call, so the observational net is the only thing that reaches the
			// bookkeeping chain — which is what makes the skip path reachable at all.
			const firstEvent = retryEvent(filePath, "call-2449-narrow-0");
			expect(
				classifyMutatingTool(firstEvent as never, {
					filePath,
					recognizeOnly: true,
				}),
			).toBeUndefined();

			// Call 1 arms, observes and attributes the tool.
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({
						event: firstEvent,
						cwd: env.tmpDir,
						runtime,
						cacheManager,
					}),
				),
			);
			fs.writeFileSync(filePath, `${withStale}const d = 4;\n`);
			await handleToolResult(
				toolResultDeps({ event: firstEvent, runtime, cacheManager }),
			);

			// Call 2 is classified BY NAME from the attribution and is still armed,
			// so its tool_result takes the early return under test.
			runtime.cachedExports.set("staleName", filePath);
			const receiptSpy = vi.spyOn(runtime, "recordMutationToolReceipt");
			const appliedSpy = vi.spyOn(runtime.partialApplyRecords, "record");

			const secondEvent = retryEvent(filePath, "call-2449-narrow-1");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({
						event: secondEvent,
						cwd: env.tmpDir,
						runtime,
						cacheManager,
					}),
				),
			);
			// The edit removes the exported name cachedExports is holding.
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\nconst e = 5;\n`);
			await handleToolResult(
				toolResultDeps({ event: secondEvent, runtime, cacheManager }),
			);

			// The skip really happened: one change-log receipt per physical edit,
			// which is the round-3 property the early return exists for.
			expect(
				readChangesSince(env.tmpDir, 0).map((change) => change.source),
			).toEqual(["agent-tool:patch_retry", "agent-tool:patch_retry"]);

			// And the three non-duplicated steps ran anyway.
			expect(receiptSpy).toHaveBeenCalledWith(
				toPosix(filePath),
				"edit",
				expect.objectContaining({ scopeId: runtime.sessionScope.scopeId }),
			);
			expect(appliedSpy).toHaveBeenCalled();
			expect(runtime.cachedExports.has("staleName")).toBe(false);

			receiptSpy.mockRestore();
			appliedSpy.mockRestore();
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2464 — the observed-settle path also dispatches pipeline analysis", () => {
	it("analyses EVERY call of an unknown tool, first one included, with one change-log receipt each", async () => {
		// #2464 review round 2, S2 (PROBE-P2). The observed path used to sit
		// BELOW the `mutation === undefined` gate, so CALL ONE of every unknown
		// tool — the call the observational net exists for — was recorded by the
		// bridge and then returned unanalysed. Three calls therefore produced
		// 0/1/2 pipeline runs where the contract (AC2: "an observed mutation gets
		// its pipeline analysis in the same turn") demands 1/2/3.
		//
		// It must NOT be fixed by re-running the classified chain, which would
		// re-record turn-state/change-log for an edit the bridge already recorded
		// (#2449 round 3, S2) — the receipt assertion after each call is what
		// catches that.
		const env = setupTestEnvironment("pi-lens-2464-dispatch-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "dispatched.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();

			// Call 1 is UNCLASSIFIED (`classifyMutatingTool` returns undefined);
			// calls 2 and 3 are classified by name from call 1's attribution and
			// still armed, so all three settle observationally.
			const bodies = [
				`${SOURCE}const d = 4;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\nconst f = 6;\n`,
			];
			for (const [index, body] of bodies.entries()) {
				const event = patchEvent(filePath, `call-2464-dispatch-${index}`);
				if (index === 0) {
					expect(classifyMutatingTool(event as never)).toBeUndefined();
				}
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, body);
				await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);

				// One dispatch per physical edit — including the FIRST one.
				expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(index + 1);
				// And still exactly one change-log receipt per physical edit: the
				// #2449 round-3 property, unregressed by adding the dispatch.
				expect(
					readChangesSince(env.tmpDir, 0).map((change) => change.source),
				).toEqual(
					Array.from({ length: index + 1 }, () => "agent-tool:patch_file"),
				);
			}
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("dispatches the observed mutation with the observed-provenance context, not merely SOME context", async () => {
		// #2464 review round 2, S4 (PROBE-P1). A call-count assertion alone
		// cannot tell a dispatch of the right file under the right root from a
		// dispatch of anything at all — pin the context the pipeline actually
		// receives.
		const env = setupTestEnvironment("pi-lens-2464-context-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "context.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();

			const event = patchEvent(filePath, "call-2464-context-0");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
			const ctx = vi.mocked(runPipeline).mock.calls[0][0] as unknown as Record<
				string,
				unknown
			>;
			expect(ctx.filePath).toBe(toPosix(filePath));
			expect(ctx.cwd).toBe(resolveLanguageRootForFile(filePath, env.tmpDir));
			expect(ctx.projectRoot).toBe(path.resolve(env.tmpDir));
			// The tool's OWN name, not a synthesized "edit"/"write" stand-in.
			expect(ctx.toolName).toBe("patch_file");
			// An unknown edit-shaped tool takes the safe timing, so the
			// `agent_settled` drain owns the fix/format — never an immediate one.
			expect(ctx.autofixMode).toBe("deferred");
			// No adapter/diff ranges exist for this provenance, so the dispatch is
			// whole-file rather than falsely scoped to lines nobody measured.
			expect(ctx.modifiedRanges).toBeUndefined();
			// A real write token from the shared counter — the same one
			// `lsp_diagnostics`' reconciliation orders verdicts by (#1561).
			expect(
				(ctx.telemetry as { writeIndex?: number } | undefined)?.writeIndex,
			).toBe(runtime.peekWriteIndex());
			// #3512: the session this dispatch belongs to, for the cascade's
			// tier-3 touch record.
			const sessionGeneration = ctx.sessionGeneration as
				| { generation: number; isCurrent(): boolean }
				| undefined;
			expect({
				generation: sessionGeneration?.generation,
				current: sessionGeneration?.isCurrent(),
			}).toEqual({ generation: runtime.sessionGeneration, current: true });
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("applies the post-pipeline post-conditions on the observed path too", async () => {
		// #2464 review round 2, S1 (PROBE-P3). The observed path discarded the
		// pipeline `result`, so all three post-conditions the classified path
		// applies were skipped: the read-guard staleness re-stamp over
		// `result.changedFiles` (under `--immediate-format` the pipeline rewrites
		// the file, and without the re-stamp the NEXT edit is blocked with a
		// spurious `file_modified`), the #2402 after-write hash stamp, and the
		// already-analysed latch.
		//
		// Driven through call TWO deliberately. Call two ALREADY dispatched before
		// this round, so every red below is attributable to the missing
		// post-conditions rather than to the missing call-one dispatch the case
		// above covers — two findings, two independent reds.
		const env = setupTestEnvironment("pi-lens-2464-postconditions-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "postconditions.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();
			// Production-faithful on the axis under test: a pipeline that FORMATS
			// rewrites the file and reports it in `changedFiles`. A double that
			// left the bytes alone could not tell the fix from the bug — the
			// after-write stamp is gated on the bytes actually having moved.
			const formattingPipeline = (async () => {
				fs.appendFileSync(filePath, "\n// formatted\n");
				const postWriteStateHash = (await import("node:crypto"))
					.createHash("sha256")
					.update(fs.readFileSync(filePath))
					.digest("hex");
				return {
					output: "",
					hasBlockers: false,
					isError: false,
					fileModified: true,
					postWriteStateHash,
					changedFiles: [filePath],
				};
			}) as never;
			vi.mocked(runPipeline).mockImplementationOnce(formattingPipeline);
			vi.mocked(runPipeline).mockImplementationOnce(formattingPipeline);

			const recordWritten = vi.fn();
			const readGuard = {
				recordWritten,
				getReadHistory: () => [],
				contentMatchesLastRead: () => undefined,
			} as unknown as NonNullable<
				Parameters<typeof handleToolResult>[0]["readGuard"]
			>;
			const afterWriteSpy = vi.spyOn(
				runtime.partialApplyRecords,
				"noteAfterWriteHash",
			);

			// `retryEvent` carries the oldText/newText pair the #2402 applied-edit
			// records are built from — without a recorded pair there is nothing for
			// the after-write hash to stamp.
			for (const [index, body] of [
				`${SOURCE}const d = 4;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\n`,
			].entries()) {
				const event = retryEvent(filePath, `call-2464-post-${index}`);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, body);
				await handleToolResult({
					...toolResultDeps({ event, runtime, cacheManager }),
					readGuard,
				});
			}

			// 0. Still one change-log receipt per physical edit. This is the
			//    assertion that keeps the observed block's `return` load-bearing:
			//    a formatting pipeline moves the bytes, so the already-analysed
			//    latch does NOT match on the way down and the classified chain
			//    would run its own whole-file recording if the return were removed.
			//    The no-op pipeline every other case uses cannot see that, because
			//    the latch masks it there.
			expect(
				readChangesSince(env.tmpDir, 0).map((change) => change.source),
			).toEqual(["agent-tool:patch_retry", "agent-tool:patch_retry"]);
			// 1. The staleness stamp is re-taken over the file the pipeline itself
			//    rewrote, so the agent's next edit is judged by read coverage.
			//    #3865: authorship only. pi-lens does not know the bytes an
			//    unclassified tool wrote, so FileTime stays at its last
			//    conversation-backed stamp and line hashes judge the next edit.
			expect(recordWritten).toHaveBeenCalledWith(path.resolve(filePath), {
				authorship: "whole-file",
				stampFileTime: false,
				contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
			// 2. The #2402 record is re-stamped with the POST-pipeline hash, so an
			//    identical retry against the formatted bytes is still recognized as
			//    already applied instead of escalating the oldText ladder.
			expect(afterWriteSpy).toHaveBeenCalledWith(
				toPosix(filePath),
				"const a = 1;",
				"const a = 9;",
				expect.any(String),
			);
			afterWriteSpy.mockRestore();

			// 3. The already-analysed latch is set, so a duplicate tool_result for
			//    the SAME bytes in the same turn does not analyse the file twice.
			const dispatchesSoFar = vi.mocked(runPipeline).mock.calls.length;
			await handleToolResult({
				...toolResultDeps({
					event: {
						toolName: "write",
						toolCallId: "call-2464-post-duplicate",
						input: { path: filePath },
						content: [{ type: "text", text: "written" }],
					},
					runtime,
					cacheManager,
				}),
				readGuard,
			});
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(dispatchesSoFar);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// #3865 member 1 (#4187 F3, P8): an unclassified tool's write is credited
	// as authorship, never as FileTime. Recurrence: the mutation bridge's
	// observed replay and the observed dispatch's post-pipeline refresh both
	// re-stamped FileTime, so an edit of a line another writer changed, whose
	// newest view carries no hash (past READ_HASH_MAX_LINES), passed.
	it("credits an observed tool's write as authorship without re-stamping FileTime (#3865)", async () => {
		const env = setupTestEnvironment("pi-lens-3865-observed-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "big.ts");
			const big = Array.from({ length: 3100 }, (_, i) => `line${i + 1}`);
			fs.writeFileSync(filePath, big.join("\n"));
			const longAgo = new Date("2000-01-01T00:00:00Z");
			fs.utimesSync(filePath, longAgo, longAgo);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const { runPipeline } = await import("../../clients/pipeline.js");
			ungatePipeline(vi.mocked(runPipeline) as never);
			// The agent's whole-file read, past READ_HASH_MAX_LINES: no hashes.
			runtime.readGuard.recordRead({
				filePath,
				requestedOffset: 1,
				requestedLimit: big.length,
				effectiveOffset: 1,
				effectiveLimit: big.length,
				expandedByLsp: false,
				turnIndex: 0,
				writeIndex: 0,
				timestamp: Date.now(),
			});
			big[10] = "EXTERNAL11";
			fs.writeFileSync(filePath, big.join("\n"));
			const event = patchEvent(filePath, "call-3865-observed");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			big[1] = "patched2";
			fs.writeFileSync(filePath, big.join("\n"));
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				readGuard: runtime.readGuard,
			});
			expect(readChangesSince(env.tmpDir, 0)).toMatchObject([
				{ source: "agent-tool:patch_file" },
			]);
			expect(runtime.readGuard.exportAuthorship().written).toHaveLength(1);
			const verdict = runtime.readGuard.checkEdit(filePath, [11, 11]);
			expect(verdict.action).toBe("block");
			expect(verdict.reason).toContain("File modified since read");
			// #4387 (review r2, 3c): a move to this leaf keeps the observed call
			// and drops the id-less read. The observed credit named line 2 only,
			// and the pipeline's whole-file credit after it holds no bytes, so it
			// keeps that scope. Recurrence: it widened the scope to the whole
			// file, and line 11 passed after the move.
			runtime.readGuard.retainBranch(new Set(["call-3865-observed"]));
			expect(runtime.readGuard.checkEdit(filePath, [11, 11]).action).toBe(
				"block",
			);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// #4131 (#4187 F6): an observed tool's replay credits authorship without
	// the bytes, so it must not re-author bytes another writer changed after
	// the agent's own write. Recurrence: the replay's recordWritten
	// re-baselined the authorship over the other writer's change.
	it("does not let an observed tool's write re-author bytes another writer changed (#4131)", async () => {
		const env = setupTestEnvironment("pi-lens-4131-observed-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "authored.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const { runPipeline } = await import("../../clients/pipeline.js");
			ungatePipeline(vi.mocked(runPipeline) as never);
			// The agent's bash write authored the file, without a read.
			runtime.readGuard.recordWritten(filePath, {
				stampFileTime: false,
				toolCallId: "call-4131-bash",
			});
			// Another writer changes line 3.
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 2;", "const c = 333;", ""].join("\n"),
			);
			const event = patchEvent(filePath, "call-4131-observed");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 333;", ""].join("\n"),
			);
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				readGuard: runtime.readGuard,
			});
			const verdict = runtime.readGuard.checkEdit(filePath, [3, 3]);
			expect(verdict.action).toBe("block");
			expect(verdict.reason).toContain("File modified since your write");
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// #4187 R2-4, the no-drop side: the observed replay is the one bridge
	// producer whose tool_call checked the authorship before the write, so it
	// still advances an intact one. Recurrence: ending every bridge write's
	// authorship (the rule for writes nothing checked first) would make an
	// unknown tool's edit of a file the agent wrote cost a re-read.
	it("keeps the authorship an observed tool's write lands on when no other writer moved it (#4131)", async () => {
		const env = setupTestEnvironment("pi-lens-4131-observed-keep-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "authored.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const { runPipeline } = await import("../../clients/pipeline.js");
			ungatePipeline(vi.mocked(runPipeline) as never);
			runtime.readGuard.recordWritten(filePath, {
				stampFileTime: false,
				toolCallId: "call-4131-bash-keep",
			});
			const event = patchEvent(filePath, "call-4131-observed-keep");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 3;", ""].join("\n"),
			);
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				readGuard: runtime.readGuard,
			});
			expect(readChangesSince(env.tmpDir, 0)).toMatchObject([
				{ source: "agent-tool:patch_file" },
			]);
			expect(runtime.readGuard.checkEdit(filePath, [3, 3]).action).toBe(
				"allow",
			);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// #4131 (#4187 R2-3, probe A2): a tool that names a DIRECTORY replays every
	// file of that directory it changed, so each of them must end a broken
	// authorship at the tool_call, not only the path the input named.
	// Recurrence: the retire covered `input.path` alone, and the replay of a
	// file inside the named directory re-baselined authorship over another
	// writer's line 3 (allow).
	it("does not let a directory-target observed tool re-author bytes another writer changed (#4131)", async () => {
		const env = setupTestEnvironment("pi-lens-4131-observed-dir-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const dir = path.join(env.tmpDir, "src");
			fs.mkdirSync(dir);
			const filePath = path.join(dir, "touched.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const { runPipeline } = await import("../../clients/pipeline.js");
			ungatePipeline(vi.mocked(runPipeline) as never);
			// The agent's bash write authored the file, without a read.
			runtime.readGuard.recordWritten(filePath, {
				stampFileTime: false,
				toolCallId: "call-4131-bash-dir",
			});
			// Another writer changes line 3.
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 2;", "const c = 333;", ""].join("\n"),
			);
			const event = {
				toolName: "dir_codemod",
				toolCallId: "call-4131-observed-dir",
				input: { path: dir, transform: "rename" },
				content: [{ type: "text", text: "rewrote" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 333;", ""].join("\n"),
			);
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				readGuard: runtime.readGuard,
			});
			expect(readChangesSince(env.tmpDir, 0)).toMatchObject([
				{ source: "agent-tool:dir_codemod" },
			]);
			const verdict = runtime.readGuard.checkEdit(filePath, [3, 3]);
			expect(verdict.action).toBe("block");
			expect(verdict.reason).toContain("File modified since your write");
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("surfaces a pipeline crash on the observed path the way the classified path does", async () => {
		// #2464 review round 2, S6. A crash used to be swallowed into a `dbg`
		// line the model never sees, so an observed tool's edit came back looking
		// analysed when nothing had run. The classified chain returns the crash
		// notice with `isError: true`; the observed path now matches it.
		//
		// Asserted on call TWO, which already dispatched before this round, so
		// the red is the swallowed crash rather than the missing call-one
		// dispatch the first case covers.
		const env = setupTestEnvironment("pi-lens-2464-crash-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "crashed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);

			vi.mocked(runPipeline).mockClear();
			vi.mocked(runPipeline).mockImplementation((async () => {
				throw new Error("pipeline exploded");
			}) as never);

			let outcome: Awaited<ReturnType<typeof handleToolResult>> = undefined;
			for (const [index, body] of [
				`${SOURCE}const d = 4;\n`,
				`${SOURCE}const d = 4;\nconst e = 5;\n`,
			].entries()) {
				const event = patchEvent(filePath, `call-2464-crash-${index}`);
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				fs.writeFileSync(filePath, body);
				outcome = await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
			}

			expect(outcome?.isError).toBe(true);
			// The edit itself still stands in the change log — only the analysis
			// was lost, and the notice says so rather than the record vanishing.
			expect(
				readChangesSince(env.tmpDir, 0).map((change) => change.source),
			).toEqual(["agent-tool:patch_file", "agent-tool:patch_file"]);
		} finally {
			// The mock is module-level and shared by every case in this file.
			vi.mocked(runPipeline).mockImplementation((async () => ({
				output: "",
				hasBlockers: false,
				isError: false,
				fileModified: false,
			})) as never);
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2464 review round 3 — F1: the observed dispatch shares the classified pre-conditions", () => {
	it("dispatches ONE pipeline for two concurrent observed tool_results on the same state", async () => {
		// The observed call site shipped in round 2 with NO in-flight check and no
		// already-analysed latch check, so two tool_results that settle
		// observationally against the same file+hash both reached
		// `dispatchPipelineAnalysis`. That is two `runPipeline` runs — under
		// `--immediate-format`, two autofix/format writers racing on one file —
		// where the classified chain has deduped since #1086.
		const env = setupTestEnvironment("pi-lens-2464-f1-concurrent-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "concurrent.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const gated = gatePipeline(vi.mocked(runPipeline));
			const duplicates = joinedDuplicates();

			// Two calls of the SAME unknown tool, both armed against the same
			// pre-write baseline, both settling on the same post-write bytes.
			const eventA = patchEvent(filePath, "call-2464-f1-a");
			const eventB = patchEvent(filePath, "call-2464-f1-b");
			for (const event of [eventA, eventB]) {
				expect(classifyMutatingTool(event as never)).toBeUndefined();
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
			}
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);

			// Started back to back, so neither has resumed from its settle when the
			// other starts — the exact interleave the classified chain's atomic
			// check-then-act is built for.
			const first = handleToolResult({
				...toolResultDeps({ event: eventA, runtime, cacheManager }),
				dbg: duplicates.dbg,
			});
			const second = handleToolResult({
				...toolResultDeps({ event: eventB, runtime, cacheManager }),
				dbg: duplicates.dbg,
			});
			// Wait for the event, not a count of timer turns (#5885): the second
			// call has decided once it joined the live pipeline or opened its own.
			await waitFor(
				() => ({ gates: gated.gates.length, joined: duplicates.count() }),
				(seen) => seen.gates >= 2 || (seen.gates >= 1 && seen.joined >= 1),
			);

			expect(gated.gates.length).toBe(1);
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);

			gated.release(0, gated.gates.length);
			await Promise.all([first, second]);
			// The joiner is still counted: the duplicate rides the live pipeline's
			// telemetry instead of opening a second one.
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
		} finally {
			ungatePipeline(vi.mocked(runPipeline));
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("keeps a later classified pipeline deduping after two observed calls settle", async () => {
		// The reviewer's round-3 choreography, end to end. Two concurrent observed
		// calls A and B on one file+hash; A resolves; a classified call C for a
		// NEW state registers; B settles last; an exact duplicate D of C arrives
		// while C is still in flight.
		//
		// Round 2's head ran FOUR pipelines here. B registered under A's key and
		// overwrote it, A's release emptied the map and deleted the OUTER entry,
		// C re-created a fresh inner map under the same path, and B's release —
		// holding a stale reference to the FIRST inner map — deleted the outer
		// entry again, evicting live C. D then found nothing to dedup against.
		const env = setupTestEnvironment("pi-lens-2464-f1-eviction-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "eviction.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const gated = gatePipeline(vi.mocked(runPipeline));
			const duplicates = joinedDuplicates();

			const eventA = patchEvent(filePath, "call-2464-f1-evict-a");
			const eventB = patchEvent(filePath, "call-2464-f1-evict-b");
			for (const event of [eventA, eventB]) {
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
			}
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);

			const first = handleToolResult({
				...toolResultDeps({ event: eventA, runtime, cacheManager }),
				dbg: duplicates.dbg,
			});
			const second = handleToolResult({
				...toolResultDeps({ event: eventB, runtime, cacheManager }),
				dbg: duplicates.dbg,
			});
			await waitFor(
				() => ({ gates: gated.gates.length, joined: duplicates.count() }),
				(seen) => seen.gates >= 2 || (seen.gates >= 1 && seen.joined >= 1),
			);
			// Not asserted — the sibling case above owns that red. Captured so the
			// releases below name A's gate and B's gate under BOTH behaviours.
			const observedGateCount = gated.gates.length;

			gated.release(0, 1);
			await first;

			// A classified edit for a genuinely NEW state: it must run.
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\nconst e = 5;\n`);
			const classifiedEvent = (
				toolCallId: string,
			): Record<string, unknown> => ({
				toolName: "edit",
				toolCallId,
				input: { path: filePath },
				content: [{ type: "text", text: "edited" }],
			});
			const gatesBeforeC = gated.gates.length;
			const third = handleToolResult({
				...toolResultDeps({
					event: classifiedEvent("call-2464-f1-evict-c"),
					runtime,
					cacheManager,
				}),
				dbg: duplicates.dbg,
			});
			// C's pipeline is the next gate.
			await waitFor(
				() => gated.gates.length,
				(gates) => gates > gatesBeforeC,
			);

			// Now B settles, holding whatever registry reference it captured.
			gated.release(1, observedGateCount);
			await second;

			// An exact duplicate of C, while C is still in flight.
			const gatesBeforeD = gated.gates.length;
			const joinedBeforeD = duplicates.count();
			const fourth = handleToolResult({
				...toolResultDeps({
					event: classifiedEvent("call-2464-f1-evict-d"),
					runtime,
					cacheManager,
				}),
				dbg: duplicates.dbg,
			});
			// D has decided once it joined live C or opened a pipeline of its own.
			await waitFor(
				() => ({ gates: gated.gates.length, joined: duplicates.count() }),
				(seen) => seen.gates > gatesBeforeD || seen.joined > joinedBeforeD,
			);

			// Two physical states, two pipelines: A's observed dispatch and C's
			// classified one. B joined A; D deduped against live C.
			expect(
				gated.contexts.map((ctx) => [ctx.toolName, ctx.telemetry]),
			).toEqual([
				["patch_file", expect.objectContaining({ writeIndex: 1 })],
				["edit", expect.objectContaining({ writeIndex: 2 })],
			]);
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(2);

			gated.release(0, gated.gates.length);
			await Promise.all([third, fourth]);
		} finally {
			ungatePipeline(vi.mocked(runPipeline));
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("does not re-analyse an observed mutation whose state a classified call already analysed", async () => {
		// The sequential half of the same gap: the already-analysed latch. A
		// classified call analyses a state and stamps the latch; an armed
		// observation for the SAME bytes then settles and, in round 2's head,
		// dispatched a second pipeline for a state nothing had changed since.
		const env = setupTestEnvironment("pi-lens-2464-f1-latch-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "latched.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			vi.mocked(runPipeline).mockClear();

			// Armed BEFORE the classified write, so the settle below sees the same
			// bytes the classified call just analysed.
			const observedEvent = patchEvent(filePath, "call-2464-f1-latch-obs");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({
						event: observedEvent,
						cwd: env.tmpDir,
						runtime,
						cacheManager,
					}),
				),
			);

			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			await handleToolResult(
				toolResultDeps({
					event: {
						toolName: "edit",
						toolCallId: "call-2464-f1-latch-cls",
						input: { path: filePath },
						content: [{ type: "text", text: "edited" }],
					},
					runtime,
					cacheManager,
				}),
			);
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);

			await handleToolResult(
				toolResultDeps({ event: observedEvent, runtime, cacheManager }),
			);

			// Same turn, same bytes, nothing to re-analyse.
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#2464 review round 3 — F2: the observed dispatch targets a RECORDED path", () => {
	it("never dispatches the directory an unknown directory-target tool named", async () => {
		// Recurrence: #2500 dropped every recorded file when the tool named a
		// directory, leaving genuinely rewritten files linted-never.
		// `collectObservationUniverse` explicitly supports a DIRECTORY target (its
		// own entries, non-recursively), so a codemod armed on a directory is a
		// real production shape, not a contrived one. The membership guard is what
		// stops the directory itself from reaching `runPipeline`: neutralize it to
		// `pathsEqual(candidate, candidate)` and this case goes red, where a call
		// count alone stays green.
		const env = setupTestEnvironment("pi-lens-2464-f2-dir-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const targetDir = path.join(env.tmpDir, "codemod-target");
			fs.mkdirSync(targetDir, { recursive: true });
			const insideDir = path.join(targetDir, "touched.ts");
			fs.writeFileSync(insideDir, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			vi.mocked(runPipeline).mockClear();

			// An unknown tool whose only path-shaped field names the DIRECTORY.
			const event = {
				toolName: "dir_codemod",
				toolCallId: "call-2464-f2-dir",
				input: { path: targetDir, rule: "rename" },
				content: [{ type: "text", text: "rewrote 1 file" }],
			};
			expect(classifyMutatingTool(event as never)).toBeUndefined();
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			// The tool writes a file INSIDE the directory it named.
			fs.writeFileSync(insideDir, `${SOURCE}const d = 4;\n`);
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			const dispatchedPaths = vi
				.mocked(runPipeline)
				.mock.calls.map(
					(call) => (call[0] as unknown as { filePath?: string }).filePath,
				);
			// `runPipeline` on a directory is meaningless — every runner it fans out
			// to reads the path as a file.
			expect(dispatchedPaths).not.toContain(toPosix(targetDir));
			expect(dispatchedPaths).toEqual([toPosix(insideDir)]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("records observed paths dropped by the bounded directory dispatch", async () => {
		// Recurrence: an unbounded directory fan-out could monopolize the edit hook;
		// a bounded fan-out must retain the exact dropped count for diagnosis.
		const env = setupTestEnvironment("pi-lens-2500-dispatch-cap-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		// The cap is what this case asserts, not the machine's speed: a loaded
		// runner let the 50ms settle deadline cut the 33rd entry, so exactly 32
		// changed paths were seen and nothing was dropped (master afea9074d,
		// #3493; the bounds are pinned for the whole file in `beforeEach`).
		try {
			const targetDir = path.join(env.tmpDir, "codemod-target");
			fs.mkdirSync(targetDir, { recursive: true });
			const files = Array.from({ length: 33 }, (_, index) => {
				const filePath = path.join(targetDir, `touched-${index}.ts`);
				fs.writeFileSync(filePath, SOURCE);
				return filePath;
			});
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockClear();
			const event = {
				toolName: "dir_codemod_cap",
				toolCallId: "call-2500-cap",
				input: { path: targetDir, rule: "rename" },
				content: [{ type: "text", text: "rewrote 33 files" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			for (const filePath of files)
				fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			const result = await handleToolResult(
				toolResultDeps({ event, runtime, cacheManager }),
			);

			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(32);
			// #6009 (defect shape 10): the agent reads the bound, not only the ledger.
			expect(
				(result?.content ?? [])
					.slice(1)
					.map((block) => (block as { text?: string }).text),
			).toEqual([
				expect.stringMatching(
					/analysed 32 of 33 changed paths.*\b1 not analysed/,
				),
			]);
			const cap = getDegradationSummary().find(
				(group) => group.kind === "observed-mutation-dispatch-cap",
			);
			expect(cap).toBeDefined();
			expect(cap?.latestReasons[0]?.reason).toContain(
				"1 path(s) not dispatched",
			);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#3568: the observed path's dispatches share the handler's session", () => {
	it("stops dispatching observed paths once the handler's session is replaced (#3596)", async () => {
		// index.ts abandons a handler at its bound without cancelling it. The
		// observed loop awaits each path's dispatch before the next, so a
		// replacement during path 1 used to hand path 2 session 2's generation,
		// and its cascade touch and admission then landed in session 2 (#3568).
		// #3596: path 2 is not dispatched at all once the session is replaced;
		// every write it would make is dropped, so the run is wasted work.
		const env = setupTestEnvironment("pi-lens-3568-observed-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		const gated = gatePipeline(vi.mocked(runPipeline) as never);
		try {
			const targetDir = path.join(env.tmpDir, "codemod-target");
			fs.mkdirSync(targetDir, { recursive: true });
			const files = ["a.ts", "b.ts"].map((name) => {
				const filePath = path.join(targetDir, name);
				fs.writeFileSync(filePath, SOURCE);
				return filePath;
			});
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const entered = runtime.sessionGeneration;
			const event = {
				toolName: "dir_codemod_3568",
				toolCallId: "call-3568-observed",
				input: { path: targetDir, rule: "rename" },
				content: [{ type: "text", text: "rewrote 2 files" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			for (const filePath of files)
				fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			let finished = false;
			const handler = handleToolResult(
				toolResultDeps({ event, runtime, cacheManager }),
			).finally(() => {
				finished = true;
			});
			const handlerDone = (): boolean => finished;
			await waitFor(
				() => gated.contexts.length,
				(entered) => entered >= 1,
			);
			expect(gated.contexts).toHaveLength(1);
			// `/new` while path 1 is analysed.
			runtime.resetForSession();
			gated.release(0, 1);
			// The handler ends once path 2 is skipped (#3596); a path 2 that was
			// dispatched anyway parks on its own gate, so release it and let the
			// assertion below read the extra context.
			await waitFor(
				() => ({ entered: gated.contexts.length, done: handlerDone() }),
				(seen) => seen.entered >= 2 || seen.done,
			);
			gated.release(1, 2);
			await handler;
			const sessions = gated.contexts.map((ctx) => {
				const handle = ctx.sessionGeneration as {
					generation: number;
					isCurrent(): boolean;
				};
				return { generation: handle.generation, current: handle.isCurrent() };
			});
			expect(sessions).toEqual([{ generation: entered, current: false }]);
		} finally {
			ungatePipeline(vi.mocked(runPipeline) as never);
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("a settle replay that lands after the replacement credits nothing in the new session (#3596)", async () => {
		// The settle replays each changed file through the mutation bridge after
		// its own capture and range awaits. With no lineage on the entry the
		// bridge stamped, queued and listed the dead session's write in the new
		// session. The reset is driven from the settle's stored-hash lookup,
		// which runs between those awaits and the replay: a deterministic
		// stand-in for a `session_start` that lands while the settle awaits.
		const env = setupTestEnvironment("pi-lens-3596-settle-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockClear();
		try {
			const targetDir = path.join(env.tmpDir, "codemod-target");
			fs.mkdirSync(targetDir, { recursive: true });
			const files = ["a.ts", "b.ts"].map((name) => {
				const filePath = path.join(targetDir, name);
				fs.writeFileSync(filePath, SOURCE);
				return filePath;
			});
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const event = {
				toolName: "dir_codemod_3596",
				toolCallId: "call-3596-settle",
				input: { path: targetDir, rule: "rename" },
				content: [{ type: "text", text: "rewrote 2 files" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			const longAgo = new Date("2000-01-01T00:00:00Z");
			for (const filePath of files) {
				fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
				// Aged, so only an explicit credit can make session 2 allow an edit.
				fs.utimesSync(filePath, longAgo, longAgo);
			}
			const sessionOneGuard = runtime.readGuard;
			vi.spyOn(sessionOneGuard, "getReadHistory").mockImplementationOnce(() => {
				runtime.resetForSession();
				runtime.beginTurn();
				return [];
			});
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				readGuard: sessionOneGuard,
			});
			expect({
				verdicts: files.map(
					(filePath) => runtime.readGuard.checkEdit(filePath, [1, 1]).action,
				),
				queued: runtime.pendingDeferredFormatCount,
				turnFiles: Object.keys(
					cacheManager.readTurnState(env.tmpDir).files ?? {},
				).length,
				dispatched: vi.mocked(runPipeline).mock.calls.length,
				// The tool did change both files: the change log keeps them (I5).
				receipts: readChangesSince(env.tmpDir, 0).map((c) => c.source),
			}).toEqual({
				verdicts: ["block", "block"],
				queued: 0,
				turnFiles: 0,
				dispatched: 0,
				receipts: [
					"agent-tool:dir_codemod_3596",
					"agent-tool:dir_codemod_3596",
				],
			});
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	it("after /reload, each observed path's dispatch carries the order turn, not the session's restarted turn (#3540 r2)", async () => {
		// The widget's write guard outlives `/reload`; a per-path token drawn
		// from the session's turn would rank below session 1's.
		const env = setupTestEnvironment("pi-lens-3540-observed-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		const gated = gatePipeline(vi.mocked(runPipeline) as never);
		try {
			const targetDir = path.join(env.tmpDir, "codemod-target");
			fs.mkdirSync(targetDir, { recursive: true });
			const files = ["a.ts", "b.ts"].map((name) => {
				const filePath = path.join(targetDir, name);
				fs.writeFileSync(filePath, SOURCE);
				return filePath;
			});
			const { runtime, cacheManager } = newSession(env.tmpDir);
			for (let turn = 0; turn < 3; turn += 1) runtime.beginTurn();
			// #3611: the order turn is a process counter, so its value depends on
			// every coordinator this file ran; the pin is that it did not restart.
			const orderTurnBeforeReload = runtime.writeOrderTurn;
			runtime.resetForSession();
			runtime.beginTurn();
			const event = {
				toolName: "dir_codemod_3540",
				toolCallId: "call-3540-observed",
				input: { path: targetDir, rule: "rename" },
				content: [{ type: "text", text: "rewrote 2 files" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			for (const filePath of files)
				fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			const handler = handleToolResult(
				toolResultDeps({ event, runtime, cacheManager }),
			);
			await waitFor(
				() => gated.contexts.length,
				(entered) => entered >= 1,
			);
			gated.release(0, 1);
			await waitFor(
				() => gated.contexts.length,
				(entered) => entered >= 2,
			);
			gated.release(1, 2);
			await handler;
			expect(runtime.turnIndex).toBe(1);
			expect(
				gated.contexts.map((ctx) => {
					const telemetry = ctx.telemetry as {
						turnIndex: number;
						orderTurn: number;
					};
					return [telemetry.turnIndex, telemetry.orderTurn];
				}),
			).toEqual([
				[1, runtime.writeOrderTurn],
				[1, runtime.writeOrderTurn],
			]);
			expect(runtime.writeOrderTurn).toBeGreaterThan(orderTurnBeforeReload);
		} finally {
			ungatePipeline(vi.mocked(runPipeline) as never);
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

/**
 * #3763 item 1: `recordMutationToolReceipt` writes the live coordinator's
 * per-turn maps (the write-then-edit transition that demotes a file's
 * autofix to the deferred pass). A handler that resumes from the settle after
 * a replacement wrote its receipt into session 2's turn, so a file session 2
 * wrote was demoted by session 1's edit of it. The recurrence: a receipt that
 * ignores the handler's own session.
 */
describe("#3763 a dead handler's mutation receipt stays out of session 2's turn", () => {
	async function acrossSettle(
		slug: string,
		body: (args: { tmpDir: string; filePath: string }) => Promise<void>,
	): Promise<void> {
		const env = setupTestEnvironment(`pi-lens-3763-${slug}-`);
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		ungatePipeline(vi.mocked(runPipeline));
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			await body({ tmpDir: env.tmpDir, filePath });
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	}

	/** Session 2 wrote `filePath` this turn; its next write's autofix mode. */
	function sessionTwoWriteMode(
		runtime: RuntimeCoordinator,
		filePath: string,
	): "immediate" | "deferred" {
		return runtime.recordMutationToolReceipt(filePath, "write").autofixMode;
	}

	it("an observed edit settling after the replacement leaves session 2's write immediate", async () => {
		await acrossSettle("observed", async ({ tmpDir, filePath }) => {
			const { runtime, cacheManager } = newSession(tmpDir);
			const event = patchEvent(filePath, "call-3763-observed");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			const handler = handleToolResult(
				toolResultDeps({ event, runtime, cacheManager }),
			);
			// The handler is parked on the settle's first await.
			runtime.resetForSession();
			runtime.beginTurn();
			sessionTwoWriteMode(runtime, filePath);
			await handler;
			expect(sessionTwoWriteMode(runtime, filePath)).toBe("immediate");
		});
	});

	it("a learned tool's classified receipt after the replacement leaves session 2's write immediate", async () => {
		await acrossSettle("classified", async ({ tmpDir, filePath }) => {
			const { runtime, cacheManager } = newSession(tmpDir);
			// Call one teaches the name; call two is classified by it and still
			// armed, so it awaits the settle, which finds no change.
			const first = patchEvent(filePath, "call-3763-learn");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event: first, cwd: tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			await handleToolResult(
				toolResultDeps({ event: first, runtime, cacheManager }),
			);
			const second = patchEvent(filePath, "call-3763-classified");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event: second, cwd: tmpDir, runtime, cacheManager }),
				),
			);
			const { runPipeline } = await import("../../clients/pipeline.js");
			const dispatchedBefore = vi.mocked(runPipeline).mock.calls.length;
			const handler = handleToolResult(
				toolResultDeps({ event: second, runtime, cacheManager }),
			);
			runtime.resetForSession();
			runtime.beginTurn();
			sessionTwoWriteMode(runtime, filePath);
			await handler;
			expect(sessionTwoWriteMode(runtime, filePath)).toBe("immediate");
			// The dead handler dispatches nothing, so the autofix mode its
			// dropped receipt falls back to never reaches a pipeline.
			expect(vi.mocked(runPipeline).mock.calls.length).toBe(dispatchedBefore);
		});
	});
});

// #4732: an unknown tool is also diffed as an opaque call. Recurrence
// prevented: the diff dispatched the observed path as an unauthored replay
// first, and that replay (it carries the call's id) settled the call's
// observation under the name `write`, so the net never learned the tool and
// the change log named the wrong tool. The named path is the settle's; the
// diff answers for every OTHER file the call wrote.
describe("#4732 an observed tool's opaque diff", () => {
	it("leaves the named path to the settle and dispatches the rest once", async () => {
		const env = setupTestEnvironment("pi-lens-4732-observed-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const event = patchEvent(filePath, "call-4732-observed");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 3;", ""].join("\n"),
			);
			const sidePath = path.join(env.tmpDir, "side.ts");
			fs.writeFileSync(sidePath, "export const side = 1;\n");
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			const sources = readChangesSince(env.tmpDir, 0).map((entry) => [
				path.basename(entry.filePath),
				entry.source,
			]);
			expect(sources.sort()).toEqual([
				["observed.ts", "agent-tool:patch_file"],
				["side.ts", "opaque-script"],
			]);
			// The settle, not the replay, answered: the net learned the tool.
			expect(
				classifyMutatingTool(patchEvent(filePath, "call-4732-next")),
			).toMatchObject({
				toolName: "patch_file",
				provenance: "learned",
			});
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// A RELATIVE path has no recorded attribution for a tool the classifier
	// does not know, so the result used to return at `path_attribution_missing`
	// and the observation armed from the call's own cwd was never settled. The
	// path is still refused as a guess; the observation answers for it.
	it("settles the observation of a tool that named a relative path", async () => {
		const env = setupTestEnvironment("pi-lens-4732-relative-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "relative.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const event = patchEvent("relative.ts", "call-4732-relative");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(
				filePath,
				["const a = 1;", "const b = 222;", "const c = 3;", ""].join("\n"),
			);
			fs.writeFileSync(
				path.join(env.tmpDir, "relative-side.ts"),
				"export const side = 1;\n",
			);
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			expect(
				readChangesSince(env.tmpDir, 0)
					.map((entry) => [path.basename(entry.filePath), entry.source])
					.sort(),
			).toEqual([
				["relative-side.ts", "opaque-script"],
				["relative.ts", "agent-tool:patch_file"],
			]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});

	// An observation another session armed under the same call id is not this
	// call's: its settle refuses it (catalog shape 22), so the diff must not
	// leave the path to it, or the write reaches nothing (shape 54).
	it("keeps a path whose observation belongs to another session", async () => {
		const env = setupTestEnvironment("pi-lens-4732-stale-observation-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const filePath = path.join(env.tmpDir, "stale.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			await armObservedMutation({
				toolCallId: "call-4732-stale",
				toolName: "patch_file",
				targetPath: filePath,
				cwd: env.tmpDir,
				sessionGeneration: runtime.sessionGeneration + 1,
				turnIndex: runtime.turnIndex,
			});
			// A tool with no path field: its own call arms nothing over the
			// other session's entry.
			const event = {
				toolName: "gen_tool",
				toolCallId: "call-4732-stale",
				input: { query: "regenerate" },
				content: [{ type: "text", text: "ok" }],
			};
			await runHandlerExpectingNoThrow(() =>
				handleToolCall(
					toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
				),
			);
			fs.writeFileSync(filePath, `${SOURCE}const d = 4;\n`);
			await handleToolResult(toolResultDeps({ event, runtime, cacheManager }));

			expect(
				readChangesSince(env.tmpDir, 0).map((entry) => [
					path.basename(entry.filePath),
					entry.source,
				]),
			).toEqual([["stale.ts", "opaque-script"]]);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

/**
 * #5812 round 4 (CodeRabbit F2): a write that records its turn-state range
 * and never reaches a dispatch must not leave an earlier write's language
 * server answer standing. The turn end's settle read that stale answer as
 * covering the file and forgot the neighbour's pending cascade error. Real:
 * the observed arm, `handleToolResult`, the mutation bridge, the worklist,
 * `handleTurnEnd` and the cascade pending store.
 */
const EMPTY_KNIP_RESULT = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "",
};

/**
 * One #5812 F2 case: a neighbour with an answered note and a pending error.
 * #6009: `count` neighbours (`n1.ts`...), `neighbour` being the first, for a
 * case whose write names more files than the dispatch cap.
 */
async function withAnsweredNeighbour(
	prefix: string,
	body: (ctx: {
		env: ReturnType<typeof setupTestEnvironment>;
		neighbour: string;
		neighbours: string[];
		runtime: RuntimeCoordinator;
		cacheManager: CacheManager;
		turnEnd: () => Promise<void>;
		heldErrorCount: (file?: string) => number | undefined;
	}) => Promise<void>,
	count = 1,
): Promise<void> {
	const env = setupTestEnvironment(prefix);
	const previousDataDir = process.env.PILENS_DATA_DIR;
	process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
	const neighbours = Array.from({ length: count }, (_, index) =>
		path.join(env.tmpDir, `n${index + 1}.ts`),
	);
	const neighbour = neighbours[0] as string;
	try {
		const { runtime, cacheManager } = newSession(env.tmpDir);
		for (const file of neighbours) {
			fs.writeFileSync(file, "export const n = 1;\n");
			// An earlier write a language server answered, then the error a later
			// turn end delivered for the file.
			noteCascadeWrite(file, ["lsp"]);
			recordDeliveredCascadeNeighbor(
				file,
				[
					{
						id: "ts:2304",
						message: "Cannot find name 'BAD_CALL'.",
						filePath: file,
						line: 1,
						column: 1,
						severity: "error",
						semantic: "blocking",
						tool: "lsp",
					},
				],
				0,
				Date.now() - 60_000,
			);
		}
		await body({
			env,
			neighbour,
			neighbours,
			runtime,
			cacheManager,
			turnEnd: async () => {
				await handleTurnEnd({
					ctxCwd: env.tmpDir,
					getFlag: () => false,
					dbg: () => {},
					runtime,
					cacheManager,
					knipClient: {
						ensureAvailable: async () => false,
						analyze: async () => EMPTY_KNIP_RESULT,
					},
					deadCodeClients: [],
					depChecker: { ensureAvailable: async () => false },
					testRunnerClient: { getTestRunTarget: () => null },
					resetLSPService: () => {},
					resetFormatService: () => {},
				} as never);
			},
			heldErrorCount: (file = neighbour) =>
				listCascadePendingNeighbors().find((e) => e.filePath === file)
					?.errorCount,
		});
	} finally {
		for (const file of neighbours) {
			forgetCascadePendingNeighbor(file);
			noteCascadeWrite(file, []);
		}
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		env.cleanup();
	}
}

describe("#5812 F2: a write that never dispatches voids the file's earlier answer", () => {
	/** `toolResultDeps` without the analyzer clients, so the demand runs. */
	const withoutClients = (
		event: Record<string, unknown>,
		runtime: RuntimeCoordinator,
		cacheManager: CacheManager,
	) => {
		const {
			biomeClient: _biome,
			ruffClient: _ruff,
			...deps
		} = toolResultDeps({ event, runtime, cacheManager });
		return deps as Parameters<typeof handleToolResult>[0];
	};

	it("keeps a neighbour's pending error after a classified write whose clients were not ready", async () => {
		await withAnsweredNeighbour(
			"pi-lens-5812-classified-",
			async ({
				env,
				neighbour,
				runtime,
				cacheManager,
				turnEnd,
				heldErrorCount,
			}) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();
				requestBootstrapClients.mockResolvedValueOnce(null);
				const content = "export const n = 2;\n";
				fs.writeFileSync(neighbour, content);
				await handleToolResult(
					withoutClients(
						{
							toolName: "write",
							input: { path: neighbour, content },
							content: [{ type: "text", text: "wrote" }],
						},
						runtime,
						cacheManager,
					),
				);
				expect(vi.mocked(runPipeline)).not.toHaveBeenCalled();
				expect(
					Object.keys(cacheManager.readTurnState(env.tmpDir).files),
				).toHaveLength(1);
				await turnEnd();
				expect(heldErrorCount()).toBe(1);
			},
		);
	});

	it("keeps a neighbour's pending error after an observed write whose clients were not ready", async () => {
		await withAnsweredNeighbour(
			"pi-lens-5812-observed-",
			async ({
				env,
				neighbour,
				runtime,
				cacheManager,
				turnEnd,
				heldErrorCount,
			}) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();
				const event = patchEvent(neighbour, "call-5812-observed");
				// The tool_call arm, without the git probe `handleToolCall` spawns.
				await armObservedMutation({
					toolCallId: "call-5812-observed",
					toolName: "patch_file",
					targetPath: neighbour,
					cwd: env.tmpDir,
					sessionGeneration: runtime.sessionGeneration,
					turnIndex: runtime.turnIndex,
				});
				fs.writeFileSync(neighbour, "export const n = 3;\n");
				requestBootstrapClients.mockClear();
				requestBootstrapClients.mockResolvedValueOnce(null);
				await handleToolResult(withoutClients(event, runtime, cacheManager));
				expect(vi.mocked(runPipeline)).not.toHaveBeenCalled();
				expect(requestBootstrapClients).toHaveBeenCalled();
				expect(
					Object.keys(cacheManager.readTurnState(env.tmpDir).files),
				).toHaveLength(1);
				await turnEnd();
				expect(heldErrorCount()).toBe(1);
			},
		);
	});

	it("keeps a neighbour's pending error after the pipeline's autofix rewrote it as a side effect", async () => {
		await withAnsweredNeighbour(
			"pi-lens-5812-side-effect-",
			async ({
				env,
				neighbour,
				runtime,
				cacheManager,
				turnEnd,
				heldErrorCount,
			}) => {
				const target = path.join(env.tmpDir, "t.ts");
				const content = "export const t = 1;\n";
				fs.writeFileSync(target, content);
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();
				vi.mocked(runPipeline).mockImplementationOnce((async () => {
					fs.writeFileSync(neighbour, "export const n = 4;\n");
					return { ...PIPELINE_RESULT, changedFiles: [neighbour] };
				}) as never);
				await handleToolResult(
					toolResultDeps({
						event: {
							toolName: "write",
							input: { path: target, content },
							content: [{ type: "text", text: "wrote" }],
						},
						runtime,
						cacheManager,
					}),
				);
				expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
				expect(
					Object.keys(cacheManager.readTurnState(env.tmpDir).files),
				).toHaveLength(2);
				await turnEnd();
				expect(heldErrorCount()).toBe(1);
			},
		);
	});
});

describe("#6009: a bash command's recovered paths past the dispatch cap are recorded, not analysed", () => {
	// RECURRENCE GUARDED: #6009. Only the observed branch capped its fan-out,
	// so a bash command that wrote N untracked files dispatched all N and
	// returned N blocks. The cap must bound the ANALYSIS and nothing else: a
	// capped path keeps its change-log row, turn-state range, receipt and
	// cascade write, so the commit gate reads it as unconfirmed, never clean.
	// The fixture root is no git checkout, so this is the stat strategy's
	// recovery; the git strategy is `index-2050-worktree-bash-dispatch-witness`.
	const CAP = 32;
	const EXTRA = 3;

	it("caps dispatch at 32, counts once, records every path", async () => {
		await withAnsweredNeighbour(
			"pi-lens-6009-bash-cap-",
			async ({
				env,
				neighbours,
				runtime,
				cacheManager,
				turnEnd,
				heldErrorCount,
			}) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();
				const receipts = vi.spyOn(runtime, "recordMutationToolReceipt");
				const event = {
					toolName: "bash",
					toolCallId: "call-6009",
					input: { command: "node codemod.js" },
					content: [{ type: "text", text: "done" }],
				};
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				for (const file of neighbours)
					fs.writeFileSync(file, "export const n = 2;\n");
				const result = await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);

				// (1) the dispatch is bounded at the cap.
				expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(CAP);
				// (2) one summary line for the call, not one per capped path.
				expect(
					(result?.content ?? [])
						.slice(1)
						.map((block) => (block as { text?: string }).text),
				).toEqual([
					expect.stringMatching(
						new RegExp(
							`analysed ${CAP} of ${CAP + EXTRA} changed paths.*\\b${EXTRA} not analysed`,
						),
					),
				]);
				// (3) one counted record for the event.
				expect(
					getDegradationSummary().find(
						(group) => group.kind === "observed-mutation-dispatch-cap",
					),
				).toMatchObject({ count: 1 });
				// (4) every recovered path, capped or not, keeps its change-log row,
				// turn-state range and receipt...
				expect(
					readChangesSince(env.tmpDir, 0, 1_000)
						.map((entry) => path.basename(entry.filePath))
						.sort(),
				).toEqual(neighbours.map((file) => path.basename(file)).sort());
				expect(
					Object.keys(cacheManager.readTurnState(env.tmpDir).files),
				).toHaveLength(CAP + EXTRA);
				expect(new Set(receipts.mock.calls.map((call) => call[0]))).toEqual(
					new Set(neighbours.map(toPosix)),
				);
				// ...and its cascade write: each file's earlier answered note is
				// voided, so the turn end cannot read a neighbour error as covered.
				await turnEnd();
				for (const file of neighbours) expect(heldErrorCount(file)).toBe(1);
			},
			CAP + EXTRA,
		);
	});

	it("dispatches every path of a command that stays under the cap, with no summary line", async () => {
		// The cap must not touch a call that fits it: no degradation record and
		// no extra block, and every path is analysed.
		await withAnsweredNeighbour(
			"pi-lens-6009-under-cap-",
			async ({ env, neighbours, runtime, cacheManager }) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockClear();
				const event = {
					toolName: "bash",
					toolCallId: "call-6009-under",
					input: { command: "node codemod.js" },
					content: [{ type: "text", text: "done" }],
				};
				await runHandlerExpectingNoThrow(() =>
					handleToolCall(
						toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					),
				);
				for (const file of neighbours)
					fs.writeFileSync(file, "export const n = 2;\n");
				const result = await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
				expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(CAP);
				expect(result).toBeUndefined();
				expect(
					getDegradationSummary().find(
						(group) => group.kind === "observed-mutation-dispatch-cap",
					),
				).toBeUndefined();
			},
			CAP,
		);
	});
});

describe("#195 review: a bulk rewrite of a config file clears the language policy cache", () => {
	it("re-reads languages after a tool rewrites .pi-lens.json through the mutation bridge", async () => {
		const env = setupTestEnvironment("pi-lens-195-bulk-config-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const config = path.join(env.tmpDir, ".pi-lens.json");
			fs.writeFileSync(config, JSON.stringify({ languages: {} }));
			const file = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(file, "export {};\n");
			const { runtime, cacheManager } = newSession(env.tmpDir);
			_resetLanguagePolicyCacheForTests();
			languagePolicyForFilePath(file);
			languagePolicyForFilePath(file);
			expect(_languagePolicyCacheCountsForTests()).toEqual({
				hits: 1,
				misses: 1,
			});

			// The tool names no file; the bridge recorded the config it rewrote.
			fs.writeFileSync(
				config,
				JSON.stringify({
					languages: { typescript: { format: { enabled: false } } },
				}),
			);
			runtime.noteCallWrite("call-195-bulk", config);
			await handleToolResult(
				toolResultDeps({
					event: {
						toolName: "ast_grep_replace",
						toolCallId: "call-195-bulk",
						input: { pattern: "a", rewrite: "b", lang: "json" },
						content: [{ type: "text", text: "replaced" }],
					},
					runtime,
					cacheManager,
				}),
			);

			expect(languagePolicyForFilePath(file)?.match.policy.key).toBe(
				"typescript",
			);
			expect(_languagePolicyCacheCountsForTests().misses).toBe(2);
		} finally {
			_resetLanguagePolicyCacheForTests();
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

describe("#195 review: a bulk rewrite of a formatter config clears the formatter cache", () => {
	it("drops the cached formatter choice after a tool rewrites .prettierrc through the mutation bridge", async () => {
		const env = setupTestEnvironment("pi-lens-195-bulk-formatter-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const file = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(file, "export {};\n");
			const { runtime, cacheManager } = newSession(env.tmpDir);
			clearFormatterCache();
			await getFormattersForFile(file, env.tmpDir);
			const { detectionCache } = _getFormatterResetStateForTests();
			expect(detectionCache.size).toBeGreaterThan(0);

			// The tool names no file; the bridge recorded the config it rewrote.
			const config = path.join(env.tmpDir, ".prettierrc");
			fs.writeFileSync(config, "{}\n");
			runtime.noteCallWrite("call-195-bulk-fmt", config);
			await handleToolResult(
				toolResultDeps({
					event: {
						toolName: "ast_grep_replace",
						toolCallId: "call-195-bulk-fmt",
						input: { pattern: "a", rewrite: "b", lang: "json" },
						content: [{ type: "text", text: "replaced" }],
					},
					runtime,
					cacheManager,
				}),
			);

			expect(detectionCache.size).toBe(0);
		} finally {
			clearFormatterCache();
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});

/**
 * #5834: each site that publishes a dispatch's verdict owes the file its
 * answer note. A neighbour's pending cascade error is retired at turn end only
 * when the write's own run published the sources that answered it, so a site
 * that drops the publish keeps the error and holds the commit. The classified
 * chain's site is pinned by `tests/index-4484-unfixed-blocker-witness.test.ts`;
 * these two are the observed path and the late publish after the inner bound.
 */
describe("#5834: every verdict publication site answers its own write", () => {
	const ANSWERED = { ...PIPELINE_RESULT, verdictSourceIds: ["lsp"] };

	it("retires a neighbour's pending error when the observed write's own run answers it", async () => {
		await withAnsweredNeighbour(
			"pi-lens-5834-observed-",
			async ({
				env,
				neighbour,
				runtime,
				cacheManager,
				turnEnd,
				heldErrorCount,
			}) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockReset();
				vi.mocked(runPipeline).mockImplementation(
					(async () => ANSWERED) as never,
				);
				const event = patchEvent(neighbour, "call-5834-observed");
				await armObservedMutation({
					toolCallId: "call-5834-observed",
					toolName: "patch_file",
					targetPath: neighbour,
					cwd: env.tmpDir,
					sessionGeneration: runtime.sessionGeneration,
					turnIndex: runtime.turnIndex,
				});
				fs.writeFileSync(neighbour, "export const n = 3;\n");
				await handleToolResult(
					toolResultDeps({ event, runtime, cacheManager }),
				);
				expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
				await turnEnd();
				expect(heldErrorCount()).toBeUndefined();
				ungatePipeline(vi.mocked(runPipeline));
			},
		);
	});

	it("retires a neighbour's pending error when the run answers after the inner bound abandoned the handler", async () => {
		await withAnsweredNeighbour(
			"pi-lens-5834-late-",
			async ({ neighbour, runtime, cacheManager, turnEnd, heldErrorCount }) => {
				const { runPipeline } = await import("../../clients/pipeline.js");
				let answer: () => void = () => {};
				const entered = new Promise<void>((resolve) => {
					vi.mocked(runPipeline).mockReset();
					vi.mocked(runPipeline).mockImplementation((async () => {
						resolve();
						await new Promise<void>((release) => {
							answer = release;
						});
						return ANSWERED;
					}) as never);
				});
				const content = "export const n = 5;\n";
				fs.writeFileSync(neighbour, content);
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				try {
					const handler = handleToolResult(
						toolResultDeps({
							event: {
								toolName: "write",
								input: { path: neighbour, content },
								content: [{ type: "text", text: "wrote" }],
							},
							runtime,
							cacheManager,
						}),
					);
					await entered;
					await vi.advanceTimersByTimeAsync(10_000);
					await handler;
				} finally {
					vi.useRealTimers();
				}
				answer();
				await drainMicrotasks();
				await turnEnd();
				expect(heldErrorCount()).toBeUndefined();
				ungatePipeline(vi.mocked(runPipeline));
			},
		);
	});
});

describe("#5551 r2: the classified chain marks its write handled once, before its first await", () => {
	// RECURRENCE GUARDED: the first slice-2 round dropped the `handled` column
	// of `WRITER_STAGES`, so the recorder marked the chain's write a second
	// time AFTER the client wait. When the host abandoned the handler at its
	// wall and `agent_settled` ran meanwhile, the settle's refresh retired the
	// first mark, the resumed chain set a second one, and the next foreign
	// write to that file read as handled: the sweep reported no drift for a
	// write no tool call explained (master: drifted 1, that round's head: 0).
	it("a foreign write after the settle that retired the mark still drifts at the next sweep", async () => {
		const env = setupTestEnvironment("pi-lens-5551-handled-once-");
		try {
			const filePath = path.join(env.tmpDir, "a.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const {
				biomeClient: _biome,
				ruffClient: _ruff,
				...deps
			} = toolResultDeps({
				event: {
					toolName: "write",
					toolCallId: "w-5551-r2",
					input: { path: filePath, content: SOURCE },
					content: [{ type: "text", text: "wrote" }],
				},
				runtime,
				cacheManager,
			});
			// Park the chain in the client wait: after its first mark, before
			// the recorder.
			let resumeChain: (clients: unknown) => void = () => {};
			let parked = false;
			requestBootstrapClients.mockImplementationOnce(() => {
				parked = true;
				return new Promise((resolve) => {
					resumeChain = resolve;
				});
			});
			const chain = handleToolResult({
				...deps,
				sessionId: "s-2430",
			} as Parameters<typeof handleToolResult>[0]);
			await waitFor(
				() => parked,
				(isParked) => isParked,
			);
			const handled = () => _observedMutationStateForTests().handled;
			expect(handled()).toHaveLength(1);

			const sweepArgs = (turnIndex: number, replays: string[]) => ({
				turnIndex,
				projectRoot: env.tmpDir,
				getTrackedPaths: () => [filePath],
				record: (entry: { filePath: string }) => {
					replays.push(entry.filePath);
					return true;
				},
			});
			// agent_settled while the chain is parked: the sweep, then the
			// post-drain refresh that retires the mark.
			const settleN = await runObservedSettledSweep(sweepArgs(1, []) as never);
			await refreshObservedMutationLedger({});
			expect(settleN.drifted).toEqual([]);
			expect(handled()).toEqual([]);

			resumeChain({ biomeClient: {}, ruffClient: {} });
			await chain;

			// The next run: a foreign writer changes the file.
			fs.writeFileSync(filePath, `${SOURCE}const foreign = 1;\n`);
			const replays: string[] = [];
			const settleNext = await runObservedSettledSweep(
				sweepArgs(2, replays) as never,
			);
			expect(settleNext.drifted).toHaveLength(1);
			expect(replays).toHaveLength(1);
		} finally {
			env.cleanup();
		}
	}, 30_000);
});

describe("#5885 — a capture bound the file pins also lifts the per-turn budget", () => {
	it("arms an observation whose stat stalls 700 ms under the file's pins", async () => {
		// RECURRENCE GUARDED: #5885. The pins widen the capture bound to 30 s,
		// yet the arm also took the 600 ms per-turn budget as its timeout, so one
		// stalled stat refused the observation.
		const env = setupTestEnvironment("pi-lens-5885-turn-budget-");
		const realStat = fs.promises.stat.bind(fs.promises);
		vi.useFakeTimers();
		try {
			const filePath = path.join(env.tmpDir, "stalled.ts");
			fs.writeFileSync(filePath, SOURCE);
			vi.spyOn(fs.promises, "stat").mockImplementationOnce(((
				...args: Parameters<typeof realStat>
			) =>
				new Promise((resolve) => setTimeout(resolve, 700)).then(() =>
					realStat(...args),
				)) as typeof fs.promises.stat);

			const arming = armObservedMutation({
				toolCallId: "call-5885-stalled-arm",
				toolName: "patch_file",
				targetPath: filePath,
				cwd: env.tmpDir,
				sessionGeneration: 1,
				turnIndex: 1,
			});
			// The stall runs on the fake clock. The old 600 ms turn budget times
			// the arm out before the stall lands; the 30 s pinned bound is still
			// open when it does.
			await vi.advanceTimersByTimeAsync(700);
			const armed = await arming;

			expect(armed).toMatchObject({ armed: true });
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			env.cleanup();
		}
	});

	it("still refuses a 600 ms stall on the production defaults", async () => {
		// The production bounds stay in force without a pin: the 200 ms capture
		// bound refuses the same stall the pinned case above allows.
		_setObservedTimeBoundsForTests({});
		const env = setupTestEnvironment("pi-lens-5885-defaults-");
		const realStat = fs.promises.stat.bind(fs.promises);
		vi.useFakeTimers();
		try {
			const filePath = path.join(env.tmpDir, "stalled-default.ts");
			fs.writeFileSync(filePath, SOURCE);
			const stat = vi
				.spyOn(fs.promises, "stat")
				.mockImplementation(((...args: Parameters<typeof realStat>) =>
					new Promise((resolve) => setTimeout(resolve, 600)).then(() =>
						realStat(...args),
					)) as typeof fs.promises.stat);

			const arm = (call: number) =>
				armObservedMutation({
					toolCallId: `call-5885-default-arm-${call}`,
					toolName: "patch_file",
					targetPath: filePath,
					cwd: env.tmpDir,
					sessionGeneration: 1,
					turnIndex: 1,
				});
			// Three refusals at 200 ms each spend the 600 ms turn budget.
			for (const call of [1, 2, 3]) {
				const arming = arm(call);
				await vi.advanceTimersByTimeAsync(600);
				expect(await arming).toEqual({ armed: false, reason: "timeout" });
			}
			stat.mockRestore();
			// `{}` must also restore the turn budget: a lift left over from a
			// pinned case would arm here.
			expect(await arm(4)).toMatchObject({
				armed: false,
				reason: "budget-exhausted",
			});
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
			env.cleanup();
		}
	});
});

describe("#6776: an observed write publishes only its verdict", () => {
	it("records no warnings, turn summary or cascade for an observed write", async () => {
		// RECURRENCE GUARDED: #6776. The routes share one publisher; a route
		// record with the classified route's fields would give an observed
		// write's result to the turn end, which it has never reached.
		const env = setupTestEnvironment("pi-lens-6776-observed-route-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		const { runPipeline } = await import("../../clients/pipeline.js");
		try {
			const filePath = path.join(env.tmpDir, "observed.ts");
			fs.writeFileSync(filePath, SOURCE);
			const { runtime, cacheManager } = newSession(env.tmpDir);
			const flags = (name: string) =>
				name === "no-lsp" || name === "lens-turn-summary";
			const event = patchEvent(filePath, "call-route");
			await runHandlerExpectingNoThrow(() =>
				handleToolCall({
					...toolCallDeps({ event, cwd: env.tmpDir, runtime, cacheManager }),
					getFlag: flags,
				}),
			);
			fs.writeFileSync(filePath, SOURCE.replace("2", "22"));
			vi.mocked(runPipeline).mockClear();
			vi.mocked(runPipeline).mockResolvedValueOnce({
				...PIPELINE_RESULT,
				actionableWarnings: [{ filePath, message: "a" }],
				codeQualityWarnings: [{ filePath, message: "q" }],
				formattersUsed: ["biome"],
				cascadePromise: Promise.resolve({
					filePath,
					result: undefined,
					neighborCount: 1,
					diagnosticCount: 1,
				}),
			} as never);
			await handleToolResult({
				...toolResultDeps({ event, runtime, cacheManager }),
				getFlag: flags,
			});

			expect(runPipeline).toHaveBeenCalledTimes(1);
			expect(runtime.peekActionableWarnings("s-2430")).toEqual([]);
			expect(runtime.peekCodeQualityWarnings("s-2430")).toEqual([]);
			expect(runtime.turnSummary.isEmpty()).toBe(true);
			expect((await runtime.settleCascadeRuns(1000)).settled).toBe(0);
		} finally {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		}
	});
});
