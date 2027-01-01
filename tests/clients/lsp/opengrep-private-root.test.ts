/**
 * #6506: opengrep keeps the text it first read for a file path until the server
 * ends, so a rule that quotes `$X` answered later edits from old bytes: a
 * finding added after the first open was lost, a fixed one garbled, and the
 * edit read clean. The private-root transport gives every version a new path.
 *
 * The server below is the process boundary: a real JSON-RPC peer over streams
 * that keeps first-read text by path and answers didOpen, didChange and
 * workspace folder changes the way opengrep 1.30.0 and 2.2.0 were measured to.
 * Everything on the client side is production code.
 */
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetProcessSingletonsForTests } from "../../../clients/process-singletons.js";
import {
	resetDegradationLedger,
	getDegradationSummary,
} from "../../../clients/degradation-ledger.js";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "../../../clients/deps/vscode-jsonrpc.js";
import { createLSPClient } from "../../../clients/lsp/client.js";
import {
	opengrepPrivateRoot,
	SCAN_DEADLINE_MS,
	SETTLE_MS,
	VERSION_LIMIT,
} from "../../../clients/lsp/opengrep-private-root.js";
import { OpengrepServer } from "../../../clients/lsp/servers/auxiliary.js";
import {
	decodeFileUri,
	pathToUri,
	toPosix,
} from "../../../clients/path-utils.js";
import { scaledTestTimeout } from "../../support/test-timeout-scale.js";
import { removeTempDirSync } from "../test-utils.js";

const fileOf = (uri: string) => decodeFileUri(uri)!;

let home: string;
let root: string;
let previousHome: string | undefined;

beforeEach(() => {
	home = mkdtempSync(path.join(tmpdir(), "pi-lens-og-home-"));
	root = mkdtempSync(path.join(tmpdir(), "pi-lens-og-root-"));
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = home;
	resetDegradationLedger();
});
const connections: Array<{ dispose(): void }> = [];

afterEach(() => {
	for (const connection of connections.splice(0)) connection.dispose();
	vi.useRealTimers();
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	removeTempDirSync(home);
	removeTempDirSync(root);
});

/** opengrep's defect: `$X` is cut from the text first read for that path. */
function scanner(firstRead: Map<string, string>) {
	return (file: string, text: string) => {
		const first = firstRead.get(file) ?? text;
		firstRead.set(file, first);
		return [...text.matchAll(/eval\((\w+)\)/g)].map((match) => {
			const at = match.index + "eval(".length;
			const line = text.slice(0, match.index).split("\n").length - 1;
			return {
				severity: 2,
				message: `eval of ${first.slice(at, at + match[1]!.length)}`,
				range: {
					start: { line, character: 0 },
					end: { line, character: 1 },
				},
			};
		});
	};
}

/** A process whose stdio is a scripted opengrep. A file the folder's
 *  `.semgrepignore` names get no publication. */
