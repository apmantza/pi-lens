// flake-shape: ungoverned-wait-for — session_start's background tasks and the quick-mode warmup timer expose no awaitable, so a real-time vi.waitFor is the only join on their snapshot save.
/**
 * #348 phase 1 — the word index's load -> rebuild-if-stale -> persist
 * lifecycle, given the same shape the call-graph task already uses:
 *   - absent snapshot -> full bounded rebuild + persist
 *   - stale snapshot (seq mismatch) -> rebuild + persist
 *   - fresh snapshot -> reuse (no rebuild)
 * and the quick-mode cold-start warmup pass building/persisting the index too
 * (decision 2: fold into the existing warmup, not a new mechanism).
 */

import { withResidentBootstrap } from "../support/bootstrap-access.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	loadProjectSnapshot,
	PROJECT_SNAPSHOT_VERSION,
	getProjectSnapshotPath,
	readProjectSnapshotMeta,
	saveProjectSnapshot,
	saveRuntimeProjectSnapshot,
	waitForProjectSnapshotPersistsForTests,
} from "../../clients/project-snapshot.js";
import {
	releaseGeneration,
	tryAcquireGeneration,
} from "../../clients/generation-lock.js";
import { getProjectChangeLogPath } from "../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleSessionStart } from "../../clients/runtime-session.js";
import {
	buildWordIndex,
	collectWordIndexDocs,
	serializeWordIndex,
} from "../../clients/word-index.js";
import {
	_resetWarmWordIndexCacheForTests,
	acquireWarmWordIndex,
} from "../../clients/word-index-live.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { matchingCloseIndex } from "../support/sweep-kit.js";

// Same LSP stub as runtime-session.test.ts / runtime-session-warm.test.ts: the
// dominant-language auto-warm (#203) must not spawn a real language server
// against a throwaway temp dir.
const mockTouchFile = vi.fn(async () => undefined);
beforeEach(async () => {
	await installLspServiceDouble({
		supportsLSP: () => false,
		touchFile: mockTouchFile,
	});
});

const deferredRuntimeSnapshotSave = vi.hoisted(() => ({
	delayCall: undefined as number | undefined,
	calls: 0,
	wordIndexSaveCompleted: false,
	delayMs: 1200,
}));
vi.mock("../../clients/project-snapshot.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/project-snapshot.js")>();
	return {
		...actual,
		saveRuntimeProjectSnapshot: vi.fn((args) => {
			// Replace the old ordinal assumption ("the second save is the
			// promotion") with the free content discriminator: only a save carrying
			// the runtime word index belongs to this forcing/barrier.
			deferredRuntimeSnapshotSave.calls += 1;
			const carriesWordIndex = args.runtime.wordIndex !== null;
			if (!carriesWordIndex) {
				actual.saveRuntimeProjectSnapshot(args);
				return;
			}
			if (
				deferredRuntimeSnapshotSave.calls !==
				deferredRuntimeSnapshotSave.delayCall
			) {
				actual.saveRuntimeProjectSnapshot(args);
				deferredRuntimeSnapshotSave.wordIndexSaveCompleted = true;
				return;
			}
			deferredRuntimeSnapshotSave.delayCall = undefined;
			setTimeout(() => {
				actual.saveRuntimeProjectSnapshot(args);
				deferredRuntimeSnapshotSave.wordIndexSaveCompleted = true;
			}, deferredRuntimeSnapshotSave.delayMs).unref();
		}),
	};
});

function setStartupMode(mode: "full" | "quick"): () => void {
	const prev = process.env.PI_LENS_STARTUP_MODE;
	process.env.PI_LENS_STARTUP_MODE = mode;
	return () => {
		if (prev === undefined) delete process.env.PI_LENS_STARTUP_MODE;
		else process.env.PI_LENS_STARTUP_MODE = prev;
	};
}

async function waitForPersistedSnapshot(cwd: string): Promise<void> {
	await vi.waitFor(
		() => expect(fs.existsSync(getProjectSnapshotPath(cwd))).toBe(true),
		{ timeout: 5000 },
	);
}

