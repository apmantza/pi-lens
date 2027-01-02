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
// reports an importer it was never sent again (#6500). `importersOnly` gives
// them the set, an empty one too, and the document itself an empty one (#6745).
// `firstOnly` with `push` publishes only for the first bytes of a document.
// `onSetChange` with `push` is docker-language-server as measured (#5961): a
// `didChange` publishes only when the finding set differs from the last one
// published, and `didClose` publishes a version-less empty set.
// `noVersion` with `push` leaves the version out (lua-language-server), and
// `silentClean` publishes an empty set only to withdraw a finding and answers a
// hover (marksman). `sync` answers typescript-language-server's
// `typescript.tsserverRequest` from the open text.
// `checkOnSave` is rust-analyzer as measured (#6592): every pull answers an
// empty set, `items` (under `whenText`) are only pushed, `delayMs` after a
// `didSave`, a set that stays empty is not pushed again, and an open or change
// pushes nothing.
// `cwdFile` is sourcekit-lsp as measured (#6529): a pull finds `items` only
// while the folder the server was started in still holds that file, so a server
// whose folder was deleted answers every pull with an empty full report. With
// `silent` it marks a pull it leaves open in `<control file>.asked`.
// `answersSecondEdit` with `whenText`: on the first edit that brings that text
// into a document the server reports a failed load (`experimental/serverStatus`)
// and fails the pull; from the next edit on it is healthy and answers (#6475).
// `whenOpen` holds `items` back until some open document has that string too: an
// importer that is clean until the file it imports changes. `silentWhen` leaves
// the pulls of a document with that string unanswered, and no others (#6776).
import fs from "node:fs";

let buffer = Buffer.alloc(0);
const documents = new Map();
const saved = new Set();
const published = new Map();
const versions = new Map();
let loadFailed;
let pulls = 0;
// Keyed to the control file: a relaunch runs in another project's directory.
const firstBytes = new Map();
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

function diagnostic({ severity, message, line = 0, code }) {
	return {
		severity,
		message,
		...(code !== undefined && { code }),
		source: "scripted",
		range: { start: { line, character: 0 }, end: { line, character: 1 } },
	};
}

function publish(uri, version, onlyIfChanged) {
	const script = control();
	const { push, delayMs, whenText, items = [], importers = [] } = script;
	if (!push || script.silent) return;
	// `firstOnly`: a server that answers only about the bytes it saw first.
	if (!firstBytes.has(uri)) firstBytes.set(uri, documents.get(uri));
	if (script.firstOnly && documents.get(uri) !== firstBytes.get(uri)) return;
	const found =
		whenText === undefined || (documents.get(uri) ?? "").includes(whenText);
	const diagnostics = found ? items.map(diagnostic) : [];
	const set = JSON.stringify(diagnostics);
	if (onlyIfChanged && published.get(uri) === set) return;
	if (script.silentClean && set === (published.get(uri) ?? "[]") && !found)
		return;
	published.set(uri, set);
	const notify = (target, targetVersion, set = diagnostics) =>
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: { uri: target, version: targetVersion, diagnostics: set },
		});
	setTimeout(() => {
		notify(
			uri,
			script.noVersion ? undefined : version,
			script.importersOnly ? [] : diagnostics,
		);
		if (!found && !script.importersOnly) return;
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
					...((noProvider || control().silentClean) && { hoverProvider: true }),
					...(control().sync && {
						executeCommandProvider: {
							commands: ["typescript.tsserverRequest"],
						},
					}),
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
		const { uri } = message.params.textDocument;
		const { whenText, answersSecondEdit } = control();
		const had = (documents.get(uri) ?? "").includes(whenText);
		const has = message.params.contentChanges.at(-1)?.text.includes(whenText);
		const fails = loadFailed === undefined && has && !had;
		if (answersSecondEdit && (fails || loadFailed)) {
			loadFailed = fails;
			send({
				jsonrpc: "2.0",
				method: "experimental/serverStatus",
				params: { health: fails ? "error" : "ok", quiescent: true },
			});
		}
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
		const { delayMs, whenText, silent, diesOnPull, cwdFile } = script;
		if (++pulls === diesOnPull) {
			fs.writeFileSync(deadMarker, "");
			process.exit(1);
		}
		const text = documents.get(message.params.textDocument.uri) ?? "";
		if (silent || (script.silentWhen && text.includes(script.silentWhen))) {
			if (cwdFile) fs.writeFileSync(`${process.env.SCRIPTED_LSP_CONTROL}.asked`, "");
			return;
		}
		if (loadFailed) {
			send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: -32603, message: "workspace failed to load" },
			});
			return;
		}
		const published =
			!script.saveOnly || saved.has(message.params.textDocument.uri);
		const items =
			!script.checkOnSave &&
			published &&
			(cwdFile === undefined || fs.existsSync(cwdFile)) &&
			(script.whenOpen === undefined ||
				[...documents.values()].some((open) => open.includes(script.whenOpen))) &&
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
	} else if (message.method === "workspace/executeCommand" && control().sync) {
		const [command, { file }] = message.params.arguments;
		const { whenText, items = [] } = control();
		const found =
			command === "semanticDiagnosticsSync" &&
			(documents.get(file) ?? "").includes(whenText);
		const body = (found ? items : []).map(({ message: text }) => ({
			message: text,
			category: "error",
			code: 1,
			startLocation: { line: 1, offset: 1 },
			endLocation: { line: 1, offset: 2 },
		}));
		send({ jsonrpc: "2.0", id: message.id, result: { success: true, body } });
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
