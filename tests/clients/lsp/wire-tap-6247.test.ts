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
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createLSPClient, setLspWireTap } from "../../../clients/lsp/client.js";
import {
	artifactRows,
	classifyInitializeRaw,
	classifyDiagnosticRefresh,
	createPullProbe,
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
async function startClient(
	serverId: string,
	malformed = false,
	refresh = false,
	errorMessage?: string,
) {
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
						capabilities: {
							textDocumentSync: 1,
							...(refresh ? { diagnosticProvider: {} } : {}),
						},
						serverInfo: { name: `tap-${serverId}`, version: "1.0.0" },
					},
				});
			} else if (message.method === "initialized" && refresh) {
				send({ id: 90, method: "workspace/diagnostic/refresh" });
			} else if (
				message.id !== undefined &&
				typeof message.method === "string"
			) {
				if (malformed && message.method === "tap/malformed") {
					for (const sibling of [
						{ result: null },
						{ id: null, result: null },
						{ id: {}, result: null },
					])
						send(sibling);
				}
				if (refresh && message.method === "probe/noise")
					send({ id: 91, method: "textDocument/diagnostic", params: {} });
				if (message.method === "tap/error" && errorMessage !== undefined)
					send({
						id: message.id,
						error: { code: -32600, message: errorMessage },
					});
				else
					send({
						id: message.id,
						result:
							message.method === "textDocument/diagnostic"
								? { kind: "full", items: [] }
								: null,
					});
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
	it("R9 attributes a real tapped refresh to its scheduled diagnostic request", async () => {
		setLspWireTap(tapInto([]));
		const client = await startClient("refresh", false, true);
		type Raw = {
			type: string;
			timestamp: number;
			message: Record<string, unknown>;
			refreshOccurrence?: number;
		};
		const messages = () => raw as Raw[];
		await waitFor(messages, (seen) =>
			seen.some(
				(record) => record.type === "send-response" && record.message.id === 90,
			),
		);
		const workspaceUri = pathToFileURL(process.cwd()).href;
		const rows = () =>
			messages().map((record) =>
				wireRow(record as never, { t0: 0, workspaceUri }),
			);
		const probe = createPullProbe({
			capabilities: classifyInitializeRaw(rows()).capabilities,
			rows,
			messages,
			sendPull: async (uri) => {
				await client.connection.sendRequest("probe/noise");
				await client.connection.sendRequest("textDocument/diagnostic", {
					textDocument: { uri },
				});
			},
		});
		await probe.pullDocument(`${workspaceUri}/doc.txt`);
		expect(classifyDiagnosticRefresh(rows()).cell).toBe("inconclusive");
		await probe.repullOnRefresh(`${workspaceUri}/doc.txt`);
		expect(
			classifyDiagnosticRefresh(rows()),
			JSON.stringify(rows()),
		).toMatchObject({ cell: "yes" });
		expect(
			messages().filter((record) => record.refreshOccurrence === 0),
		).toHaveLength(1);
		expect(
			messages().find((record) => record.refreshOccurrence === 0)?.message
				.method,
		).toBe("textDocument/diagnostic");
		expect(
			messages().find((record) => record.refreshOccurrence === 0)?.message.id,
		).toBe(
			messages()
				.filter(
					(record) =>
						record.type === "send-request" &&
						record.message.method === "textDocument/diagnostic",
				)
				.at(-1)?.message.id,
		);
	});

	it("R9 GdbYf captures malformed siblings before dispatch without duplicating valid responses", async () => {
		setLspWireTap(tapInto([]));
		const client = await startClient("malformed", true);
		await client.connection.sendRequest("tap/malformed");
		const rows = raw.map((record) =>
			wireRow(record as never, {
				t0: 0,
				workspaceUri: pathToFileURL(process.cwd()).href,
			}),
		);
		const replies = rows.filter(
			(row) => row.dir === "recv" && row.kind === "response",
		);
		expect(replies).toHaveLength(5);
		expect(replies.filter((row) => row.responseIdValid === false)).toHaveLength(
			3,
		);
	});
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

	it("R9 captures structural error evidence and anonymous request shapes through the real tap", async () => {
		const workspace = process.cwd();
		const workspaceUri = pathToFileURL(workspace).href;
		const home = homedir();
		const homeProbe =
			home && home !== "/" && home !== "\\"
				? `${home}/.opam/default/bin/dune`
				: "";
		const sentinel = "TAP_SENTINEL_SECRET";
		const rawMessage =
			"dune binary not found at " +
			`${workspace}/src/main.ml, ${homeProbe} and /opt/tools/dune/bin/dune ` +
			`token=ghp_${"A".repeat(36)} Authorization: Bearer tapBearerSecret ` +
			`https://x/path?token=abc123 /opt/My Tools/secret.json ${sentinel} ` +
			"x".repeat(500);
		setLspWireTap(tapInto([]));
		const client = await startClient("ocaml", false, false, rawMessage);
		await client.connection
			.sendRequest("tap/error", {
				textDocument: { uri: `${workspaceUri}/src/main.ml` },
				position: { line: 1, character: 2 },
				query: "secret-query-value",
				"/home/akis/secret-project/.env": "string",
				["__proto__"]: { secret: "proto-secret" },
			})
			.catch(() => {});
		type Raw = {
			type: string;
			timestamp: number;
			message: { error?: { message?: string } };
		};
		const records = () => raw as Raw[];
		await waitFor(records, (seen) =>
			seen.some(
				(record) => record.type === "receive-response" && record.message?.error,
			),
		);
		// The tap itself received the raw server text; normalization is the
		// artifact boundary.
		expect(
			records().some((record) => record.message?.error?.message === rawMessage),
		).toBe(true);
		const rows = records().map((record) =>
			wireRow(record as never, { t0: 0, workspaceUri, serverId: "ocaml" }),
		);
		const reply = rows.find(
			(row) => row.dir === "recv" && row.errorCode === -32600,
		);
		expect(reply).toEqual({
			t: expect.any(Number),
			dir: "recv",
			kind: "response",
			envelope: "response",
			id: expect.any(Number),
			responseIdPresent: true,
			responseIdValid: true,
			errorCode: -32600,
			errorMessageLength: rawMessage.length,
			reason: "dune-binary-not-found",
		});
		expect("errorMessage" in (reply ?? {})).toBe(false);
		expect("error" in (reply ?? {})).toBe(false);
		const request = rows.find(
			(row) =>
				row.dir === "send" &&
				row.kind === "request" &&
				row.method === "tap/error",
		);
		expect(request?.paramsShape).toEqual({
			object: [
				{ object: ["string"] },
				{ object: ["number", "number"] },
				"string",
				"string",
				{ object: ["string"] },
			],
		});
		const kept = artifactRows(rows, undefined);
		expect(kept.omitted).toBe(0);
		const serialized = kept.rows.map((row) => JSON.stringify(row)).join("\n");
		for (const forbidden of [
			"ghp_",
			"tapBearerSecret",
			"abc123",
			"secret-query-value",
			"/home/akis/secret-project",
			"__proto__",
			"proto-secret",
			workspace,
			homeProbe,
			"/opt/",
			sentinel,
		]) {
			if (!forbidden) continue;
			expect(serialized, forbidden).not.toContain(forbidden);
		}
		const parsed = kept.rows.map((row) => JSON.parse(JSON.stringify(row)));
		expect(
			parsed.find((row) => row.dir === "recv" && row.errorCode === -32600),
		).toEqual(reply);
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
