// flake-shape: raw-timer-wait — the production touch seam's fake client waits on setTimeout; fake timers drive every wait, and assertions compare stored state, never elapsed time
// flake-shape: in-process-mock — the parity table interposes on the in-process widget, warm-attach, latency and project-diagnostic seams to observe what each reader stores; no spawned process or host boundary carries them
// flake-shape: service-double — the fake LSP client is the subject of the skipped-versus-timed-out wait, so it cannot be a process-boundary double

/**
 * #6175 round 5: a declared no-diagnostics primary skips the wait but produces
 * the same internal outcome a timed-out primary produces on master. Only the
 * wording field (`primaryNoDiagnostics`) and the wait time differ.
 *
 * This one table drives the production touch seam twice (a server without the
 * declaration that times out, and the same server with the declaration whose
 * wait is skipped) and compares every reader of the touch result named by the
 * reader sweep: the actionable-warnings snapshot, the dispatch merge, the
 * lsp_diagnostics probe cache, the workspace sweep cache, the widget store,
 * covered sources, lens_diagnostics mode=full, warm attach and MCP.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "../test-utils.js";
import { makeLspServiceDouble } from "../../support/lsp-service-double.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import { clearCoverageNoticeState } from "../../../clients/dispatch/dispatcher.js";
import {
	cacheKeyFor,
	loadWorkspaceDiagnosticsCache,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { resetProjectLensConfigCache } from "../../../clients/project-lens-config.js";

const hoisted = vi.hoisted(() => ({
	createLSPClient: vi.fn(),
	getServersForFileWithConfig: vi.fn(),
	logLatency: vi.fn(),
	reconcileScanDiagnostics: vi.fn((..._args: unknown[]) => true),
	reconcileCorrelatedScanDiagnostics: vi.fn((..._args: unknown[]) => undefined),
	warmAttached: false,
	tryWarmAttachedDiagnostics: vi.fn((..._args: unknown[]) => undefined),
	fetchFreshProjectDiagnostics: vi.fn(),
	scanProjectDiagnostics: vi.fn(),
	loadProjectDiagnosticsSnapshot: vi.fn(),
	loadProjectDiagnosticsDeltaReport: vi.fn(),
	hasOutdatedProjectDiagnosticsSnapshot: vi.fn(),
}));

vi.mock("../../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../clients/latency-logger.js")
	>()),
	logLatency: hoisted.logLatency,
}));

vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient: hoisted.createLSPClient,
}));

vi.mock("../../../clients/warm-attach.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/warm-attach.js")>()),
	isWarmAttached: () => hoisted.warmAttached,
	tryWarmAttachedDiagnostics: (...args: unknown[]) =>
		hoisted.tryWarmAttachedDiagnostics(...args),
}));

vi.mock("../../../clients/widget-state.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../clients/widget-state.js")>();
	return {
		...actual,
		getFileDiagnosticSummaries: () => [],
		reconcileStaleWidgetFiles: async () => 0,
		reconcileStaleWidgetDependencyBlockers: async () => 0,
		retireWidgetCitedRows: () => 0,
		reconcileScanDiagnostics: (...args: unknown[]) =>
			hoisted.reconcileScanDiagnostics(...args),
		reconcileCorrelatedScanDiagnostics: (...args: unknown[]) =>
			hoisted.reconcileCorrelatedScanDiagnostics(...args),
	};
});

vi.mock(
	"../../../clients/project-diagnostics/fresh-fetch.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../clients/project-diagnostics/fresh-fetch.js")
		>()),
		fetchFreshProjectDiagnostics: hoisted.fetchFreshProjectDiagnostics,
	}),
);

vi.mock("../../../clients/bootstrap.js", () => ({
	loadBootstrapClients: vi.fn().mockResolvedValue({}),
}));

vi.mock("../../../clients/project-diagnostics/scanner.js", () => ({
	scanProjectDiagnostics: hoisted.scanProjectDiagnostics,
}));

vi.mock(
	"../../../clients/project-diagnostics/cache.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../clients/project-diagnostics/cache.js")
		>()),
		loadProjectDiagnosticsSnapshot: hoisted.loadProjectDiagnosticsSnapshot,
		loadProjectDiagnosticsDeltaReport:
			hoisted.loadProjectDiagnosticsDeltaReport,
		hasOutdatedProjectDiagnosticsSnapshot:
			hoisted.hasOutdatedProjectDiagnosticsSnapshot,
		reconcileProjectDiagnosticsSnapshot: (
			snapshot: import("../../../clients/project-diagnostics/types.js").ProjectDiagnosticsSnapshot,
		) => ({ snapshot, staleDropped: 0 }),
	}),
);

const CONTENT = "export const value = 1;\n";

function hoistedReconcileCalls(): unknown[][] {
	return hoisted.reconcileScanDiagnostics.mock.calls as unknown[][];
}

function makeFakeProcess() {
	return {
		process: {
			killed: false,
			kill: vi.fn(),
			on: vi.fn(),
			removeListener: vi.fn(),
		},
		stdin: { on: vi.fn(), off: vi.fn(), write: vi.fn() },
		stdout: { on: vi.fn(), off: vi.fn(), pipe: vi.fn() },
		stderr: { on: vi.fn(), off: vi.fn() },
		pid: 999,
	};
}

function makeServer(
	id: string,
	root: string,
	role?: "auxiliary",
	declared = false,
) {
	return {
		id,
		name: id,
		extensions: [".ts"],
		idleEviction: "resident",
		...(role && { role }),
		...(declared && {
			deviations: {
				noDiagnostics: {
					rule: "REPUBLISH_ON_CHANGE" as const,
					observed: "test fixture",
					measuredIn: {
						probe: "republish-on-change" as const,
						server: "cmake-language-server 0.1.11",
						asOf: "2026-12-20",
						evidence: "test fixture",
					},
				},
			},
		}),
		root: async () => root,
		spawn: vi.fn(async () => ({ process: makeFakeProcess(), source: "test" })),
	};
}

function makeDiagnostic(message: string) {
	return {
		severity: 1 as const,
		message,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 5 },
		},
	};
}

function makeClient(
	delayMs: number,
	diags: ReturnType<typeof makeDiagnostic>[] = [],
	options: {
		serverId: string;
		root: string;
		publishOnWait?: (callIndex: number) => boolean;
		delayForWait?: (callIndex: number) => number;
	} = { serverId: "cmake", root: "" },
) {
	let version = 0;
	let waitCalls = 0;
	const stampsByPath = new Map<string, number>();
	const cache = new Map<string, { diags: unknown[]; ts: number }>();
	const bindings = new Map<string, string>();
	const deliveredContent = new Map<string, string>();
	const landWrite = (filePath: string, content: string): void => {
		cache.delete(normalizeMapKey(filePath));
		bindings.delete(filePath);
		deliveredContent.set(filePath, content);
	};
	return {
		isAlive: () => true,
		root: options.root,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({}),
		getAdvertisedCommands: () => [],
		getRawCapabilityKeys: () => [],
		getLaunchVariant: () => undefined,
		serverId: options.serverId,
		customServer: false,
		get diagnosticsVersion() {
			return version;
		},
		getDiagnosticsVersionForPath: vi.fn(
			(filePath: string) => stampsByPath.get(filePath) ?? 0,
		),
		getDiagnostics: vi.fn(
			(filePath: string) =>
				(cache.get(normalizeMapKey(filePath))?.diags ?? []) as ReturnType<
					typeof makeDiagnostic
				>[],
		),
		getAllDiagnostics: vi.fn(() => cache),
		getDiagnosticBinding: vi.fn((filePath: string) => {
			const contentHash = bindings.get(filePath);
			return contentHash === undefined ? undefined : { contentHash };
		}),
		notify: {
			announceCreated: () => undefined,
			open: vi.fn((filePath: string, content: string) => {
				landWrite(filePath, content);
				return Promise.resolve();
			}),
			change: vi.fn(async (filePath: string, content: string) => {
				landWrite(filePath, content);
			}),
			close: vi.fn(async () => {}),
		},
		pingLiveness: vi.fn().mockResolvedValue(true),
		waitForDiagnostics: vi.fn((filePath: string) => {
			waitCalls += 1;
			const callIndex = waitCalls;
			const waitDelay = options.delayForWait?.(callIndex) ?? delayMs;
			return new Promise<void>((resolve) =>
				setTimeout(() => {
					const delivered = deliveredContent.get(filePath);
					const shouldPublish =
						options.publishOnWait === undefined
							? diags.length > 0
							: options.publishOnWait(callIndex);
					if (shouldPublish && delivered !== undefined) {
						version += 1;
						stampsByPath.set(filePath, version);
						cache.set(normalizeMapKey(filePath), {
							diags,
							ts: Date.now(),
						});
						bindings.set(filePath, hashDiagnosticContent(delivered));
					}
					resolve();
				}, waitDelay),
			);
		}),
	};
}

const FINDING = makeDiagnostic("opengrep finding");

async function runBaseTouch(declared: boolean) {
	const env = setupTestEnvironment("pi-lens-6175-parity-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const { LSPService } = await import("../../../clients/lsp/index.js");
	const service = new LSPService();
	const cmake = makeClient(1500, [], {
		serverId: "cmake",
		root: env.tmpDir,
	});
	const opengrep = makeClient(10, [FINDING], {
		serverId: "opengrep",
		root: env.tmpDir,
	});
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, declared),
		makeServer("opengrep", env.tmpDir, "auxiliary"),
	]);
	hoisted.createLSPClient.mockImplementation(
		async (options: { serverId?: string }) =>
			options?.serverId === "cmake" ? cmake : opengrep,
	);
	hoisted.logLatency.mockClear();
	vi.useFakeTimers();
	try {
		await service.getClientsForFile(file);
		const touch = service.touchFile(file, CONTENT, {
			clientScope: "all",
			collectDiagnostics: true,
			diagnostics: "document",
			maxClientWaitMs: 1000,
			silent: true,
			source: "cascade",
		});
		await vi.advanceTimersByTimeAsync(8000);
		const result = await touch;
		const touchRow = hoisted.logLatency.mock.calls
			.map(([entry]) => entry)
			.find((entry) => entry?.phase === "lsp_touch_file");
		return {
			env,
			file,
			service,
			result,
			touchRow,
			cleanup: async () => {
				await service.shutdown();
				env.cleanup();
			},
		};
	} finally {
		vi.useRealTimers();
	}
}

function stripWording<T extends Record<string, unknown>>(value: T): T {
	const copy = { ...value };
	delete copy.primaryNoDiagnostics;
	return copy;
}

function normalize<T>(value: T, root: string): T {
	const roots = [...new Set([root, root.split("\\").join("/")])];
	return JSON.parse(
		JSON.stringify(value, (_key, item) =>
			typeof item === "string"
				? roots.reduce((text, one) => text.split(one).join("<root>"), item)
				: item === undefined
					? undefined
					: item,
		),
	) as T;
}

async function dispatchRunnerResult(result: Record<string, unknown>) {
	const runner = (await import("../../../clients/dispatch/runners/lsp.js"))
		.default;
	const env = setupTestEnvironment("pi-lens-6175-runner-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const service = makeLspServiceDouble({
		supportsLSP: vi.fn(() => true),
		touchFile: vi.fn(async () => result),
	});
	installLspService(service);
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, true),
		makeServer("opengrep", env.tmpDir, "auxiliary"),
	]);
	hoisted.warmAttached = false;
	hoisted.tryWarmAttachedDiagnostics.mockResolvedValue(undefined);
	const { FactStore } = await import("../../../clients/dispatch/fact-store.js");
	const ctx = {
		filePath: file,
		cwd: env.tmpDir,
		kind: "jsts",
		fileRole: "source",
		pi: { getFlag: (name: string) => name === "lens-lsp" },
		autofix: false,
		deltaMode: true,
		facts: new FactStore(),
		hasTool: async () => true,
		log: () => {},
	};
	try {
		const out = await runner.run(ctx as never);
		const record = out as unknown as Record<string, unknown>;
		return {
			result: normalize(stripWording(record), env.tmpDir),
			hasWording: record.primaryNoDiagnostics === true,
		};
	} finally {
		env.cleanup();
	}
}

async function probeCacheState(result: Record<string, unknown>) {
	const env = setupTestEnvironment("pi-lens-6175-probe-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const service = makeLspServiceDouble({
		supportsLSP: vi.fn(() => true),
		touchFile: vi.fn(async () => result),
		getDiagnosticsHealth: vi.fn(() => undefined),
		getCapabilitySnapshots: vi.fn(async () => []),
	});
	installLspService(service);
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, true),
		makeServer("opengrep", env.tmpDir, "auxiliary"),
	]);
	const { createLspDiagnosticsTool } =
		await import("../../../tools/lsp-diagnostics.js");
	try {
		await createLspDiagnosticsTool().execute(
			"parity-probe",
			{ paths: [file], severity: "all" },
			new AbortController().signal,
			null,
			{ cwd: env.tmpDir },
		);
		const entry = loadWorkspaceDiagnosticsCache(env.tmpDir)?.entries[
			cacheKeyFor(file)
		];
		return entry ?? null;
	} finally {
		env.cleanup();
	}
}

async function workspaceSweepState(result: Record<string, unknown>) {
	const env = setupTestEnvironment("pi-lens-6175-sweep-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const { LSPService } = await import("../../../clients/lsp/index.js");
	const service = new LSPService();
	vi.spyOn(service, "ensureWarmForSweep").mockResolvedValue({
		performedWarmup: false,
		failedServerIds: [],
	});
	vi.spyOn(service, "getClientsForFile").mockResolvedValue({
		clients: [],
		primarySpawnInFlight: false,
	} as never);
	vi.spyOn(service, "touchFile").mockResolvedValue(result as never);
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, true),
	]);
	hoisted.warmAttached = false;
	try {
		const [sweep] = await service.runWorkspaceDiagnostics(env.tmpDir, {
			files: [file],
		});
		const entry = loadWorkspaceDiagnosticsCache(env.tmpDir)?.entries[
			cacheKeyFor(file)
		];
		const sweepState: Record<string, unknown> = {
			...(sweep as unknown as Record<string, unknown>),
		};
		delete sweepState.observedAt;
		return {
			cacheEntry: entry ?? null,
			result: normalize(sweepState, env.tmpDir),
			stored: normalize(stripWording(sweepState), env.tmpDir),
		};
	} finally {
		await service.shutdown();
		env.cleanup();
	}
}

async function lspToolState(
	result: Record<string, unknown>,
	options: { host?: "pi" | "mcp" } = {},
) {
	const env = setupTestEnvironment("pi-lens-6175-tool-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const service = makeLspServiceDouble({
		supportsLSP: vi.fn(() => true),
		touchFile: vi.fn(async () => result),
		getDiagnosticsHealth: vi.fn(() => undefined),
		getCapabilitySnapshots: vi.fn(async () => []),
	});
	installLspService(service);
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, true),
		makeServer("opengrep", env.tmpDir, "auxiliary"),
	]);
	hoisted.reconcileScanDiagnostics.mockClear();
	const onConfirmedNoBlockers = vi.fn();
	const { createLspDiagnosticsTool } =
		await import("../../../tools/lsp-diagnostics.js");
	try {
		const out = (await createLspDiagnosticsTool(
			undefined,
			onConfirmedNoBlockers,
		).execute(
			"parity-lsp",
			{ path: file, severity: "all" },
			new AbortController().signal,
			null,
			{ cwd: env.tmpDir, ...(options.host ? { host: options.host } : {}) },
		)) as {
			content: { text: string }[];
			details?: Record<string, unknown>;
		};
		const details: Record<string, unknown> = { ...(out.details ?? {}) };
		delete details.primaryNoDiagnostics;
		delete details.answeredServerIds;
		return {
			text: out.content[0]?.text ?? "",
			details: normalize(details, env.tmpDir),
			widgetCalls: hoistedReconcileCalls().map((args) => {
				const [fileArg, diags, confirmed, , , incomplete, keep] =
					args as unknown[];
				return normalize(
					{
						file: fileArg,
						diags,
						confirmed,
						incomplete,
						keep:
							keep instanceof Set ? [...(keep as Set<unknown>)].sort() : keep,
					},
					env.tmpDir,
				);
			}),
			coveredSourcesCalls: onConfirmedNoBlockers.mock.calls.length,
		};
	} finally {
		env.cleanup();
	}
}

async function lensFullState(
	sweepResult: Record<string, unknown>,
	host: "pi" | "mcp" = "pi",
) {
	const env = setupTestEnvironment("pi-lens-6175-lens-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const { createLensDiagnosticsTool } =
		await import("../../../tools/lens-diagnostics.js");
	hoisted.reconcileScanDiagnostics.mockClear();
	const service = {
		runWorkspaceDiagnostics: vi.fn().mockResolvedValue([sweepResult]),
	};
	const cacheManager = {
		readCache: vi.fn(() => undefined),
	};
	const tool = createLensDiagnosticsTool(
		cacheManager as never,
		() => env.tmpDir,
		() => service as never,
	);
	try {
		const out = (await tool.execute(
			"parity-lens",
			{ mode: "full", severity: "all", refreshRunners: "none" },
			new AbortController().signal,
			null,
			{ cwd: env.tmpDir, host },
		)) as {
			content: { text: string }[];
			details?: Record<string, unknown>;
		};
		const details = out.details ?? {};
		return {
			text: out.content[0]?.text ?? "",
			details: normalize(
				{
					mode: details.mode,
					clean: details.clean,
					lspFilesConfirmed: details.lspFilesConfirmed,
					lspFilesUnconfirmed: details.lspFilesUnconfirmed,
					lspFilesPartiallyCovered: details.lspFilesPartiallyCovered,
					unconfirmedLspFiles: details.unconfirmedLspFiles,
					unconfirmedLspServerIds: details.unconfirmedLspServerIds,
				},
				env.tmpDir,
			),
			widgetCalls: hoisted.reconcileScanDiagnostics.mock.calls.length,
		};
	} finally {
		env.cleanup();
	}
}

async function warmAttachState(result: Record<string, unknown>) {
	const env = setupTestEnvironment("pi-lens-6175-warm-");
	const file = path.join(env.tmpDir, "main.ts");
	fs.writeFileSync(file, CONTENT);
	const { _serveWarmRequestForTests } =
		await import("../../../clients/warm-attach.js");
	const { contentHash, WARM_DIAGNOSTICS_SCHEMA_VERSION } =
		await import("../../../clients/mcp/ipc.js");
	const service = makeLspServiceDouble({
		supportsLSP: vi.fn(() => true),
		touchFile: vi.fn(async () => result),
		getCapabilitySnapshots: vi.fn(async () => []),
	});
	installLspService(service);
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, true),
		makeServer("opengrep", env.tmpDir, "auxiliary"),
	]);
	try {
		const response = await _serveWarmRequestForTests({
			route: "diagnostics",
			version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
			cwd: env.tmpDir,
			file,
			content: CONTENT,
			contentHash: contentHash(CONTENT),
			deadlineAt: Date.now() + 10_000,
			auxiliaryServerIds: ["opengrep"],
		});
		const dto = response.result as Record<string, unknown> | undefined;
		if (!dto) return { error: response.error };
		const copy = { ...dto };
		delete copy.servedAt;
		return {
			dto: normalize(stripWording(copy), env.tmpDir),
			hasWording: dto.primaryNoDiagnostics === true,
		};
	} finally {
		env.cleanup();
	}
}

async function snapshotState(declared: boolean) {
	const env = setupTestEnvironment("pi-lens-6175-snapshot-");
	const file = path.join(env.tmpDir, "main.ts");
	const oldContent = CONTENT;
	const newContent = "export const value = 2;\n";
	fs.writeFileSync(file, oldContent);
	const { LSPService } = await import("../../../clients/lsp/index.js");
	const service = new LSPService();
	const prior = makeDiagnostic("prior primary finding");
	const primary = makeClient(10, [prior], {
		serverId: "cmake",
		root: env.tmpDir,
		publishOnWait: (callIndex) => callIndex === 1,
		delayForWait: (callIndex) => (callIndex === 1 ? 10 : 1500),
	});
	hoisted.getServersForFileWithConfig.mockReturnValue([
		makeServer("cmake", env.tmpDir, undefined, false),
	]);
	hoisted.createLSPClient.mockImplementation(async () => primary);
	hoisted.logLatency.mockClear();
	vi.useFakeTimers();
	try {
		await service.getClientsForFile(file);
		const first = service.touchFile(file, oldContent, {
			clientScope: "primary",
			collectDiagnostics: true,
			diagnostics: "document",
			maxClientWaitMs: 1000,
			source: "cascade",
		});
		await vi.advanceTimersByTimeAsync(8000);
		await first;
		const primed = service.getLastKnownDiagnostics(
			file,
			hashDiagnosticContent(oldContent),
		);
		// Second touch: the declaration is now in effect for the skipped side;
		// the client publishes nothing this time.
		hoisted.getServersForFileWithConfig.mockReturnValue([
			makeServer("cmake", env.tmpDir ?? env.tmpDir, undefined, declared),
		]);
		fs.writeFileSync(file, newContent);
		const second = service.touchFile(file, newContent, {
			clientScope: "primary",
			collectDiagnostics: true,
			diagnostics: "document",
			maxClientWaitMs: 1000,
			source: "cascade",
		});
		await vi.advanceTimersByTimeAsync(8000);
		await second;
		return {
			primed: primed?.map((d) => d.message) ?? null,
			latest:
				service.getLastKnownDiagnostics(file)?.map((d) => d.message) ?? null,
			byOldHash:
				service
					.getLastKnownDiagnostics(file, hashDiagnosticContent(oldContent))
					?.map((d) => d.message) ?? null,
			byNewHash:
				service
					.getLastKnownDiagnostics(file, hashDiagnosticContent(newContent))
					?.map((d) => d.message) ?? null,
		};
	} finally {
		vi.useRealTimers();
		await service.shutdown();
		env.cleanup();
	}
}

describe("#6175 skipped wait matches a timed-out primary across readers", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
		hoisted.createLSPClient.mockReset();
		hoisted.getServersForFileWithConfig.mockReset();
		hoisted.logLatency.mockReset();
		hoisted.reconcileScanDiagnostics.mockReset().mockReturnValue(true);
		hoisted.reconcileCorrelatedScanDiagnostics.mockReset();
		hoisted.tryWarmAttachedDiagnostics.mockReset();
		hoisted.fetchFreshProjectDiagnostics.mockReset().mockResolvedValue({
			diagnostics: [],
			runners: [],
			analyzed: [],
			cold: [],
			timings: {},
		});
		hoisted.scanProjectDiagnostics.mockReset();
		hoisted.loadProjectDiagnosticsSnapshot.mockReset();
		hoisted.loadProjectDiagnosticsDeltaReport.mockReset();
		hoisted.hasOutdatedProjectDiagnosticsSnapshot.mockReset();
		resetProjectLensConfigCache();
		clearCoverageNoticeState();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			hoisted.getServersForFileWithConfig,
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("every reader stores the same state for a timed-out primary and a skipped primary", async () => {
		const timedOut = await runBaseTouch(false);
		const skipped = await runBaseTouch(true);
		try {
			// Reader 1: the actionable-warnings snapshot (getLastKnownDiagnostics).
			const snapshotTimedOut = await snapshotState(false);
			const snapshotSkipped = await snapshotState(true);
			expect(snapshotSkipped).toEqual(snapshotTimedOut);
			expect(snapshotSkipped.primed).toEqual(["prior primary finding"]);
			expect(snapshotSkipped.latest).toEqual(["prior primary finding"]);
			expect(snapshotSkipped.byOldHash).toEqual(["prior primary finding"]);

			// The production touch outcomes differ only by the wording field.
			expect(skipped.result?.primaryNoDiagnostics).toBe(true);
			expect(timedOut.result?.primaryNoDiagnostics).toBeUndefined();
			expect(stripWording(skipped.result as never)).toEqual(
				stripWording(timedOut.result as never),
			);
			expect(timedOut.touchRow?.metadata).not.toHaveProperty(
				"noDiagnosticsServerIds",
			);
			expect(skipped.touchRow?.metadata).toMatchObject({
				noDiagnosticsServerIds: ["cmake"],
			});
			expect(skipped.touchRow?.durationMs ?? 0).toBeLessThan(
				timedOut.touchRow?.durationMs ?? 0,
			);

			// Reader 2: the dispatch merge (lsp runner).
			const runnerTimedOut = await dispatchRunnerResult(
				timedOut.result as unknown as Record<string, unknown>,
			);
			const runnerSkipped = await dispatchRunnerResult(
				skipped.result as unknown as Record<string, unknown>,
			);
			expect(runnerSkipped.result).toEqual(runnerTimedOut.result);
			expect(runnerSkipped.hasWording).toBe(true);
			expect(runnerTimedOut.hasWording).toBe(false);

			// Reader 3: the lsp_diagnostics probe cache.
			expect(
				await probeCacheState(
					skipped.result as unknown as Record<string, unknown>,
				),
			).toEqual(
				await probeCacheState(
					timedOut.result as unknown as Record<string, unknown>,
				),
			);

			// Reader 4: the workspace sweep cache and result.
			const sweepTimedOut = await workspaceSweepState(
				timedOut.result as unknown as Record<string, unknown>,
			);
			const sweepSkipped = await workspaceSweepState(
				skipped.result as unknown as Record<string, unknown>,
			);
			expect(sweepSkipped.stored).toEqual(sweepTimedOut.stored);
			expect(sweepSkipped.cacheEntry).toBe(sweepTimedOut.cacheEntry);

			// Reader 5 & 6: widget store and covered sources.
			const lspTimedOut = await lspToolState(
				timedOut.result as unknown as Record<string, unknown>,
			);
			const lspSkipped = await lspToolState(
				skipped.result as unknown as Record<string, unknown>,
			);
			expect(lspSkipped.widgetCalls).toEqual(lspTimedOut.widgetCalls);
			expect(lspSkipped.coveredSourcesCalls).toBe(
				lspTimedOut.coveredSourcesCalls,
			);
			expect(lspSkipped.details).toEqual(lspTimedOut.details);
			expect(lspSkipped.text).toContain("no server checks this file");

			// Reader 7: lens_diagnostics mode=full.
			const lensTimedOut = await lensFullState(sweepTimedOut.result);
			const lensSkipped = await lensFullState(sweepSkipped.result);
			expect(lensSkipped.details).toEqual(lensTimedOut.details);
			expect(lensSkipped.widgetCalls).toBe(lensTimedOut.widgetCalls);
			expect(lensSkipped.text).toContain("no server checks this file");

			// Reader 8: warm attach DTO.
			const warmTimedOut = await warmAttachState(
				timedOut.result as unknown as Record<string, unknown>,
			);
			const warmSkipped = await warmAttachState(
				skipped.result as unknown as Record<string, unknown>,
			);
			expect(warmSkipped.dto).toEqual(warmTimedOut.dto);
			expect(warmSkipped.hasWording).toBe(true);
			expect(warmTimedOut.hasWording).toBe(false);

			// Reader 9: MCP (pilens_diagnostics uses the lens tool with host mcp).
			const mcpTimedOut = await lensFullState(
				sweepTimedOut.result as Record<string, unknown>,
				"mcp",
			);
			const mcpSkipped = await lensFullState(
				sweepSkipped.result as Record<string, unknown>,
				"mcp",
			);
			expect(mcpSkipped.details).toEqual(mcpTimedOut.details);
			expect(mcpSkipped.text).toContain("no server checks this file");
		} finally {
			await timedOut.cleanup();
			await skipped.cleanup();
		}
	}, 30_000);
});
