/**
 * #1783 — the disk-drift backstop, end to end through LSPService.
 *
 * Reproduces the 2026-08-20 dogfood forensics: a file is opened through the
 * normal sync path, then a bash-tool bulk edit rewrites it on disk. No
 * `didChange` is sent, so the server keeps answering from the pre-edit
 * content. Before the fix nothing ever compared disk against what the server
 * holds, and the stale view survived for the life of the server.
 *
 * The second half of this file covers the coverage contract that the first
 * round got wrong: one record per FILE is a claim about EVERY server holding
 * that file, so it may only be stamped when the sync reached all of them.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { truncateForLedger } from "../../../clients/ledger-bounds.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { installLspService } from "../../support/lsp-service-seam.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
const loadReverseDependencyIndexFromSnapshot = vi.fn(() => null);
const getReverseDepsFromIndex = vi.fn(() => [] as string[]);

vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));
vi.mock("../../../clients/reverse-deps.js", () => ({
	loadReverseDependencyIndexFromSnapshot,
	getReverseDepsFromIndex,
}));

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
	root: string,
	id = "typescript",
	role: "language" | "auxiliary" = "language",
	extensions = [".ts"],
) {
	return {
		id,
		name: id,
		role,
		extensions,
		root: async () => root,
		spawn: vi.fn(async () => ({ process: makeFakeProcess(), source: "test" })),
	};
}

/**
 * A client that remembers the LAST content it was given — the fake stand-in
 * for the language server's in-memory document view.
 */
function makeClient(
	openDocuments: Set<string>,
	behaviour: {
		onOpen?: (filePath: string, content: string) => Promise<void> | void;
		/** The client's project root, as a launched client carries it. */
		root?: string;
		/**
		 * Report the landed payload and an idle queue, as a real client does, so
		 * the service's skip gate decides instead of failing closed.
		 */
		reportsSent?: boolean;
	} = {},
	serverId = "typescript",
) {
	const received: string[] = [];
	const sent = new Map<string, { hash: string }>();
	return {
		received,
		root: behaviour.root,
		getSentContent: behaviour.reportsSent
			? (filePath: string) => sent.get(path.resolve(filePath))
			: undefined,
		hasNotifyInFlight: behaviour.reportsSent ? () => false : undefined,
		serverId,
		isAlive: () => true,
		shutdown: vi.fn(async () => {}),
		isDocumentOpen: (filePath: string) =>
			openDocuments.has(path.resolve(filePath)),
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none" as const,
		}),
		getOperationSupport: () => ({}),
		getAdvertisedCommands: () => [],
		getRawCapabilityKeys: () => [],
		diagnosticsVersion: 0,
		getDiagnostics: vi.fn(() => []),
		notify: {
			announceCreated: () => undefined,
			open: vi.fn(async (filePath: string, content: string) => {
				await behaviour.onOpen?.(filePath, content);
				openDocuments.add(path.resolve(filePath));
				received.push(content);
				sent.set(path.resolve(filePath), {
					hash: hashDiagnosticContent(content),
				});
			}),
			change: vi.fn(async () => {}),
			watchedFileChange: vi.fn(),
		},
		waitForDiagnostics: vi.fn(async () => undefined),
	};
}

const ORIGINAL = "export const answer = 42;\nconst unused = 1;\n";
/** Longer than ORIGINAL: the size half of the drift key moves. */
const BULK_EDITED = "export const answer = 42;\nexport const extra = 7;\n";
/** EXACTLY as long as ORIGINAL: only the mtime half of the key can see it. */
const SAME_LENGTH_EDIT = "export const answer = 41;\nconst unused = 2;\n";