function scriptedOpengrep() {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const server = createMessageConnection(
		new StreamMessageReader(stdin),
		new StreamMessageWriter(stdout),
	);
	const scan = scanner(new Map());
	const seen: string[] = [];
	const publish = (uri: string, diagnostics: unknown[]) =>
		server.sendNotification("textDocument/publishDiagnostics", {
			uri,
			diagnostics,
		});
	const scanFiles = async (files: Array<[string, string | undefined]>) => {
		const token = Math.random();
		await server.sendNotification("$/progress", {
			token,
			value: { kind: "begin", title: "Scan" },
		});
		await server.sendNotification("$/progress", {
			token,
			value: { kind: "end" },
		});
		for (const [uri, text] of files)
			if (text !== undefined) await publish(uri, scan(fileOf(uri), text));
		for (const uri of seen) await publish(uri, []);
		seen.push(...files.map(([uri]) => uri));
	};
	server.onRequest("initialize", () => ({
		capabilities: {
			textDocumentSync: { openClose: true, change: 2, save: true },
			workspace: {
				workspaceFolders: { supported: true, changeNotifications: true },
			},
		},
	}));
	server.onRequest("shutdown", () => null);
	server.onNotification("initialized", () => {
		void server.sendNotification("semgrep/rulesRefreshed", {});
		void scanFiles([]);
	});
	server.onNotification("textDocument/didOpen", (p: any) => {
		void scanFiles([[p.textDocument.uri, p.textDocument.text]]);
	});
	server.onNotification("textDocument/didChange", () => {});
	server.onNotification("workspace/didChangeWorkspaceFolders", (p: any) => {
		const files: Array<[string, string | undefined]> = [];
		for (const added of p.event.added) {
			const dir = fileOf(added.uri);
			const ignore = path.join(dir, ".semgrepignore");
			const skipped = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
			for (const name of readdirSync(dir, { recursive: true }) as string[]) {
				const file = path.join(dir, name);
				if (!/\.ts$/.test(name) || !statSync(file).isFile()) continue;
				const ignored = skipped && toPosix(name).startsWith(skipped.trim());
				files.push([
					pathToUri(file),
					ignored ? undefined : readFileSync(file, "utf8"),
				]);
			}
		}
		void scanFiles(files);
	});
	server.listen();
	connections.push(server);
	const child = Object.assign(new PassThrough(), {
		pid: 4_000_000,
		exitCode: null,
		signalCode: null,
		killed: false,
		kill: () => true,
	});
	return {
		process: {
			process: child,
			stdin,
			stdout,
			stderr: new PassThrough(),
			pid: 4_000_000,
		} as never,
	};
}

async function openClient() {
	return createLSPClient({
		serverId: "opengrep",
		process: scriptedOpengrep().process,
		root,
		role: "auxiliary",
		transportWrapper: (OpengrepServer as { transportWrapper?: never })
			.transportWrapper,
	});
}

async function edit(
	client: Awaited<ReturnType<typeof openClient>>,
	file: string,
	text: string,
) {
	writeFileSync(file, text);
	const before = client.getDiagnosticsVersionForPath(file);
	await client.notify.open(file, text, "typescript");
	const outcome = await client.waitForDiagnostics(file, 3000, {
		minVersion: before,
	});
	return {
		outcome,
		found: client
			.getDiagnostics(file)
			.map((d) => [d.range.start.line + 1, d.message]),
	};
}

describe("opengrep private root (#6506)", () => {
	it("reports exact messages and lines across two edits and a fix", async () => {
		const file = path.join(root, "a.ts");
		const client = await openClient();
		const texts = [
			"eval(argZero);\n",
			"eval(argZero);\neval(argOne);\n",
			"eval(argTwo);\n",
			"const x = 1;\n",
		];
		const found: unknown[] = [];
		for (const text of texts)
			found.push((await edit(client, file, text)).found);
		expect(found).toEqual([
			[[1, "eval of argZero"]],
			[
				[1, "eval of argZero"],
				[2, "eval of argOne"],
			],
			[[1, "eval of argTwo"]],
			[],
		]);
		await client.shutdown();
	});

	it("an ignored file is not covered, never clean", async () => {
		mkdirSync(path.join(root, "vendor"));
		writeFileSync(path.join(root, ".semgrepignore"), "vendor/\n");
		const file = path.join(root, "vendor", "a.ts");
		const client = await openClient();
		const result = await edit(client, file, "eval(a);\n");
		expect(result).toEqual({ outcome: "not-covered", found: [] });
		expect(client.getAnswerBacklogForPath?.(file)?.owedSends).toBe(0);
		// A wait armed after the notice hears the same answer.
		expect(await client.waitForDiagnostics(file, 3000)).toBe("not-covered");
		await client.shutdown();
	});

	// Recurrence: #6512 CR-2699, the notice outlived close, so a reopened
	// document read not covered before its own scan answered.
	it("forgets the not-covered notice when the document closes", async () => {
		writeFileSync(path.join(root, ".semgrepignore"), "vendor/\n");
		mkdirSync(path.join(root, "vendor"));
		const file = path.join(root, "vendor", "a.ts");
		const client = await openClient();
		await edit(client, file, "eval(a);\n");
		await client.closeDocument(file);
		writeFileSync(path.join(root, ".semgrepignore"), "");
		expect((await edit(client, file, "eval(a);\n")).outcome).toBe("answered");
		await client.shutdown();
	});

	it("keeps private copies owner-only and removes them", async () => {
		const file = path.join(root, "src", "a.ts");
		mkdirSync(path.dirname(file));
		const client = await openClient();
		await edit(client, file, "eval(a);\n");
		const base = path.join(home, "opengrep-roots");
		const [session] = readdirSync(base);
		// POSIX mode bits do not exist on Windows; the removal below still runs.
		if (process.platform !== "win32")
			for (const dir of [base, path.join(base, session!)])
				expect(statSync(dir).mode & 0o777).toBe(0o700);
		// The answered version's folder goes at once, not at shutdown. A watch
		// that starts after the removal finds the folder gone.
		const answered = path.join(base, session!, "1");
		await new Promise<void>((gone) => {
			const watcher = watch(path.join(base, session!), check);
			function check() {
				if (existsSync(answered)) return;
				watcher.close();
				gone();
			}
			check();
		});
		await client.shutdown();
		expect(readdirSync(base).length).toBe(0);
	});
});

