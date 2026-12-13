// A minimal pull-diagnostics LSP server whose every answer is scripted by a
// JSON control file the test rewrites between checks (#6034): the file named
// by SCRIPTED_LSP_CONTROL holds `{ "items": [{ "severity", "message", "line" }],
// "delayMs": 0 }`, and each `textDocument/diagnostic` pull is answered with
// those items after that delay. A real server over a real stdio JSON-RPC wire,
// so two of them on one file answer, or run past the check's wait budget,
// independently, which the fake server's fixed environment cannot do.
import fs from "node:fs";

let buffer = Buffer.alloc(0);

function send(message) {
	const json = JSON.stringify(message);
	process.stdout.write(
		`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`,
	);
}

function control() {
	try {
		return JSON.parse(
			fs.readFileSync(process.env.SCRIPTED_LSP_CONTROL, "utf8"),
		);
	} catch {
		return { items: [], delayMs: 0 };
	}
}

function handle(message) {
	if (message.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				capabilities: {
					textDocumentSync: 1,
					diagnosticProvider: {
						identifier: "scripted",
						interFileDependencies: false,
						workspaceDiagnostics: false,
					},
				},
			},
		});
	} else if (message.method === "textDocument/diagnostic") {
		const { items, delayMs } = control();
		setTimeout(
			() =>
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						kind: "full",
						items: items.map(({ severity, message: text, line = 0 }) => ({
							severity,
							message: text,
							source: "scripted",
							range: {
								start: { line, character: 0 },
								end: { line, character: 1 },
							},
						})),
					},
				}),
			delayMs ?? 0,
		);
	} else if (message.method === "shutdown") {
		send({ jsonrpc: "2.0", id: message.id, result: null });
	} else if (message.method === "exit") {
		process.exit(0);
	} else if (message.id !== undefined && message.method !== undefined) {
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
// The parent's pipe closing ends the server, so no check leaves one behind.
process.stdin.on("end", () => process.exit(0));