function makeDeps(tmpDir: string, runtime: RuntimeCoordinator, dbg = vi.fn()) {
	return withResidentBootstrap({
		ctxCwd: tmpDir,
		getFlag: () => false,
		notify: vi.fn(),
		dbg,
		log: () => {},
		runtime,
		cacheManager: {
			writeCache: () => {},
			readCache: (key: string) => {
				if (key === "errorDebt") {
					return { data: { pendingCheck: true, baselineTestsPassed: true } };
				}
				return null;
			},
		},
		todoScanner: {
			scanDirectory: () => ({ items: [] }),
			scanFile: (): unknown[] => [],
		},
		astGrepClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
			scanExports: async () => new Map(),
		},
		biomeClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		ruffClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		knipClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "skipped",
			}),
		},
		jscpdClient: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		deadCodeClients: [],
		govulncheckClient: { ensureAvailable: async () => false },
		gitleaksClient: { ensureAvailable: async () => false },
		trivyClient: { ensureAvailable: async () => false },
		depChecker: {
			isAvailable: () => false,
			ensureAvailable: async () => false,
		},
		testRunnerClient: {
			detectRunner: () => ({ runner: "vitest", config: null }),
			runTestFile: () => ({ failed: 1, error: false }),
		},
		goClient: { isGoAvailableAsync: async () => false },
		rustClient: { isAvailableAsync: async () => false },
		ensureTool: vi.fn(async () => null),
		cleanStaleTsBuildInfo: () => [],
		resetDispatchBaselines: () => {},
		resetLSPService: () => {},
	}) as any;
}

afterEach(() => {
	delete process.env.PI_LENS_STARTUP_MODE;
	delete process.env.PI_LENS_COLD_START_QUICK;
	delete process.env.PI_LENS_WARMUP_DELAY_MS;
	vi.clearAllMocks();
	// handleSessionStart's cold-start-quick logic gates on a process-global —
	// reset it between tests so each test's "first session" behaves as such.
	const globals = globalThis as unknown as {
		__piLensFirstSessionDone?: boolean;
		__piLensWarmupScheduled?: boolean;
	};
	deferredRuntimeSnapshotSave.delayCall = undefined;
	deferredRuntimeSnapshotSave.calls = 0;
	deferredRuntimeSnapshotSave.wordIndexSaveCompleted = false;
	globals.__piLensFirstSessionDone = false;
	globals.__piLensWarmupScheduled = false;
});

