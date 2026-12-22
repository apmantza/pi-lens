// Controlled fake LSP server process for the #6424 driver artifact witness:
// it answers initialize with minimal capabilities and returns a sentinel error
// on shutdown so the driver's JSONL and matrix must drop all server text.
import * as fs from "node:fs";

const sentinel = process.env.CONFORMANCE_TEST_SENTINEL ?? "SENTINEL";
const trace = process.env.CONFORMANCE_TEST_TRACE;
const emptySymbols = process.env.CONFORMANCE_TEST_EMPTY_SYMBOLS === "1";
function send(message) {
	const json = JSON.stringify(message);
	process.stdout.write(
		`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`,
	);
}
let buffer = Buffer.alloc(0);
function handle(message) {
	if (message.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				capabilities: {
					textDocumentSync: 1,
					documentSymbolProvider: true,
					definitionProvider: true,
					renameProvider: { prepareProvider: true },
				},
				serverInfo: { name: "conformance-error-test", version: "1.0.0" },
			},
		});
		return;
	}
	if (message.method === "shutdown") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			error: {
				code: -32603,
				message: `server refused shutdown ${sentinel}`,
			},
		});
		return;
	}
	if (message.method === "exit") {
		process.exit(0);
	}
	if (message.method === "textDocument/documentSymbol") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: emptySymbols
				? []
				: [
						{
							name: "probeSymbol",
							kind: 12,
							range: {
								start: { line: 0, character: 1 },
								end: { line: 0, character: 3 },
							},
							selectionRange: {
								start: { line: 0, character: 1 },
								end: { line: 0, character: 3 },
							},
						},
					],
		});
		return;
	}
	if (message.method === "textDocument/definition") {
		if (trace)
			fs.appendFileSync(
				trace,
				`${JSON.stringify({ method: message.method, position: message.params?.position })}\n`,
			);
	}
	if (message.id !== undefined && message.method !== undefined) {
		send({ jsonrpc: "2.0", id: message.id, result: null });
	}
}
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const end = buffer.indexOf("\r\n\r\n");
		if (end === -1) return;
		const length = /Content-Length:\s*(\d+)/i.exec(
			buffer.subarray(0, end).toString("utf8"),
		);
		const start = end + 4;
		const stop = start + Number(length?.[1] ?? 0);
		if (buffer.length < stop) return;
		const body = buffer.subarray(start, stop).toString("utf8");
		buffer = buffer.subarray(stop);
		handle(JSON.parse(body));
	}
});
process.stdin.on("end", () => process.exit(0));
