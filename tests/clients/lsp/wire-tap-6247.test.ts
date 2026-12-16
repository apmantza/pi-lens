/**
 * #6247: the wire tap the nightly conformance probe reads.
 *
 * Recurrence this file prevents: the probe's `initialize-raw` row reads the
 * server's `initialize` reply only through the tap, and that reply arrives
 * before any caller holds the connection. A tap attached after the handshake,
 * or one that a later client keeps writing to after the probe cleared it,
 * leaves every row unmeasured or misattributed while the probe still exits 0
 * (the #4514 shape: an instrument that reads green while measuring nothing).
 *
 * The real `createLSPClient` and its vscode-jsonrpc connection talk to a
 * server over an in-process stream pair, the process boundary: the server
 * answers `initialize` with capabilities and `serverInfo`, and publishes a
 * versioned diagnostic for each `didOpen`.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createLSPClient, setLspWireTap } from "../../../clients/lsp/client.js";
import {
	classifyInitializeRaw,
	classifyPublishVersion,
	wireRow,
} from "../../../scripts/lib/lsp-conformance.mjs";
import { waitFor } from "../interleaving-kit.js";

interface TapRecord {
	serverId: string;
	type: string;
	method?: string;
	result?: { serverInfo?: { name?: string } };
	version?: number;
}

/** A server on an in-process wire, answering as described in the header. */
async function startClient(serverId: string) {
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		pid: 0,
		killed: false,
		exitCode: null as number | null,
		signalCode: null,
		kill: () => true,
		unref: () => {},
	});
	const send = (message: Record<string, unknown>): void => {
		const body = JSON.stringify({ jsonrpc: "2.0", ...message });
		toClient.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	};
	let pending = Buffer.alloc(0);
	toServer.on("data", (chunk: Buffer) => {
		pending = Buffer.concat([pending, chunk]);
		for (;;) {
			const headerEnd = pending.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const length = Number(
				/Content-Length: (\d+)/i.exec(
					pending.subarray(0, headerEnd).toString(),
				)?.[1],
			);
			const bodyStart = headerEnd + 4;
			if (pending.length < bodyStart + length) return;
			const message = JSON.parse(
				pending.subarray(bodyStart, bodyStart + length).toString(),
			) as {
				id?: number;
				method?: string;
				params?: { textDocument?: { uri: string; version: number } };
			};
			pending = pending.subarray(bodyStart + length);
			if (message.method === "initialize") {
				send({
					id: message.id,
					result: {
						capabilities: { textDocumentSync: 1 },
						serverInfo: { name: `tap-${serverId}`, version: "1.0.0" },
					},
				});
			} else if (message.id !== undefined) {
				send({ id: message.id, result: null });
			} else if (message.method === "textDocument/didOpen") {
				const doc = message.params?.textDocument;
				send({
					method: "textDocument/publishDiagnostics",
					params: { uri: doc?.uri, version: doc?.version, diagnostics: [] },
				});
			}
		}
	});
	const client = await createLSPClient({
		serverId,
		process: {
			process: child as never,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
			command: "in-process",
			args: [],
		},
		root: process.cwd(),
	});
	onTestFinished(() => {
		child.exitCode = 0;
		child.emit("exit", 0, null);
		toClient.end();
		child.emit("close", 0, null);
	});
	return client;
}

afterEach(() => {
	setLspWireTap(undefined);
	raw = [];
});

/** Every record the tap received, unflattened. */
let raw: unknown[] = [];

/** Flatten vscode-jsonrpc's JSON trace record into what the probe reads. */
function tapInto(records: TapRecord[]) {
	return ({ serverId }: { serverId: string }, record: unknown) => {
		raw.push(record);
		const { type, message } = record as {
			type: string;
			message: {
				method?: string;
				result?: TapRecord["result"];
				params?: { version?: number };
			};
		};
		records.push({
			serverId,
			type,
			method: message.method,
			result: message.result,
			version: message.params?.version,
		});
	};
}

describe("the LSP wire tap (#6247)", () => {
	it("hands the probe the initialize reply and every later message, tagged with the server", async () => {
		const records: TapRecord[] = [];
		setLspWireTap(tapInto(records));
		const client = await startClient("alpha");
		const uri = pathToFileURL(`${process.cwd()}/tap-probe.txt`).href;
		await client.connection.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId: "plaintext", version: 7, text: "x" },
		});
		await waitFor(
			() => records,
			(seen) =>
				seen.some((r) => r.method === "textDocument/publishDiagnostics"),
		);

		const reply = records.find(
			(r) => r.type === "receive-response" && r.result?.serverInfo,
		);
		expect(reply?.result?.serverInfo?.name).toBe("tap-alpha");
		expect(records.find((r) => r.type === "send-request")?.method).toBe(
			"initialize",
		);
		const publish = records.find(
			(r) => r.method === "textDocument/publishDiagnostics",
		);
		expect(publish).toMatchObject({
			serverId: "alpha",
			type: "receive-notification",
			version: 7,
		});

		// The probe's normalizer reads the tap's records as they come: a change
		// in vscode-jsonrpc's trace shape reds here, not as an all-inconclusive
		// night.
		const workspaceUri = pathToFileURL(process.cwd()).href;
		const rows = (raw as Array<{ timestamp: number }>).map((record) =>
			wireRow(record as never, { t0: 0, workspaceUri }),
		);
		expect(classifyInitializeRaw(rows).raw?.serverInfo).toEqual({
			name: "tap-alpha",
			version: "1.0.0",
		});
		const ctx = { uri: "file:///workspace/tap-probe.txt" };
		expect(classifyPublishVersion(rows, ctx).cell).toBe("yes");
	});

	it("leaves a client created after the tap is cleared untapped", async () => {
		const records: TapRecord[] = [];
		setLspWireTap(tapInto(records));
		await startClient("tapped");
		setLspWireTap(undefined);
		await startClient("untapped");

		expect(records.some((r) => r.serverId === "tapped")).toBe(true);
		expect(records.filter((r) => r.serverId === "untapped")).toEqual([]);
	});
});
