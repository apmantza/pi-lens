// flake-shape: raw-timer-wait — the #5961 case needs a real file birth later than the client start; birthtime cannot be faked
// flake-shape: real-process-spawn — Created versus Changed is read off the real didChangeWatchedFiles wire; Pyrefly's failed-lookup behavior exists only in a real server
/**
 * #4320: Pyrefly keeps a failed `import new_module` lookup after the module is
 * created, and only a `workspace/didChangeWatchedFiles` Created (1) clears it —
 * Changed (2) does not. `handleNotifyOpenOnce` probed `access(file)` AFTER the
 * file was on disk and sent Changed for every file that existed, so a file pi
 * (or anything else) had just created was announced as an edit.
 *
 * These cases drive the real `createLSPClient` over a real stdio JSON-RPC wire
 * to the fake server and read the frames the SERVER received, echoed back
 * through `$/test/watchedFilesReceived`. State table (event the server gets):
 *
 *   file written after the client started, first open  -> Created (1)
 *   file that existed before the client started        -> Changed (2)
 *   Created, then Changed for the same URI in a window -> Created (1)
 *   reopen of a file already announced Created         -> Changed (2)
 *   ... unless a Deleted for it came in between         -> Created (1)
 *   existing file pi-lens replaced atomically          -> Changed (2)
 *   batch announcement of a new file, then its open    -> Created (1), Changed (2)
 *   document with no file on disk (unsaved buffer)     -> Created (1)
 *   silent (cascade) open                              -> nothing
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	killProcessTree,
	createLSPClient,
} from "../../../clients/lsp/client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { writeFileAtomicAsync } from "../../../clients/atomic-write.js";
import { noteAtomicReplace } from "../../../clients/path-birth.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	FILE_DELETED,
} from "../../../clients/lsp/watch-queue.js";
import {
	resetWorkspaceDiagnosticsCacheSession,
	workspaceFileCreatedAtFor,
} from "../../../clients/lsp/workspace-diagnostics-session.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import type { launchLSP } from "../../../clients/lsp/launch.js";

import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { setupTestEnvironment, useTrackedTempDirs } from "../test-utils.js";

useTrackedTempDirs("pi-lens-4320-");

type Frame = Array<{ uri: string; type: number }>;

type LSPTestClient = NonNullable<Awaited<ReturnType<typeof createLSPClient>>>;

/**
 * #5974 F1 (review of #5977): the requests `documentUri` names, each sent for a
 * file spelled through the link. `method` is the wire method the fake server
 * traces; `send` makes the call.
 */
const LINK_REQUESTS: Array<{
	name: string;
	method: string;
	send: (client: LSPTestClient, file: string) => Promise<unknown>;
}> = [
	{
		name: "definition",
		method: "textDocument/definition",
		send: (c, f) => c.definition(f, 0, 0),
	},
	{
		name: "hover",
		method: "textDocument/hover",
		send: (c, f) => c.hover(f, 0, 0),
	},
	{
		name: "documentSymbol",
		method: "textDocument/documentSymbol",
		send: (c, f) => c.documentSymbol(f),
	},
	{
		name: "rename",
		method: "textDocument/rename",
		send: (c, f) => c.rename(f, 0, 0, "renamed"),
	},
	{
		name: "codeAction",
		method: "textDocument/codeAction",
		send: (c, f) => c.codeAction(f, 0, 0, 0, 1),
	},
	{
		name: "pull diagnostics",
		method: "textDocument/diagnostic",
		send: (c, f) => c.waitForDiagnostics(f, 2_000),
	},
];

