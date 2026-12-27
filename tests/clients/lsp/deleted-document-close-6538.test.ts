// flake-shape: real-process-spawn — the order of didClose against the didOpen that follows it is read off the real stdio wire of the fake server
// flake-shape: ungoverned-wait-for — the server's receipt and publication are real child I/O with no client event; vi.waitFor ends on the trace
/**
 * #6538: a `Deleted` sent for a document this client holds open left it open,
 * so the server went on answering from the old text: a false clean on an
 * importer (TypeScript, Go) and, for Swift, a lost finding once the file was
 * written again with the same bytes. The client now closes it.
 *
 *   open, then Deleted               -> didClose, findings cleared
 *   Deleted, then written again      -> didClose, then didOpen (never didChange)
 *   touches around the Deleted       -> the close is not replaced by a later send
 *   touch while the close is queued  -> not skipped as already covered
 *   older read queued before it      -> not sent after the close
 *   Deleted, path never opened       -> no didClose, later publications kept
 *   a recreated module reported gone -> no reloadProjects (a reload sent within
 *                                       about a second of the delete kept
 *                                       tsserver reporting it missing)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	createLSPClient,
	killProcessTree,
} from "../../../clients/lsp/client.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { LSPService } from "../../../clients/lsp/index.js";
import type { launchLSP } from "../../../clients/lsp/launch.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { useFakeWindowsDisk } from "../../support/fake-windows-disk.js";
import { setupTestEnvironment, useTrackedTempDirs } from "../test-utils.js";

useTrackedTempDirs("pi-lens-6538-");

const DELETED = 3;
const TEXT = "export const value = 1;\n";

describe("a deleted file's open document is closed (#6538)", () => {
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let dir: string;
	let trace: string;

	beforeEach(() => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		dir = setupTestEnvironment("pi-lens-6538-").tmpDir;
		trace = path.join(dir, "server.trace");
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
		vi.unstubAllEnvs();
	});

	const startClient = async (
		env: Record<string, string> = {},
		serverId = "fake-6538",
	) => {
		proc = await spawnFakeLspServer({
			cwd: dir,
			env: { ...process.env, FAKE_LSP_TRACE_FILE: trace, ...env },
		});
		client = await createLSPClient({
			serverId,
			process: proc,
			root: dir,
		});
	};

	const write = (name: string, text = TEXT): string => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, text);
		return file;
	};

	/** The document and file-change methods the server received, in order. */
	const wire = (file: string): string[] =>
		fs
			.readFileSync(trace, "utf8")
			.split("\n")
			.filter((line) => line.endsWith(`/${path.basename(file)}`))
			.map((line) => line.split(" ")[1].replace("textDocument/", ""))
			.filter((method) => method.startsWith("did"));

	const waitForWire = (file: string, expected: string[]) =>
		vi.waitFor(() => expect(wire(file)).toEqual(expected), { timeout: 3_000 });

	const open = (file: string, text = TEXT) =>
		client!.notify.open(file, text, "typescript");

	const remove = (file: string) => {
		fs.rmSync(file);
		client!.notify.watchedFileChange(file, DELETED);
	};

	it("closes the open document and drops its findings", async () => {
		await startClient({
			FAKE_LSP_STALE_MODULE_LOOKUP: "1",
			FAKE_LSP_STALE_MODULE_EXT: ".ts",
		});
		const file = write("a.ts");
		await open(file, 'import "./gone"\n');
		await vi.waitFor(
			() => expect(client!.getDiagnostics(file)).not.toEqual([]),
			{ timeout: 5_000 },
		);

		remove(file);

		await waitForWire(file, ["didOpen", "didClose"]);
		expect(client!.getDiagnostics(file)).toEqual([]);
		expect(client!.isDocumentOpen(file)).toBe(false);
	});

	it("opens a file written again with the same bytes, not a didChange", async () => {
		await startClient();
		const file = write("a.ts");
		await open(file);
		remove(file);
		await waitForWire(file, ["didOpen", "didClose"]);

		write("a.ts");
		await open(file);

		await waitForWire(file, ["didOpen", "didClose", "didOpen"]);
	});

	it("keeps the close ahead of a touch that replaces it in the queue", async () => {
		await startClient();
		const file = write("a.ts");
		await open(file);

		// No await between them: the second touch replaces the queued close.
		remove(file);
		write("a.ts");
		await open(file);

		await waitForWire(file, ["didOpen", "didClose", "didOpen"]);
	});

	it("closes a document whose open is still being sent", async () => {
		await startClient();
		const file = write("a.ts");

		const sending = open(file);
		// The queue starts its first entry in a microtask.
		await Promise.resolve();
		await Promise.resolve();
		remove(file);
		await sending;

		await waitForWire(file, ["didOpen", "didClose"]);
	});

	it("still sends a queued touch of a file written again", async () => {
		await startClient();
		const file = write("a.ts");

		const sending = open(file);
		remove(file);
		write("a.ts");
		await sending;

		await waitForWire(file, ["didOpen"]);
	});

	it("opens a file written again while its close is still queued", async () => {
		const server = {
			id: "fake-6538",
			name: "fake-6538",
			extensions: [".ts"],
			idleEviction: "resident" as const,
			root: async () => dir,
			spawn: async () => ({
				process: await spawnFakeLspServer({
					cwd: dir,
					env: { ...process.env, FAKE_LSP_TRACE_FILE: trace },
				}),
				source: "test",
			}),
		};
		_setServersForFileForTests((filePath) =>
			filePath.endsWith(".ts") ? [server as never] : [],
		);
		const service = new LSPService();
		try {
			const file = write("a.ts");
			const touch = () =>
				service.touchFile(file, TEXT, {
					diagnostics: "none",
					clientScope: "primary",
					source: "dispatch",
				});
			await touch();
			await waitForWire(file, ["didOpen"]);

			fs.rmSync(file);
			await service.notifyExternalFileChange(file, DELETED);
			write("a.ts");
			await touch();

			await waitForWire(file, ["didOpen", "didClose", "didOpen"]);
		} finally {
			await service.shutdown();
			_setServersForFileForTests(undefined);
		}
	});

	it("counts a queued and a running close as a notify in flight", async () => {
		await startClient();
		const file = write("a.ts");
		await open(file);

		remove(file);
		const queued = client!.hasNotifyInFlight?.(file);
		await Promise.resolve();
		const running = client!.hasNotifyInFlight?.(file);

		expect([queued, running]).toEqual([true, true]);
	});

	it("does not send an older queued read after the close", async () => {
		await startClient();
		const file = write("a.ts");
		const openRead = (text: string, readStamp: number) =>
			client!.notify.open(
				file,
				text,
				"typescript",
				undefined,
				undefined,
				undefined,
				readStamp,
			);
		const newer = openRead("export const value = 2;\n", 200);
		await Promise.resolve();
		await Promise.resolve();
		const older = openRead(TEXT, 100);
		remove(file);
		write("a.ts");

		expect(await Promise.all([newer, older])).toEqual([true, false]);
	});

	// #6629: on Windows a missing name reads lowercased, so the client looked
	// for `dep.ts` in the documents it had opened as `Dep.ts` and closed nothing.
	it.each([
		["a file with a capital", "Dep.ts", "Dep.ts"],
		["a file in a deleted folder with a capital", "Lib/Dep.ts", "Lib"],
	])("closes %s under the URI it was opened with", async (_, name, gone) => {
		await startClient();
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		const file = write(name);
		await open(file);
		await waitForWire(file, ["didOpen"]);

		fs.rmSync(path.join(dir, gone), { recursive: true });
		client!.notify.watchedFileChange(file, DELETED);

		await waitForWire(file, ["didOpen", "didClose"]);
		const uris = fs
			.readFileSync(trace, "utf8")
			.match(/(?<=did(?:Open|Close) ).+/g);
		expect(uris).toEqual([uris![0], uris![0]]);
		expect(client!.isDocumentOpen(file)).toBe(false);
	});

	it("has the importer report a deleted file with a capital missing", async () => {
		await startClient({
			FAKE_LSP_CLOSED_FILE_CACHE: "1",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
		});
		const module = write("Dep.ts");
		const text = 'import { value } from "./Dep";\n';
		const importer = write("imp.ts", text);
		await open(module);
		const opened = client!.diagnosticsVersion;
		await open(importer, text);
		await client!.waitForDiagnostics(importer, 5_000, { minVersion: opened });
		expect(client!.getDiagnostics(importer)).toEqual([]);

		const before = client!.diagnosticsVersion;
		remove(module);

		await client!.waitForDiagnostics(importer, 5_000, { minVersion: before });
		expect(client!.getDiagnostics(importer)).toMatchObject([{ code: 2307 }]);
	});

	describe("with Windows path keys (#6629)", () => {
		let disk: ReturnType<typeof useFakeWindowsDisk> | undefined;
		afterEach(() => {
			disk?.restore();
			disk = undefined;
		});
		const startOnWindows = async (file: string, serverId?: string) => {
			await startClient({}, serverId);
			disk = useFakeWindowsDisk([file]);
			await open(file);
			return disk;
		};

		it.each([
			["a file", "C:\\p\\a\\Dep.ts", "C:\\p\\a\\Dep.ts"],
			["a file of a deleted folder", "C:\\p\\b\\Lib\\Dep.ts", "C:\\p\\b\\Lib"],
		])("closes %s under the URI it was opened with", async (_, file, gone) => {
			const windows = await startOnWindows(file);

			windows.drop(gone);
			client!.notify.watchedFileChange(file, DELETED);

			await waitForWire("Dep.ts", ["didOpen", "didClose"]);
			const uris = fs
				.readFileSync(trace, "utf8")
				.match(/(?<=did(?:Open|Close) ).+/g);
			expect(uris).toEqual([uris![0], uris![0]]);
			expect(client!.isDocumentOpen(file)).toBe(false);
		});

		// The gone-documents sweep names the open key, which a later lookup of
		// the new spelling must not turn into another key.
		it("closes an open name after a later lookup saw another spelling", async () => {
			const windows = await startOnWindows("C:\\p\\z\\dep.ts");
			windows.drop("C:\\p\\z\\dep.ts");
			windows.add("C:\\p\\z\\Dep.ts");
			normalizeMapKey("C:\\p\\z\\Dep.ts");
			windows.drop("C:\\p\\z\\Dep.ts");
			const [held] = client!.openDocumentPaths!();

			client!.notify.watchedFileChange(held, DELETED);

			await waitForWire("dep.ts", ["didOpen", "didClose"]);
			expect(client!.openDocumentPaths!()).toEqual([]);
		});

		// kotlin sends no Created for a file it has not open, so the delete key
		// on a Created would drop the notice of an open one.
		it("reads a Created under an old casing as the open document's", async () => {
			await startOnWindows("C:\\p\\e\\dep.ts", "kotlin");

			client!.notify.watchedFileChange("C:\\p\\e\\Dep.ts", 1);
			client!.notify.flushWatched?.();
			// A later send on another path: the server has read the notice by then.
			await open("C:\\p\\e\\z.ts");

			await waitForWire("z.ts", ["didOpen"]);
			expect(fs.readFileSync(trace, "utf8")).toMatch(
				/^watched \S+\/dep\.ts 1$/m,
			);
		});

		it("closes the old name of a case-only rename, not the new one", async () => {
			const windows = await startOnWindows("C:\\p\\c\\Dep.ts");
			windows.drop("C:\\p\\c\\Dep.ts");
			windows.add("C:\\p\\c\\dep.ts");
			await open("C:\\p\\c\\dep.ts");

			client!.notify.watchedFileChange("C:\\p\\c\\Dep.ts", DELETED);

			await waitForWire("Dep.ts", ["didOpen", "didClose"]);
			expect(wire("dep.ts")).toEqual(["didOpen"]);
			expect(client!.isDocumentOpen("C:\\p\\c\\dep.ts")).toBe(true);
		});
	});

	it("sends no didClose for a path it never opened", async () => {
		await startClient();
		const other = write("b.ts");
		await open(other);
		const file = write("a.ts");

		remove(file);
		// A later send on another path: the server has read the Deleted by then.
		await client!.notify.open(write("c.ts"), TEXT, "typescript");

		await waitForWire(path.join(dir, "c.ts"), ["didOpen"]);
		expect(wire(file)).toEqual([]);
	});

	it("keeps a later publication for a deleted path it never opened", async () => {
		await startClient();
		await open(write("b.ts"));
		const file = write("a.ts");
		remove(file);
		write("a.ts");

		const range = {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		};
		await client!.connection.sendNotification("$/test/publish", {
			uri: pathToFileURL(file).href,
			diagnostics: [{ range, severity: 1, message: "project-wide" }],
		});

		await vi.waitFor(
			() => expect(client!.getDiagnostics(file)).toHaveLength(1),
			{ timeout: 5_000 },
		);
	});

	it("records a didClose that fails", async () => {
		resetDegradationLedger();
		await startClient();
		const file = write("a.ts");
		await open(file);
		vi.spyOn(client!.connection, "sendNotification").mockRejectedValueOnce(
			new Error("refused"),
		);

		remove(file);

		await vi.waitFor(
			() =>
				expect(getDegradationSummary().map((group) => group.kind)).toContain(
					"lsp-deleted-document-close-failed",
				),
			{ timeout: 5_000 },
		);
	});

	it("asks no project reload for a deleted module written again", async (ctx) => {
		await startClient({
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_STALE_MODULE_LOOKUP: "1",
			FAKE_LSP_STALE_MODULE_EXT: ".ts",
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
		});
		if (!(fs.statSync(write("probe")).birthtimeMs > 0))
			ctx.skip("filesystem reports no birth time");
		const module = write("mod.ts");
		const importer = write("imp.ts", 'import "./mod"\n');
		await open(module);
		remove(module);
		await open(importer, 'import "./mod"\n');
		await vi.waitFor(
			() => expect(client!.getDiagnostics(importer)).not.toEqual([]),
			{ timeout: 5_000 },
		);

		write("mod.ts");
		await open(module);
		const version = client!.diagnosticsVersion;
		await open(importer, 'import "./mod"\n');
		// The reload is sent on this publication, so it precedes the next send.
		await client!.waitForDiagnostics(importer, 5_000, { minVersion: version });
		await open(write("z.ts"));

		await waitForWire(path.join(dir, "z.ts"), ["didOpen"]);
		await waitForWire(module, ["didOpen", "didClose", "didOpen"]);
		expect(fs.readFileSync(trace, "utf8")).not.toContain("executeCommand");
	});
});
