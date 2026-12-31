/**
 * #1668 — LSPService.notifyExternalFileChange.
 *
 * Cross-layer seam for a disk change (bash write/delete) that never went
 * through open-document sync. Only reaches ALREADY-ACTIVE clients for the
 * file's matching servers — a server never spawned has no stale cache to
 * correct, so this must never spawn one just to deliver the notification.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { setupTestEnvironment, useTrackedTempDirs } from "../test-utils.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();

vi.mock("../../../clients/lsp/client.js", () => ({ createLSPClient }));

const FILE = "C:/repo/main.ts";

function makeServer(id: string, root = "C:/repo") {
	return {
		id,
		name: id,
		extensions: [".ts"],
		idleEviction: "resident",
		root: async () => root,
		spawn: vi.fn(async () => ({
			process: {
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
			},
			source: "test",
		})),
	};
}

function makeClient(root = "C:/repo") {
	return {
		root,
		isAlive: () => true,
		shutdown: vi.fn(async () => {}),
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({}),
		diagnosticsVersion: 0,
		getDiagnostics: vi.fn(() => []),
		notify: {
			announceCreated: () => undefined,
			announceReturned: vi.fn(),
			flushWatched: vi.fn(),
			open: vi.fn(async (..._args: unknown[]) => {}),
			watchedFileChange: vi.fn(),
		},
		waitForDiagnostics: vi.fn(async () => undefined),
	};
}

describe("LSPService.notifyExternalFileChange (#1668)", () => {
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("delivers to an already-active client's watch queue via notify.watchedFileChange", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const server = makeServer("typescript");
		const client = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		createLSPClient.mockResolvedValue(client);

		// Spawn the client the normal way first (mirrors an already-open file).
		await service.getClientForFile(FILE);
		expect(client.notify.watchedFileChange).not.toHaveBeenCalled();

		await service.notifyExternalFileChange(FILE, 3);

		expect(client.notify.watchedFileChange).toHaveBeenCalledTimes(1);
		expect(client.notify.watchedFileChange).toHaveBeenCalledWith(FILE, 3);
	});

	// Recurrence (#6541): each file of a deleted folder walked for its server
	// root, about 12 ms each, so a folder of 5,000 files cost 63 s.
	it("sends a deleted folder's files as one flush, with no root walk per file", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const client = makeClient();
		const flushWatched = vi.fn();
		Object.assign(client.notify, { flushWatched });
		getServersForFileWithConfig.mockReturnValue([server]);
		createLSPClient.mockResolvedValue(client);
		await service.getClientForFile(FILE);
		const walked = vi.spyOn(server, "root");

		const files = [FILE, "C:/repo/b.ts", "C:/repo/deep/c.ts"];
		service.sendDeletedFiles(files);

		expect(client.notify.watchedFileChange.mock.calls).toEqual(
			files.map((file) => [file, 3]),
		);
		expect(flushWatched).toHaveBeenCalledTimes(1);
		expect(walked).not.toHaveBeenCalled();
	});

	it("never spawns a client just to deliver the notification", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const server = makeServer("typescript");
		getServersForFileWithConfig.mockReturnValue([server]);
		createLSPClient.mockResolvedValue(makeClient());

		// No prior getClientForFile call — the server was never spawned.
		await service.notifyExternalFileChange(FILE, 3);

		expect(createLSPClient).not.toHaveBeenCalled();
		expect(server.spawn).not.toHaveBeenCalled();
	});

	it("reaches every matching server, not just the first", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();

		const primary = makeServer("typescript");
		const aux = makeServer("opengrep");
		const primaryClient = makeClient();
		const auxClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([primary, aux]);
		createLSPClient
			.mockResolvedValueOnce(primaryClient)
			.mockResolvedValueOnce(auxClient);

		await service.getClientsForFile(FILE);
		await service.notifyExternalFileChange(FILE, 3);

		expect(primaryClient.notify.watchedFileChange).toHaveBeenCalledTimes(1);
		expect(primaryClient.notify.watchedFileChange).toHaveBeenCalledWith(
			FILE,
			3,
		);
		expect(auxClient.notify.watchedFileChange).toHaveBeenCalledTimes(1);
		expect(auxClient.notify.watchedFileChange).toHaveBeenCalledWith(FILE, 3);
	});

	it("announces a changed file to a live sibling root", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const owningClient = makeClient();
		const siblingClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", owningClient);
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);
		state.clients.set("typescript-jedi:c:/repo/packages/jedi", makeClient());

		await service.touchFile(FILE, "export type T = 'new';\n");
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(owningClient.notify.watchedFileChange).not.toHaveBeenCalled();
		expect(siblingClient.notify.watchedFileChange).toHaveBeenCalledWith(
			FILE,
			2,
		);
		expect(
			(
				state.clients.get(
					"typescript-jedi:c:/repo/packages/jedi",
				) as ReturnType<typeof makeClient>
			).notify.watchedFileChange,
		).not.toHaveBeenCalled();
	});

	it("announces each distinct touchFile content to a live sibling root", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const owningClient = makeClient();
		const siblingClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", owningClient);
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);

		await service.touchFile(FILE, "export type T = 'old';\n");
		await service.touchFile(FILE, "export type T = 'new';\n");
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(siblingClient.notify.watchedFileChange).toHaveBeenCalledTimes(2);
	});

	it("records content when no sibling is live, then announces after respawn", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const owningClient = makeClient();
		const siblingClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", owningClient);
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);

		const { fileChanges } = service as unknown as {
			fileChanges: {
				announceToSiblings(path: string, content: string): Promise<void>;
			};
		};
		const announce = fileChanges.announceToSiblings.bind(fileChanges);
		await announce(FILE, "old");
		state.clients.delete("typescript:c:/repo/packages/a");
		await announce(FILE, "new");
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);
		await announce(FILE, "old");

		expect(siblingClient.notify.watchedFileChange).toHaveBeenCalledTimes(2);
		expect(siblingClient.notify.watchedFileChange).toHaveBeenLastCalledWith(
			FILE,
			2,
		);
	});

	it("records a bounded degradation when sibling notification fails", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../clients/degradation-ledger.js");
		resetDegradationLedger();
		const service = new LSPService();
		const server = makeServer("typescript");
		const owningClient = makeClient();
		const siblingClient = makeClient();
		siblingClient.notify.watchedFileChange.mockImplementation(() => {
			throw new Error("watch queue unavailable");
		});
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", owningClient);
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);

		await service.touchFile(FILE, "broken");
		await new Promise<void>((resolve) => setImmediate(resolve));

		const group = getDegradationSummary().find(
			(entry) => entry.kind === "lsp-sibling-announcement",
		);
		expect(group?.count).toBe(1);
	});

	it("notifies same-server sibling roots for external changes", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const owningClient = makeClient();
		const siblingClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", owningClient);
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);

		await service.notifyExternalFileChange(FILE, 3);

		expect(owningClient.notify.watchedFileChange).toHaveBeenCalledWith(FILE, 3);
		expect(siblingClient.notify.watchedFileChange).toHaveBeenCalledWith(
			FILE,
			3,
		);
	});

	it("does not re-announce unchanged content and bounds the hash table", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const siblingClient = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set("typescript:c:/repo", makeClient());
		state.clients.set("typescript:c:/repo/packages/a", siblingClient);
		const { fileChanges } = service as unknown as {
			fileChanges: {
				announceToSiblings(path: string, content: string): Promise<void>;
			};
		};
		const announce = fileChanges.announceToSiblings.bind(fileChanges);

		await announce("C:/repo/packages/a.ts", "same");
		await announce("C:/repo/packages/a.ts", "same");
		expect(siblingClient.notify.watchedFileChange).toHaveBeenCalledTimes(1);

		for (let index = 0; index < 1025; index += 1) {
			await announce(`C:/repo/packages/${index}.ts`, String(index));
		}
		const hashes = (
			service as unknown as {
				fileChanges: { siblingAnnouncementHashes: { size: number } };
			}
		).fileChanges.siblingAnnouncementHashes;
		expect(hashes.size).toBe(1024);
	});
});

// Recurrence (#5501): a `Cargo.toml` fixed after rust-analyzer failed to load
// its workspace reached no server, because the name routes by extension to the
// TOML server and `rust` was not named for it. The closed config list names the
// server; a client that is not live is never spawned for it.
describe("LSPService.notifyOutOfBandFileChanges manifest routing (#5501)", () => {
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	it.each([
		["Cargo.toml", "rust"],
		["go.mod", "go"],
		["go.work", "go"],
	])(
		"sends %s to the live %s client and to no other language server",
		async (name, serverId) => {
			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			const manifest = `C:/repo/${name}`;
			// The extension route a manifest takes on its own: `.toml` names the TOML
			// server and `.mod` names none.
			getServersForFileWithConfig.mockImplementation((file: string) =>
				file.endsWith(".toml") ? [makeServer("toml")] : [],
			);
			const target = makeClient();
			const other = makeClient();
			const state = (
				service as unknown as { state: { clients: Map<string, unknown> } }
			).state;
			state.clients.set(`${serverId}:c:/repo`, target);
			state.clients.set("typescript:c:/repo", other);

			service.notifyOutOfBandFileChanges([{ filePath: manifest, type: 2 }]);

			expect(target.notify.watchedFileChange).toHaveBeenCalledWith(manifest, 2);
			expect(other.notify.watchedFileChange).not.toHaveBeenCalled();
			expect(createLSPClient).not.toHaveBeenCalled();
		},
	);

	it("delivers earlier returns and keeps an unstattable path gone for the next look", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { normalizeMapKey } = await import("../../../clients/path-utils.js");
		const service = new LSPService();
		const server = makeServer("typescript");
		const client = makeClient();
		getServersForFileWithConfig.mockReturnValue([server]);
		const internals = service as unknown as {
			state: { clients: Map<string, unknown> };
			fileChanges: {
				unheldStamps: Map<string, { size: number; mtimeMs: number }>;
				stampGone(key: string): void;
			};
		};
		const first = "C:/repo/first.ts";
		const second = "C:/repo/second.ts";
		internals.state.clients.set("typescript:c:/repo", client);
		internals.fileChanges.stampGone(normalizeMapKey(first));
		internals.fileChanges.stampGone(normalizeMapKey(second));
		const statSync = fs.statSync.bind(fs);
		let refuseSecond = true;
		const spy = vi.spyOn(fs, "statSync").mockImplementation(((
			target: fs.PathLike,
			...rest: never[]
		) => {
			if (target === second && refuseSecond)
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			if (target === first) return { size: 1, mtimeMs: 10 } as fs.Stats;
			if (target === second) return { size: 2, mtimeMs: 20 } as fs.Stats;
			return statSync(target, ...rest);
		}) as never);
		syncBuiltinESMExports();
		try {
			expect(() =>
				service.notifyOutOfBandFileChanges([
					{ filePath: first, type: 2 },
					{ filePath: second, type: 2 },
				]),
			).not.toThrow();
			expect(client.notify.announceReturned).toHaveBeenCalledWith([first]);
			expect(
				internals.fileChanges.unheldStamps.get(normalizeMapKey(second)),
			).toEqual({
				size: -1,
				mtimeMs: 0,
			});
			refuseSecond = false;
			service.notifyOutOfBandFileChanges([{ filePath: second, type: 2 }]);
			expect(client.notify.announceReturned).toHaveBeenCalledWith([second]);
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});
});

describe("a gone path whose stat throws (#6665 r4)", () => {
	useTrackedTempDirs("pi-lens-6665-r4-");

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * An existing parent whose entry cannot be statted. On POSIX a self-looping
	 * symlink gives ELOOP. Windows CI cannot create symlinks without a privilege,
	 * so there a regular file where the directory belongs gives ENOTDIR.
	 */
	function blockedPath(root: string, name: string) {
		const dir = path.join(root, "blocked");
		const file = path.join(dir, name);
		const windows = process.platform === "win32";
		if (windows) {
			fs.writeFileSync(dir, "not a directory");
		} else {
			fs.mkdirSync(dir);
			fs.symlinkSync(name, file);
		}
		let readable = false;
		return {
			file,
			makeReadable() {
				readable = true;
				if (windows) fs.rmSync(dir, { force: true });
				else fs.unlinkSync(file);
				if (windows) fs.mkdirSync(dir);
				fs.writeFileSync(file, "export const a = 1;\n");
			},
			cleanup() {
				if (readable) return;
				fs.rmSync(dir, { recursive: true, force: true });
			},
		};
	}

	function internalsOf(service: unknown) {
		return service as unknown as {
			state: { clients: Map<string, unknown> };
			fileChanges: {
				unheldStamps: Map<string, { size: number; mtimeMs: number }>;
				stampGone(key: string): void;
			};
		};
	}

	it("notifyExternalFileChange does not reject and the next file of a workspace edit is still announced", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const root = setupTestEnvironment("pi-lens-6665-r4-").tmpDir;
		const service = new LSPService();
		const server = makeServer("typescript", root);
		const client = makeClient(root);
		getServersForFileWithConfig.mockReturnValue([server]);
		const internals = internalsOf(service);
		const blocked = blockedPath(root, "first.ts");
		const second = path.join(root, "second.ts");
		fs.writeFileSync(second, "export const b = 1;\n");
		internals.state.clients.set(`typescript:${normalizeMapKey(root)}`, client);
		internals.fileChanges.stampGone(normalizeMapKey(blocked.file));
		expect(() =>
			fs.statSync(blocked.file, { throwIfNoEntry: false }),
		).toThrow();
		try {
			await expect(
				service.notifyExternalFileChange(blocked.file, 2),
			).resolves.toBeUndefined();
			// A workspace edit awaits each file in turn; a rejection stops the rest.
			await service.notifyExternalFileChange(second, 2);
			expect(client.notify.watchedFileChange).toHaveBeenCalledWith(second, 2);
			expect(client.notify.announceReturned).not.toHaveBeenCalled();
			expect(
				internals.fileChanges.unheldStamps.get(normalizeMapKey(blocked.file)),
			).toEqual({ size: -1, mtimeMs: 0 });
			blocked.makeReadable();
			await service.notifyExternalFileChange(blocked.file, 2);
			expect(client.notify.announceReturned).toHaveBeenCalledWith([
				blocked.file,
			]);
		} finally {
			blocked.cleanup();
		}
	});

	it("touchFile still opens and checks the document, and announces the returned path once readable", async () => {
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const root = setupTestEnvironment("pi-lens-6665-r4-").tmpDir;
		const service = new LSPService();
		const server = makeServer("typescript", root);
		const client = makeClient(root);
		getServersForFileWithConfig.mockReturnValue([server]);
		const internals = internalsOf(service);
		const blocked = blockedPath(root, "touch.ts");
		internals.state.clients.set(`typescript:${normalizeMapKey(root)}`, client);
		internals.fileChanges.stampGone(normalizeMapKey(blocked.file));
		expect(() =>
			fs.statSync(blocked.file, { throwIfNoEntry: false }),
		).toThrow();
		const content = "export const a = 1;\n";
		try {
			const result = await service.touchFile(blocked.file, content, {
				diagnostics: "document",
				source: "write-6665-r4",
			});
			expect(result).toBeDefined();
			expect(client.notify.open).toHaveBeenCalledTimes(1);
			expect(client.notify.open.mock.calls[0]?.[0]).toBe(blocked.file);
			expect(client.notify.open.mock.calls[0]?.[1]).toBe(content);
			expect(client.getDiagnostics).toHaveBeenCalledWith(blocked.file);
			expect(
				internals.fileChanges.unheldStamps.get(normalizeMapKey(blocked.file)),
			).toEqual({ size: -1, mtimeMs: 0 });
			blocked.makeReadable();
			client.notify.announceReturned.mockClear();
			await service.touchFile(blocked.file, "export const a = 2;\n", {
				diagnostics: "none",
				source: "write-6665-r4-again",
			});
			expect(client.notify.announceReturned).toHaveBeenCalledWith([
				blocked.file,
			]);
		} finally {
			blocked.cleanup();
		}
	});
});
