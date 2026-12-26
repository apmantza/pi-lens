/**
 * A language server over two pipes, in this process, and the step that runs it
 * on a faked clock: the server's delays and the client's waits share one clock,
 * so a test keeps their order and spends no wall time on them. Each test fakes
 * the clock itself.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi } from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";

const openPipes = () =>
	process.getActiveResourcesInfo().filter((name) => name === "PipeWrap").length;
/** The worker's own pipes: any more belong to a child that still has output. */
const ownPipes = openPipes();

/** File and child process work, and messages on their way: not a timer. */
const REAL_WORK = /^(FSReq|ProcessWrap|Immediate|CloseReq)/;
/**
 * Run one step on the faked clock. The clock moves, to the next timer, only
 * when nothing else is left to happen, so a loaded machine uses up no wait.
 */
export async function onFakedClock<T>(step: Promise<T>): Promise<T> {
	let done = false;
	const end = step.finally(() => {
		done = true;
	});
	end.catch(() => {});
	while (!done) {
		await new Promise((resolve) => setImmediate(resolve));
		if (done) break;
		const working =
			openPipes() > ownPipes ||
			process.getActiveResourcesInfo().some((name) => REAL_WORK.test(name));
		if (working) continue;
		if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
		else vi.advanceTimersByTime(1);
	}
	return end;
}

export type Peer = ReturnType<typeof createMessageConnection>;

/** What the simulated server does on a request, beyond a changed text. */
interface PeerRequests {
	/** The client's `initialize` params. */
	onInitialize?: (params: any) => void;
	/** Each `textDocument/didOpen`, before the shared text handler. */
	onDidOpen?: (uri: string, text: string, version: number) => void;
	/** Each `textDocument/didSave`, with the text a server asking for it was sent. */
	onDidSave?: (uri: string, text?: string) => void;
	/** Called for every notification the client sends to this server. */
	onNotification?: (method: string, params: any) => void;
	/** Additional server capabilities merged into the initialize reply. */
	extraCapabilities?: Record<string, unknown>;
	/** The advertised `textDocumentSync`; defaults to the bare full-change number. */
	textDocumentSync?: unknown;
	/** The liveness probe of a silence that may read clean. */
	onProbe?: () => Promise<void>;
	/** tsserver's direct command, answered with the whole response. */
	onCommand?: (sub: string) => Promise<unknown>;
	/** A document pull; with it, the server advertises pull diagnostics. */
	onPull?: (uri: string) => Promise<unknown[]>;
}

/** The only simulated part: a language server process, over two pipes. */
export function simSpawn(
	onText: (peer: Peer, uri: string, text: string, version: number) => void,
	{
		onInitialize,
		onDidOpen,
		onDidSave,
		onNotification,
		extraCapabilities,
		textDocumentSync,
		onProbe,
		onCommand,
		onPull,
	}: PeerRequests = {},
) {
	const peers: Peer[] = [];
	const exits: Array<() => void> = [];
	const spawn = async () => {
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const peer = createMessageConnection(
			new StreamMessageReader(toServer),
			new StreamMessageWriter(toClient),
		);
		let exited = false;
		const exit = () => {
			if (exited) return;
			exited = true;
			child.exitCode = 1;
			child.emit("exit", 1, null);
			toClient.end();
			child.emit("close", 1, null);
		};
		const child = Object.assign(new EventEmitter(), {
			killed: false,
			exitCode: null as number | null,
			signalCode: null,
			pid: 0,
			kill: () => {
				exit();
				return true;
			},
			unref: () => {},
			ref: () => {},
		});
		peer.onRequest("initialize", (params: any) => {
			onInitialize?.(params);
			return {
				capabilities: {
					textDocumentSync: textDocumentSync ?? 1,
					...extraCapabilities,
					documentSymbolProvider: true,
					workspaceSymbolProvider: true,
					...(onCommand && {
						executeCommandProvider: {
							commands: ["typescript.tsserverRequest"],
						},
					}),
					...(onPull && {
						diagnosticProvider: {
							interFileDependencies: false,
							workspaceDiagnostics: false,
						},
					}),
				},
			};
		});
		// The probe answers ahead of any diagnostics still owed.
		peer.onRequest("workspace/symbol", async () => {
			await onProbe?.();
			return [];
		});
		if (onCommand)
			peer.onRequest("workspace/executeCommand", (p: any) =>
				onCommand(p.arguments[0]),
			);
		if (onPull)
			peer.onRequest("textDocument/diagnostic", async (p: any) => ({
				kind: "full",
				items: await onPull(p.textDocument.uri),
			}));
		peer.onRequest("textDocument/documentSymbol", () => []);
		peer.onRequest("shutdown", () => null);
		peer.onNotification("exit", exit);
		peer.onNotification("textDocument/didOpen", (p: any) => {
			onDidOpen?.(
				p.textDocument.uri,
				p.textDocument.text,
				p.textDocument.version,
			);
			onText(
				peer,
				p.textDocument.uri,
				p.textDocument.text,
				p.textDocument.version,
			);
		});
		peer.onNotification("textDocument/didChange", (p: any) => {
			onText(
				peer,
				p.textDocument.uri,
				p.contentChanges.at(-1).text,
				p.textDocument.version,
			);
		});
		peer.onNotification("textDocument/didSave", (p: any) => {
			onDidSave?.(p.textDocument.uri, p.text);
		});
		peer.onNotification((method: string, params: any) => {
			onNotification?.(method, params);
		});
		peer.listen();
		peers.push(peer);
		exits.push(exit);
		return {
			process: {
				process: child,
				stdin: toServer,
				stdout: toClient,
				stderr: new PassThrough(),
				pid: 0,
				command: "sim",
				args: [],
			} as never,
			source: "direct" as const,
		};
	};
	return {
		spawn,
		kill: () => {
			for (const exit of exits) exit();
		},
		/** An open check, from a server that has published nothing. */
		beginProgress: () =>
			peers.at(-1)!.sendNotification("$/progress", {
				token: "check",
				value: { kind: "begin", title: "check" },
			}),
		dispose: () => {
			for (const peer of peers) peer.dispose();
		},
	};
}
