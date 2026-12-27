// flake-shape: service-double — #6236 acceptance requires a fake WorkspaceSweepHost driving WorkspaceSweep with no real server
/**
 * #6236: drives `WorkspaceSweep` directly through a fake `WorkspaceSweepHost`
 * with no real language server and no `LSPService` instance.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unchangedStamp } from "../../support/unchanged-cache-context.js";
import type {
	LSPClientInfo,
	LSPDiagnostic,
} from "../../../clients/lsp/client.js";
import type { SpawnedServer } from "../../../clients/lsp/client-registry.js";
import {
	hashDiagnosticContent,
	type TouchFileResult,
} from "../../../clients/lsp/diagnostic-binding.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import {
	WorkspaceSweep,
	type WorkspaceSweepHost,
	type WorkspaceSweepTouchOptions,
} from "../../../clients/lsp/workspace-sweep.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { resetWorkspaceDiagnosticsCacheSession } from "../../../clients/lsp/workspace-diagnostics-session.js";
import {
	buildScopeKey,
	cacheKeyFor,
	clearWorkspaceDiagnosticsCache,
	loadWorkspaceDiagnosticsCache,
	saveWorkspaceDiagnosticsCache,
	WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import {
	PROJECT_SNAPSHOT_VERSION,
	saveProjectSnapshot,
} from "../../../clients/project-snapshot.js";
import {
	drainBackgroundWritesForTests,
	removeTempDirSync,
	setupTestEnvironment,
} from "../test-utils.js";

function makeFakeHost(overrides: Partial<WorkspaceSweepHost> = {}): {
	host: WorkspaceSweepHost;
	ready: Set<string>;
	cold: Set<string>;
	clients: Map<string, LSPClientInfo>;
	touchCalls: Array<{
		filePath: string;
		content: string;
		options?: WorkspaceSweepTouchOptions;
	}>;
	preOpenCalls: Array<{ key: string | undefined; filePath: string }>;
	driftCalls: number;
	announced: Array<{
		filePaths: readonly string[];
		extraFiles?: readonly string[];
	}>;
} {
	const ready = new Set<string>();
	const cold = new Set<string>();
	const clients = new Map<string, LSPClientInfo>();
	const touchCalls: Array<{
		filePath: string;
		content: string;
		options?: WorkspaceSweepTouchOptions;
	}> = [];
	const preOpenCalls: Array<{ key: string | undefined; filePath: string }> = [];
	const announced: Array<{
		filePaths: readonly string[];
		extraFiles?: readonly string[];
	}> = [];
	const state = { driftCalls: 0 };

	const host: WorkspaceSweepHost = {
		checkDestroyed: () => false,
		demonstratedReadyKeyFor: async (server: LSPServerInfo, filePath: string) =>
			`${server.id}:${path.dirname(filePath)}`,
		isDemonstratedReady: (key) => ready.has(key),
		isDemonstratedCold: (key) => cold.has(key),
		markDemonstratedCold: (key) => {
			cold.add(key);
		},
		getRegisteredClient: (key) => clients.get(key),
		touchFile: async (filePath, content, options) => {
			touchCalls.push({ filePath, content, options });
			return {
				diags: [],
				primaryAnswered: true,
				binding: {
					contentHash: hashDiagnosticContent(content),
					boundToCurrentDisk: true,
				},
			};
		},
		getClientForFile: async () => undefined,
		getClientsForFile: async () => ({ clients: [] }),
		shouldSkipNotify: () => false,
		preOpenNotify: async (key, _entry, send) => {
			preOpenCalls.push({ key, filePath: "" });
			await send();
		},
		sweepDocumentDrift: async () => {
			state.driftCalls += 1;
		},
		hasLiveClientHoldingDocument: () => false,
		serverIdsNotHoldingDocument: async () => new Set(),
		announceCreatedFiles: (filePaths, extraFiles) => {
			announced.push({ filePaths, extraFiles });
		},
		...overrides,
	};

	return {
		host,
		ready,
		cold,
		clients,
		touchCalls,
		preOpenCalls,
		get driftCalls() {
			return state.driftCalls;
		},
		announced,
	};
}

describe("WorkspaceSweep with fake WorkspaceSweepHost (#6236)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sweep-host-"));
		vi.stubEnv("PI_LENS_LSP_WARMUP_RETRY_BACKOFF_MS", "0");
		vi.stubEnv("PI_LENS_LSP_WORKSPACE_PULL", "");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		// #4909: a seeded project snapshot's body is written by a worker thread
		// after `saveProjectSnapshot` returns, so the write can still be filling
		// `.pi-lens/cache` while the root is removed (ENOTEMPTY).
		await drainBackgroundWritesForTests();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("warms a cold primary once, pre-opens through the host, returns findings, and skips warm-up on the second sweep", async () => {
		const fileA = path.join(tmpDir, "a.ts");
		const fileB = path.join(tmpDir, "b.ts");
		const contentA = "export const a: number = 'bad';\n";
		const contentB = "export const b = 1;\n";
		fs.writeFileSync(fileA, contentA, "utf8");
		fs.writeFileSync(fileB, contentB, "utf8");

		const diag: LSPDiagnostic = {
			range: {
				start: { line: 0, character: 13 },
				end: { line: 0, character: 14 },
			},
			severity: 1,
			source: "tsserver",
			message: "Type 'string' is not assignable to type 'number'.",
		};

		const openedPaths: string[] = [];
		const fakeClient = {
			notify: {
				open: vi.fn(async (filePath: string) => {
					openedPaths.push(filePath);
					return true;
				}),
			},
			getDiagnosticsVersionForPath: () => 0,
		} as unknown as LSPClientInfo;

		const fakeServer = { id: "typescript" } as LSPServerInfo;
		const fakeSpawned = {
			info: fakeServer,
			client: fakeClient,
		} as unknown as SpawnedServer;

		const ctx = makeFakeHost({
			getClientsForFile: async () => ({ clients: [fakeSpawned] }),
			touchFile: async (
				filePath,
				content,
				options,
			): Promise<TouchFileResult> => {
				ctx.touchCalls.push({ filePath, content, options });
				if (options?.source === "lsp_sweep_warmup") {
					ctx.ready.add(`typescript:${path.dirname(filePath)}`);
					return { diags: [], primaryAnswered: true };
				}
				return {
					diags: filePath === fileA ? [diag] : [],
					primaryAnswered: true,
					binding: {
						contentHash: hashDiagnosticContent(content),
						boundToCurrentDisk: true,
					},
				};
			},
		});

		const sweep = new WorkspaceSweep(ctx.host);
		let serverReadyCount = 0;
		const first = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [fileA, fileB],
			onServerReady: () => {
				serverReadyCount += 1;
			},
		});

		expect(serverReadyCount).toBe(1);
		expect(openedPaths).toEqual([fileA, fileB]);
		expect(ctx.preOpenCalls).toHaveLength(2);
		expect(ctx.driftCalls).toBe(1);
		expect(ctx.announced).toHaveLength(1);
		expect(ctx.touchCalls.map((c) => c.options?.source)).toEqual([
			"lsp_sweep_warmup",
			"lens_diagnostics_full",
			"lens_diagnostics_full",
		]);
		const firstByFile = new Map(first.map((r) => [r.filePath, r]));
		expect(firstByFile.get(fileA)?.count).toBe(1);
		expect(firstByFile.get(fileA)?.diagnostics[0]?.message).toBe(diag.message);
		expect(firstByFile.get(fileA)?.timedOut).toBeUndefined();
		expect(firstByFile.get(fileB)?.count).toBe(0);

		// Second sweep: server is already warm, so no second warm-up runs.
		const touchCountBefore = ctx.touchCalls.length;
		const second = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [fileA, fileB],
		});
		const secondTouches = ctx.touchCalls.slice(touchCountBefore);
		expect(
			secondTouches.some((c) => c.options?.source === "lsp_sweep_warmup"),
		).toBe(false);
		expect(second).toHaveLength(2);
		const secondByFile = new Map(second.map((r) => [r.filePath, r]));
		expect(secondByFile.get(fileA)?.count).toBe(1);
		expect(secondByFile.get(fileB)?.count).toBe(0);
	});

	it("never serves or stores a cached answer for a mayBeStale file (#6637)", async () => {
		const file = path.join(tmpDir, "stale.ts");
		fs.writeFileSync(file, "export const stale = 1;\n", "utf8");
		const fakeClient = {
			notify: { open: vi.fn(async () => true) },
			getDiagnosticsVersionForPath: () => 0,
		} as unknown as LSPClientInfo;
		const fakeSpawned = {
			info: { id: "typescript" } as LSPServerInfo,
			client: fakeClient,
		} as unknown as SpawnedServer;
		const ctx = makeFakeHost({
			getClientsForFile: async () => ({ clients: [fakeSpawned] }),
			touchFile: async (filePath, content, options) => {
				ctx.touchCalls.push({ filePath, content, options });
				if (options?.source === "lsp_sweep_warmup") {
					ctx.ready.add(`typescript:${path.dirname(filePath)}`);
					return { diags: [], primaryAnswered: true };
				}
				return {
					diags: [],
					primaryAnswered: true,
					binding: {
						contentHash: hashDiagnosticContent(content),
						boundToCurrentDisk: true,
					},
				};
			},
		});
		const st = fs.statSync(file);
		saveProjectSnapshot(tmpDir, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: tmpDir,
			generatedAt: new Date().toISOString(),
			seq: 0,
			files: {
				[file]: {
					path: file,
					mtimeMs: st.mtimeMs,
					size: st.size,
					imports: [],
					lastSeq: 0,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
		const stamp = unchangedStamp(tmpDir);
		const sweep = new WorkspaceSweep(ctx.host);
		const first = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [file],
			diskStamp: stamp,
		});
		expect(first[0]?.timedOut).toBeUndefined();
		const cached =
			loadWorkspaceDiagnosticsCache(tmpDir)?.entries[cacheKeyFor(file)];
		expect(cached).toBeDefined();
		const touches = ctx.touchCalls.length;
		const second = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [file],
			diskStamp: stamp,
			mayBeStale: (filePath) => filePath === file,
		});
		expect(ctx.touchCalls.length).toBeGreaterThan(touches);
		expect(second[0]?.timedOut).toBe(true);
		expect(second[0]?.unconfirmedReason).toBe("stale_risk");
		expect(second[0]?.staleRisk).toBe(true);
		expect(
			loadWorkspaceDiagnosticsCache(tmpDir)?.entries[cacheKeyFor(file)]
				?.scannedAt,
		).toBe(cached?.scannedAt);
	});

	it("retries failed warm-up once, caches cold, and skips the group as unconfirmed", async () => {
		const fileA = path.join(tmpDir, "cold.ts");
		fs.writeFileSync(fileA, "export const x = 1;\n", "utf8");

		const ctx = makeFakeHost({
			touchFile: async (filePath, content, options) => {
				ctx.touchCalls.push({ filePath, content, options });
				return { diags: [], inconclusive: true, primaryAnswered: false };
			},
		});

		const sweep = new WorkspaceSweep(ctx.host);
		const results = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [fileA],
		});

		// Attempt 1 + retry attempt 2; never reaches per-file touch.
		expect(ctx.touchCalls.map((c) => c.options?.warmupAttempt)).toEqual([1, 2]);
		expect(results).toHaveLength(1);
		expect(results[0]?.timedOut).toBe(true);
		expect(results[0]?.skippedWarmupFailure).toBe(true);
		expect(results[0]?.unconfirmedReason).toBe("primary_unavailable");
		expect(ctx.cold.has(`typescript:${tmpDir}`)).toBe(true);

		// Subsequent warm-up hits negative cache without calling touchFile.
		const cached = await sweep.ensureWarmForSweep(fileA);
		expect(cached.performedWarmup).toBe(false);
		expect(cached.skippedFromCache).toBe(true);
		expect(cached.failedServerIds).toContain("typescript");
		expect(ctx.touchCalls).toHaveLength(2);
	});

	it("marks remaining files service_destroyed when host reports destroyed mid-sweep", async () => {
		const fileA = path.join(tmpDir, "a.ts");
		const fileB = path.join(tmpDir, "b.ts");
		fs.writeFileSync(fileA, "export const a = 1;\n", "utf8");
		fs.writeFileSync(fileB, "export const b = 2;\n", "utf8");

		let destroyed = false;
		const ctx = makeFakeHost({
			checkDestroyed: () => destroyed,
			touchFile: async (filePath, content, options) => {
				ctx.touchCalls.push({ filePath, content, options });
				if (filePath === fileA) {
					destroyed = true;
				}
				return {
					diags: [],
					primaryAnswered: true,
					binding: {
						contentHash: hashDiagnosticContent(content),
						boundToCurrentDisk: true,
					},
				};
			},
		});
		ctx.ready.add(`typescript:${tmpDir}`);

		const sweep = new WorkspaceSweep(ctx.host);
		const results = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [fileA, fileB],
		});

		const byFile = new Map(results.map((r) => [r.filePath, r]));
		expect(byFile.get(fileA)?.timedOut).toBeUndefined();
		expect(byFile.get(fileB)?.timedOut).toBe(true);
		expect(byFile.get(fileB)?.unconfirmedReason).toBe("service_destroyed");
	});

	it("skips redundant pre-open when host reports held bytes with a published answer", async () => {
		const fileA = path.join(tmpDir, "held.ts");
		fs.writeFileSync(fileA, "export const held = 1;\n", "utf8");

		const openFn = vi.fn(async () => true);
		const fakeClient = {
			notify: { open: openFn },
			getDiagnosticsVersionForPath: () => 2,
		} as unknown as LSPClientInfo;
		const fakeSpawned = {
			info: { id: "typescript" } as LSPServerInfo,
			client: fakeClient,
		} as unknown as SpawnedServer;

		const ctx = makeFakeHost({
			getClientsForFile: async () => ({ clients: [fakeSpawned] }),
			shouldSkipNotify: () => true,
		});
		ctx.ready.add(`typescript:${tmpDir}`);

		const sweep = new WorkspaceSweep(ctx.host);
		await sweep.runWorkspaceDiagnostics(tmpDir, { files: [fileA] });

		expect(openFn).not.toHaveBeenCalled();
		expect(ctx.preOpenCalls).toHaveLength(0);
	});

	it("records the cache entry under the scope its touch used (#6418)", async () => {
		const env = setupTestEnvironment("pi-lens-sweep-scope-6418-");
		const dir = fs.realpathSync(env.tmpDir);
		const fileA = path.join(dir, "a.ts");
		fs.writeFileSync(fileA, "export const a = 1;\n", "utf8");
		clearWorkspaceDiagnosticsCache(dir);
		let switchedOff = true;
		const ctx = makeFakeHost({
			touchFile: async (filePath, content, options) => {
				ctx.touchCalls.push({ filePath, content, options });
				if (options?.source === "lsp_sweep_warmup") {
					ctx.ready.add(`typescript:${path.dirname(filePath)}`);
					return { diags: [], primaryAnswered: true };
				}
				// A project switch flips after the touch computes its exclusions.
				switchedOff = false;
				return {
					diags: [],
					primaryAnswered: true,
					binding: {
						contentHash: hashDiagnosticContent(content),
						boundToCurrentDisk: true,
					},
				};
			},
		});
		try {
			const sweep = new WorkspaceSweep(ctx.host);
			await sweep.runWorkspaceDiagnostics(dir, {
				files: [fileA],
				excludeServerIdsForFile: () => new Set(switchedOff ? ["ast-grep"] : []),
			});
			const entry =
				loadWorkspaceDiagnosticsCache(dir)?.entries[cacheKeyFor(fileA)];
			expect(entry?.scopeKey).toBe(
				buildScopeKey("all", ["opengrep", "ast-grep"]),
			);
		} finally {
			clearWorkspaceDiagnosticsCache(dir);
			removeTempDirSync(dir);
		}
	});

	it("uses the workspace/diagnostic pull fast path when enabled and supported", async () => {
		vi.stubEnv("PI_LENS_LSP_WORKSPACE_PULL", "1");
		const fileA = path.join(tmpDir, "pull.toml");
		const contentA = 'name = "demo"\n';
		fs.writeFileSync(fileA, contentA, "utf8");

		const pullDiag: LSPDiagnostic = {
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 6 },
			},
			severity: 1,
			source: "taplo",
			message: "Pull finding",
		};
		const pullClient = {
			getWorkspaceDiagnosticsSupport: () => ({ workspaceDiagnostics: true }),
			requestWorkspaceDiagnostics: vi.fn(async () => [
				{
					filePath: fileA,
					diagnostics: [pullDiag],
					contentHash: hashDiagnosticContent(contentA),
				},
			]),
		} as unknown as LSPClientInfo;
		const fakeSpawned = {
			info: { id: "taplo" } as LSPServerInfo,
			client: pullClient,
		} as unknown as SpawnedServer;

		const ctx = makeFakeHost({
			getClientForFile: async () => fakeSpawned,
		});

		const sweep = new WorkspaceSweep(ctx.host);
		const results = await sweep.runWorkspaceDiagnostics(tmpDir, {
			files: [fileA],
		});

		expect(ctx.touchCalls).toHaveLength(0);
		expect(results).toHaveLength(1);
		expect(results[0]?.count).toBe(1);
		expect(results[0]?.diagnostics[0]?.message).toBe("Pull finding");
		expect(results[0]?.timedOut).toBe(false);
	});

	it("keeps a pull-answered cached clean row under its superseded scope key (#6418)", async () => {
		vi.stubEnv("PI_LENS_LSP_WORKSPACE_PULL", "1");
		const env = setupTestEnvironment("pi-lens-sweep-pull-scope-6418-");
		const dir = fs.realpathSync(env.tmpDir);
		const { _setServersForFileForTests, resetLSPConfigStateForTests } =
			await import("../../../clients/lsp/config.js");
		try {
			const pullFile = path.join(dir, "pull.toml");
			const cachedFile = path.join(dir, "cached.ts");
			const pullContent = 'name = "demo"\n';
			const cachedContent = "export const x = 1;\n";
			fs.writeFileSync(pullFile, pullContent, "utf8");
			fs.writeFileSync(cachedFile, cachedContent, "utf8");
			clearWorkspaceDiagnosticsCache(dir);
			const oldKey = buildScopeKey("all", ["opengrep", "ast-grep"]);
			const newKey = buildScopeKey("all", ["opengrep"]);
			const st = fs.statSync(cachedFile);
			resetLSPConfigStateForTests();
			const selectServers = (filePath: string) =>
				filePath === pullFile
					? [
							{
								id: "taplo",
								name: "taplo",
								role: "language",
								idleEviction: "resident",
								extensions: [".toml"],
								root: async () => dir,
								spawn: async () => ({ process: {}, source: "test" }),
							},
						]
					: [];
			_setServersForFileForTests(selectServers as never);
			const { saveProjectSnapshot, PROJECT_SNAPSHOT_VERSION } =
				await import("../../../clients/project-snapshot.js");
			saveProjectSnapshot(dir, {
				version: PROJECT_SNAPSHOT_VERSION,
				projectRoot: dir,
				generatedAt: new Date().toISOString(),
				seq: 0,
				files: {
					[cachedFile]: {
						path: cachedFile,
						mtimeMs: st.mtimeMs,
						size: st.size,
						imports: [],
						lastSeq: 0,
					},
				},
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
			});
			const { createWorkspaceDiagnosticsCacheContext } =
				await import("../../../clients/lsp/workspace-diagnostics-cache.js");
			const seed = createWorkspaceDiagnosticsCacheContext(
				dir,
				unchangedStamp(dir),
			);
			seed.record(
				cachedFile,
				oldKey,
				[],
				st.mtimeMs,
				hashDiagnosticContent(cachedContent),
				st.size,
				Date.now(),
			);
			seed.persist();
			let switchedOff = true;
			const pullClient = {
				getWorkspaceDiagnosticsSupport: () => ({
					workspaceDiagnostics: true,
				}),
				requestWorkspaceDiagnostics: async () => {
					switchedOff = false;
					return [
						{
							filePath: cachedFile,
							diagnostics: [],
							contentHash: hashDiagnosticContent(cachedContent),
						},
					];
				},
			};
			const fakeSpawned = {
				info: { id: "taplo" } as LSPServerInfo,
				client: pullClient as unknown as LSPClientInfo,
			} as unknown as SpawnedServer;
			const ctx = makeFakeHost({
				getClientForFile: async (filePath) =>
					filePath === pullFile ? fakeSpawned : undefined,
			});
			const sweep = new WorkspaceSweep(ctx.host);
			const results = await sweep.runWorkspaceDiagnostics(dir, {
				files: [pullFile, cachedFile],
				diskStamp: unchangedStamp(dir),
				excludeServerIdsForFile: () => new Set(switchedOff ? ["ast-grep"] : []),
			});
			const entry =
				loadWorkspaceDiagnosticsCache(dir)?.entries[cacheKeyFor(cachedFile)];
			expect(entry?.scopeKey).toBe(oldKey);
			expect(entry?.scopeKey).not.toBe(newKey);
			expect(
				results.map((result) => path.basename(result.filePath)).sort(),
			).toEqual(["cached.ts", "pull.toml"]);
		} finally {
			resetLSPConfigStateForTests();
			clearWorkspaceDiagnosticsCache(dir);
			removeTempDirSync(dir);
		}
	});
	describe("primary-only workspace pull keeps cached auxiliary findings (#6434)", () => {
		const SWEEP_SCOPE = buildScopeKey("all", ["opengrep"]);

		function makeSweepServer(id: string, role?: "auxiliary"): LSPServerInfo {
			return {
				id,
				name: id,
				...(role === undefined ? {} : { role }),
				extensions: [".ts"],
				idleEviction: "resident",
				root: async () => "",
				spawn: async () => ({ process: {}, source: "test" }),
			} as unknown as LSPServerInfo;
		}

		beforeEach(() => {
			vi.stubEnv("PI_LENS_LSP_WORKSPACE_PULL", "1");
			resetWorkspaceDiagnosticsCacheSession(Date.now());
		});

		afterEach(() => {
			resetLSPConfigStateForTests();
			resetWorkspaceDiagnosticsCacheSession();
		});

		function seedCache(
			b: string,
			diagnostics: LSPDiagnostic[],
			extraFiles: string[] = [],
		): void {
			fs.mkdirSync(path.join(tmpDir, ".pi-lens"), { recursive: true });
			saveWorkspaceDiagnosticsCache(tmpDir, {
				version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
				entries: {
					[cacheKeyFor(b)]: {
						diagnostics,
						count: diagnostics.length,
						mtimeMs: fs.statSync(b).mtimeMs,
						sizeBytes: fs.statSync(b).size,
						scannedAt: Date.now(),
						scopeKey: SWEEP_SCOPE,
						diskStamp: "unchanged",
					},
				},
			});
			saveProjectSnapshot(tmpDir, {
				version: PROJECT_SNAPSHOT_VERSION,
				projectRoot: tmpDir,
				generatedAt: new Date().toISOString(),
				seq: 1,
				files: Object.fromEntries(
					[b, ...extraFiles].map((filePath) => [
						cacheKeyFor(filePath),
						{
							path: cacheKeyFor(filePath),
							mtimeMs: fs.statSync(filePath).mtimeMs,
							size: fs.statSync(filePath).size,
							imports: [],
							lastSeq: 1,
						},
					]),
				),
				symbols: {},
				reverseDeps: {},
				cachedExports: [],
			});
		}

		function sweepWithPrimaryPull(
			a: string,
			b: string,
			options: {
				touchFile?: WorkspaceSweepHost["touchFile"];
				onGetClientForFile?: () => void;
			} = {},
		) {
			const tsServer = makeSweepServer("typescript");
			const astGrepServer = makeSweepServer("ast-grep", "auxiliary");
			_setServersForFileForTests((filePath) => {
				if (path.basename(filePath) === "a.ts") return [tsServer];
				if (path.basename(filePath) === "b.ts")
					return [tsServer, astGrepServer];
				return [];
			});
			const aContent = fs.readFileSync(a, "utf8");
			const bContent = fs.readFileSync(b, "utf8");
			const pullClient = Object.assign(
				{
					getWorkspaceDiagnosticsSupport: () => ({
						workspaceDiagnostics: true,
					}),
					requestWorkspaceDiagnostics: vi.fn(async () => [
						{
							filePath: a,
							diagnostics: [],
							contentHash: hashDiagnosticContent(aContent),
						},
						{
							filePath: b,
							diagnostics: [],
							contentHash: hashDiagnosticContent(bContent),
						},
					]),
				},
				{ serverId: "typescript" },
			) as unknown as LSPClientInfo;
			const spawned = {
				info: tsServer,
				client: pullClient,
			} as unknown as SpawnedServer;
			const ctx = makeFakeHost({
				getClientForFile: async () => {
					options.onGetClientForFile?.();
					return spawned;
				},
				touchFile:
					options.touchFile ??
					(async () => {
						throw new Error(
							"a primary-only pull must not fall back to touchFile",
						);
					}),
			});
			return new WorkspaceSweep(ctx.host).runWorkspaceDiagnostics(tmpDir, {
				files: [a, b],
				diskStamp: unchangedStamp(tmpDir),
			});
		}

		it("keeps a cached auxiliary finding when a primary-only group's pull names the file clean", async () => {
			const a = path.join(tmpDir, "a.ts");
			const b = path.join(tmpDir, "b.ts");
			fs.writeFileSync(a, "export const a = 1;\n");
			fs.writeFileSync(b, "export const b = 2;\n");
			seedCache(b, [
				{
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					severity: 2,
					code: "no-unused",
					source: "ast-grep",
					serverId: "ast-grep",
					message: "unused value",
				},
			]);

			const results = await sweepWithPrimaryPull(a, b);

			const entry =
				loadWorkspaceDiagnosticsCache(tmpDir)?.entries[cacheKeyFor(b)];
			expect(entry?.diagnostics.map((d) => d.serverId)).toEqual(["ast-grep"]);
			const forB = results.filter(
				(result) => cacheKeyFor(result.filePath) === cacheKeyFor(b),
			);
			expect(forB).toHaveLength(1);
			expect(forB[0]?.diagnostics.map((d) => d.serverId)).toEqual(["ast-grep"]);
		});

		it("clears a cached finding from the server the pull ran and drops its stale entry", async () => {
			const a = path.join(tmpDir, "a.ts");
			const b = path.join(tmpDir, "b.ts");
			fs.writeFileSync(a, "export const a = 1;\n");
			fs.writeFileSync(b, "export const b = 2;\n");
			seedCache(
				b,
				[
					{
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
						severity: 1,
						code: 2339,
						source: "typescript",
						serverId: "typescript",
						message: "stale type error",
					},
				],
				[a],
			);
			const touched: string[] = [];
			const options = {
				touchFile: async (filePath: string, content: string) => {
					touched.push(filePath);
					return {
						diags: [],
						primaryAnswered: true,
						binding: {
							contentHash: hashDiagnosticContent(content),
							boundToCurrentDisk: true,
						},
					};
				},
			};

			const results = await sweepWithPrimaryPull(a, b, options);

			expect(
				loadWorkspaceDiagnosticsCache(tmpDir)?.entries[cacheKeyFor(b)],
			).toBeUndefined();
			const forB = results.filter(
				(result) => cacheKeyFor(result.filePath) === cacheKeyFor(b),
			);
			expect(forB).toHaveLength(1);
			expect(forB[0]?.count).toBe(0);

			touched.length = 0;
			await sweepWithPrimaryPull(a, b, options);
			expect(touched).toContain(b);
		});

		it("keeps a clean cached extraClean entry on the sweep all-scope replay without a second-sweep touch", async () => {
			const a = path.join(tmpDir, "a.ts");
			const b = path.join(tmpDir, "b.ts");
			fs.writeFileSync(a, "export const a = 1;\n");
			fs.writeFileSync(b, "export const b = 2;\n");
			seedCache(b, [], [a]);
			const touched: string[] = [];
			let clientRequests = 0;
			const options = {
				touchFile: async (filePath: string, content: string) => {
					touched.push(filePath);
					return {
						diags: [],
						primaryAnswered: true,
						binding: {
							contentHash: hashDiagnosticContent(content),
							boundToCurrentDisk: true,
						},
					};
				},
				onGetClientForFile: () => {
					clientRequests += 1;
				},
			};

			const results = await sweepWithPrimaryPull(a, b, options);

			const entry =
				loadWorkspaceDiagnosticsCache(tmpDir)?.entries[cacheKeyFor(b)];
			expect(entry?.scopeKey).toBe(SWEEP_SCOPE);
			const forB = results.filter(
				(result) => cacheKeyFor(result.filePath) === cacheKeyFor(b),
			);
			expect(forB).toHaveLength(1);
			expect(forB[0]?.count).toBe(0);

			touched.length = 0;
			clientRequests = 0;
			const second = await sweepWithPrimaryPull(a, b, options);
			expect(touched).toEqual([]);
			expect(clientRequests).toBe(0);
			const secondForB = second.filter(
				(result) => cacheKeyFor(result.filePath) === cacheKeyFor(b),
			);
			expect(secondForB).toHaveLength(1);
			expect(secondForB[0]?.count).toBe(0);
		});
	});
});