describe("didChangeWatchedFiles type for an opened file (#4320)", () => {
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let dir: string;
	let received: Frame[] = [];
	let waiters: Array<{ count: number; resolve: () => void }> = [];

	/**
	 * A file that predates the client by far more than the birth margin: this
	 * test file itself, checked out before any test in the run started.
	 */
	const OLD_FILE = fileURLToPath(import.meta.url);

	const startClient = async (
		root = dir,
		env: Record<string, string> = {},
		serverId = "fake-watch-4320",
		launchVariant?: "override",
		echoesOwnNotice?: boolean,
	): Promise<void> => {
		proc = await spawnFakeLspServer({
			cwd: root,
			env: { ...process.env, FAKE_LSP_ECHO_WATCHED_FILES: "1", ...env },
		});
		client = await createLSPClient({
			serverId,
			process: proc,
			root,
			launchVariant,
			echoesOwnNotice,
		});
		client.connection.onNotification(
			"$/test/watchedFilesReceived",
			(params: { changes: Frame }) => {
				received.push(params.changes);
				for (const waiter of waiters) {
					if (received.length >= waiter.count) waiter.resolve();
				}
			},
		);
	};

	/** Resolves once the server has received `count` frames in total. */
	const framesReceived = (count: number): Promise<Frame[]> =>
		new Promise((resolve) => {
			if (received.length >= count) resolve(received);
			else waiters.push({ count, resolve: () => resolve(received) });
		});

	/**
	 * Opens a second new file after the case under test. Its frame is a later
	 * debounce window, and the wire is ordered, so every frame the case could
	 * still emit has arrived by the time the sentinel's frame does.
	 */
	const sentinelFrame = async (): Promise<Frame> => {
		const file = path.join(dir, "sentinel.ts");
		fs.writeFileSync(file, "export const sentinel = 1;\n");
		await client!.notify.open(
			file,
			"export const sentinel = 1;\n",
			"typescript",
		);
		const frames = await framesReceived(received.length + 1);
		const last = frames.at(-1)!;
		expect(last).toEqual([{ uri: pathToFileURL(file).href, type: 1 }]);
		return last;
	};

	beforeEach(() => {
		received = [];
		waiters = [];
		dir = setupTestEnvironment("pi-lens-4320-").tmpDir;
	});

	afterEach(async () => {
		try {
			await client?.shutdown();
		} catch {
			/* ignore */
		}
		try {
			if (proc) await killProcessTree(proc.process, proc.pid);
		} catch {
			/* ignore */
		}
		client = undefined;
		proc = undefined;
	});

	/** Send a server-to-client request and wait for the client's answer. */
	const fromServer = async (
		method: string,
		params: Record<string, unknown>,
	): Promise<void> => {
		const answered = new Promise<void>((resolve) => {
			const seen = client!.connection.onNotification("$/test/answered", () => {
				seen.dispose();
				resolve();
			});
		});
		await client!.connection.sendNotification("$/test/sendRequest", {
			id: "test-request",
			request: { method, params },
		});
		await answered;
	};

	const registerWatchers = (watchers: unknown, id = "watch") =>
		fromServer("client/registerCapability", {
			registrations: [
				{
					id,
					method: "workspace/didChangeWatchedFiles",
					registerOptions: { watchers },
				},
			],
		});

	const unregisterWatchers = (id = "watch") =>
		fromServer("client/unregisterCapability", {
			unregisterations: [{ id, method: "workspace/didChangeWatchedFiles" }],
		});

	/** Queue an edit per name in `dir`, then flush the window now. */
	const changeAndFlush = (...names: string[]): void => {
		for (const name of names) {
			client!.notify.watchedFileChange(path.join(dir, name), FILE_CHANGED);
		}
		client!.notify.flushWatched?.();
	};

	/** The names in the server's `count`th frame. */
	const frameNames = async (count: number): Promise<string[]> =>
		(await framesReceived(count))[count - 1].map((c) =>
			c.uri.slice(c.uri.lastIndexOf("/") + 1),
		);

	/**
	 * A client whose start reads an hour ahead, so every file the case writes
	 * predates it and its first open queues Changed.
	 */
	const startLateClient = async (root = dir, serverId?: string) => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
		try {
			await startClient(root, {}, serverId);
		} finally {
			vi.useRealTimers();
		}
	};

	const writeOld = (at: string, ...names: string[]): void => {
		for (const name of names) fs.writeFileSync(path.join(at, name), "x\n");
	};

	const openFile = (at: string, name: string) =>
		client!.notify.open(path.join(at, name), "x\n", "typescript");

	// #6524 recurrence: the echo flag dropped between the client and the owner
	// of its watched files, so a groovy server is told of its own first open.
	it.each([
		{ echoes: true, told: ["other.ts"] },
		{ echoes: false, told: ["new.ts", "other.ts"] },
	])(
		"tells the server of its own first open unless it echoes it ($echoes)",
		async ({ echoes, told }) => {
			await startClient(dir, {}, undefined, undefined, echoes);
			writeOld(dir, "new.ts", "other.ts");
			await openFile(dir, "new.ts");
			changeAndFlush("other.ts");
			const names = () =>
				received.flat().map((c) => c.uri.slice(c.uri.lastIndexOf("/") + 1));
			while (!names().includes("other.ts")) {
				await framesReceived(received.length + 1);
			}
			expect(names()).toEqual(told);
		},
	);

	// #5961 recurrence: the registration was stored and its watchers never read.
	it("holds back only its own notice for a file no watcher could cover (#5961)", async (ctx) => {
		requireBirthtime(ctx);
		writeOld(dir, "smoke.gleam", "gleam.toml");
		await startLateClient();
		await openFile(dir, "smoke.gleam");
		// queued before the registration lands: decided at the flush
		await registerWatchers([{ globPattern: "**/gleam.toml", kind: 2 }]);
		client!.notify.flushWatched!();
		await openFile(dir, "gleam.toml");
		client!.notify.flushWatched!();
		expect(await frameNames(1)).toEqual(["gleam.toml"]);
		// deleted and out-of-band changes go out whatever the glob says
		client!.notify.watchedFileChange(
			path.join(dir, "gone.gleam"),
			FILE_DELETED,
		);
		changeAndFlush("edited.gleam");
		expect(await frameNames(2)).toEqual(["gone.gleam", "edited.gleam"]);
	});

	// #5961 recurrence: a file written just before the server started was
	// announced Created, escaped the hold, and gleam swallowed the next clear.
	it("holds the Created of a file the server could see at start, not of a new one (#5961)", async (ctx) => {
		requireBirthtime(ctx);
		writeOld(dir, "seen.gleam");
		// started 50 ms after the file was written: inside the birth margin
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 50 });
		try {
			await startClient();
		} finally {
			vi.useRealTimers();
		}
		await registerWatchers([{ globPattern: "**/gleam.toml", kind: 2 }]);
		await openFile(dir, "seen.gleam");
		client!.notify.flushWatched!();
		await new Promise((resolve) => setTimeout(resolve, 60));
		writeOld(dir, "new.gleam");
		await openFile(dir, "new.gleam");
		client!.notify.flushWatched!();
		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(path.join(dir, "new.gleam")).href, type: 1 },
		]);
	});

	it("sends an own notice that another event merged into (#5961)", async (ctx) => {
		requireBirthtime(ctx);
		writeOld(dir, "a.gleam");
		await startLateClient();
		await registerWatchers([{ globPattern: "**/gleam.toml" }]);
		await openFile(dir, "a.gleam");
		changeAndFlush("a.gleam");
		expect(await frameNames(1)).toEqual(["a.gleam"]);
	});

	// #6476 review: a full-path match dropped every event under these roots.
	it.for(["p[1]", "linked"])(
		"sends a notice its watcher covers under a root named %s (#5961)",
		async (name, ctx) => {
			requireBirthtime(ctx);
			let root = path.join(dir, name);
			if (name === "linked") {
				const real = path.join(dir, "real");
				fs.mkdirSync(real);
				try {
					fs.symlinkSync(real, root, "junction");
				} catch {
					ctx.skip("cannot create a directory link here");
				}
			} else fs.mkdirSync(root);
			writeOld(root, "a.rs");
			await startLateClient(root);
			await registerWatchers([{ globPattern: `${root}/**/*.rs` }]);
			await openFile(root, "a.rs");
			client!.notify.flushWatched!();
			expect(await frameNames(1)).toEqual(["a.rs"]);
		},
	);

	it.for([
		"textDocument/didOpen",
		"textDocument/didChange",
		"closed",
		"reopen",
	])(
		"sends a waiting notice when the server lacks the text: %s (#5961)",
		async (lost, ctx) => {
			requireBirthtime(ctx);
			writeOld(dir, "a.gleam");
			// opengrep re-syncs by close and reopen
			await startLateClient(dir, lost === "reopen" ? "opengrep" : undefined);
			await registerWatchers([{ globPattern: "**/gleam.toml" }]);
			const real = client!.connection.sendNotification.bind(client!.connection);
			let opens = 0;
			vi.spyOn(client!.connection, "sendNotification").mockImplementation(((
				method: string,
				params: unknown,
			) =>
				method === lost ||
				(lost === "reopen" &&
					method === "textDocument/didOpen" &&
					++opens === 2)
					? Promise.reject(
							Object.assign(new Error("closed"), {
								code: "ERR_STREAM_DESTROYED",
							}),
						)
					: real(method, params)) as never);
			await openFile(dir, "a.gleam");
			if (lost === "textDocument/didChange") {
				await client!.notify.open(
					path.join(dir, "a.gleam"),
					"y\n",
					"typescript",
				);
			}
			if (lost === "reopen") await openFile(dir, "a.gleam");
			if (lost === "closed") {
				await client!.closeDocument(path.join(dir, "a.gleam"));
			}
			client!.notify.flushWatched!();
			expect(await frameNames(1)).toEqual(["a.gleam"]);
		},
	);

	it("applies a withdrawal, and sends everything once none is left (#5961)", async (ctx) => {
		requireBirthtime(ctx);
		writeOld(dir, "a.gleam", "b.gleam", "c.gleam");
		await startLateClient();
		await registerWatchers([{ globPattern: "**/gleam.toml" }]);
		await registerWatchers([{ globPattern: "**/*.gleam" }], "source");
		await openFile(dir, "a.gleam");
		client!.notify.flushWatched!();
		expect(await frameNames(1)).toEqual(["a.gleam"]);
		await unregisterWatchers("source");
		await openFile(dir, "b.gleam");
		client!.notify.flushWatched!();
		await unregisterWatchers();
		await openFile(dir, "c.gleam");
		client!.notify.flushWatched!();
		expect(await frameNames(2)).toEqual(["c.gleam"]);
	});

	it("records once for a watcher it cannot read (#5961)", async (ctx) => {
		requireBirthtime(ctx);
		resetDegradationLedger();
		writeOld(dir, "a.gleam");
		await startLateClient();
		await registerWatchers([{ globPattern: 7 }]);
		await registerWatchers([{ globPattern: 7 }], "again");
		await openFile(dir, "a.gleam");
		client!.notify.flushWatched!();
		expect(await frameNames(1)).toEqual(["a.gleam"]);
		expect(
			getDegradationSummary()
				.filter((group) => group.kind === "lsp-watch-pattern-unreadable")
				.map((group) => group.count),
		).toEqual([1]);
	});

	/** The Created rows need a filesystem that reports a birth time. */
	const requireBirthtime = (ctx: { skip: (note?: string) => never }) => {
		const probe = path.join(dir, "birthtime-probe");
		fs.writeFileSync(probe, "x");
		if (!(fs.statSync(probe).birthtimeMs > 0)) {
			ctx.skip("filesystem reports no birth time");
		}
	};

	it("sends Created for a file written after the client started", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "new_module.ts");
		fs.writeFileSync(file, "export const created = 1;\n");

		await client!.notify.open(
			file,
			fs.readFileSync(file, "utf8"),
			"typescript",
		);

		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
	});

	it("sends Changed for a file that existed before the client started", async () => {
		await startClient();

		await client!.notify.open(
			OLD_FILE,
			fs.readFileSync(OLD_FILE, "utf8"),
			"typescript",
		);

		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(OLD_FILE).href, type: 2 },
		]);
	});

	it("keeps Created when a Changed for the same file lands in the same window", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "both.ts");
		fs.writeFileSync(file, "export const both = 1;\n");

		await client!.notify.open(
			file,
			fs.readFileSync(file, "utf8"),
			"typescript",
		);
		client!.notify.watchedFileChange(file, 2);

		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
		// one frame for the window, not a Created followed by a Changed
		await sentinelFrame();
		expect(received).toHaveLength(2);
	});

	// #4320 r2: round 1 repeated Created on every reopen of a file born after
	// the client started, and each one moved the cache's creation marker, so a
	// file created once kept refusing that server's cached findings for good.
	it("sends Changed when a file already announced Created is reopened", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "reopened.ts");
		fs.writeFileSync(file, "export const r = 1;\n");
		await client!.notify.open(file, "export const r = 1;\n", "typescript");
		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);

		await client!.closeDocument(file);
		await client!.notify.open(file, "export const r = 1;\n", "typescript");

		expect((await framesReceived(2))[1]).toEqual([
			{ uri: pathToFileURL(file).href, type: 2 },
		]);
	});

	// #4320 r2: a Deleted makes the server forget the path, so the next
	// creation must be announced again.
	it("announces Created again after a Deleted for the path", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "recreated.ts");
		fs.writeFileSync(file, "export const r = 1;\n");
		await client!.notify.open(file, "export const r = 1;\n", "typescript");
		await framesReceived(1);
		await client!.closeDocument(file);
		client!.notify.watchedFileChange(file, 3);
		await framesReceived(2);

		await client!.notify.open(file, "export const r = 1;\n", "typescript");

		expect((await framesReceived(3))[2]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
	});

	// #4320 r2 (F3): a pi-lens writer replaces the file through a temp file and
	// a rename, so the edited file has a new inode born now. Round 1 announced
	// it as Created. The writer here is the fix-run restore's pair
	// (clients/fix-run-restore.ts): the atomic write, then the replace record.
	// The partial apply's own writer was the first member; it is gone (#5120).
	it("sends Changed for an existing file pi-lens replaced atomically", async (ctx) => {
		const file = path.join(dir, "existing.ts");
		try {
			// shares OLD_FILE's inode, born long before this client
			fs.linkSync(OLD_FILE, file);
		} catch {
			ctx.skip("cannot hard-link across filesystems here");
		}
		await startClient();
		const before = fs.statSync(file);
		await writeFileAtomicAsync(file, "// edited\n", { bestEffort: false });
		noteAtomicReplace(before, fs.statSync(file));
		if (fs.statSync(file).birthtimeMs === fs.statSync(OLD_FILE).birthtimeMs) {
			ctx.skip("the rename kept the birth time; nothing to distinguish");
		}

		await client!.notify.open(
			file,
			fs.readFileSync(file, "utf8"),
			"typescript",
		);

		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 2 },
		]);
	});

	// #4320 r2 (F1): a batch announces a new file before it serves any cached
	// answer. The Created leaves once; the file's own open later in the batch is
	// then Changed rather than a second Created, which would move the cache's
	// creation marker past answers the batch just recorded.
	it("announces a new file once, and its later open is Changed", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "announced.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const entry = { filePath: file, stat: fs.statSync(file) };

		client!.notify.announceCreated!([entry]);
		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
		client!.notify.announceCreated!([entry]);
		await client!.notify.open(file, "export const a = 1;\n", "typescript");

		expect((await framesReceived(2))[1]).toEqual([
			{ uri: pathToFileURL(file).href, type: 2 },
		]);
	});

	it("sends Created for a document that has no file on disk", async () => {
		await startClient();
		const file = path.join(dir, "unsaved.ts");

		await client!.notify.open(file, "export const u = 1;\n", "typescript");

		expect((await framesReceived(1))[0]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
	});

	// #4320 r3 (G3): a Created for an unsaved document tells the server of a
	// buffer, not a file. Remembering it would turn the file's real creation
	// on disk into Changed, and Pyrefly would keep the failed lookup.
	it("announces Created when an unsaved document's file is later written", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "saved-later.ts");
		await client!.notify.open(file, "export const s = 1;\n", "typescript");
		await framesReceived(1);
		await client!.closeDocument(file);

		fs.writeFileSync(file, "export const s = 1;\n");
		await client!.notify.open(file, "export const s = 1;\n", "typescript");

		expect((await framesReceived(2))[1]).toEqual([
			{ uri: pathToFileURL(file).href, type: 1 },
		]);
	});

	it("sends nothing for a silent open of a new file", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const file = path.join(dir, "silent.ts");
		fs.writeFileSync(file, "export const s = 1;\n");

		await client!.notify.open(
			file,
			"export const s = 1;\n",
			"typescript",
			false,
			true,
		);
		await sentinelFrame();

		// the sentinel's frame is the only one: the silent open sent none
		expect(received).toHaveLength(1);
	});

	/**
	 * #5974: the client root is a path identity (#5954), while pi's own write
	 * and the out-of-band look can spell a file through a link to it (on
	 * Windows, the 8.3 `RUNNER~1` TEMP). pyright left a missing import in place
	 * for a module pi-lens created, and ignored a `pyrightconfig.json` created
	 * after start, because the watched-files events named the link spelling,
	 * outside its workspace (Windows smoke run 48298666749). Built as
	 * `<dir>/ws` (the root) and `<dir>/ws-link` pointing at it.
	 */
	describe("a file spelled outside the root it lives in (#5974)", () => {
		let root: string;
		let link: string;

		beforeEach((ctx) => {
			root = path.join(dir, "ws");
			link = path.join(dir, "ws-link");
			fs.mkdirSync(root);
			try {
				fs.symlinkSync(root, link, "junction");
			} catch {
				ctx.skip("cannot create a directory link here");
			}
		});

		it("names a file pi-lens opens through the link by its root spelling", async () => {
			await startClient(root);
			const spelled = path.join(link, "created_mod.ts");
			fs.writeFileSync(spelled, "export const m = 1;\n");

			await client!.notify.open(spelled, "export const m = 1;\n", "typescript");

			const expected = pathToFileURL(path.join(root, "created_mod.ts")).href;
			expect((await framesReceived(1))[0].map((c) => c.uri)).toEqual([
				expected,
			]);
			// the didOpen went out under the same URI the open recorded
			expect(client!.getDocumentUri(spelled)).toBe(expected);
		});

		it("names an out-of-band change spelled through the link by its root spelling", async () => {
			await startClient(root);
			const config = path.join(link, "pyrightconfig.json");
			fs.writeFileSync(config, "{}\n");

			client!.notify.watchedFileChange(config, 1);
			client!.notify.watchedFileChange(path.join(link, "gone.py"), 3);
			client!.notify.flushWatched!();

			expect((await framesReceived(1))[0]).toEqual([
				{
					uri: pathToFileURL(path.join(root, "pyrightconfig.json")).href,
					type: 1,
				},
				{ uri: pathToFileURL(path.join(root, "gone.py")).href, type: 3 },
			]);
		});

		// Recurrence guarded: re-spelling every path through its real directory
		// would move an in-tree linked directory's files to their target's name
		// (and pay a realpath per touch), where master named them as spelled.
		it("keeps the spelling of a file already inside the root", async () => {
			fs.mkdirSync(path.join(root, "real"));
			fs.symlinkSync(
				path.join(root, "real"),
				path.join(root, "linked"),
				"junction",
			);
			await startClient(root);
			const spelled = path.join(root, "linked", "inside.ts");

			client!.notify.watchedFileChange(spelled, 2);
			client!.notify.flushWatched!();

			expect((await framesReceived(1))[0]).toEqual([
				{ uri: pathToFileURL(spelled).href, type: 2 },
			]);
		});

		// Recurrence guarded: a file outside the root in every spelling keeps
		// the caller's spelling, as on master, rather than its target's.
		it("keeps the spelling of a file outside the root either way", async () => {
			const other = path.join(dir, "other");
			fs.mkdirSync(other);
			fs.symlinkSync(other, path.join(dir, "other-link"), "junction");
			await startClient(root);
			const spelled = path.join(dir, "other-link", "outside.ts");

			client!.notify.watchedFileChange(spelled, 2);
			client!.notify.flushWatched!();

			expect((await framesReceived(1))[0]).toEqual([
				{ uri: pathToFileURL(spelled).href, type: 2 },
			]);
		});

		// #5974 F1 (review of #5977): a request for a file opened through the
		// link must name the URI didOpen sent. Reverting one request's site to a
		// raw pathToFileURL names the link spelling and reds that row alone; the
		// suite stayed green without these rows. Each row reads both URIs off the
		// fake server's wire.
		it.each(LINK_REQUESTS)(
			"$name names the file by the URI didOpen sent (#5974)",
			async ({ method, send }) => {
				const trace = path.join(dir, "wire.log");
				await startClient(root, {
					FAKE_LSP_TRACE_FILE: trace,
					FAKE_LSP_RENAME: "1",
				});
				const real = path.join(root, "nav_mod.ts");
				fs.writeFileSync(real, "export const n = 1;\n");
				const spelled = path.join(link, "nav_mod.ts");

				await client!.notify.open(
					spelled,
					"export const n = 1;\n",
					"typescript",
				);
				await send(client!, spelled);

				const wire = fs.readFileSync(trace, "utf8").split("\n");
				const sentWith = (what: string): string[] =>
					wire
						.filter((line) => line.startsWith(`recv ${what} `))
						.map((line) => line.slice(`recv ${what} `.length));
				const [opened] = sentWith("textDocument/didOpen");
				expect(opened).toBe(pathToFileURL(real).href);
				const requested = sentWith(method);
				expect(requested.length).toBeGreaterThan(0);
				expect(requested.filter((uri) => uri !== opened)).toEqual([]);
			},
		);
	});

	// #6039: kotlin-language-server 1.3.13 treats workspace/didChangeWatchedFiles
	// Created (1) for an unopened post-start file as a temporary source file,
	// after which didOpen and later didChange never publish diagnostics.
	describe("kotlin skipUnopenedCreatedWatch (#6039)", () => {
		const flushChangedSentinel = async (): Promise<Frame[]> => {
			const targetCount = received.length + 1;
			client!.notify.watchedFileChange(OLD_FILE, FILE_CHANGED);
			const frames = await framesReceived(targetCount);
			expect(frames.at(-1)).toEqual([
				{ uri: pathToFileURL(OLD_FILE).href, type: FILE_CHANGED },
			]);
			return frames;
		};

		it("omits Created before didOpen on announceCreated + open for kotlin, sending only Changed after open", async () => {
			await startClient(dir, {}, "kotlin");
			const file = path.join(dir, "PostStart.kt");
			fs.writeFileSync(file, "val answer: Int = 1\n");
			const entry = { filePath: file, stat: fs.statSync(file) };

			client!.notify.announceCreated!([entry]);
			await client!.notify.open(file, "val answer: Int = 1\n", "kotlin");

			const frames = await framesReceived(1);
			expect(frames).toEqual([
				[{ uri: pathToFileURL(file).href, type: FILE_CHANGED }],
			]);
		});

		it("omits Created on a direct post-start open for kotlin without prior announceCreated", async () => {
			await startClient(dir, {}, "kotlin");
			const file = path.join(dir, "DirectOpen.kt");
			fs.writeFileSync(file, "val direct: Int = 2\n");

			await client!.notify.open(file, "val direct: Int = 2\n", "kotlin");
			const frames = await flushChangedSentinel();

			const fileChanges = frames
				.flat()
				.filter((c) => c.uri === pathToFileURL(file).href);
			expect(fileChanges).toEqual([]);
		});

		it("omits external Created for an unopened kotlin file, but still sends Deleted and Created for an open file", async () => {
			await startClient(dir, {}, "kotlin");
			const unopened = path.join(dir, "Unopened.kt");
			fs.writeFileSync(unopened, "fun u() {}\n");

			client!.notify.watchedFileChange(unopened, FILE_CREATED);
			const afterUnopened = await flushChangedSentinel();
			expect(
				afterUnopened
					.flat()
					.filter((c) => c.uri === pathToFileURL(unopened).href),
			).toEqual([]);

			client!.notify.watchedFileChange(unopened, FILE_DELETED);
			const afterDelete = await framesReceived(received.length + 1);
			expect(afterDelete.at(-1)).toEqual([
				{ uri: pathToFileURL(unopened).href, type: FILE_DELETED },
			]);

			await client!.notify.open(unopened, "fun u() {}\n", "kotlin");
			client!.notify.watchedFileChange(unopened, FILE_CREATED);
			const afterOpenCreated = await framesReceived(received.length + 1);
			expect(afterOpenCreated.at(-1)).toEqual([
				{ uri: pathToFileURL(unopened).href, type: FILE_CREATED },
			]);
		});

		it("inherits skipUnopenedCreatedWatch on a kotlin command-override launch", async () => {
			await startClient(dir, {}, "kotlin", "override");
			const file = path.join(dir, "Override.kt");
			fs.writeFileSync(file, "val over: Int = 3\n");
			const entry = { filePath: file, stat: fs.statSync(file) };

			client!.notify.announceCreated!([entry]);
			await client!.notify.open(file, "val over: Int = 3\n", "kotlin");

			const frames = await framesReceived(1);
			expect(frames).toEqual([
				[{ uri: pathToFileURL(file).href, type: FILE_CHANGED }],
			]);
		});

		it("records workspace file creation for cache invalidation even when unopened Created is omitted for kotlin", async () => {
			resetWorkspaceDiagnosticsCacheSession();
			await startClient(dir, {}, "kotlin");
			const announced = path.join(dir, "CacheInvalidate.kt");
			fs.writeFileSync(announced, "fun helper() {}\n");
			const entry = { filePath: announced, stat: fs.statSync(announced) };
			const rootKey = normalizeMapKey(dir);

			expect(
				workspaceFileCreatedAtFor(
					(id) => id === "kotlin",
					// The record holds the root as the client spells it (a backslash path on
					// Windows); the key is the map spelling (#6122).
					(r) => normalizeMapKey(r) === rootKey,
					(c) => c.path === normalizeMapKey(announced),
				),
			).toBe(0);

			client!.notify.announceCreated!([entry]);

			expect(
				workspaceFileCreatedAtFor(
					(id) => id === "kotlin",
					(r) => normalizeMapKey(r) === rootKey,
					(c) => c.path === normalizeMapKey(announced),
				),
			).toBeGreaterThan(0);

			// Confirm the wire notification itself was still omitted.
			const frames = await flushChangedSentinel();
			expect(
				frames.flat().filter((c) => c.uri === pathToFileURL(announced).href),
			).toEqual([]);
		});

		it("keeps sending Created on announceCreated for servers without skipUnopenedCreatedWatch", async () => {
			await startClient(dir, {}, "typescript");
			const file = path.join(dir, "Normal.ts");
			fs.writeFileSync(file, "export const n = 1;\n");
			const entry = { filePath: file, stat: fs.statSync(file) };

			client!.notify.announceCreated!([entry]);
			const frames = await framesReceived(1);
			expect(frames[0]).toEqual([
				{ uri: pathToFileURL(file).href, type: FILE_CREATED },
			]);
		});
	});
});
