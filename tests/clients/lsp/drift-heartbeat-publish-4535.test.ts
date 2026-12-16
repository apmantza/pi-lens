/**
 * #4535 D5: the drift heartbeat publishes what it found.
 *
 * Recurrence this prevents: `drift-heartbeat` was a declared origin and the
 * consumer census marked the diagnostics cache `subscriber` for it, but no
 * production code published it. The census only checks registration against
 * the row, and the cell's test publishes by hand, so a held document rewritten
 * outside pi and healed by the heartbeat left every cached entry that depends
 * on it serving. These cases drive the real `LSPService.sweepDocumentDrift`
 * pass; only the language-server process is faked (`createLSPClient`, the
 * host boundary), and the consumer is the real diagnostics-cache clock.
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();

vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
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

/** One server; each file's root is its directory, so two dirs are two clients. */
function makeServer() {
	return {
		id: "typescript",
		name: "typescript",
		role: "language" as const,
		extensions: [".ts"],
		root: async (filePath: string) => path.dirname(filePath),
		spawn: vi.fn(async () => ({ process: makeFakeProcess(), source: "test" })),
	};
}

/** The fake server process: it keeps the last content it was given. */
function makeClient(openDocuments: Set<string>, root: string) {
	const received: string[] = [];
	return {
		received,
		serverId: "typescript",
		root,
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
				openDocuments.add(path.resolve(filePath));
				received.push(content);
			}),
			change: vi.fn(async () => {}),
			watchedFileChange: vi.fn(),
		},
		waitForDiagnostics: vi.fn(async () => undefined),
	};
}

const ORIGINAL = "export const answer = 42;\nconst unused = 1;\n";
const REWRITTEN = "export const answer = 42;\nexport const extra = 7;\n";
const SAME_LENGTH = "export const answer = 41;\nconst unused = 2;\n";

type Modules = {
	index: typeof import("../../../clients/lsp/index.js");
	session: typeof import("../../../clients/lsp/workspace-diagnostics-session.js");
	disk: typeof import("../../../clients/disk-changes.js");
	ledger: typeof import("../../../clients/degradation-ledger.js");
	paths: typeof import("../../../clients/path-utils.js");
};

let dir: string;
let file: string;
let mods: Modules;
const cleanups: Array<() => void> = [];

async function load(): Promise<Modules> {
	(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
		getServersForFileWithConfig,
	);
	return {
		index: await import("../../../clients/lsp/index.js"),
		session:
			await import("../../../clients/lsp/workspace-diagnostics-session.js"),
		disk: await import("../../../clients/disk-changes.js"),
		ledger: await import("../../../clients/degradation-ledger.js"),
		paths: await import("../../../clients/path-utils.js"),
	};
}

beforeEach(async () => {
	vi.resetModules();
	getServersForFileWithConfig.mockReset();
	createLSPClient.mockReset();
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-lens-heartbeat-"));
	file = path.join(dir, "held.ts");
	await fs.writeFile(file, ORIGINAL, "utf-8");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.doUnmock("../../../clients/disk-change-subscribers.js");
	vi.restoreAllMocks();
	await fs.rm(dir, { recursive: true, force: true });
});

/** A service whose one live client holds `file` at ORIGINAL. */
async function primeService() {
	mods = await load();
	mods.session.resetWorkspaceDiagnosticsCacheSession();
	mods.ledger.resetDegradationLedger();
	const service = new mods.index.LSPService();
	const openDocuments = new Set<string>();
	const client = makeClient(openDocuments, dir);
	getServersForFileWithConfig.mockReturnValue([makeServer()]);
	createLSPClient.mockResolvedValue(client);
	await service.touchFile(file, ORIGINAL, {
		diagnostics: "none",
		clientScope: "primary",
		source: "lsp_sync",
	});
	expect(client.received).toEqual([ORIGINAL]);
	return { service, client };
}

/**
 * When the diagnostics cache last refused entries depending on `file` under
 * `dir`, through its own read seam (0 when never).
 */
function cacheRefusedAt(): number {
	const root = mods.paths.normalizeMapKey(dir);
	const key = mods.paths.normalizeMapKey(file);
	return mods.session.workspaceFileCreatedAtFor(
		() => false,
		(creationRoot) => creationRoot === root,
		(creation) => creation.path === key,
	);
}

/** Every heartbeat publish, read back from the real registry. */
type Seen = { root: string; paths: unknown; kind: string };