describe("word-index lifecycle — full mode (#348)", () => {
	it("builds and persists when no snapshot exists yet (absent)", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-full-absent-");
		const restore = setStartupMode("full");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(
				env.tmpDir,
				"src/auth.ts",
				"export function authenticateUser(id) { return id; }",
			);
			const runtime = new RuntimeCoordinator();
			runtime.resetForSession();
			const dbg = vi.fn();
			// #4583: a query that lands before this session's build caches "nothing
			// usable" for the root; the session-start build must hand its index over.
			_resetWarmWordIndexCacheForTests();
			const cold = acquireWarmWordIndex(env.tmpDir);
			expect(cold.index).toBeUndefined();
			cold.release();
			// #2471: force the word-index-carrying promotion save to land ~1200ms
			// after handleSessionStart resolves (the #2142 deferred-save seam,
			// reused rather than hand-rolled). The old bare `loadProjectSnapshot`
			// read below only passed because CI's scheduler usually let the real
			// save finish inside the test's own turn — a scheduling accident, not
			// a guarantee. Forcing the delay deterministically proves the fix
			// (waiting for the persist) rather than hoping a slow CI box never
			// reproduces the race again.
			deferredRuntimeSnapshotSave.delayCall = 2;

			await handleSessionStart(makeDeps(env.tmpDir, runtime, dbg));

			await vi.waitFor(() => expect(runtime.wordIndex).not.toBeNull(), {
				timeout: 5000,
			});
			expect(runtime.wordIndex!.docCount).toBeGreaterThan(0);
			expect(
				dbg.mock.calls.some(([msg]) =>
					String(msg).includes("word-index: rebuilt"),
				),
			).toBe(true);

			// Same wait shape as the quick-mode warmup sibling below (:480): poll
			// loadProjectSnapshot until the async promotion has landed, instead of
			// reading it once right after handleSessionStart resolves (#2108,
			// #2142 — the same race in this file, twice).
			await vi.waitFor(
				() => {
					const snapshot = loadProjectSnapshot(env.tmpDir);
					expect(snapshot?.wordIndex).toBeDefined();
				},
				{ timeout: 5000 },
			);
			await vi.waitFor(
				() => {
					const warm = acquireWarmWordIndex(env.tmpDir);
					try {
						expect(warm.index).toBeDefined();
					} finally {
						warm.release();
					}
				},
				{ timeout: 5000 },
			);
		} finally {
			_resetWarmWordIndexCacheForTests();
			env.cleanup();
			restore();
		}
	}, 15_000);

	it("rebuilds when the persisted snapshot's seq is stale", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-full-stale-");
		const restore = setStartupMode("full");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(env.tmpDir, "src/a.ts", "export function helperA() {}");

			// Seed a snapshot at a seq that will NOT match the live seq (0, since
			// no .pi-lens sequence file exists yet) — use a bogus non-zero seq so
			// isProjectSnapshotFresh returns false.
			const staleIndex = buildWordIndex([
				{ path: "stale/ghost.ts", content: "function ghostOnly() {}" },
			]);
			saveProjectSnapshot(env.tmpDir, {
				version: PROJECT_SNAPSHOT_VERSION,
				projectRoot: env.tmpDir,
				generatedAt: new Date().toISOString(),
				seq: 999, // guaranteed stale vs the live (0) sequence
				files: {},
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
				wordIndex: serializeWordIndex(staleIndex),
			});

			const runtime = new RuntimeCoordinator();
			runtime.resetForSession();
			const dbg = vi.fn();

			await handleSessionStart(makeDeps(env.tmpDir, runtime, dbg));

			await vi.waitFor(
				() =>
					expect(
						dbg.mock.calls.some(([msg]) =>
							String(msg).includes("word-index: rebuilt"),
						),
					).toBe(true),
				{ timeout: 5000 },
			);
			// The rebuilt index reflects the real project files, not the stale
			// ghost-only snapshot seeded above.
			expect(runtime.wordIndex?.docLengths.has("stale/ghost.ts")).toBe(false);
		} finally {
			env.cleanup();
			restore();
		}
	}, 15_000);

	// #4583: the reuse path publishes a usable index into the process too, so an
	// entry cached while this root had none must adopt it here as well.
	it("an empty warm entry adopts the index the reuse path publishes (#4583)", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-full-reuse-adopt-");
		const restore = setStartupMode("full");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(env.tmpDir, "src/a.ts", "export function helperA() {}");
			// A query before any index existed cached "nothing usable" for the root.
			_resetWarmWordIndexCacheForTests();
			const cold = acquireWarmWordIndex(env.tmpDir);
			expect(cold.index).toBeUndefined();
			cold.release();
			// Another writer publishes an index before this session starts, so the
			// session takes the incremental reuse path rather than a full rebuild.
			// Its documents carry the mtime/size metadata that path requires.
			saveProjectSnapshot(env.tmpDir, {
				version: PROJECT_SNAPSHOT_VERSION,
				projectRoot: env.tmpDir,
				generatedAt: new Date().toISOString(),
				seq: 0,
				files: {},
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
				wordIndex: serializeWordIndex(
					buildWordIndex(await collectWordIndexDocs(env.tmpDir)),
				),
			});
			const runtime = new RuntimeCoordinator();
			runtime.resetForSession();
			const dbg = vi.fn();
			const globals = globalThis as unknown as {
				__piLensFirstSessionDone?: boolean;
			};
			globals.__piLensFirstSessionDone = true;
			await handleSessionStart(makeDeps(env.tmpDir, runtime, dbg));
			// One join for both facts this witness needs: the reuse path ran (a full
			// rebuild here would pass for the wrong reason — the full-rebuild case
			// covers that line) and the entry that arrived empty adopted its index.
			await vi.waitFor(
				() => {
					expect(
						dbg.mock.calls.some(([msg]) =>
							String(msg).includes("word-index: incremental"),
						),
					).toBe(true);
					const warm = acquireWarmWordIndex(env.tmpDir);
					try {
						expect(warm.index).toBeDefined();
					} finally {
						warm.release();
					}
				},
				{ timeout: 5000 },
			);
		} finally {
			_resetWarmWordIndexCacheForTests();
			env.cleanup();
			restore();
		}
	}, 15_000);

	it("reuses a fresh persisted snapshot without rebuilding", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-full-fresh-");
		const restore = setStartupMode("full");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(env.tmpDir, "src/a.ts", "export function helperA() {}");

			// First real run builds + persists at the live seq (0, no sequence file).
			const runtime1 = new RuntimeCoordinator();
			runtime1.resetForSession();
			await handleSessionStart(makeDeps(env.tmpDir, runtime1, vi.fn()));
			await vi.waitFor(() => expect(runtime1.wordIndex).not.toBeNull(), {
				timeout: 5000,
			});
			await waitForPersistedSnapshot(env.tmpDir);

			// Second run against the same cwd/seq should reuse, not rebuild.
			const runtime2 = new RuntimeCoordinator();
			runtime2.resetForSession();
			const dbg2 = vi.fn();
			const globals = globalThis as unknown as {
				__piLensFirstSessionDone?: boolean;
			};
			globals.__piLensFirstSessionDone = true; // avoid forcing quick mode again
			await handleSessionStart(makeDeps(env.tmpDir, runtime2, dbg2));

			await vi.waitFor(
				() =>
					expect(
						dbg2.mock.calls.some(([msg]) =>
							String(msg).includes("session_start task word-index: end"),
						),
					).toBe(true),
				{ timeout: 5000 },
			);
			expect(
				dbg2.mock.calls.some(([msg]) =>
					String(msg).includes("word-index: incremental"),
				),
			).toBe(true);
			expect(
				dbg2.mock.calls.some(([msg]) =>
					String(msg).includes("word-index: rebuilt"),
				),
			).toBe(false);
		} finally {
			env.cleanup();
			restore();
		}
	}, 15_000);
	// #3511 review rounds 2-3: the warmup's own save is the only session_start
	// save that rewrites a suspect snapshot in quick mode, the mode of every
	// interactive first session_start. Full mode also saves at project rules.
	it.each(["full", "quick"] as const)(
		"rewrites a snapshot an unlocked log entry makes suspect, with every document reusable, session 2 in %s mode (#3511 review round 3)",
		async (secondMode) => {
			const env = setupTestEnvironment("pi-lens-wordindex-unlocked-");
			const restore = setStartupMode("full");
			try {
				createTempFile(
					env.tmpDir,
					"package.json",
					JSON.stringify({ type: "module" }),
				);
				createTempFile(env.tmpDir, "src/a.ts", "export function helperA() {}");

				const runtime1 = new RuntimeCoordinator();
				runtime1.resetForSession();
				await handleSessionStart(makeDeps(env.tmpDir, runtime1, vi.fn()));
				await vi.waitFor(() => expect(runtime1.wordIndex).not.toBeNull(), {
					timeout: 5000,
				});
				await waitForPersistedSnapshot(env.tmpDir);
				await waitForProjectSnapshotPersistsForTests();

				// The change-log lock is held past its wait, so runtime1's edit is
				// appended unlocked; runtime1 never folded it (its fold point is its
				// session_start read), so its snapshot at that seq is suspect.
				const hold = tryAcquireGeneration(
					`${getProjectChangeLogPath(env.tmpDir)}.locks`,
					5_000,
				);
				try {
					runtime1.recordProjectMutation({
						filePath: path.join(env.tmpDir, "src", "other.ts"),
						source: "agent-write",
						cwd: env.tmpDir,
					});
				} finally {
					if (hold) releaseGeneration(hold);
				}
				saveRuntimeProjectSnapshot({ cwd: env.tmpDir, runtime: runtime1 });
				await waitForProjectSnapshotPersistsForTests();
				expect(readProjectSnapshotMeta(env.tmpDir)).toMatchObject({
					seq: 1,
					logEntries: 0,
				});

				// The next session folds the whole log. Nothing it indexes changed,
				// so only the suspect verdict makes it rewrite the snapshot, which
				// then carries its fold point and is fresh again.
				const runtime2 = new RuntimeCoordinator();
				runtime2.resetForSession();
				const globals = globalThis as unknown as {
					__piLensFirstSessionDone?: boolean;
					__piLensWarmupScheduled?: boolean;
				};
				if (secondMode === "quick") {
					// A new interactive process: its first session_start is quick,
					// and the warmup (with the word-index refresh) fires shortly after.
					delete process.env.PI_LENS_STARTUP_MODE;
					process.env.PI_LENS_WARMUP_DELAY_MS = "10";
					globals.__piLensFirstSessionDone = false;
					globals.__piLensWarmupScheduled = false;
				} else {
					globals.__piLensFirstSessionDone = true;
				}
				await handleSessionStart(makeDeps(env.tmpDir, runtime2, vi.fn()));
				await vi.waitFor(
					() =>
						expect(readProjectSnapshotMeta(env.tmpDir)).toMatchObject({
							seq: 1,
							logEntries: 1,
						}),
					{ timeout: 5000 },
				);
			} finally {
				env.cleanup();
				restore();
			}
		},
		20_000,
	);

	it("full-rebuilds legacy serialization and falls back after refresh refusal", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-fallback-");
		const restore = setStartupMode("full");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(
				env.tmpDir,
				"src/current.ts",
				"export const currentNeedle = 1;",
			);
			const legacy = serializeWordIndex(
				buildWordIndex([
					{ path: "ghost-a.ts", content: "const ghostA = 1;" },
					{ path: "ghost-b.ts", content: "const ghostB = 1;" },
				]),
			) as unknown as Record<string, unknown>;
			legacy.version = 1;
			saveProjectSnapshot(env.tmpDir, {
				version: PROJECT_SNAPSHOT_VERSION,
				projectRoot: env.tmpDir,
				generatedAt: new Date().toISOString(),
				seq: 0,
				files: {},
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
				wordIndex: legacy as never,
			});

			const legacyRuntime = new RuntimeCoordinator();
			legacyRuntime.resetForSession();
			const legacyDbg = vi.fn();
			deferredRuntimeSnapshotSave.delayCall = 2;
			await handleSessionStart(makeDeps(env.tmpDir, legacyRuntime, legacyDbg));
			await vi.waitFor(
				() =>
					expect(
						legacyDbg.mock.calls.some(([m]) =>
							String(m).includes("word-index: rebuilt"),
						),
					).toBe(true),
				{ timeout: 5000 },
			);
			await vi.waitFor(
				() => {
					expect(
						legacyDbg.mock.calls.filter(([m]) =>
							String(m).includes("project_snapshot: saved"),
						).length,
					).toBeGreaterThanOrEqual(2);
					expect(deferredRuntimeSnapshotSave.wordIndexSaveCompleted).toBe(true);
				},
				{ timeout: 5000 },
			);
			await waitForProjectSnapshotPersistsForTests();
			expect(legacyRuntime.wordIndex?.docLengths.has("ghost-a.ts")).toBe(false);

			// Seed a current-format index whose file set is mostly gone. The
			// incremental path refuses >30% churn and the full fallback succeeds.
			const currentFormat = serializeWordIndex(
				buildWordIndex([
					{ path: "ghost-a.ts", content: "const ghostA = 1;" },
					{ path: "ghost-b.ts", content: "const ghostB = 1;" },
				]),
			);
			const snapshot = loadProjectSnapshot(env.tmpDir)!;
			snapshot.wordIndex = currentFormat;
			saveProjectSnapshot(env.tmpDir, snapshot);
			const fallbackRuntime = new RuntimeCoordinator();
			fallbackRuntime.resetForSession();
			const fallbackDbg = vi.fn();
			await handleSessionStart(
				makeDeps(env.tmpDir, fallbackRuntime, fallbackDbg),
			);
			await vi.waitFor(
				() =>
					expect(
						fallbackDbg.mock.calls.some(([m]) =>
							String(m).includes(
								"incremental preflight selected full rebuild (file-set-churn)",
							),
						),
					).toBe(true),
				{ timeout: 5000 },
			);
			await vi.waitFor(
				() =>
					expect(
						fallbackDbg.mock.calls.some(([m]) =>
							String(m).includes("word-index: rebuilt"),
						),
					).toBe(true),
				{ timeout: 5000 },
			);
		} finally {
			env.cleanup();
			restore();
		}
	}, 15_000);
});

