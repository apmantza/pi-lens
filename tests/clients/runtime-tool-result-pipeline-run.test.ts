import * as fs from "node:fs";
import { captureReadContentBinding } from "../../clients/read-guard.js";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	beginScope,
	bindSessionId,
	retireScope,
} from "../../clients/session-scope.js";
import {
	handleToolResult,
	pipelinesOver,
} from "../../clients/runtime-tool-result.js";
import { setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/pipeline.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/pipeline.js")>()),
	runPipeline: vi.fn(),
}));

function makeDeps(
	filePath: string,
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	overrides: Partial<Parameters<typeof handleToolResult>[0]> = {},
): Parameters<typeof handleToolResult>[0] {
	return {
		event: {
			toolName: "edit",
			input: { path: filePath },
			details: {},
			content: [{ type: "text", text: "base" }],
		},
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		biomeClient: {},
		ruffClient: {},
		testRunnerClient: {},
		resetLSPService: () => {},
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
		...overrides,
	} as Parameters<typeof handleToolResult>[0];
}

async function resetPipelineMock(): Promise<void> {
	const pipeline = await import("../../clients/pipeline.js");
	vi.mocked(pipeline.runPipeline).mockReset();
	vi.mocked(pipeline.runPipeline).mockResolvedValue({
		output: "✓ no blockers",
		hasBlockers: false,
		isError: false,
		fileModified: false,
		checkedClean: false,
	});
}

describe("tool_result pipeline run: read-guard binding", () => {
	beforeEach(resetPipelineMock);

	it.each(["none", "before-read", "after-write"] as const)(
		"keeps pipeline bindings stale with external=%s",
		async (external) => {
			const env = setupTestEnvironment("pi-lens-pipeline-binding-");
			try {
				const filePath = path.join(env.tmpDir, "a.ts");
				fs.writeFileSync(filePath, "export const x=1;\n");
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = env.tmpDir;
				runtime.readGuard.recordRead({
					filePath,
					requestedOffset: 1,
					requestedLimit: 2,
					effectiveOffset: 1,
					effectiveLimit: 2,
					expandedByLsp: false,
					turnIndex: 0,
					writeIndex: 0,
					timestamp: Date.now(),
					contentBinding: captureReadContentBinding(filePath, 1, 2),
				});
				const { runPipeline } = await import("../../clients/pipeline.js");
				vi.mocked(runPipeline).mockImplementationOnce(async () => {
					if (external === "before-read")
						fs.writeFileSync(filePath, "export const x=9;\n");
					fs.writeFileSync(
						filePath,
						fs.readFileSync(filePath, "utf8").replace("x=", "x = "),
					);
					const { createHash } = await import("node:crypto");
					const postWriteStateHash = createHash("sha256")
						.update(fs.readFileSync(filePath))
						.digest("hex");
					await Promise.resolve();
					if (external === "after-write")
						fs.writeFileSync(filePath, "export const x = 9;\n");
					return {
						output: "",
						hasBlockers: false,
						isError: false,
						fileModified: true,
						postWriteStateHash,
						checkedClean: false,
					};
				});
				await handleToolResult(
					makeDeps(filePath, runtime, new CacheManager(false), {
						readGuard: runtime.readGuard,
						getFlag: (name) => name === "no-lsp" || name === "no-complexity",
					}),
				);
				expect(runPipeline).toHaveBeenCalledOnce();
				expect(runtime.readGuard.checkEdit(filePath).action).toBe("block");
			} finally {
				env.cleanup();
			}
		},
	);
});