function heartbeatPublishes(): Seen[] {
	const seen: Seen[] = [];
	cleanups.push(
		mods.disk.subscribeDiskChange(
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
	return seen;
}

/** Let a detached publish settle (a lazy import plus one fan-out). */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe("the drift heartbeat publishes a change it healed", () => {
	it("refuses the diagnostics-cache entries depending on a held document rewritten outside pi", async () => {
		const { service, client } = await primeService();
		const seen = heartbeatPublishes();
		await fs.writeFile(file, REWRITTEN, "utf-8");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);
		expect(cacheRefusedAt()).toBe(0);
		const before = Date.now();

		const pass = await service.sweepDocumentDrift({ force: true });

		expect(pass?.resynced).toBe(1);
		expect(client.received).toEqual([ORIGINAL, REWRITTEN]);
		await vi.waitFor(() => expect(cacheRefusedAt()).toBeGreaterThan(0));
		expect(cacheRefusedAt()).toBeGreaterThanOrEqual(before);
		expect(seen).toEqual([
			{
				root: mods.paths.normalizeMapKey(dir),
				paths: [mods.paths.normalizeMapKey(file)],
				kind: "observed",
			},
		]);
	});

	it("publishes under the root of the client holding the document and no other", async () => {
		// Two live clients of one server, one per root. Only the client holding
		// the rewritten document names its root: a second root's entries do not
		// depend on a document their client never opened.
		const { service, client } = await primeService();
		const otherDir = await fs.mkdtemp(
			path.join(os.tmpdir(), "pi-lens-heartbeat-b-"),
		);
		cleanups.push(() =>
			fsSync.rmSync(otherDir, { recursive: true, force: true }),
		);
		const otherFile = path.join(otherDir, "other.ts");
		await fs.writeFile(otherFile, ORIGINAL, "utf-8");
		const other = makeClient(new Set<string>(), otherDir);
		createLSPClient.mockResolvedValue(other);
		await service.touchFile(otherFile, ORIGINAL, {
			diagnostics: "none",
			clientScope: "primary",
			source: "lsp_sync",
		});
		expect(other.received).toEqual([ORIGINAL]);
		const seen = heartbeatPublishes();
		await fs.writeFile(file, REWRITTEN, "utf-8");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);

		await service.sweepDocumentDrift({ force: true });
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		await settle();

		expect(client.received).toEqual([ORIGINAL, REWRITTEN]);
		expect(seen.map((change) => change.root)).toEqual([
			mods.paths.normalizeMapKey(dir),
		]);
	});

	it("publishes nothing for a touch that left the bytes as the server holds them", async () => {
		const { service } = await primeService();
		const seen = heartbeatPublishes();
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);

		const pass = await service.sweepDocumentDrift({ force: true });
		await settle();

		expect(pass?.unchanged).toBe(1);
		expect(seen).toEqual([]);
		expect(cacheRefusedAt()).toBe(0);
	});

	it("does not republish a target another detector queued and published", async () => {
		// The queued path is the HEAD look's and the bash path's: their own
		// publish already told every subscriber, so a heartbeat row for it would
		// be a second record of one event.
		const { service, client } = await primeService();
		const seen = heartbeatPublishes();
		const original = await fs.stat(file);
		await fs.writeFile(file, SAME_LENGTH, "utf-8");
		await fs.utimes(file, original.atime, original.mtime);

		await service.resyncGitChangedFiles([file]);
		await settle();

		expect(client.received).toEqual([ORIGINAL, SAME_LENGTH]);
		expect(seen).toEqual([]);
	});

	it("publishes once for a pass two callers joined", async () => {
		const { service } = await primeService();
		const seen = heartbeatPublishes();
		await fs.writeFile(file, REWRITTEN, "utf-8");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);

		await Promise.all([
			service.sweepDocumentDrift({ force: true }),
			service.sweepDocumentDrift({ force: true }),
		]);
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		await settle();

		expect(seen).toHaveLength(1);
	});
});

describe("a heartbeat publish that cannot register its subscribers", () => {
	it("records one bounded row and leaves the pass's own heal in place", async () => {
		vi.doMock(
			"../../../clients/disk-change-subscribers.js",
			async (importOriginal) => ({
				...(await importOriginal<
					typeof import("../../../clients/disk-change-subscribers.js")
				>()),
				ensureDiskChangeSubscribers: () => {
					throw new Error("registration refused");
				},
			}),
		);
		const { service, client } = await primeService();
		await fs.writeFile(file, REWRITTEN, "utf-8");
		const future = new Date(Date.now() + 5_000);
		await fs.utimes(file, future, future);

		const pass = await service.sweepDocumentDrift({ force: true });

		expect(pass?.resynced).toBe(1);
		expect(client.received).toEqual([ORIGINAL, REWRITTEN]);
		await vi.waitFor(() =>
			expect(
				mods.ledger
					.getDegradationSummary()
					.filter(
						(group) => group.kind === "disk-change-heartbeat-publish-failed",
					),
			).toHaveLength(1),
		);
		expect(cacheRefusedAt()).toBe(0);
	});
});