/** The wrapper alone, both streams scripted: orderings a server cannot be
 *  made to produce on demand. */
function harness(
	options: {
		folders?: boolean;
		root?: string;
		wrap?: typeof opengrepPrivateRoot;
	} = {},
) {
	const sent: any[] = [];
	const got: any[] = [];
	let server: (message: unknown) => void = () => {};
	const kill = vi.fn();
	const wrapped = (options.wrap ?? opengrepPrivateRoot)({
		reader: {
			listen: (callback: (message: unknown) => void) => {
				server = callback;
			},
		} as never,
		writer: {
			write: async (message: unknown) => {
				sent.push(message);
				changed();
			},
		} as never,
		root: options.root ?? root,
		serverId: "opengrep",
		kill,
		onNotCovered: (uri, version) => {
			got.push({ method: "not-covered", params: { uri, version } });
			changed();
		},
	});
	const waiting: Array<() => void> = [];
	const changed = () => {
		for (const wake of waiting.splice(0)) wake();
	};
	const answerReader = wrapped.reader;
	answerReader.listen((message) => got.push(message));
	/** Resolves once `done` holds, on the next write or not-covered notice. */
	const until = async (done: () => boolean) => {
		while (!done()) await new Promise<void>((wake) => waiting.push(wake));
	};
	const fromServer = (method: string, params: unknown) =>
		server({ jsonrpc: "2.0", method, params });
	const progress = (token: string, kind: string) =>
		fromServer("$/progress", { token, value: { kind } });
	const folderChanges = () =>
		sent.filter((m) => m.method === "workspace/didChangeWorkspaceFolders");
	const send = (method: string, file: string, version: number, text: string) =>
		wrapped.writer.write({
			jsonrpc: "2.0",
			method,
			params: {
				textDocument: {
					uri: pathToUri(path.join(root, file)),
					version,
					text,
				},
			},
		} as never);
	const start = async () => {
		await wrapped.writer.write({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {},
		} as never);
		server({
			jsonrpc: "2.0",
			id: 1,
			result: {
				capabilities: {
					workspace: {
						workspaceFolders: {
							changeNotifications: options.folders ?? true,
						},
					},
				},
			},
		});
		fromServer("semgrep/rulesRefreshed", {});
		progress("startup", "begin");
		progress("startup", "end");
	};
	const scanStarted = (count: number) =>
		until(() => folderChanges().length >= count);
	/** The private copy of `file` in the newest folder. */
	const copyUri = (file: string) =>
		pathToUri(
			path.join(fileOf(folderChanges().at(-1).params.event.added[0].uri), file),
		);
	const publish = (uri: string, message: string) =>
		fromServer("textDocument/publishDiagnostics", {
			uri,
			diagnostics: message ? [{ message }] : [],
		});
	const answers = () =>
		got
			.filter(
				(m) =>
					m.method === "textDocument/publishDiagnostics" ||
					m.method === "not-covered",
			)
			.map((m) => [
				m.method === "not-covered" ? "not-covered" : "publish",
				path.basename(fileOf(m.params.uri)),
				m.params.version,
				...(m.params.diagnostics ?? []).map((d: any) => d.message),
			]);
	return {
		wrapped,
		sent,
		got,
		kill,
		start,
		send,
		progress,
		publish,
		copyUri,
		scanStarted,
		until,
		folderChanges,
		answers,
	};
}