/**
 * #1086 P1 — inFlightPipelines/lastAnalyzedStateByFile converted to `PathKeyedMap` + `normalizeEphemeralMapKey` so divergent
 * Windows spellings of one file (case, separators) collapse to a single map
 * entry instead of bypassing the concurrent-state dedupe
 * (the #210/#1020/#1025 raw-path-key class).
 *
 * `normalizeEphemeralMapKey` only case-folds on win32 (AGENTS.md: Linux is
 * case-sensitive, so a case-divergent path there names a genuinely different
 * file — collapsing it would be WRONG, not a bug). To assert the win32 fold
 * behavior deterministically regardless of which OS actually runs this suite
 * (dev on Windows, CI on Linux — see AGENTS.md's OS-agnostic-tests rule), we
 * stub `process.platform` for the duration of these tests: the normalizer
 * reads `process.platform` fresh on every call, so the stub drives its branch
 * exactly like a real Windows host would, without depending on the host's
 * actual filesystem case-sensitivity or Node's (statically-bound, unstubbable)
 * `path.resolve`/`path.isAbsolute` implementation.
 *
 * Each "divergent spelling" pair below is two REAL files with identical
 * content — on a case-sensitive host (Linux CI) they are, correctly, two
 * distinct files on disk; the win32 stub is what makes the MAP treat their
 * paths as one key, exactly as it would on a real case-insensitive Windows
 * host. This is deliberately a map-keying test, not a filesystem-aliasing
 * test — see the class note above.
 */
