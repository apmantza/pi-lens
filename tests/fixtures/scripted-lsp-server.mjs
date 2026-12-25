// A minimal pull-diagnostics LSP server whose every answer is scripted by a
// JSON control file the test rewrites between checks (#6034): the file named
// by SCRIPTED_LSP_CONTROL holds `{ "items": [{ "severity", "message", "line" }],
// "delayMs": 0 }`, and each `textDocument/diagnostic` pull is answered with
// those items after that delay. A real server over a real stdio JSON-RPC wire,
// so two of them on one file answer, or run past the check's wait budget,
// independently, which the fake server's fixed environment cannot do.
// Three further control keys script a server that lies to the nightly harness
// (#6475): `whenText` answers `items` only while the open document contains
// that string (the honest server: a fixed file reads clean), `silent` never
// answers a pull, and `diesOnPull: N` exits on the Nth pull and stays dead: a
// relaunch finds the `<control file>.dead` marker and exits at once.
// `saveOnly` is an honest server that reports only a saved document: `items`
// once a `didSave` follows the last open or change, nothing before it.
// `initDelayMs` answers `initialize` late, and `exitOnInit` exits on it: a
// server slow to start, and one that cannot.
// `noProvider` advertises hover and no diagnostics, and answers a hover unless
// `silent`; `exitOnOpen` dies on `didOpen` and stays dead.
// `push` publishes instead of answering pulls: `items` (under `whenText`),
// `delayMs` after each open or change. With `importers` (URIs), a push that
// found `items` publishes them for those documents too, the way a server
// reports an importer it was never sent again (#6500).
// `onSetChange` with `push` is docker-language-server as measured (#5961): a
// `didChange` publishes only when the finding set differs from the last one
// published, and `didClose` publishes a version-less empty set.
// `checkOnSave` is rust-analyzer as measured (#6592): every pull answers an
// empty set, `items` (under `whenText`) are only pushed, `delayMs` after a
// `didSave`, a set that stays empty is not pushed again, and an open or change
// pushes nothing.
import fs from "node:fs";

let buffer = Buffer.alloc(0);
const documents = new Map();
const saved = new Set();
const published = new Map();
const versions = new Map();
let pulls = 0;
// Keyed to the control file: a relaunch runs in another project's directory.
const deadMarker = `${process.env.SCRIPTED_LSP_CONTROL}.dead`;
if (fs.existsSync(deadMarker)) process.exit(1);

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

function diagnostic({ severity, message, line = 0 }) {
	return {
		severity,
		message,
		source: "scripted",
		range: { start: { line, character: 0 }, end: { line, character: 1 } },
	};
}

function publish(uri, version, onlyIfChanged) {
	const { push, delayMs, whenText, items = [], importers = [] } = control();
	if (!push) return;
	const found =
		whenText === undefined || (documents.get(uri) ?? "").includes(whenText);
	const diagnostics = found ? items.map(diagnostic) : [];
	const set = JSON.stringify(diagnostics);
	if (onlyIfChanged && published.get(uri) === set) return;
	published.set(uri, set);
	const notify = (target, targetVersion) =>
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: { uri: target, version: targetVersion, diagnostics },
		});
	setTimeout(() => {
		notify(uri, version);
		if (!found) return;
		for (const importer of importers) notify(importer, undefined);
	}, delayMs ?? 0);
}

function checkSaved(uri) {
	const { delayMs, whenText, items = [], importers = [] } = control();
	const found =
		whenText === undefined || (documents.get(uri) ?? "").includes(whenText);
	const diagnostics = found ? items.map(diagnostic) : [];
	const version = versions.get(uri);
	setTimeout(() => {
		for (const target of [uri, ...importers]) {
			if (diagnostics.length === 0 && !published.get(target)) continue;
			published.set(target, diagnostics.length > 0);
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: target,
					...(target === uri && { version }),
					diagnostics,
				},
			});
		}
	}, delayMs ?? 0);
}

function handle(message) {
	const doc = message.params?.textDocument;
	if (doc?.version !== undefined) versions.set(doc.uri, doc.version);
	if (message.method === "initialize") {
		const { initDelayMs, exitOnInit, noProvider } = control();
		if (exitOnInit) process.exit(1);
		const reply = {
			jsonrpc: "2.0",
			id: message.id,
			result: {
				capabilities: {
					textDocumentSync: control().saveOnly || control().checkOnSave
						? { openClose: true, change: 1, save: true }
						: 1,
					...(noProvider && { hoverProvider: true }),
					...(!control().push && !noProvider && {
						diagnosticProvider: {
							identifier: "scripted",
							interFileDependencies: false,
							workspaceDiagnostics: false,
						},
					}),
				},
			},
		};
		setTimeout(() => send(reply), initDelayMs ?? 0);
	} else if (message.method === "textDocument/didOpen") {
		const { uri, text, version } = message.params.textDocument;
		if (control().exitOnOpen) {
			fs.writeFileSync(deadMarker, "");
			process.exit(1);
		}
		saved.delete(uri);
		documents.set(uri, text);
		publish(uri, version);
	} else if (message.method === "textDocument/didSave") {
		saved.add(message.params.textDocument.uri);
		if (control().checkOnSave) checkSaved(message.params.textDocument.uri);
	} else if (message.method === "textDocument/didChange") {
		saved.delete(message.params.textDocument.uri);
		documents.set(
			message.params.textDocument.uri,
			message.params.contentChanges.at(-1)?.text ?? "",
		);
		publish(
			message.params.textDocument.uri,
			message.params.textDocument.version,
			control().onSetChange,
		);
	} else if (message.method === "textDocument/didClose") {
		if (control().onSetChange)
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri: message.params.textDocument.uri, diagnostics: [] },
			});
	} else if (message.method === "textDocument/diagnostic") {
		const script = control();
		const { delayMs, whenText, silent, diesOnPull } = script;
		if (++pulls === diesOnPull) {
			fs.writeFileSync(deadMarker, "");
			process.exit(1);
		}
		if (silent) return;
		const text = documents.get(message.params.textDocument.uri) ?? "";
		const published =
			!script.saveOnly || saved.has(message.params.textDocument.uri);
		const items =
			!script.checkOnSave &&
			published &&
			(whenText === undefined || text.includes(whenText))
				? script.items
				: [];
		setTimeout(
			() =>
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: { kind: "full", items: items.map(diagnostic) },
				}),
			script.checkOnSave ? 0 : (delayMs ?? 0),
		);
	} else if (message.method === "textDocument/hover") {
		if (!control().silent)
			send({ jsonrpc: "2.0", id: message.id, result: { contents: "doc" } });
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