describe("word-index lifecycle — quick-mode cold-start warmup (#348 decision 2)", () => {
	it("the cold-start warmup pass builds and persists the index for a first (quick) session", async () => {
		const env = setupTestEnvironment("pi-lens-wordindex-warmup-");
		try {
			createTempFile(
				env.tmpDir,
				"package.json",
				JSON.stringify({ type: "module" }),
			);
			createTempFile(
				env.tmpDir,
				"src/auth.ts",
				"export function authenticateUser(id) { return id; }",
			);
			process.env.PI_LENS_WARMUP_DELAY_MS = "10";
			// Force the very first invocation to quick mode (no explicit
			// PI_LENS_STARTUP_MODE override) — mirrors a real cold start.
			delete process.env.PI_LENS_STARTUP_MODE;

			const runtime = new RuntimeCoordinator();
			runtime.resetForSession();

			await handleSessionStart(makeDeps(env.tmpDir, runtime, vi.fn()));

			// handleSessionStart returns immediately in quick mode; the warmup
			// (including the folded-in word-index refresh) fires ~10ms later.
			await vi.waitFor(
				() => {
					const snapshot = loadProjectSnapshot(env.tmpDir);
					expect(snapshot?.wordIndex).toBeDefined();
				},
				{ timeout: 5000 },
			);
		} finally {
			env.cleanup();
		}
	}, 15_000);
});