describe("tool_result path-keyed maps: divergent-spelling collapse (#1086)", () => {
	let savedPlatform: PropertyDescriptor | undefined;

	beforeEach(async () => {
		await resetPipelineMock();
		savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32" });
	});

	afterEach(() => {
		if (savedPlatform) {
			Object.defineProperty(process, "platform", savedPlatform);
			savedPlatform = undefined;
		}
	});

	it("inFlightPipelines dedupes concurrent same-state calls for divergently-spelled paths into one pipeline run", async () => {
		const env = setupTestEnvironment("pi-lens-inflight-spelling-");
		try {
			const dir = path.join(env.tmpDir, "sub");
			fs.mkdirSync(dir, { recursive: true });
			const upperPath = path.join(dir, "Foo.ts");
			const lowerPath = path.join(dir, "foo.ts");
			// Two real files, identical content — see class-doc comment above for why.
			fs.writeFileSync(upperPath, "export const x = 1;\n");
			fs.writeFileSync(lowerPath, "export const x = 1;\n");

			const cacheManager = new CacheManager(false);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.setTelemetryIdentity({ sessionId: "inflight-spelling" });
			runtime.beginTurn();

			const logs: string[] = [];
			const deps = (filePath: string) =>
				makeDeps(filePath, runtime, cacheManager, {
					dbg: (msg: string) => logs.push(msg),
				});

			// Fired back-to-back without awaiting: both run synchronously up to
			// the pipeline's own await, so the second call observes the first's
			// in-flight entry (see class-doc comment: no intervening await in
			// handleToolResult before the pipeline is dispatched).
			const first = handleToolResult(deps(upperPath));
			const second = handleToolResult(deps(lowerPath));
			await Promise.all([first, second]);

			const { runPipeline } = await import("../../clients/pipeline.js");
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(1);
			expect(
				logs.some((entry) =>
					entry.includes("skipping duplicate concurrent state"),
				),
			).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	// Recurrence prevented (#4483): a check that outlasts its tool result is still
	// running at the turn end, and a second run of its linter slowed it by half.
	it("pipelinesOver waits for the file's running pipeline", async () => {
		const env = setupTestEnvironment("pi-lens-pipelines-over-");
		try {
			const filePath = path.join(env.tmpDir, "slow.ts");
			fs.writeFileSync(filePath, "export const x = 1;\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.beginTurn();
			const { runPipeline } = await import("../../clients/pipeline.js");
			const order: string[] = [];
			let finish = (): void => {};
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			let start = (): void => {};
			const started = new Promise<void>((resolve) => {
				start = resolve;
			});
			vi.mocked(runPipeline).mockImplementation(async () => {
				start();
				await finished;
				order.push("pipeline");
				return {
					output: "✓ no blockers",
					hasBlockers: false,
					isError: false,
					fileModified: false,
					checkedClean: false,
				};
			});
			const pending = handleToolResult(
				makeDeps(filePath, runtime, new CacheManager(false)),
			);
			await started;
			const over = pipelinesOver(filePath).then(() => order.push("over"));
			// Another file's writes are none of its business.
			await pipelinesOver(path.join(env.tmpDir, "other.ts"));
			finish();
			await Promise.all([pending, over]);
			expect(order).toEqual(["pipeline", "over"]);
		} finally {
			env.cleanup();
		}
	});

	it("drops an in-flight cascade after a secondary shutdown swaps its cell (#6296 r7 row 25)", async () => {
		resetDegradationLedger();
		const env = setupTestEnvironment("pi-lens-6296-r7-inflight-");
		const secondary = beginScope({ role: "secondary" });
		bindSessionId(secondary, "secondary-session-inflight");
		try {
			const filePath = path.join(env.tmpDir, "inflight.ts");
			fs.writeFileSync(filePath, "export const x = 1;\n");
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.beginTurn();
			const { runPipeline } = await import("../../clients/pipeline.js");
			vi.mocked(runPipeline).mockImplementation(async () => ({
				output: "✓ no blockers",
				hasBlockers: false,
				isError: false,
				fileModified: false,
				checkedClean: false,
				cascadePromise: Promise.resolve({
					filePath,
					result: undefined,
					neighborCount: 1,
					diagnosticCount: 1,
				}),
			}));
			const pending = handleToolResult(
				makeDeps(filePath, runtime, new CacheManager(false), {
					advisoryScope: secondary.capture(),
					event: {
						toolName: "write",
						input: { path: filePath, content: "export const x = 2;\n" },
						content: [{ type: "text", text: "ok" }],
					},
				}),
			);
			runtime.forgetTurnSession("secondary-session-inflight");
			await pending;
			await runtime.settleCascadeRuns(
				1_000,
				{ generation: secondary.capture() },
				secondary,
			);
			expect(runtime.consumeCascadeRuns(secondary)).toEqual([]);
			const stale = getDegradationSummary()
				.find((group) => group.kind === "cascade-cell-stale")
				?.latestReasons.map((reason) => reason.subject);
			expect(stale).toContain(`${secondary.scopeId}:cascade compute`);
		} finally {
			retireScope(secondary, "shutdown");
			env.cleanup();
		}
	});

	it("inFlightPipelines composite key keeps distinct entries for the same path with different stateHash", async () => {
		const env = setupTestEnvironment("pi-lens-inflight-hash-axis-");
		try {
			const filePath = path.join(env.tmpDir, "baz.ts");
			fs.writeFileSync(filePath, "export const z = 1;\n");

			const cacheManager = new CacheManager(false);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = env.tmpDir;
			runtime.setTelemetryIdentity({ sessionId: "inflight-hash-axis" });
			runtime.beginTurn();

			const logs: string[] = [];
			const dbg = (msg: string) => logs.push(msg);

			// Same path, fired back-to-back without awaiting (no intervening
			// `await` before either call reaches `getFileStateHash`), but the
			// file content — and therefore stateHash — differs between the two
			// synchronous calls: the composite key's hash axis must keep these
			// as two distinct inFlightPipelines entries, not collapse them.
			const first = handleToolResult(
				makeDeps(filePath, runtime, cacheManager, { dbg }),
			);
			fs.writeFileSync(filePath, "export const z = 2;\n");
			const second = handleToolResult(
				makeDeps(filePath, runtime, cacheManager, { dbg }),
			);
			await Promise.all([first, second]);

			const { runPipeline } = await import("../../clients/pipeline.js");
			expect(vi.mocked(runPipeline)).toHaveBeenCalledTimes(2);
			expect(
				logs.some((entry) =>
					entry.includes("skipping duplicate concurrent state"),
				),
			).toBe(false);
		} finally {
			env.cleanup();
		}
	});
});
