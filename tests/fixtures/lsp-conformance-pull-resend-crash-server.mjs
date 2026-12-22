// Controlled pull server for the #6247 F1 resend-window crash witness: it
// answers initialize and pull diagnostics, then exits on the resend step's
// own `textDocument/diagnostic` pull at version 5.
function send(message) {
	const json = JSON.stringify(message);
	process.stdout.write(
		`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`,
	);
}
function report(id) {
	return send({
		jsonrpc: "2.0",
		id,
		result: { kind: "full", resultId: `r${id}`, items: [] },
	});
}
let buffer = Buffer.alloc(0);
let version = 0;
function handle(message) {
	if (message.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				capabilities: {
					textDocumentSync: 1,
					hoverProvider: true,
					documentSymbolProvider: true,
					definitionProvider: true,
					referencesProvider: true,
					diagnosticProvider: {
						interFileDependencies: false,
						workspaceDiagnostics: false,
					},
				},
				serverInfo: { name: "pull-resend-crash" },
			},
		});
		return;
	}
	const document = message.params?.textDocument;
	if (
		message.method === "textDocument/didOpen" ||
		message.method === "textDocument/didChange"
	) {
		version = document.version;
		return;
	}
	if (message.method === "textDocument/diagnostic") {
		if (version === 5) {
			setTimeout(() => process.exit(3), 30);
			return;
		}
		report(message.id);
		return;
	}
	if (message.method === "shutdown") {
		send({ jsonrpc: "2.0", id: message.id, result: null });
		return;
	}
	if (message.method === "exit") {
		process.exit(0);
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