describe("opengrep private root ordering (#6506)", () => {
	it("queues behind a running scan, newest text per file wins", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await h.scanStarted(1);
		const first = h.copyUri("a.ts");
		const change = (version: number, text: string) =>
			h.wrapped.writer.write({
				method: "textDocument/didChange",
				params: {
					textDocument: { uri: pathToUri(path.join(root, "a.ts")), version },
					contentChanges: [{ text }],
				},
			} as never);
		await change(2, "two");
		await change(3, "three");
		await h.send("textDocument/didOpen", "b.ts", 1, "bee");
		expect(h.folderChanges()).toHaveLength(1);
		h.publish(first, "from one");
		await h.scanStarted(2);
		const a = h.copyUri("a.ts");
		expect(readFileSync(fileOf(a), "utf8")).toBe("three");
		// The server republishes older folders as empty: dropped.
		h.publish(first, "");
		h.publish(h.copyUri("b.ts"), "bee");
		h.publish(a, "three");
		h.publish(a, "");
		expect(h.answers()).toEqual([
			["not-covered", "a.ts", 2],
			["publish", "a.ts", 1, "from one"],
			["publish", "b.ts", 1, "bee"],
			["publish", "a.ts", 3, "three"],
		]);
	});

	it("a scan that ends with no publish is not covered; a late publish still lands", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await h.scanStarted(1);
		vi.useFakeTimers();
		h.progress("t1", "begin");
		h.progress("t1", "end");
		await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
		expect(h.answers()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		h.publish(h.copyUri("a.ts"), "late");
		expect(h.answers()).toEqual([
			["not-covered", "a.ts", 1],
			["publish", "a.ts", 1, "late"],
		]);
	});

	it("a missed deadline answers nothing and kills the server", async () => {
		const h = harness();
		await h.start();
		vi.useFakeTimers();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await h.scanStarted(1);
		await vi.advanceTimersByTimeAsync(SCAN_DEADLINE_MS);
		expect(h.kill).toHaveBeenCalledTimes(1);
		expect(h.answers()).toEqual([]);
		expect(
			getDegradationSummary().find((d) => d.kind === "lsp-private-root"),
		).toBeDefined();
	});

	const privateRootRecords = () =>
		getDegradationSummary().find((d) => d.kind === "lsp-private-root");

	// Recurrence: #6512 F2, a failure reported as "nothing to say" would read
	// clean once not-covered stopped being a coverage gap.
	it("a server without folder changes answers nothing, and records it", async () => {
		const h = harness({ folders: false });
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await vi.waitFor(() => expect(privateRootRecords()).toBeDefined());
		await new Promise((wake) => setTimeout(wake, 100));
		expect(h.answers()).toEqual([]);
		expect(h.folderChanges()).toEqual([]);
	});

	it("drops a closed document's scan", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 0, "old");
		await h.scanStarted(1);
		const old = h.copyUri("a.ts");
		await h.send("textDocument/didClose", "a.ts", 0, "");
		await h.send("textDocument/didOpen", "a.ts", 0, "new");
		h.publish(old, "from old");
		expect(h.answers()).toEqual([["not-covered", "a.ts", 0]]);
		await h.scanStarted(2);
		h.publish(h.copyUri("a.ts"), "from new");
		expect(h.answers().at(-1)).toEqual(["publish", "a.ts", 0, "from new"]);
	});

	// Recurrence: #6512 F3, a second "not covered" after close marked the
	// reopened document.
	it("says nothing more when a closed document's scan ends unpublished", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 0, "old");
		await h.scanStarted(1);
		await h.send("textDocument/didClose", "a.ts", 0, "");
		vi.useFakeTimers();
		h.progress("t1", "begin");
		h.progress("t1", "end");
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(h.answers()).toEqual([["not-covered", "a.ts", 0]]);
	});

	// Recurrence: #6512 CR-PREP, a hung copy stalled every later scan.
	it("counts the copy against the scan deadline", async () => {
		const h = harness();
		await h.start();
		vi.useFakeTimers();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		vi.advanceTimersByTime(SCAN_DEADLINE_MS);
		expect(h.kill).toHaveBeenCalledTimes(1);
	});

	// Recurrence: #6512 CR-293, 297 of 300 copies were written after dispose.
	it("writes no copy after dispose", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "f0.ts", 0, "x");
		await h.scanStarted(1);
		for (let i = 1; i < 300; i++)
			await h.send("textDocument/didOpen", `f${i}.ts`, 0, "x");
		h.publish(h.copyUri("f0.ts"), "");
		const base = path.join(home, "opengrep-roots");
		const [session] = readdirSync(base);
		while (!existsSync(path.join(base, session!, "2", "f1.ts")))
			await new Promise(setImmediate);
		h.wrapped.dispose();
		await new Promise((wake) => setTimeout(wake, 1_000));
		expect(readdirSync(base)).toEqual([]);
	});

	// Drift this catches (#6749): the exit hook is shared by every module copy,
	// so a missing registration would leave private source copies on disk.
	it("removes the live private folder at process exit", async () => {
		const before = process.listeners("exit");
		_resetProcessSingletonsForTests();
		vi.resetModules();
		const { opengrepPrivateRoot: wrap } =
			await import("../../../clients/lsp/opengrep-private-root.js");
		const h = harness({ wrap });
		await h.start();
		const base = path.join(home, "opengrep-roots");
		expect(readdirSync(base)).toHaveLength(1);
		const added = process
			.listeners("exit")
			.filter((listener) => !before.includes(listener));
		for (const listener of added) {
			listener(0);
			process.removeListener("exit", listener);
		}
		expect(readdirSync(base)).toEqual([]);
	});

	// Recurrence: the review of #6751. After a failed removal nothing holds the
	// module copy once a reload replaced it, and the shared exit hook skips a
	// collected copy, so the sources stayed on disk. POSIX: a read-only parent
	// is what makes the removal fail, and root ignores it.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps its own exit hook for a folder it could not remove",
		async () => {
			const h = harness();
			await h.start();
			const base = path.join(home, "opengrep-roots");
			// An earlier case whose removal failed leaves the same hook.
			for (const listener of process.listeners("exit"))
				if (listener.name === "removeLiveSessionDirs")
					process.removeListener("exit", listener);
			const before = process.listeners("exit");
			chmodSync(base, 0o500);
			h.wrapped.dispose();
			chmodSync(base, 0o700);
			expect(readdirSync(base)).toHaveLength(1);
			const added = process
				.listeners("exit")
				.filter((listener) => !before.includes(listener));
			expect(added).toHaveLength(1);
			added[0]!(0);
			process.removeListener("exit", added[0]!);
			expect(readdirSync(base)).toEqual([]);
		},
	);

	// Recurrence: #6512 F6, the server root spelled as Windows' 8.3 short name
	// (or a symlink, macOS /var) read every file as outside it, so quiet.
	it("copies a file whose root is spelled another way", async () => {
		const alias = path.join(home, "alias");
		symlinkSync(root, alias, "junction");
		const h = harness({ root: alias });
		await h.start();
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await h.until(() => h.folderChanges().length + h.answers().length > 0);
		expect(h.answers()).toEqual([]);
		expect(readFileSync(fileOf(h.copyUri("a.ts")), "utf8")).toBe("one");
	});

	// Recurrence: #6375, the scanner read a document's key as its place, so a
	// file behind a linked folder that leads out of the project was never scanned.
	it("copies a file behind a linked folder that leads outside the root", async () => {
		mkdirSync(path.join(home, "shared"));
		symlinkSync(path.join(home, "shared"), path.join(root, "link"), "junction");
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "link/a.ts", 1, "one");
		await h.until(() => h.folderChanges().length + h.answers().length > 0);
		expect(h.answers()).toEqual([]);
		expect(readFileSync(fileOf(h.copyUri("link/a.ts")), "utf8")).toBe("one");
	});

	// Recurrence: #6512 V4, read as "nothing to say", a root spelling we do not
	// resolve hid every file on Windows.
	it("a file outside the root answers nothing, writes nothing, and is recorded", async () => {
		const h = harness();
		await h.start();
		await h.send("textDocument/didOpen", "../escape.ts", 1, "one");
		await vi.waitFor(() => expect(privateRootRecords()).toBeDefined());
		await new Promise((wake) => setTimeout(wake, 100));
		expect(h.answers()).toEqual([]);
		expect(h.folderChanges()).toEqual([]);
		const base = path.join(home, "opengrep-roots");
		expect(
			existsSync(path.join(base, readdirSync(base)[0]!, "escape.ts")),
		).toBe(false);
	});

	it("hides save, close and watched files, and gives the server no real path", async () => {
		const h = harness();
		await h.start();
		for (const method of [
			"textDocument/didSave",
			"textDocument/didClose",
			"workspace/didChangeWatchedFiles",
			"workspace/didCreateFiles",
		])
			await h.send(method, "a.ts", 1, "x");
		await h.send("textDocument/didOpen", "a.ts", 1, "one");
		await h.scanStarted(1);
		expect(h.sent.map((m) => m.method)).toEqual([
			"initialize",
			"workspace/didChangeWorkspaceFolders",
		]);
		expect(JSON.stringify(h.sent)).not.toContain(pathToUri(root));
	});

	it("reaps only a dead process's copies, without following a symlink", async () => {
		const base = path.join(home, "opengrep-roots");
		const keep = path.join(root, "keep.txt");
		writeFileSync(keep, "mine");
		mkdirSync(path.join(base, "999999999-0000000a"), { recursive: true });
		symlinkSync(root, path.join(base, "999999999-0000000b"));
		mkdirSync(path.join(base, "unrelated"));
		// Recurrence: #6512 V3, another live session's copies must stay; the
		// parent process stands in for it.
		const live = path.join(base, `${process.ppid}-0000000c`);
		mkdirSync(live);
		const h = harness();
		await h.start();
		expect(existsSync(path.join(base, "999999999-0000000a"))).toBe(false);
		expect(existsSync(path.join(base, "999999999-0000000b"))).toBe(false);
		expect(existsSync(path.join(base, "unrelated"))).toBe(true);
		expect(existsSync(live)).toBe(true);
		expect(readFileSync(keep, "utf8")).toBe("mine");
	});

	it(
		"asks to be replaced after the version limit, only when idle",
		async () => {
			const h = harness();
			await h.start();
			await h.send("textDocument/didOpen", "f0.ts", 0, "x");
			await h.scanStarted(1);
			for (let i = 1; i < VERSION_LIMIT; i++)
				await h.send("textDocument/didOpen", `f${i}.ts`, 0, "x");
			h.publish(h.copyUri("f0.ts"), "");
			await h.scanStarted(2);
			expect(h.wrapped.recycleDue()).toBe(false);
			for (let i = 1; i < VERSION_LIMIT; i++)
				h.publish(h.copyUri(`f${i}.ts`), "");
			expect(h.wrapped.recycleDue()).toBe(true);
			// It writes VERSION_LIMIT (500) files: 2.1 to 3.9 s on the Windows runner,
			// and over 5 s on a busy one (run 53124176674).
		},
		scaledTestTimeout(5_000),
	);
});