describe("LSPService disk-drift backstop (#1783)", () => {
	let dir: string;
	let file: string;

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		loadReverseDependencyIndexFromSnapshot.mockReset().mockReturnValue(null);
		getReverseDepsFromIndex.mockReset().mockReturnValue([]);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-lens-drift-"));
		file = path.join(dir, "stdio.ts");
		await fs.writeFile(file, ORIGINAL, "utf-8");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function primeService() {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments, { root: dir });
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		loadReverseDependencyIndexFromSnapshot.mockReturnValue(null);
		getReverseDepsFromIndex.mockReturnValue([]);
		createLSPClient.mockResolvedValue(client);
		// The normal sync path: content read from disk, pushed to the server.
		await service.touchFile(file, ORIGINAL, {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		expect(client.received).toEqual([ORIGINAL]);
		return { service, client, openDocuments };
	}

	/** The untracked bulk edit: content, size and mtime all move on disk. */
	async function bulkEditOnDisk(content = BULK_EDITED) {
		await fs.writeFile(file, content, "utf-8");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);
	}

	it("resynchronizes a document a bash bulk edit moved behind the server", async () => {
		const { service, client } = await primeService();

		await bulkEditOnDisk();
		// The stale state the forensics captured: the server's view is pre-edit
		// and no notification carried the new bytes.
		expect(client.received).toEqual([ORIGINAL]);

		const result = await service.sweepDocumentDrift({ force: true });

		expect(result?.candidates).toBe(1);
		expect(result?.resynced).toBe(1);
		expect(client.received).toEqual([ORIGINAL, BULK_EDITED]);
		// #3481 round 1: the heal carries its read stamp, so an older stamped
		// read that arrives after it is dropped instead of undoing the heal.
		const lastOpen = client.notify.open.mock.calls.at(-1) as unknown[];
		expect(lastOpen[6]).toEqual(expect.any(Number));
	});

	it("resynchronizes an open document from the recovered Git-change seam", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments);
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		createLSPClient.mockResolvedValue(client);
		await service.touchFile(file, await fs.readFile(file, "utf-8"), {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		const originalStat = await fs.stat(file);
		await fs.writeFile(file, SAME_LENGTH_EDIT, "utf-8");
		await fs.utimes(file, originalStat.atime, originalStat.mtime);

		await service.resyncGitChangedFiles([file]);

		// This is the recurrence of #2817: the stat-key drift backstop cannot see
		// a same-size, same-mtime Git checkout, but the Git seam has the path set.
		expect(client.received).toEqual([ORIGINAL, SAME_LENGTH_EDIT]);
	});

	it("loads a project's import index once for a change of several files", async () => {
		const { service } = await primeService();
		const changed = ["a.ts", "b.ts", "c.ts"].map((name) =>
			path.join(dir, name),
		);

		await service.resyncGitChangedFiles(changed);

		expect(loadReverseDependencyIndexFromSnapshot).toHaveBeenCalledTimes(1);
	});

	it("reads each file's importers from the index of its own project", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const roots = ["one", "two"].map((name) => path.join(dir, name));
		const changed = roots.flatMap((root) => [
			path.join(root, "a.ts"),
			path.join(root, "b.ts"),
		]);
		for (const root of roots) await fs.mkdir(root);
		for (const name of changed) await fs.writeFile(name, "export {};\n");
		getServersForFileWithConfig.mockReturnValue([
			{
				...makeServer(dir),
				root: async (filePath: string) => path.dirname(filePath),
			},
		]);
		createLSPClient.mockImplementation(async (options: { root: string }) =>
			makeClient(new Set<string>(), { root: options.root }),
		);
		for (const root of roots)
			await service.touchFile(path.join(root, "a.ts"), "export {};\n", {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
		const indexOf = new Map(roots.map((root) => [root, { root }]));
		loadReverseDependencyIndexFromSnapshot.mockClear();
		loadReverseDependencyIndexFromSnapshot.mockImplementation(
			((args: { cwd: string }) => indexOf.get(args.cwd) ?? null) as any,
		);
		getReverseDepsFromIndex.mockClear();
		getReverseDepsFromIndex.mockReturnValue([]);

		await service.resyncGitChangedFiles(changed);

		expect(
			loadReverseDependencyIndexFromSnapshot.mock.calls.map(
				(call) => (call as unknown as [{ cwd: string }])[0].cwd,
			),
		).toEqual(roots);
		expect(getReverseDepsFromIndex.mock.calls).toEqual(
			changed.map((name) => [indexOf.get(path.dirname(name)), name]),
		);
	});

	it("resyncs a non-TypeScript importer from language-neutral import facts", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const changed = path.join(dir, "dependency.go");
		const importer = path.join(dir, "consumer.py");
		await fs.writeFile(changed, "package sample\n", "utf-8");
		await fs.writeFile(importer, "from dependency import value\n", "utf-8");
		const client = makeClient(openDocuments, {}, "python");
		const server = makeServer(dir, "python", "language", [".go", ".py"]);
		getServersForFileWithConfig.mockReturnValue([server]);
		loadReverseDependencyIndexFromSnapshot.mockReturnValue({} as any);
		getReverseDepsFromIndex.mockReturnValue([importer]);
		createLSPClient.mockResolvedValue(client);
		await service.touchFile(changed, await fs.readFile(changed, "utf-8"), {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		await service.touchFile(importer, await fs.readFile(importer, "utf-8"), {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		await fs.writeFile(changed, "package sample\n\n", "utf-8");
		await fs.writeFile(
			importer,
			"from dependency import value\n# changed\n",
			"utf-8",
		);

		await service.resyncGitChangedFiles([changed]);

		expect(client.received).toHaveLength(4);
		expect(client.received).toContain("package sample\n\n");
		expect(client.received).toContain(
			"from dependency import value\n# changed\n",
		);
	});

	// #3828 r3: the drain's held-only resync is a save for the file it wrote
	// and for nothing else. Recurrences: VERIFY r2 F6 (the late resync sent no
	// didSave, so a save-triggered server kept the pre-format diagnostics), and
	// the storm the `saved` docblock forbids if the save rode onto the
	// importers this seam adds.
	it("carries a save on the changed path only, never on its importers, and names its disposition (#3828 r3)", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const changed = path.join(dir, "dependency.ts");
		const importer = path.join(dir, "consumer.ts");
		await fs.writeFile(changed, "export const v = 1;\n", "utf-8");
		await fs.writeFile(
			importer,
			"import { v } from './dependency';\n",
			"utf-8",
		);
		const client = makeClient(openDocuments);
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		loadReverseDependencyIndexFromSnapshot.mockReturnValue({} as any);
		getReverseDepsFromIndex.mockReturnValue([importer]);
		createLSPClient.mockResolvedValue(client);
		for (const target of [changed, importer]) {
			await service.touchFile(target, await fs.readFile(target, "utf-8"), {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
		}
		// Both moved on disk, so neither push is a debounced repeat.
		await fs.writeFile(changed, "export const v = 2;\n", "utf-8");
		await fs.writeFile(importer, "import { v } from './dependency'; // 2\n");
		const before = client.notify.open.mock.calls.length;

		const dispositions = await service.resyncGitChangedFiles([changed], {
			saved: true,
		});

		const saves = Object.fromEntries(
			(client.notify.open.mock.calls as unknown[][])
				.slice(before)
				.map((call) => [path.basename(String(call[0])), call[5]]),
		);
		expect(saves).toEqual({ "dependency.ts": true, "consumer.ts": false });
		expect(Object.fromEntries(dispositions)).toEqual({ [changed]: "resynced" });
	});

	it("reads a target a joined pass never reached as deferred, and sends its save on the next pass (#3828 r3)", async () => {
		const { service, client } = await primeService();
		const late = path.join(dir, "late.ts");
		await fs.writeFile(late, "export const late = 1;\n", "utf-8");
		await service.touchFile(late, "export const late = 1;\n", {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		// Same length, mtime in the past: only the queue can reach it, never
		// the stat backstop of the pass below.
		await fs.writeFile(late, "export const late = 2;\n", "utf-8");
		const past = new Date(Date.now() - 60_000);
		await fs.utimes(late, past, past);
		// A pass already running when the drain's resync arrives: it is parked
		// in its push of another drifted document, past its queue snapshot.
		await bulkEditOnDisk();
		let parked!: () => void;
		const isParked = new Promise<void>((resolve) => {
			parked = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		client.notify.open.mockImplementationOnce(async () => {
			parked();
			await released;
		});
		let forcedSweeps = 0;
		let joined!: () => void;
		const isJoined = new Promise<void>((resolve) => {
			joined = resolve;
		});
		const sweep = service.sweepDocumentDrift.bind(service);
		vi.spyOn(service, "sweepDocumentDrift").mockImplementation((options) => {
			if (options?.force && ++forcedSweeps === 2) joined();
			return sweep(options);
		});
		const running = service.sweepDocumentDrift({ force: true });
		await isParked;
		const resync = service.resyncGitChangedFiles([late], { saved: true });
		await isJoined;
		release();
		await running;

		expect(Object.fromEntries(await resync)).toEqual({ [late]: "deferred" });
		const before = client.notify.open.mock.calls.length;
		await sweep({ force: true });
		const next = (client.notify.open.mock.calls as unknown[][]).slice(before);
		expect(
			next.map((call) => [path.basename(String(call[0])), call[5]]),
		).toEqual([["late.ts", true]]);
	});

	it("emits a bounded record naming the file and the drift age", async () => {
		const { service } = await primeService();
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");
		resetDegradationLedger();

		await bulkEditOnDisk();
		await service.sweepDocumentDrift({ force: true });

		const summary = getDegradationSummary();
		const group = summary.find((entry) => entry.kind === "lsp-document-drift");
		expect(group).toBeDefined();
		// #5576: the drift pass stamps the row with the tracker's own key for the
		// document (`filePath: key`, `clients/lsp/document-drift.ts`), and the
		// ledger retains a subject only through `truncateForLedger`
		// (`LEDGER_FIELD_MAX` = 200 characters plus the `…` marker). Matching the
		// END of the row tied this cell to the host's temp-path length: at a
		// 261-character `TMPDIR` the clipped subject no longer ends in `stdio.ts`.
		// Both sides of the comparison now go through the owners: the identity
		// through `normalizeMapKey`, the bound through `truncateForLedger`.
		const expectedSubject = truncateForLedger(normalizeMapKey(file));
		expect(
			group?.latestReasons.some((e) => e.subject === expectedSubject),
		).toBe(true);
		expect(
			group?.latestReasons.some((e) => /untracked disk drift/.test(e.reason)),
		).toBe(true);
	});

	it("re-stamps without notifying when the mtime moved but the bytes did not", async () => {
		const { service, client } = await primeService();

		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);

		const result = await service.sweepDocumentDrift({ force: true });

		expect(result?.candidates).toBe(1);
		expect(result?.unchanged).toBe(1);
		expect(result?.resynced).toBe(0);
		// The distinction the ledger must preserve: touched is not changed.
		expect(client.received).toEqual([ORIGINAL]);
	});

	it("never resyncs a document no live client still holds open", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments);
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		createLSPClient.mockResolvedValue(client);
		await service.touchFile(file, ORIGINAL, {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		// The server closed the document (eviction, shutdown, rename).
		openDocuments.clear();

		await bulkEditOnDisk();
		const result = await service.sweepDocumentDrift({ force: true });

		expect(result?.unheld).toBe(1);
		expect(result?.resynced).toBe(0);
		expect(client.received).toEqual([ORIGINAL]);
	});

	it("fires the sweep from touchFile, so no explicit call is needed", async () => {
		const previous = process.env.PI_LENS_LSP_DRIFT_CHECK_MS;
		process.env.PI_LENS_LSP_DRIFT_CHECK_MS = "1";
		try {
			const { service, client } = await primeService();
			await bulkEditOnDisk();
			// A touch of ANOTHER file is enough: the backstop is not keyed to the
			// file being touched.
			const other = path.join(dir, "other.ts");
			await fs.writeFile(other, "export const x = 1;\n", "utf-8");
			await service.touchFile(other, "export const x = 1;\n", {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
			// The sweep is deliberately not awaited by touchFile; drain the
			// microtask/IO turns it needs.
			await vi.waitFor(() => {
				expect(client.received).toContain(BULK_EDITED);
			});
		} finally {
			if (previous === undefined) delete process.env.PI_LENS_LSP_DRIFT_CHECK_MS;
			else process.env.PI_LENS_LSP_DRIFT_CHECK_MS = previous;
		}
	});

	/**
	 * A light-mode read must start no server while one is running. The fallback
	 * holds `stdio.ts` because the preferred server failed; once the failure's
	 * cooldown passes, any touch of the file starts the preferred server again.
	 */
	it("starts no server for a light-mode read beside a running fallback, and the next edit heals the text it left stale", async () => {
		vi.stubEnv("PI_SUBAGENT_CHILD", "1");
		vi.stubEnv("PI_LENS_SUBAGENT_FULL", "");
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { handleToolCall } =
			await import("../../../clients/runtime-tool-call.js");
		const { RuntimeCoordinator } =
			await import("../../../clients/runtime-coordinator.js");
		const { CacheManager } = await import("../../../clients/cache-manager.js");
		const { peekLSPService, getLSPService } =
			await import("../../../clients/lsp/capabilities.js");
		const service = installLspService(new LSPService());
		const touch = vi.spyOn(service, "touchFile");
		// The install is lazy: build it, so the read meets a running service.
		getLSPService();
		expect(peekLSPService()).toBeDefined();
		try {
			const preferred = makeServer(dir, "preferred");
			preferred.spawn.mockRejectedValueOnce(new Error("failed to start"));
			const fallback = makeServer(dir, "fallback");
			getServersForFileWithConfig.mockReturnValue([preferred, fallback]);
			const client = Object.assign(
				makeClient(new Set(), { root: dir }, "fallback"),
				{ getDocumentUri: () => "file:///stdio.ts" },
			);
			createLSPClient.mockResolvedValue(client);
			await service.touchFile(file, ORIGINAL, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
			expect(client.received).toEqual([ORIGINAL]);
			const starts = () => [
				preferred.spawn.mock.calls.length,
				fallback.spawn.mock.calls.length,
			];
			expect(starts()).toEqual([1, 1]);

			// Past the failed server's cooldown and the drift check interval.
			const later = Date.now() + 60_000;
			vi.spyOn(Date, "now").mockImplementation(() => later);
			await fs.writeFile(file, BULK_EDITED, "utf-8");
			const other = path.join(dir, "other.ts");
			await fs.writeFile(other, "export const x = 1;\n", "utf-8");
			const debugLines: string[] = [];
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = dir;
			const call = async (toolName: string, input: Record<string, unknown>) => {
				await handleToolCall({
					event: { toolName, toolCallId: `call-${toolName}`, input },
					ctx: { cwd: dir },
					lensEnabled: true,
					// No linter child for the edit's pre-edit seed.
					getFlag: (name: string) => name === "no-delta",
					dbg: (line: string) => debugLines.push(line),
					runtime,
					cacheManager: new CacheManager(false),
					ensureLSPConfigInitialized: async () => {},
					updateLspStatus: () => {},
				} as unknown as Parameters<typeof handleToolCall>[0]);
				await Promise.all(touch.mock.results.map((result) => result.value));
			};

			await call("read", { path: file });
			await call("read", { path: other });
			expect(starts()).toEqual([1, 1]);
			expect(client.received).toEqual([ORIGINAL]);
			expect(
				debugLines.filter((line) => line.startsWith("lsp read warm")),
			).toEqual([
				"lsp read warm skipped: stdio.ts (subagent light mode)",
				"lsp read warm skipped: other.ts (subagent light mode)",
			]);

			await call("edit", {
				path: other,
				edits: [{ oldText: "x = 1", newText: "x = 2" }],
			});
			expect(starts()).toEqual([2, 1]);
			await vi.waitFor(() => expect(client.received).toContain(BULK_EDITED));
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("records documents opened through openFile, not only touchFile", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments);
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		createLSPClient.mockResolvedValue(client);

		await service.openFile(file, ORIGINAL);
		expect(client.received).toEqual([ORIGINAL]);

		await bulkEditOnDisk();
		const result = await service.sweepDocumentDrift({ force: true });

		expect(result?.resynced).toBe(1);
		expect(client.received).toEqual([ORIGINAL, BULK_EDITED]);
	});

	it("clears every record when the service resets", async () => {
		const { service } = await primeService();
		expect(service._driftTrackedCountForTests()).toBe(1);

		await service.shutdown();

		expect(service._driftTrackedCountForTests()).toBe(0);
	});

	describe("coverage contract (review round 1, F1/F2)", () => {
		/** Primary + auxiliary, both holding the same document. */
		async function primeTwoServers(reportsSent = false) {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const primaryOpen = new Set<string>();
			const auxOpen = new Set<string>();
			const primary = makeClient(primaryOpen, { reportsSent });
			const aux = makeClient(auxOpen, { reportsSent });
			getServersForFileWithConfig.mockReturnValue([
				makeServer(dir, "typescript", "language"),
				makeServer(dir, "opengrep", "auxiliary"),
			]);
			createLSPClient
				.mockResolvedValueOnce(primary)
				.mockResolvedValueOnce(aux)
				.mockResolvedValue(primary);
			await service.touchFile(file, ORIGINAL, {
				diagnostics: "none",
				clientScope: "all",
				source: "lsp_sync",
			});
			expect(primary.received).toEqual([ORIGINAL]);
			expect(aux.received).toEqual([ORIGINAL]);
			return { service, primary, aux };
		}

		it("resyncs the AUXILIARY view too, not only the primary", async () => {
			const { service, primary, aux } = await primeTwoServers();

			await bulkEditOnDisk();
			const result = await service.sweepDocumentDrift({ force: true });

			expect(result?.resynced).toBe(1);
			expect(primary.received).toEqual([ORIGINAL, BULK_EDITED]);
			// The face the first round got wrong: a primary-scoped resync left this
			// view on the pre-edit content forever while the record read "in sync".
			expect(aux.received).toEqual([ORIGINAL, BULK_EDITED]);
		});

		it("reports the healed file as in sync on the following pass", async () => {
			const { service } = await primeTwoServers();

			// A real bash edit stamps mtime = now, so the heal's own record —
			// stamped after it — settles the file. (The other tests push mtime into
			// the future to isolate the mtime half of the key; that deliberately
			// never settles.)
			await fs.writeFile(file, BULK_EDITED, "utf-8");
			const first = await service.sweepDocumentDrift({ force: true });
			expect(first?.resynced).toBe(1);

			const second = await service.sweepDocumentDrift({ force: true });

			expect(second?.candidates).toBe(0);
			expect(second?.resynced).toBe(0);
		});

		it("does not stamp a record when a server outside the touch holds the document", async () => {
			const { service, primary, aux } = await primeTwoServers();
			const V2 = "export const answer = 43;\nexport const two = 2;\n";
			await fs.writeFile(file, V2, "utf-8");

			// A primary-scoped touch. The auxiliary still holds the document, so
			// this content did NOT reach every view and the record must not claim it.
			await service.touchFile(file, V2, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
			expect(primary.received).toEqual([ORIGINAL, V2]);
			expect(aux.received).toEqual([ORIGINAL]);

			// The stale ORIGINAL record survives, so the sweep still sees drift and
			// heals the auxiliary at full scope.
			const result = await service.sweepDocumentDrift({ force: true });

			expect(result?.resynced).toBe(1);
			expect(aux.received).toEqual([ORIGINAL, V2]);
		});

		it("does not stamp a record when one server's write fails", async () => {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const primaryOpen = new Set<string>();
			const auxOpen = new Set<string>();
			const primary = makeClient(primaryOpen);
			const aux = makeClient(auxOpen);
			aux.notify.open = vi.fn(async () => {
				throw new Error("notify write rejected");
			});
			getServersForFileWithConfig.mockReturnValue([
				makeServer(dir, "typescript", "language"),
				makeServer(dir, "opengrep", "auxiliary"),
			]);
			createLSPClient
				.mockResolvedValueOnce(primary)
				.mockResolvedValueOnce(aux)
				.mockResolvedValue(primary);

			await service.touchFile(file, ORIGINAL, {
				diagnostics: "none",
				clientScope: "all",
				source: "lsp_sync",
			});

			expect(primary.received).toEqual([ORIGINAL]);
			// One server never got the content, so the file-level record would be a
			// claim about a view that does not hold it.
			expect(service._driftTrackedCountForTests()).toBe(0);
		});

		it("detects an untracked edit made INSIDE the sync window", async () => {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const openDocuments = new Set<string>();
			// The bash edit lands while the notify write is still in flight. The
			// edit keeps the byte length identical, so only the mtime half of the
			// key can catch it — and it can only catch it if `syncedAt` is anchored
			// at the START of the sync, not at the moment the write landed.
			const client = makeClient(openDocuments, {
				onOpen: async () => {
					await new Promise((resolve) => setTimeout(resolve, 30));
					await fs.writeFile(file, SAME_LENGTH_EDIT, "utf-8");
					await new Promise((resolve) => setTimeout(resolve, 30));
				},
			});
			getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
			createLSPClient.mockResolvedValue(client);

			await service.touchFile(file, ORIGINAL, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
			expect(SAME_LENGTH_EDIT.length).toBe(ORIGINAL.length);

			const result = await service.sweepDocumentDrift({ force: true });

			expect(result?.candidates).toBe(1);
			expect(result?.resynced).toBe(1);
			expect(client.received).toEqual([ORIGINAL, SAME_LENGTH_EDIT]);
		});

		it("does not stamp a record when an auxiliary resync is DEFERRED", async () => {
			// Third face of the coverage defect. The #1459 gate defers an auxiliary
			// whose previous write is still outstanding: that server returns from
			// the write loop EARLY, so it never reaches notifyWriteTimedOutServerIds
			// and a gate reading only that list stamps full coverage for a view that
			// received nothing.
			//
			// #5555: the blocking write used to be a promise nothing settles, with
			// PI_LENS_LSP_NOTIFY_BUDGET_MS shrunk to 50ms to keep the wedged touch
			// quick. The wedge window IS 5 x that budget (`notifyWedgedMs()`), so the
			// claim armed a 250ms timer that DEMOTES the auxiliary — this fake has no
			// `getProcessPid`, so the #2358 stall verdict is `unmeasured` — and the
			// rest of the case (one budget's worth of wedged touch, a disk write, a
			// deferred touch and a sweep) had to fit inside it. A loaded runner that
			// stalled past the window demoted the auxiliary mid-case, the next touch
			// then reached every live view, and the sweep found nothing to heal.
			// The park and its release are now the case's: the blocking write lives
			// exactly as long as the case says, and no step here competes with a
			// wall clock.
			// The budget is pinned to its production default for this case, and
			// restored after it: an ambient PI_LENS_LSP_NOTIFY_BUDGET_MS would shrink
			// the wedge window this case has to finish inside (#5555).
			const previousBudget = process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
			delete process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
			try {
				const { LSPService } = await import("../../../clients/lsp/index.js");
				const service = new LSPService();
				const primaryOpen = new Set<string>();
				const auxOpen = new Set<string>();
				const primary = makeClient(primaryOpen);
				// ONE auxiliary write parks inside the client until the case releases it,
				// and remembers what it was carrying. From the release on every auxiliary
				// write rejects — the answer a dead input path gives — so the heal below
				// exits through its own failure seam instead of waiting out a budget.
				let parksNextWrite = false;
				let refusing = false;
				let parkedContent: string | undefined;
				let releaseParkedWrite!: () => void;
				const parkedWriteSettles = new Promise<void>((resolve) => {
					releaseParkedWrite = resolve;
				});
				const aux = makeClient(auxOpen, {
					onOpen: async (_filePath, content) => {
						if (parksNextWrite) {
							parksNextWrite = false;
							parkedContent = content;
							await parkedWriteSettles;
						}
						if (refusing) throw new Error("notify write rejected");
					},
				});
				getServersForFileWithConfig.mockReturnValue([
					makeServer(dir, "typescript", "language"),
					makeServer(dir, "opengrep", "auxiliary"),
				]);
				createLSPClient
					.mockResolvedValueOnce(primary)
					.mockResolvedValueOnce(aux)
					.mockResolvedValue(primary);

				// C1 lands on both views: a legitimate full-coverage record.
				await service.touchFile(file, ORIGINAL, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
				});
				expect(service._driftTrackedCountForTests()).toBe(1);

				const C2 = "export const answer = 2;\n";
				const C3 = "export const answer = 3;\nexport const three = 3;\n";
				// Disk is already at C3 before the two touches below, so nothing between
				// the blocking claim and the deferred touch relies on wall-clock ordering.
				await fs.writeFile(file, C3, "utf-8");

				// The auxiliary's next write parks on the case, holding the #1459 resync
				// slot for exactly as long as the case needs it. The touch that owns it is
				// left in flight: the case releases it, further down.
				parksNextWrite = true;
				const wedgedTouch = service.touchFile(file, C2, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
				});
				// With the slot occupied and no time left to queue, THIS touch's
				// auxiliary write is deferred rather than attempted. `claimAuxNotifySlot`
				// is atomic and precedes `notify.open`, so the C2 write already reaching
				// the client — witnessed below — is what holds the slot here.
				await service.touchFile(file, C3, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
					maxClientWaitMs: 0,
				});

				// Three witnesses that the deferral, and not something else, is what the
				// rest of the case runs on: the parked write carries C2, the auxiliary
				// was never asked for C3 (a third call would mean the #1459 gate pushed
				// past an outstanding write), and the one view the record may describe
				// still holds C1.
				expect(parkedContent).toBe(C2);
				expect(aux.notify.open).toHaveBeenCalledTimes(2);
				expect(aux.received).toEqual([ORIGINAL]);

				// #5555: the wedge window (10 s at the default budget) must not fire here.
				expect(aux.shutdown).not.toHaveBeenCalled();

				// Hand the parked write its verdict and settle the touch that owns it, so
				// the heal below runs against settled state rather than a parked write.
				refusing = true;
				releaseParkedWrite();
				await wedgedTouch;

				const result = await service.sweepDocumentDrift({ force: true });

				expect(result?.candidates).toBe(1);
				// The heal cannot complete while that scanner refuses writes, and it
				// says so rather than laundering the record.
				expect(result?.resynced).toBe(0);
				expect(result?.failed).toBe(1);
				// The deferred view never received the heal either.
				expect(aux.received).toEqual([ORIGINAL]);
			} finally {
				if (previousBudget === undefined) {
					delete process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
				} else {
					process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = previousBudget;
				}
			}
		});

		it("paces a 20-file bulk edit even with the wider two-server scope", async () => {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const primaryOpen = new Set<string>();
			const auxOpen = new Set<string>();
			const primary = makeClient(primaryOpen);
			const aux = makeClient(auxOpen);
			getServersForFileWithConfig.mockReturnValue([
				makeServer(dir, "typescript", "language"),
				makeServer(dir, "opengrep", "auxiliary"),
			]);
			createLSPClient
				.mockResolvedValueOnce(primary)
				.mockResolvedValueOnce(aux)
				.mockResolvedValue(primary);

			const files: string[] = [];
			for (let i = 0; i < 20; i++) {
				const target = path.join(dir, `bulk-${i}.ts`);
				await fs.writeFile(target, `export const v${i} = 0;\n`, "utf-8");
				files.push(target);
				await service.touchFile(target, `export const v${i} = 0;\n`, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
				});
			}
			// One bulk operation across all 20.
			for (const [i, target] of files.entries()) {
				await fs.writeFile(
					target,
					`export const v${i} = 1; // edited\n`,
					"utf-8",
				);
			}

			const before = primary.received.length + aux.received.length;
			const first = await service.sweepDocumentDrift({ force: true });

			// The per-pass cap counts FILES, so the wider scope multiplies writes by
			// the number of held servers, not by the number of files.
			expect(first?.resynced).toBe(4);
			expect(first?.deferred).toBe(16);
			expect(primary.received.length + aux.received.length - before).toBe(8);

			// The remainder heals in later passes, four files at a time.
			let healed = first?.resynced ?? 0;
			let passes = 1;
			while (healed < 20 && passes < 12) {
				healed +=
					(await service.sweepDocumentDrift({ force: true }))?.resynced ?? 0;
				passes += 1;
			}
			expect(healed).toBe(20);
			expect(passes).toBe(5);
		});

		// Recurrence #6600: the pass sends nothing to a server that has the text,
		// so the servers' own records decide. One of two is no heal, and a server
		// that exited holds no view to heal.
		it("heals once every server still alive has the text", async () => {
			const { service, primary, aux } = await primeTwoServers(true);
			aux.notify.open = vi.fn(async () => {
				throw new Error("notify write rejected");
			});

			await bulkEditOnDisk();
			const oneBehind = [
				await service.sweepDocumentDrift({ force: true }),
				await service.sweepDocumentDrift({ force: true }),
			];
			aux.isAlive = () => false;
			const survivorHasIt = await service.sweepDocumentDrift({ force: true });

			expect({
				oneBehind: oneBehind.map((pass) => pass?.failed),
				survivorHasIt: survivorHasIt?.failed,
				primary: primary.received,
			}).toEqual({
				oneBehind: [1, 1],
				survivorHasIt: 0,
				primary: [ORIGINAL, BULK_EDITED],
			});
		});

		// Recurrence #6600: the pass never saves an importer, yet it asked its
		// server for a save, so a healed importer read as failed on every pass.
		it("heals an importer whose last send was not a save", async () => {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const importer = path.join(dir, "consumer.ts");
			const TEXT = "import { answer } from './stdio';\n";
			await fs.writeFile(importer, TEXT, "utf-8");
			const primary = makeClient(new Set(), { reportsSent: true });
			const save = vi.fn(async () => true);
			Object.assign(primary, { getSaveOptions: () => ({}) });
			Object.assign(primary.notify, { save });
			// The scanner never took the file, so no pass has recorded it as synced.
			const aux = makeClient(new Set(), {
				reportsSent: true,
				onOpen: () => {
					throw new Error("notify write rejected");
				},
			});
			getServersForFileWithConfig.mockReturnValue([
				makeServer(dir, "typescript", "language"),
				makeServer(dir, "opengrep", "auxiliary"),
			]);
			createLSPClient.mockResolvedValueOnce(primary).mockResolvedValueOnce(aux);
			await service.touchFile(importer, TEXT, {
				diagnostics: "none",
				clientScope: "all",
				source: "lsp_sync",
			});
			loadReverseDependencyIndexFromSnapshot.mockReturnValue({} as any);
			getReverseDepsFromIndex.mockReturnValue([importer]);

			const heal = (options = {}) =>
				service.resyncGitChangedFiles([file], options);
			const queued = async () =>
				(await service.sweepDocumentDrift({ force: true }))?.failed;
			await heal();
			expect(await queued()).toBe(0);
			expect(save).not.toHaveBeenCalled();
			expect(primary.received).toEqual([TEXT]);

			// The same text queued as a save owes one, and its save has not landed.
			getReverseDepsFromIndex.mockReturnValue([]);
			const asSave = await service.resyncGitChangedFiles([importer], {
				saved: true,
			});
			expect([...asSave.values()]).toEqual(["failed"]);
			expect(save).toHaveBeenCalled();
			expect(primary.received).toEqual([TEXT]);
		});

		// Recurrence #6600: an importer heal asks for no save, so it must leave the
		// one that the same file's change on disk still owes.
		it("still owes a disk change its save after an importer heal", async () => {
			const { service, primary, aux } = await primeTwoServers(true);
			const save = vi.fn(async () => true);
			Object.assign(primary, { getSaveOptions: () => ({}) });
			Object.assign(primary.notify, { save });
			aux.notify.open = vi.fn(async () => {
				throw new Error("notify write rejected");
			});
			await bulkEditOnDisk();
			await service.touchFile(file, BULK_EDITED, {
				diagnostics: "none",
				clientScope: "all",
				source: "lsp_sync",
			});
			aux.isAlive = () => false;
			loadReverseDependencyIndexFromSnapshot.mockReturnValue({} as any);
			getReverseDepsFromIndex.mockReturnValue([file]);

			await service.resyncGitChangedFiles([path.join(dir, "dependency.ts")]);
			expect(save).not.toHaveBeenCalled();
			const next = await service.sweepDocumentDrift({ force: true });

			expect({ failed: next?.failed, saves: save.mock.calls.length }).toEqual({
				failed: 1,
				saves: 1,
			});
			expect(primary.received).toEqual([ORIGINAL, BULK_EDITED]);
		});

		// The second row (#6582): with no server left holding the file, no record
		// shows that a server was sent these bytes.
		it.each([
			["the write fails", true],
			["the server exits", false],
		])("reports a resync as failed when %s", async (_name, alive) => {
			const { service, client } = await primeService();
			const { getDegradationSummary, resetDegradationLedger } =
				await import("../../../clients/degradation-ledger.js");
			resetDegradationLedger();
			client.notify.open = vi.fn(async () => {
				client.isAlive = () => alive;
				throw new Error("server died");
			});

			await bulkEditOnDisk();
			const result = await service.sweepDocumentDrift({ force: true });

			expect(result?.resynced).toBe(0);
			expect(result?.failed).toBe(1);
			const group = getDegradationSummary().find(
				(entry) => entry.kind === "lsp-document-drift",
			);
			expect(
				group?.latestReasons.some((e) => /resync FAILED/.test(e.reason)),
			).toBe(true);
		});
	});

	/**
	 * #4956 F6. Recurrence: the aggregate door dropped every opt-in auxiliary
	 * (fallow) from the touch, so the drift resync never reached a fallow client
	 * the per-edit door had started, and `recordFullyCoveredSync` refused to
	 * stamp while that untargeted client held the document. Every pass then
	 * reported the file `failed`, wrote "resync FAILED ... view still stale", and
	 * fallow kept the pre-edit bytes until the next edit through the per-edit
	 * door. The second case pins the other half of the rule: a door that does
	 * not name an opt-in server reaches a client already holding THIS root and
	 * never starts one anywhere else.
	 */
	describe("an opt-in auxiliary the per-edit door started (#4956 F6)", () => {
		/** fallow is opt-in by its profile; each directory is its own root. */
		function primaryAndFallow() {
			return [
				makeServer(dir, "typescript", "language"),
				{
					...makeServer(dir, "fallow", "auxiliary"),
					root: async (filePath: string) =>
						path.dirname(path.resolve(filePath)),
				},
			];
		}

		async function primeWithFallow() {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const primary = makeClient(new Set<string>());
			const fallow = makeClient(new Set<string>(), {}, "fallow");
			const fallowStarts: string[] = [];
			getServersForFileWithConfig.mockReturnValue(primaryAndFallow());
			createLSPClient.mockImplementation(
				async (args: { serverId: string; root: string }) => {
					if (args.serverId !== "fallow") return primary;
					fallowStarts.push(args.root);
					return fallow;
				},
			);
			// The per-edit door: the runner names fallow because the operator
			// turned it on, so this touch starts it beside the primary.
			await service.touchFile(file, ORIGINAL, {
				diagnostics: "none",
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["fallow"],
				source: "lsp_sync",
			});
			expect(primary.received).toEqual([ORIGINAL]);
			expect(fallow.received).toEqual([ORIGINAL]);
			expect(fallowStarts).toHaveLength(1);
			return { service, primary, fallow, fallowStarts };
		}

		it("the drift resync reaches the held fallow view and stamps the record", async () => {
			const { service, primary, fallow } = await primeWithFallow();
			const { getDegradationSummary, resetDegradationLedger } =
				await import("../../../clients/degradation-ledger.js");
			resetDegradationLedger();

			await fs.writeFile(file, BULK_EDITED, "utf-8");
			const first = await service.sweepDocumentDrift({ force: true });

			expect(first?.resynced).toBe(1);
			expect(first?.failed).toBe(0);
			expect(primary.received).toEqual([ORIGINAL, BULK_EDITED]);
			expect(fallow.received).toEqual([ORIGINAL, BULK_EDITED]);
			const reasons =
				getDegradationSummary()
					.find((entry) => entry.kind === "lsp-document-drift")
					?.latestReasons.map((entry) => entry.reason) ?? [];
			expect(reasons.some((reason) => /resync FAILED/.test(reason))).toBe(
				false,
			);
			// The record advanced, so the next pass has nothing to heal.
			const second = await service.sweepDocumentDrift({ force: true });
			expect(second?.candidates).toBe(0);
		});

		it("a sync touch reaches fallow only where its client holds the root, and never starts it", async () => {
			const { service, fallow, fallowStarts } = await primeWithFallow();
			// A sibling root: a NESTED directory with no project marker would
			// reuse the held ancestor client, which is the registry's own rule.
			const otherRoot = await fs.mkdtemp(
				path.join(os.tmpdir(), "pi-lens-drift-other-"),
			);
			try {
				const elsewhere = path.join(otherRoot, "b.ts");
				await fs.writeFile(elsewhere, ORIGINAL, "utf-8");

				// A content sync for a file under another root, with no exclusions:
				// no fallow client holds that root, so the door must not start one.
				await service.touchFile(elsewhere, ORIGINAL, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
				});
				expect(fallowStarts).toHaveLength(1);
				expect(fallow.notify.open.mock.calls.map((call) => call[0])).toEqual([
					file,
				]);

				// The same door for the file whose root the client holds reaches it.
				await service.touchFile(file, BULK_EDITED, {
					diagnostics: "none",
					clientScope: "all",
					source: "lsp_sync",
				});
				expect(fallow.received).toEqual([ORIGINAL, BULK_EDITED]);
				expect(fallowStarts).toHaveLength(1);
			} finally {
				await fs.rm(otherRoot, { recursive: true, force: true });
			}
		});

		it("a collecting all-server touch never consults the held fallow client", async () => {
			const { service, primary, fallow } = await primeWithFallow();

			// `getDiagnostics`, the sweep and `lsp_diagnostics` ask this door for
			// answers; fallow is not named there, so a warm client must not change
			// who answers. The record stays unstamped and the drift pass heals it.
			await service.touchFile(file, BULK_EDITED, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "all",
				source: "lsp_diagnostics",
			});
			expect(primary.received).toEqual([ORIGINAL, BULK_EDITED]);
			expect(fallow.received).toEqual([ORIGINAL]);
		});
	});

	// #4503: the record cap evicted by INSERTION order alone, so a workspace
	// sweep (one touch per project file, every document still held) unbound the
	// earliest files. The server kept answering from their pre-edit bytes and no
	// record was left to compare disk against, so an untracked edit to them could
	// never heal for the life of the server.
	it("keeps the drift record of a held document past the record cap (#4503)", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { DRIFT_TRACK_CAP } =
			await import("../../../clients/lsp/document-drift.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments);
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		createLSPClient.mockResolvedValue(client);

		// The document this test holds open, stamped first, so it is the oldest
		// record the cap reaches for.
		await service.touchFile(file, ORIGINAL, {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		// One workspace sweep's worth of touches: `DRIFT_TRACK_CAP` more, every
		// one of those documents still open on the server.
		for (let i = 0; i < DRIFT_TRACK_CAP; i++) {
			const swept = path.join(dir, `swept-${i}.ts`);
			const content = `export const swept${i} = 0;\n`;
			await fs.writeFile(swept, content, "utf-8");
			await service.touchFile(swept, content, {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
		}
		expect(openDocuments.has(path.resolve(file))).toBe(true);
		expect(client.received).toContain(ORIGINAL);

		// The untracked bulk edit: no didChange, so only the drift backstop can
		// compare the server's view against disk.
		await bulkEditOnDisk();

		const result = await service.sweepDocumentDrift({ force: true });

		expect(result?.candidates).toBe(1);
		expect(result?.resynced).toBe(1);
		expect(client.received).toContain(BULK_EDITED);
	});

	// #4503 acceptance 2: the tracked set is bounded by the held-document count,
	// so it can stand above the cap. That growth is named once per session in the
	// real sink rather than only being observable in memory.
	it("names the cap crossing once when every tracked record is held (#4503)", async () => {
		const previousTestMode = process.env.PI_LENS_TEST_MODE;
		// latency.log writes are off under test mode; the row is read back from
		// the real sink, as the HEAD-move witness does.
		process.env.PI_LENS_TEST_MODE = "0";
		try {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const { DRIFT_TRACK_CAP } =
				await import("../../../clients/lsp/document-drift.js");
			const { flushLatencyLog } =
				await import("../../../clients/latency-logger.js");
			const { getGlobalPiLensLogDir } =
				await import("../../../clients/probe-home-state.js");
			const service = new LSPService();
			const client = makeClient(new Set<string>());
			getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
			createLSPClient.mockResolvedValue(client);

			for (let i = 0; i < DRIFT_TRACK_CAP + 2; i++) {
				const swept = path.join(dir, `capped-${i}.ts`);
				const content = `export const capped${i} = 0;\n`;
				await fs.writeFile(swept, content, "utf-8");
				await service.touchFile(swept, content, {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
			}
			expect(service._driftTrackedCountForTests()).toBe(DRIFT_TRACK_CAP + 2);

			await flushLatencyLog();
			const log = path.join(getGlobalPiLensLogDir(), "latency.log");
			const rows = (await fs.readFile(log, "utf-8"))
				.split("\n")
				.filter((line) => line.includes('"lsp_document_drift_cap"'))
				.map(
					(line) => JSON.parse(line) as { metadata: Record<string, unknown> },
				);

			// One row for the crossing, not one per insert past the cap.
			expect(rows.map((row) => row.metadata)).toEqual([
				{ tracked: DRIFT_TRACK_CAP + 1, cap: DRIFT_TRACK_CAP },
			]);
		} finally {
			if (previousTestMode === undefined) {
				delete process.env.PI_LENS_TEST_MODE;
			} else {
				process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		}
	});

	it("paces a large recovered Git change through the existing four-file scheduler (#2817 round 2 F1)", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const openDocuments = new Set<string>();
		const client = makeClient(openDocuments);
		const files: string[] = [];
		for (let i = 0; i < 5; i++) {
			const target = path.join(dir, `git-bulk-${i}.ts`);
			await fs.writeFile(target, `export const v${i} = 0;\n`, "utf-8");
			files.push(target);
		}
		getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
		createLSPClient.mockResolvedValue(client);
		for (const target of files) {
			await service.touchFile(target, await fs.readFile(target, "utf-8"), {
				diagnostics: "none",
				clientScope: "primary",
				source: "lsp_sync",
			});
		}

		for (let i = 0; i < files.length; i++) {
			await fs.writeFile(files[i]!, `export const v${i} = 1;\n`, "utf-8");
		}
		const before = client.received.length;
		await service.resyncGitChangedFiles(files);
		const afterFirstPass = client.received.length - before;
		// #2817 round 2 F1: a 500-file recovery used to Promise.all every target.
		// The existing drift scheduler's four-file budget must remain the bound.
		expect(afterFirstPass).toBe(4);
		const next = await service.sweepDocumentDrift({ force: true });
		expect(next?.resynced).toBe(1);
		expect(client.received).toHaveLength(before + 5);
	});

	// #4535 D5: the drift heartbeat publishes what it healed. Recurrence:
	// `drift-heartbeat` was a declared origin and the consumer census marked the
	// diagnostics cache `subscriber` for it, but no production code published
	// it. The census checks registration against the row and the cell's own
	// test published by hand, so a held document rewritten outside pi was
	// healed on its server while every cached entry depending on it kept
	// serving. The consumer below is the real diagnostics-cache clock.
	describe("the drift heartbeat's disk-change publish (#4535 D5)", () => {
		type Seen = { root: string; paths: unknown; kind: string };
		const unsubscribe: Array<() => void> = [];

		afterEach(() => {
			for (const stop of unsubscribe.splice(0)) stop();
		});

		async function heartbeat() {
			const session =
				await import("../../../clients/lsp/workspace-diagnostics-session.js");
			const disk = await import("../../../clients/disk-changes.js");
			const ledger = await import("../../../clients/degradation-ledger.js");
			session.resetWorkspaceDiagnosticsCacheSession();
			ledger.resetDegradationLedger();
			const seen: Seen[] = [];
			unsubscribe.push(
				disk.subscribeDiskChange(
					"test-heartbeat-observer",
					(change) => {
						seen.push({
							root: change.root,
							paths: change.paths,
							kind: change.kind,
						});
					},
					["drift-heartbeat"],
				),
			);
			/** When the cache last refused entries depending on `file` under `dir`. */
			const refusedAt = () =>
				session.workspaceFileCreatedAtFor(
					() => false,
					(root) => root === normalizeMapKey(dir),
					(creation) => creation.path === normalizeMapKey(file),
				);
			return { seen, refusedAt, ledger };
		}

		it("refuses the diagnostics-cache entries depending on a held document rewritten outside pi", async () => {
			const { service, client } = await primeService();
			const { seen, refusedAt } = await heartbeat();
			await bulkEditOnDisk();
			expect(refusedAt()).toBe(0);
			const before = Date.now();

			const pass = await service.sweepDocumentDrift({ force: true });

			expect(pass?.resynced).toBe(1);
			expect(client.received).toEqual([ORIGINAL, BULK_EDITED]);
			// Awaited inside the pass: a caller that awaits the sweep reads a
			// cache that already refused the entry.
			expect(refusedAt()).toBeGreaterThanOrEqual(before);
			expect(seen).toEqual([
				{
					root: normalizeMapKey(dir),
					paths: [normalizeMapKey(file)],
					kind: "observed",
				},
			]);
		});

		it("publishes nothing for a touch that left the bytes as the server holds them", async () => {
			const { service } = await primeService();
			const { seen, refusedAt } = await heartbeat();
			const future = new Date(Date.now() + 5_000);
			await fs.utimes(file, future, future);

			const pass = await service.sweepDocumentDrift({ force: true });

			expect(pass?.unchanged).toBe(1);
			expect(seen).toEqual([]);
			expect(refusedAt()).toBe(0);
		});

		it("publishes nothing for a resync that never lands, however many passes retry it", async () => {
			// Review r1 F1: a rewrite past the sync bound is never framed to the
			// server, so the resync fails and the old record stays. Publishing on
			// the read instead of the landing refused every dependent cache entry
			// on each pass (3 passes, 3 publishes), though the server's view never
			// changed.
			const { service, client } = await primeService();
			const { seen, refusedAt } = await heartbeat();
			await bulkEditOnDisk("export const x = 1;\n".repeat(5_001));

			for (let pass = 0; pass < 3; pass++) {
				const result = await service.sweepDocumentDrift({ force: true });
				expect(result?.failed).toBe(1);
			}

			expect(client.received).toEqual([ORIGINAL]);
			expect(seen).toHaveLength(0);
			expect(refusedAt()).toBe(0);
		});

		/**
		 * A service whose client reports its landed payload, holding `file` and
		 * `peers` at ORIGINAL, so the real skip gate decides each touch.
		 */
		async function primeReportingService(peers: readonly string[]) {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const client = makeClient(new Set<string>(), {
				root: dir,
				reportsSent: true,
			});
			getServersForFileWithConfig.mockReturnValue([makeServer(dir)]);
			createLSPClient.mockResolvedValue(client);
			for (const target of [...peers, file]) {
				await fs.writeFile(target, ORIGINAL, "utf-8");
				await service.touchFile(target, ORIGINAL, {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
			}
			const touch = (target: string, content: string) =>
				service.touchFile(target, content, {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
			return { service, client, touch };
		}

		it("feeds the diagnostics cache and not the touch-skip clock, so no held file re-sends its same bytes", async () => {
			// Review r2 C2.1 and r3 F1: the heal's record reached the root-wide
			// #4320 clock in the skip gate, so after any heal every held file in
			// the root (the healed one, and one with no import relation to it)
			// re-sent identical bytes and cleared its client's answer. The heal
			// already sent the new bytes to every holding server, so the clock
			// leaves its record out; the cache still refuses dependents.
			const peer = path.join(dir, "peer.ts");
			const { service, client, touch } = await primeReportingService([peer]);
			const { seen, refusedAt } = await heartbeat();
			await bulkEditOnDisk();
			await service.sweepDocumentDrift({ force: true });
			expect(client.received).toEqual([ORIGINAL, ORIGINAL, BULK_EDITED]);
			expect(seen).toHaveLength(1);

			await touch(peer, ORIGINAL);
			await touch(file, BULK_EDITED);

			expect(client.received).toEqual([ORIGINAL, ORIGINAL, BULK_EDITED]);
			expect(refusedAt()).toBeGreaterThan(0);
			// New bytes still send.
			await touch(file, SAME_LENGTH_EDIT);
			expect(client.received).toEqual([
				ORIGINAL,
				ORIGINAL,
				BULK_EDITED,
				SAME_LENGTH_EDIT,
			]);
		});

		it("re-sends neither file after one pass heals two", async () => {
			const other = path.join(dir, "other.ts");
			const { service, client, touch } = await primeReportingService([other]);
			await heartbeat();
			const future = new Date(Date.now() + 5_000);
			for (const target of [file, other]) {
				await fs.writeFile(target, BULK_EDITED, "utf-8");
				await fs.utimes(target, future, future);
			}

			const pass = await service.sweepDocumentDrift({ force: true });
			expect(pass?.resynced).toBe(2);
			const healed = client.received.length;

			await touch(file, BULK_EDITED);
			await touch(other, BULK_EDITED);

			expect(client.received).toHaveLength(healed);
		});

		it("keeps another origin's change to a file from being hidden by a later heal of that file", async () => {
			// One record per path would let the heal's flag overwrite the
			// out-of-band record for the same file, and the clock would lose a
			// change the server was never sent: the peer would skip, unlike master.
			const peer = path.join(dir, "peer.ts");
			const { service, client, touch } = await primeReportingService([peer]);
			await heartbeat();
			const disk = await import("../../../clients/disk-changes.js");
			const { ensureDiskChangeSubscribers } =
				await import("../../../clients/disk-change-subscribers.js");
			ensureDiskChangeSubscribers();
			await disk.publishDiskChange({
				root: dir,
				origin: "out-of-band",
				sources: ["declarations"],
				paths: [file],
			});
			await bulkEditOnDisk();
			const pass = await service.sweepDocumentDrift({ force: true });
			expect(pass?.resynced).toBe(1);
			const before = client.received.length;

			await touch(peer, ORIGINAL);

			expect(client.received).toHaveLength(before + 1);
		});

		it("still re-sends a held file's same bytes after another origin's change in its root (#4320, as on master)", async () => {
			// The heal's exclusion is by origin: an out-of-band change was never
			// sent to the server by pi-lens, so the clock still asks for a re-check.
			const peer = path.join(dir, "peer.ts");
			const { client, touch } = await primeReportingService([peer]);
			await heartbeat();
			const disk = await import("../../../clients/disk-changes.js");
			const { ensureDiskChangeSubscribers } =
				await import("../../../clients/disk-change-subscribers.js");
			ensureDiskChangeSubscribers();
			const declaration = path.join(dir, "types.d.ts");
			await fs.writeFile(declaration, "export {};\n", "utf-8");
			await disk.publishDiskChange({
				root: dir,
				origin: "out-of-band",
				sources: ["declarations"],
				paths: [declaration],
			});
			const before = client.received.length;

			await touch(peer, ORIGINAL);

			expect(client.received).toHaveLength(before + 1);
		});

		it("does not publish a target queued for resync", async () => {
			// The queue's writers either published their change themselves (the
			// HEAD look, the bash path) or are pi's own writes (the pipeline drain,
			// the late formatter), so the heartbeat names none of them.
			const { service, client } = await primeService();
			const { seen } = await heartbeat();
			const original = await fs.stat(file);
			await fs.writeFile(file, SAME_LENGTH_EDIT, "utf-8");
			await fs.utimes(file, original.atime, original.mtime);

			await service.resyncGitChangedFiles([file]);

			expect(client.received).toEqual([ORIGINAL, SAME_LENGTH_EDIT]);
			expect(seen).toEqual([]);
		});

		it("publishes once for a pass two callers joined", async () => {
			const { service } = await primeService();
			const { seen } = await heartbeat();
			await bulkEditOnDisk();

			await Promise.all([
				service.sweepDocumentDrift({ force: true }),
				service.sweepDocumentDrift({ force: true }),
			]);

			expect(seen).toHaveLength(1);
		});

		it("publishes under the root of the client holding the document and no other", async () => {
			// Two live clients, one per root. A root whose client never opened the
			// document names no entry that depends on its bytes.
			const otherDir = await fs.mkdtemp(
				path.join(os.tmpdir(), "pi-lens-drift-b-"),
			);
			try {
				const otherFile = path.join(otherDir, "other.ts");
				await fs.writeFile(otherFile, ORIGINAL, "utf-8");
				const { service, client } = await primeService();
				const other = makeClient(new Set<string>(), { root: otherDir });
				getServersForFileWithConfig.mockImplementation((filePath: string) => [
					makeServer(filePath.startsWith(otherDir) ? otherDir : dir),
				]);
				createLSPClient.mockResolvedValue(other);
				await service.touchFile(otherFile, ORIGINAL, {
					diagnostics: "none",
					clientScope: "primary",
					source: "lsp_sync",
				});
				expect(other.received).toEqual([ORIGINAL]);
				const { seen } = await heartbeat();
				await bulkEditOnDisk();

				await service.sweepDocumentDrift({ force: true });

				expect(client.received).toEqual([ORIGINAL, BULK_EDITED]);
				expect(seen.map((change) => change.root)).toEqual([
					normalizeMapKey(dir),
				]);
			} finally {
				await fs.rm(otherDir, { recursive: true, force: true });
			}
		});

		it("records one bounded row when the publish fails, and keeps the pass's own heal", async () => {
			// A registry cell another build left under the same version but with
			// another shape: adoptable, so registration and fan-out throw on it.
			const singletons = await import("../../../clients/process-singletons.js");
			const { service, client } = await primeService();
			const { refusedAt, ledger } = await heartbeat();
			singletons._seedProcessSingletonCellForTests("disk-changes.subscribers", {
				schema: "pi-lens.process-singletons",
				version: 1,
				value: {},
			});
			try {
				await bulkEditOnDisk();

				const pass = await service.sweepDocumentDrift({ force: true });

				expect(pass?.resynced).toBe(1);
				expect(client.received).toEqual([ORIGINAL, BULK_EDITED]);
				expect(
					ledger
						.getDegradationSummary()
						.filter(
							(group) => group.kind === "disk-change-heartbeat-publish-failed",
						),
				).toHaveLength(1);
				expect(refusedAt()).toBe(0);
			} finally {
				singletons._seedProcessSingletonCellForTests(
					"disk-changes.subscribers",
					{
						schema: "pi-lens.process-singletons",
						version: 1,
						value: new Map(),
					},
				);
			}
		});
	});
});