// #2471 (siblings of #2108, #2142): every `loadProjectSnapshot(` read in this
// file follows an ASYNC promotion (a background session-start task, or a
// deferred/worker persist) — a bare read right after such a build races the
// promotion. Grep guard, not a lint rule, because the shape (which reads
// count as guarded) only makes sense with this file's own known wait
// vocabulary: `vi.waitFor(...)`, the file-existence `waitForPersistedSnapshot`
// helper above, and `waitForProjectSnapshotPersistsForTests` imported from
// project-snapshot.js. This is a floor, not a proof — see the KNOWN GAP note.
describe("static guard: no bare loadProjectSnapshot read after an async build (#2471)", () => {
	it("every loadProjectSnapshot call site in this file is either inside vi.waitFor or covered by a persist-wait with no un-awaited gap since", () => {
		const selfPath = fileURLToPath(import.meta.url);
		const source = fs.readFileSync(selfPath, "utf8");
		const lines = source.split("\n");
		const CALL_RE = /\bloadProjectSnapshot\(/;

		// Bracket-match every `vi.waitFor(` call to the line its matching `)`
		// closes on, so containment is real (a read many lines below an
		// unrelated, already-closed vi.waitFor must NOT count as guarded — the
		// false negative that let a first version of this guard pass a
		// deliberately-reverted bare read in review).
		type Span = { startLine: number; endLine: number };
		const waitForSpans: Span[] = [];
		const callRe = /vi\.waitFor\(/g;
		let match: RegExpExecArray | null;
		while ((match = callRe.exec(source))) {
			const openParenIdx = match.index + match[0].length - 1;
			const closeIdx = matchingCloseIndex(source, openParenIdx, "(", ")");
			if (closeIdx === -1) continue; // unbalanced — let the real read below flag it
			const startLine = source.slice(0, match.index).split("\n").length - 1;
			const endLine = source.slice(0, closeIdx).split("\n").length - 1;
			waitForSpans.push({ startLine, endLine });
		}

		const PERSIST_WAIT_RE =
			/\b(waitForPersistedSnapshot|waitForProjectSnapshotPersistsForTests)\(/;
		// Not a real call: this describe/it title talks ABOUT the symbol in
		// prose without ever invoking it.
		const SELF_TITLE_RE = /^\s*(describe|it)\(/;

		const unguarded: number[] = [];
		lines.forEach((line, idx) => {
			const trimmed = line.trim();
			if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
			if (trimmed === "loadProjectSnapshot,") return; // the bare import specifier
			if (SELF_TITLE_RE.test(line)) return;
			if (!CALL_RE.test(line)) return;

			const insideWaitFor = waitForSpans.some(
				(span) => idx >= span.startLine && idx <= span.endLine,
			);
			if (insideWaitFor) return;

			// Find the nearest PRECEDING persist-wait call (anywhere above, not
			// just the literal previous line — synchronous statements in between,
			// like building an in-memory fixture, don't reopen the race). Then
			// require no NEW `await` between that wait and this read: an
			// intervening await is a fresh async gap this specific wait never
			// covered, so it needs its own wait, not credit for an earlier one.
			let waitLine = -1;
			for (let i = idx - 1; i >= 0; i -= 1) {
				if (PERSIST_WAIT_RE.test(lines[i])) {
					waitLine = i;
					break;
				}
			}
			if (waitLine === -1) {
				unguarded.push(idx + 1); // 1-based, matches editor/CI line numbers
				return;
			}
			const gapHasNewAwait = lines
				.slice(waitLine + 1, idx)
				.some((gapLine) => /\bawait\b/.test(gapLine));
			if (gapHasNewAwait) unguarded.push(idx + 1);
		});
		// KNOWN GAP: this recognizes exactly two shapes — containment inside a
		// bracket-matched `vi.waitFor(...)`, and a nearest-preceding persist-wait
		// call with no un-awaited gap since. A guarded read reached through some
		// OTHER control-flow (e.g. a not-yet-invented helper function, or a
		// non-await async primitive like `.then()`) would false-positive as
		// unguarded — a human reviewer, not a silent pass, is the backstop for
		// that direction. The guard's job is to fail LOUDLY the shape
		// #2108/#2142/#2471 all were: a bare read on the very next statement
		// after an async build resolves, with nothing snapshot-specific waited
		// for since.
		expect(unguarded).toEqual([]);
	});
});
