// Minimal JSON-RPC 2.0 LSP fake server over stdio
// Used for integration tests — speaks real LSP protocol without actual language smarts

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// #2436: parent-death watchdog. A test that spawns this fixture and then
// dies without running its own cleanup (a SIGKILLed vitest worker fork, a
// `--force` worktree removal) must not leave this process running forever —
// a real orphan was found on disk an hour after its parent process no
// longer existed, holding its worktree directory open. Two independent
// triggers, because neither alone covers every real teardown shape:
//
//   - stdin EOF: the parent's write end of this process's stdio pipe closes
//     the instant the parent's file descriptors are torn down — true
//     whether it exits cleanly, crashes, or is SIGKILLed (the OS closes a
//     dead process's handles/fds unconditionally, pipes included). This
//     covers the large majority of real teardown paths, INCLUDING a
//     wedged/paused stdin (`FAKE_LSP_WEDGE_STDIN_AFTER_INIT` calls
//     `stdin.pause()`, but a paused Readable still delivers the underlying
//     `end` once the fd itself reports EOF — measured on both Windows and
//     Linux at well under 100ms after the parent process dies; `pause()`
//     only stops flowing `data`, it does not block `end`). Set
//     `FAKE_LSP_SKIP_EOF_EXIT=1` to disable this trigger for a test that
//     needs to isolate the second trigger below.
//   - a `process.ppid` liveness poll — the backstop for the ONE shape stdin
//     EOF cannot cover: a pipe write-end held open by something other than
//     this process's direct parent (e.g. Windows handle-inheritance capture
//     by a long-lived process — see the "#472 CORRECTION" comment at
//     clients/lsp/client.ts:1278-1286). When some other live handle keeps
//     the write end open, the OS never delivers EOF to this process no
//     matter how dead the parent is, so stdin alone is not airtight; the
//     poll is the only trigger that doesn't depend on the pipe staying
//     closeable at all. POSIX reparents an orphan to init/a subreaper, so a
//     changed `process.ppid` is itself conclusive; Windows does NOT do this
//     — `process.ppid` is fixed at process-creation time and never updates
//     to reflect the live parent, so a bare value comparison is a
//     POSIX-only signal there. The portable check is whether the ORIGINAL
//     parent pid is still alive at all: `process.kill(pid, 0)` sends no
//     signal, it only probes existence (ESRCH means gone) — a syscall
//     probe, not a spawned `taskkill` (AGENTS.md's "held handle, not a
//     spawned taskkill" teardown note).
const PARENT_WATCHDOG_INTERVAL_MS = 1000;
const initialPpid = process.ppid;

function parentIsAlive() {
	if (!initialPpid) return true;
	if (process.ppid !== initialPpid) return false;
	try {
		process.kill(initialPpid, 0);
		return true;
	} catch {
		return false;
	}
}

const parentWatchdog = setInterval(() => {
	if (!parentIsAlive()) {
		clearInterval(parentWatchdog);
		process.exit(1);
	}
}, PARENT_WATCHDOG_INTERVAL_MS);
parentWatchdog.unref();

// FAKE_LSP_SKIP_EOF_EXIT=1 disables the stdin-EOF trigger above, isolating
// the ppid poll so a test can prove IT ALONE reaps a parentless process —
// see the second case in
// tests/clients/lsp/fake-lsp-server-parent-watchdog.test.ts.
if (process.env.FAKE_LSP_SKIP_EOF_EXIT !== "1") {
	process.stdin.on("end", () => {
		process.exit(0);
	});
}

function encode(message) {
	const json = JSON.stringify(message);
	const header = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n`;
	return Buffer.concat([
		Buffer.from(header, "utf8"),
		Buffer.from(json, "utf8"),
	]);
}

function decodeFrames(buffer) {
	const results = [];
	let idx;
	while ((idx = buffer.indexOf("\r\n\r\n")) !== -1) {
		const header = buffer.slice(0, idx).toString("utf8");
		const m = /Content-Length:\s*(\d+)/i.exec(header);
		const len = m ? Number.parseInt(m[1], 10) : 0;
		const bodyStart = idx + 4;
		const bodyEnd = bodyStart + len;
		if (buffer.length < bodyEnd) break;
		const body = buffer.slice(bodyStart, bodyEnd).toString("utf8");
		results.push(body);
		buffer = buffer.slice(bodyEnd);
	}
	return { messages: results, rest: buffer };
}

let readBuffer = Buffer.alloc(0);
let applyEditIdCounter = 9000;
let pendingExec = null;
// #2479: the edit spec held back by "fake.applyEditDeferred" until a later
// "fake.releaseDeferredApplyEdit" call sends it. Lets a test open an
// executeCommand window, run an UNRELATED nested executeCommand to completion
// inside it, and only THEN have the outer call's server-initiated applyEdit
// arrive - the ordering the depth-unwind bug lives in, with no reliance on
// message-arrival timing.
let deferredApplyEdit = null;

// #4801: "FAKE_LSP_HANG_PROJECT_INFO" hangs the tsserver `projectInfo` request
// (see the advertised commands and the executeCommand branch below).
const HANG_PROJECT_INFO = ["1", "cancel"].includes(
	process.env.FAKE_LSP_HANG_PROJECT_INFO ?? "",
);
// #5943: advertise typescript.tsserverRequest and resolve its file argument
// the way typescript-language-server 5.3.0's toOpenDocument does (URI-parsed).
const TSSERVER_SYNC = process.env.FAKE_LSP_TSSERVER_SYNC === "1";
// #6547: how long it takes to answer a sync diagnostics request (a large file).
const TSSERVER_SYNC_DELAY_MS = Number(
	process.env.FAKE_LSP_TSSERVER_SYNC_DELAY_MS ?? "0",
);
// #5097: "FAKE_LSP_HANG_METHODS=a,b" accepts those request methods and never
// answers them, and ignores a `$/cancelRequest` for them, like a wedged server.
// The trace file shows what arrived. Empty by default.
const HANG_METHODS = (process.env.FAKE_LSP_HANG_METHODS ?? "")
	.split(",")
	.filter(Boolean);
const HANG_DEFINITION = process.env.FAKE_LSP_HANG_DEFINITION === "1";
const HANG_DOCUMENT_SYMBOL = process.env.FAKE_LSP_HANG_DOCUMENT_SYMBOL === "1";
let hungProjectInfoId = null;

// #2450 review round 2 (F2): the target line/columns/replacement text are
// overridable via a second `arguments[1]` object so callers can exercise a real
// non-{1,1} range - a fixed line-0 edit made every caller's "real range" collide
// with the {1,1} resource-op/whole-file default, so a test asserting {1,1}
// passed whether or not the actual range plumbing worked. Omitted fields keep
// the original line-0/0-5 default, so the pre-existing "applies a
// server-initiated edit..." tests are unaffected.
//
// #2479 review round 2 (S1): declared at MODULE scope, beside the state they
// read (`applyEditIdCounter`, `deferredApplyEdit`) and beside `send` - they
// used to sit inside `handle(raw)`, which re-created both closures on every
// single inbound message and left the block that follows them mis-indented.
function buildApplyEditSpec(commandArguments) {
	const uri = commandArguments?.[0];
	const editOpts = commandArguments?.[1] ?? {};
	const line = typeof editOpts.line === "number" ? editOpts.line : 0;
	const startCharacter =
		typeof editOpts.startCharacter === "number" ? editOpts.startCharacter : 0;
	const endCharacter =
		typeof editOpts.endCharacter === "number" ? editOpts.endCharacter : 5;
	const newText =
		typeof editOpts.newText === "string" ? editOpts.newText : "EDITED";
	// #6247 slice 3: `edit` sends that WorkspaceEdit verbatim, so a test can
	// drive any edit shape (both `changes` and `documentChanges`, versioned
	// edits, resource operations) through the client's real handler.
	const raw = typeof editOpts.edit === "object" ? editOpts.edit : undefined;
	// `gated` reads the client's declared capabilities the way ruff 0.17.3
	// does (measured, #6247): the command fails unless the client declared
	// `workspace.applyEdit`, and the edit is `documentChanges` when the client
	// declared `workspaceEdit.documentChanges`, else `changes`.
	const gated = editOpts.gated === true;
	return { uri, line, startCharacter, endCharacter, newText, raw, gated };
}

// #6247: what the client declared at initialize about workspace edits, and
// the shape of the last edit sent (relayed in the executeCommand result).
let clientWorkspaceEdits = { applyEdit: false, documentChanges: false };
let lastSentEditShape = null;

function sendApplyEdit(spec) {
	const textEdit = {
		range: {
			start: { line: spec.line, character: spec.startCharacter },
			end: { line: spec.line, character: spec.endCharacter },
		},
		newText: spec.newText,
	};
	const edit =
		spec.raw ??
		(spec.gated && clientWorkspaceEdits.documentChanges
			? {
					documentChanges: [
						{ textDocument: { uri: spec.uri, version: null }, edits: [textEdit] },
					],
				}
			: { changes: { [spec.uri]: [textEdit] } });
	lastSentEditShape = Object.keys(edit).sort().join("+");
	send({
		jsonrpc: "2.0",
		id: ++applyEditIdCounter,
		method: "workspace/applyEdit",
		params: { edit },
	});
}

const openDocuments = new Map();
const openDocumentVersions = new Map();
const didCreateUris = new Set();
// #6351: `current`, `stale` (one below the open version), or a number.
function editTextDocumentVersion(mode, uri) {
	if (mode === undefined || mode === "") return null;
	const current = openDocumentVersions.get(uri) ?? 0;
	if (mode === "current") return current;
	if (mode === "stale") return current - 1;
	const parsed = Number.parseInt(mode, 10);
	return Number.isNaN(parsed) ? current : parsed;
}

// #5943: mirror typescript-language-server 5.3.0's toOpenDocument/toTsFilePath:
// parse the argument as a URI and require the "file:" scheme matching an open
// document. A raw Windows path (C:\...) parses as scheme "c:" and misses.
function resolveTsserverOpenDocument(fileArg) {
	if (typeof fileArg !== "string") return undefined;
	let parsed;
	try {
		parsed = new URL(fileArg);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "file:") return undefined;
	if (openDocuments.has(parsed.href)) return parsed.href;
	try {
		const canonical = pathToFileURL(fileURLToPath(parsed)).href;
		if (openDocuments.has(canonical)) return canonical;
	} catch {
		return undefined;
	}
	return undefined;
}

// #2824: deterministic pull/push wire controls for the LSP wait-hardening
// matrix. These are environment-configured because the fixture is a separate
// process. The completion notification lets a test await the exact operation
// through its governed child-progress wait, without observing a later state
// after an unbounded timer has already fired.
const PULL_PUSH_BEFORE_RESPONSE =
	process.env.FAKE_LSP_PUSH_BEFORE_PULL_RESPONSE === "1";
const PULL_PUSH_AFTER_RESPONSE =
	process.env.FAKE_LSP_PUSH_AFTER_PULL_RESPONSE === "1";
const PULL_PUSH_VERSION = Number.parseInt(
	process.env.FAKE_LSP_PUSH_VERSION ?? "",
	10,
);
const PULL_RESPONSE = process.env.FAKE_LSP_RESPOND_PULL_WITH;
// #6162: `FAKE_LSP_HONOUR_PULL_CANCEL=1` answers a `$/cancelRequest` for an
// open document pull with RequestCancelled, as a server that reads it does.
const HONOUR_PULL_CANCEL = process.env.FAKE_LSP_HONOUR_PULL_CANCEL === "1";
const openPulls = new Set();
const PULL_COMPLETION_SIGNAL = process.env.FAKE_LSP_PULL_COMPLETION === "1";
const PULL_DIAGNOSTIC_MESSAGE =
	process.env.FAKE_LSP_DIAGNOSTIC_MESSAGE ??
	"actual diagnostic\nfor further information visit https://example.test\nhttps://example.test/docs";
const PULL_DIAGNOSTIC_SOURCE =
	process.env.FAKE_LSP_DIAGNOSTIC_SOURCE ?? "fake-lsp";
// #5258: `FAKE_LSP_DIAGNOSTIC_SEVERITY=2` makes the default pull finding a
// warning, so a check filtered to errors sees a non-empty answer it filters away.
const PULL_DIAGNOSTIC_SEVERITY = Number.parseInt(
	process.env.FAKE_LSP_DIAGNOSTIC_SEVERITY ?? "1",
	10,
);
const DELAY_AFTER_FIRST_PULL_MS = Number.parseInt(
	process.env.FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS ?? "0",
	10,
);
// #6014 r2: `FAKE_LSP_ERROR_FIRST_PULL=1` answers the first document pull with
// a -32603 error (not a refusal) and every later one normally: a server that
// fails one pull and then answers.
let errorFirstPullSpent = false;
let delayedOnePull = false;
// `FAKE_LSP_DELAY_FIRST_PULL=1` counts the first pull as already served, so
// `FAKE_LSP_DELAY_AFTER_FIRST_PULL_MS` delays it too (#4322: a server that is
// slow from its very first answer, with no earlier case priming it).
let pullCount = process.env.FAKE_LSP_DELAY_FIRST_PULL === "1" ? 1 : 0;

// #6233: where the fixture's own findings land. The character is in the wire
// encoding the server itself uses — pair `FAKE_LSP_PUSH_DIAGNOSTIC_POSITION`
// with `FAKE_LSP_POSITION_ENCODING=utf-8` to place a finding after a multibyte
// glyph at the server's byte offset, and read back what the client stores.
// "line:character".
const PUSH_DIAGNOSTIC_POSITION = process.env.FAKE_LSP_PUSH_DIAGNOSTIC_POSITION;
const PULL_DIAGNOSTIC_POSITION = process.env.FAKE_LSP_PULL_DIAGNOSTIC_POSITION;
const PUSH_DIAGNOSTIC_DELAY_MS = Number(
	process.env.FAKE_LSP_PUSH_DIAGNOSTIC_DELAY_MS ?? 0,
);
const PUSH_DIAGNOSTIC_UNOPENED_SUFFIX =
	process.env.FAKE_LSP_PUSH_DIAGNOSTIC_UNOPENED_SUFFIX;
const PUSH_DIAGNOSTIC_RELATED =
	process.env.FAKE_LSP_PUSH_DIAGNOSTIC_RELATED === "1";
const HOVER_POSITION = process.env.FAKE_LSP_HOVER_POSITION;
function parseWirePosition(spec) {
	const colon = spec.indexOf(":");
	return {
		line: Number.parseInt(spec.slice(0, colon), 10),
		character: Number.parseInt(spec.slice(colon + 1), 10),
	};
}
function wirePositionRange(spec) {
	const at = parseWirePosition(spec);
	return {
		start: at,
		end: { line: at.line, character: at.character + 1 },
	};
}

function sendPullPush(uri) {
	send({
		jsonrpc: "2.0",
		method: "textDocument/publishDiagnostics",
		params: {
			uri,
			...(Number.isInteger(PULL_PUSH_VERSION)
				? { version: PULL_PUSH_VERSION }
				: {}),
			diagnostics: [
				{
					severity: 1,
					code: "FAKE-2824-PUSH",
					message: "diagnostic from ordered fake server push",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
				},
			],
		},
	});
}

// #6012: rust-analyzer's cargo-check shape. `FAKE_LSP_PUSH_THEN_REFRESH=1` makes
// every didOpen/didChange answer the pull at once (pair it with
// `FAKE_LSP_RESPOND_PULL_WITH=empty`: native analysis finds nothing), then 40 ms
// later publish ONE finding stamped with the document's version (what cargo
// check found), then, 5 ms after that, send a server-initiated
// `workspace/diagnostic/refresh` request. Measured on rust-analyzer: pull answer
// +78 ms, publish +115 ms, refresh +120 ms, and no second publish after it.
const PUSH_THEN_REFRESH = process.env.FAKE_LSP_PUSH_THEN_REFRESH === "1";
function pushThenRefresh(uri, version) {
	if (!PUSH_THEN_REFRESH) return;
	setTimeout(() => {
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				...(Number.isInteger(version) ? { version } : {}),
				diagnostics: [
					{
						severity: 1,
						source: "rustc",
						code: "E0382",
						message: "borrow of moved value: `s`",
						range: {
							start: { line: 3, character: 0 },
							end: { line: 3, character: 5 },
						},
					},
				],
			},
		});
		setTimeout(
			() =>
				send({
					jsonrpc: "2.0",
					id: OPEN_REFRESH_ID,
					method: "workspace/diagnostic/refresh",
				}),
			5,
		).unref?.();
	}, 40).unref?.();
}

// #6094: rust-analyzer's flycheck shape. `FAKE_LSP_PROGRESS_CHECK=1` makes
// every didOpen/didChange announce `$/progress` begin for `fake-check/0`
// (only when the client advertised `window.workDoneProgress`, as measured:
// rust-analyzer sends it only then), answer pulls at once (pair with
// `FAKE_LSP_RESPOND_PULL_WITH=empty`), then after
// `FAKE_LSP_PROGRESS_PUBLISH_MS` (default 1200) publish the check's result —
// one FAKE6094 finding when `FAKE_LSP_PROGRESS_DIRTY=1`, an empty set
// otherwise — and end the progress token ~5 ms later.
const PROGRESS_CHECK = process.env.FAKE_LSP_PROGRESS_CHECK === "1";
const PROGRESS_PUBLISH_MS = Number(
	process.env.FAKE_LSP_PROGRESS_PUBLISH_MS ?? "1200",
);
const PROGRESS_DIRTY = process.env.FAKE_LSP_PROGRESS_DIRTY === "1";
// #6094 round 3: the warm rust-analyzer order — the pull answers empty
// before flycheck even begins (~0.3 s after the save). Begin delay after
// the change; the publish follows the begin by FAKE_LSP_PROGRESS_PUBLISH_MS.
const PROGRESS_BEGIN_MS = Number(
	process.env.FAKE_LSP_PROGRESS_BEGIN_MS ?? "0",
);
let clientWorkDoneProgress = false;
function progressCheck(uri, version) {
	if (!PROGRESS_CHECK || !clientWorkDoneProgress) return;
	const begin = () =>
		send({
			jsonrpc: "2.0",
			method: "$/progress",
			params: {
				token: "fake-check/0",
				value: { kind: "begin", title: "fake check" },
			},
		});
	if (PROGRESS_BEGIN_MS > 0) setTimeout(begin, PROGRESS_BEGIN_MS).unref?.();
	else begin();
	setTimeout(() => {
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				...(Number.isInteger(version) ? { version } : {}),
				diagnostics: PROGRESS_DIRTY
					? [
							{
								severity: 1,
								source: "rustc",
								code: "FAKE6094",
								message: "borrow of moved value: `s` (fake flycheck)",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 5 },
								},
							},
						]
					: [],
			},
		});
		setTimeout(
			() =>
				send({
					jsonrpc: "2.0",
					method: "$/progress",
					params: { token: "fake-check/0", value: { kind: "end" } },
				}),
			5,
		).unref?.();
	}, PROGRESS_BEGIN_MS + PROGRESS_PUBLISH_MS).unref?.();
}

// #3310: an ASYNCHRONOUSLY INDEXING push server's publish sequence, measured
// against the real intelephense 1.18.5 (see docs/lsp-capability-matrix.md's
// `first-publish` column): it answers `didOpen` with an EMPTY set while its
// whole-workspace index builds, then publishes again once indexing ends — the
// real set on a dirty file, another empty set on a clean one.
//
// `FAKE_LSP_PUBLISH_SEQUENCE=empty,dirty` spells that sequence on the wire;
// each element is one publish, `empty` an empty set and `dirty` a one-element
// set. `FAKE_LSP_PUBLISH_SEQUENCE_GAP_MS` (default 300) is the gap between
// consecutive publishes, standing in for the index window. Publishes are
// VERSION-LESS, matching the measured server. Off by default, so every
// existing test keeps the incumbent silent-on-open behaviour.
const PUBLISH_SEQUENCE = (process.env.FAKE_LSP_PUBLISH_SEQUENCE ?? "")
	.split(",")
	.map((part) => part.trim())
	.filter(Boolean);
const PUBLISH_SEQUENCE_GAP_MS = Number(
	process.env.FAKE_LSP_PUBLISH_SEQUENCE_GAP_MS ?? "300",
);
// #3484: delay before the FIRST publish (default 0: published while the
// didOpen/didChange is handled, before any request sent after it is read).
// Measured intelephense answers a documentSymbol sent in the same tick first
// (+2..4 ms) and publishes ~1 s later, which a positive delay reproduces.
const PUBLISH_SEQUENCE_FIRST_MS = Number(
	process.env.FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS ?? "0",
);

// #4764: `window/showMessage` traffic, so a test can drive the client's own
// handler over a real wire. `FAKE_LSP_SHOW_MESSAGES` is a JSON array of
// `{ type, message }` (LSP `MessageType`: 1 Error, 2 Warning, 3 Info, 4 Log);
// `FAKE_LSP_SHOW_MESSAGE` plus `FAKE_LSP_SHOW_MESSAGE_TYPE` (default 1, Error)
// spells the single-message case. Messages are sent on `initialized` unless
// `FAKE_LSP_SHOW_MESSAGE_AFTER_FIRST_PUBLISH=1`, which sends them right after
// the FIRST publish of `FAKE_LSP_PUBLISH_SEQUENCE` — the order measured from
// opengrep 1.30.0 offline (an empty publish at +10ms, then the rule-download
// error in the same tick). `FAKE_LSP_SHOW_MESSAGE_DELAY_MS` (default 0) delays
// that emission, so a test can choose whether the publish's debounce has
// already stored the answer when the message arrives.
const SHOW_MESSAGES = (() => {
	const raw = process.env.FAKE_LSP_SHOW_MESSAGES;
	if (raw) {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				return parsed
					.filter((m) => m && typeof m.message === "string")
					.map((m) => ({ type: Number(m.type ?? 1), message: m.message }));
			}
		} catch {
			/* a malformed array falls through to the single-message knob */
		}
	}
	const message = process.env.FAKE_LSP_SHOW_MESSAGE;
	if (!message) return [];
	return [
		{
			type: Number(process.env.FAKE_LSP_SHOW_MESSAGE_TYPE ?? "1"),
			message,
		},
	];
})();
const SHOW_MESSAGES_AFTER_FIRST_PUBLISH =
	process.env.FAKE_LSP_SHOW_MESSAGE_AFTER_FIRST_PUBLISH === "1";
const SHOW_MESSAGE_DELAY_MS = Number(
	process.env.FAKE_LSP_SHOW_MESSAGE_DELAY_MS ?? "0",
);

function emitShowMessages() {
	for (const message of SHOW_MESSAGES) {
		send({
			jsonrpc: "2.0",
			method: "window/showMessage",
			params: { type: message.type, message: message.message },
		});
	}
}

function scheduleShowMessages() {
	if (SHOW_MESSAGE_DELAY_MS > 0) {
		const timer = setTimeout(emitShowMessages, SHOW_MESSAGE_DELAY_MS);
		timer.unref?.();
		return;
	}
	emitShowMessages();
}

// #4320: a server that caches a failed module lookup, as Pyrefly 1.3.2 does
// (measured: `import new_module` keeps its missing-import after the module is
// created, until the server hears a `Created` watched-files event; `Changed`
// does not clear it). `FAKE_LSP_STALE_MODULE_LOOKUP=1` makes every open
// document's `import "./name"` (or `"../dir/name"`) line resolve to
// `<dir>/name.lua` relative to the document, remember a
// lookup that failed, and re-evaluate every open document when a `Created`
// event for the missing file arrives. Push diagnostics, version-matched.
// Off by default. #4346: `FAKE_LSP_STALE_MODULE_EXT` (default `.lua`) names
// the module's extension, so a TypeScript side-effect import
// (`import "./name"`), which the review graph extracts, can model it too.
const STALE_MODULE_LOOKUP = process.env.FAKE_LSP_STALE_MODULE_LOOKUP === "1";
const STALE_MODULE_EXT = process.env.FAKE_LSP_STALE_MODULE_EXT ?? ".lua";
const failedModuleLookups = new Set();
// #5835: with the stale lookup, classic typescript-language-server's shape
// (measured, 5.3.0 over tsserver 5.9.3): it advertises
// `typescript.tsserverRequest`, reports code 2307, ignores a watched-files
// Created, republishes nothing on a reload, and only the `reloadProjects`
// request forgets a failed lookup. "ok" answers it, "fail" answers
// `success: false` and keeps the lookups. Off by default.
// `FAKE_LSP_STALE_MODULE_NO_COMMAND=1` keeps the 2307 but does not advertise the
// command: a server that reports the miss and cannot be asked to reload.
// `FAKE_LSP_STALE_MODULE_FAILED=<path>` starts with that lookup already failed,
// the miss a server cached before any open document reported it.
const TSSERVER_STALE = process.env.FAKE_LSP_STALE_MODULE_TSSERVER ?? "";
const HOLD_RELOAD_INDICES = new Set(
	(process.env.FAKE_LSP_STALE_MODULE_HOLD_RELOAD ?? "")
		.split(",")
		.map((s) => Number(s.trim()))
		.filter((n) => n > 0),
);
let reloadProjectsCount = 0;
const heldReloadResponses = [];
// `FAKE_LSP_STALE_MODULE_HOLD=1` models a slow analysis of an older document
// version: a publication that carries module-not-found findings is stamped with
// the document version it was computed for and held until the next didOpen of a
// different document, which it precedes on the wire; a clean one goes out at
// once. The trace file gets `module publish v<version> n=<findings>` as each
// leaves.
const STALE_MODULE_HOLD = process.env.FAKE_LSP_STALE_MODULE_HOLD === "1";
// #5881 review: `FAKE_LSP_EMPTY_ECHO=1` sends, on each didChange of a document at
// version v > 0, an EMPTY publication stamped v-1 ahead of the change's own
// answer: the superseded clean answer a slow older analysis leaves on the wire.
// The trace file gets `echo v<stamp>`. Off by default.
const EMPTY_ECHO = process.env.FAKE_LSP_EMPTY_ECHO === "1";
const heldModulePublications = [];
function releaseHeldModulePublications(exceptUri) {
	for (const held of heldModulePublications.splice(0)) {
		if (held.uri === exceptUri) heldModulePublications.push(held);
		else held.publish();
	}
}
if (process.env.FAKE_LSP_STALE_MODULE_FAILED)
	failedModuleLookups.add(process.env.FAKE_LSP_STALE_MODULE_FAILED);

// #4532: a server whose module search path comes from a config file at its
// root, as pyright's `pyrightconfig.json` `extraPaths` does (measured, pyright
// 1.1.414: a config created after the server answered is read only when a
// `workspace/didChangeWatchedFiles` event names it; the registered watchers
// are `**/pyrightconfig.json` and `**`). `FAKE_LSP_CONFIG_FILE=<name>` makes a
// module that is not beside its importer resolve from `<root>/libs` when the
// config read at initialize, or at the last watched-files event naming
// `<root>/<name>`, holds `"extraPaths": ["libs"]`. Such an event drops every
// remembered failed lookup and re-evaluates every open document. Off by
// default.
const CONFIG_FILE = process.env.FAKE_LSP_CONFIG_FILE ?? "";
let configRoot;
let configExtraDirs = [];

function readServerConfig() {
	configExtraDirs = [];
	if (CONFIG_FILE === "" || configRoot === undefined) return;
	try {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(configRoot, CONFIG_FILE), "utf8"),
		);
		for (const extra of parsed.extraPaths ?? [])
			configExtraDirs.push(path.join(configRoot, extra));
	} catch {
		// no config (or unreadable): the module search path stays the importer's dir
	}
}

function resolvesFromConfig(target) {
	return configExtraDirs.some((extra) =>
		fs.existsSync(path.join(extra, path.basename(target))),
	);
}

function publishModuleLookups(uri, version) {
	const text = openDocuments.get(uri) ?? "";
	const dir = path.dirname(fileURLToPath(uri));
	const diagnostics = [];
	for (const match of text.matchAll(/import\s+"(\.\.?\/[\w/-]+)"/g)) {
		const target = path.join(dir, `${match[1]}${STALE_MODULE_EXT}`);
		if (
			!failedModuleLookups.has(target) &&
			!fs.existsSync(target) &&
			!resolvesFromConfig(target)
		) {
			failedModuleLookups.add(target);
		}
		if (failedModuleLookups.has(target)) {
			diagnostics.push({
				severity: 1,
				source: "fake-stale-lookup",
				code: TSSERVER_STALE ? 2307 : "missing-import",
				message: TSSERVER_STALE
					? `Cannot find module '${match[1]}' or its corresponding type declarations.`
					: `Cannot find module ${path.basename(match[1])}`,
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			});
		}
	}
	const publish = () => {
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				diagnostics,
				...(STALE_MODULE_HOLD && version !== undefined
					? { version }
					: {}),
			},
		});
		if (STALE_MODULE_HOLD && process.env.FAKE_LSP_TRACE_FILE)
			fs.appendFileSync(
				process.env.FAKE_LSP_TRACE_FILE,
				`module publish v${version} n=${diagnostics.length}\n`,
			);
	};
	if (STALE_MODULE_HOLD && diagnostics.length > 0)
		heldModulePublications.push({ uri, publish });
	else publish();
}

// #4476/#4507: a checker whose view of a CLOSED file is what it read first, as
// TypeScript 7's native server behaves (measured with a raw JSON-RPC probe of
// `tsc --lsp --stdio`, TS 7.0.2): it registers `<root>/**/*` and
// `<root>/node_modules/**/*` as client watchers and re-reads a closed file
// only when a watched-files event names that exact file (a directory or
// manifest event changes nothing), or when it restarts. An open document's
// view is the bytes it was sent. With `FAKE_LSP_NO_DIAGNOSTIC_PROVIDER=1`
// every change to a view republishes every open document (push, version-less),
// as the real server republishes dependents; otherwise each pull is answered
// from the views held then. Opt in with `FAKE_LSP_CLOSED_FILE_CACHE=1`; off by
// default.
//
// The checks, on each open document:
// - `import { A, B } from "./m"` (`m.ts`, then `m.d.ts`) or `from "pkg"`
//   (`<root>/node_modules/pkg/index.d.ts`): a name the module's view does not
//   export is `Module '"m"' has no exported member 'A'.` (2305); a module with
//   no view is `Cannot find module 'm'.` (2307);
// - a `G_NAME` token no ambient declaration declares (`declare const G_NAME`
//   in a `.d.ts` outside node_modules, seen at initialize or announced by a
//   Created event since) is `Cannot find name 'G_NAME'.` (2304).
const CLOSED_FILE_CACHE = process.env.FAKE_LSP_CLOSED_FILE_CACHE === "1";
const closedViews = new Map();
const ambientFiles = new Set();
let checkerRoot;

function viewOf(filePath) {
	const open = openDocuments.get(pathToFileURL(filePath).href);
	if (open !== undefined) return open;
	if (!closedViews.has(filePath)) {
		let text;
		try {
			text = fs.readFileSync(filePath, "utf8");
		} catch {
			text = undefined;
		}
		closedViews.set(filePath, text);
	}
	return closedViews.get(filePath);
}

function walkAmbient(dir) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules" && entry.name !== ".git")
				walkAmbient(full);
		} else if (entry.name.endsWith(".d.ts")) {
			ambientFiles.add(full);
		}
	}
}

/** Each named import in `text`, with the files its source can resolve to. */
function importsOf(text, dir) {
	return [
		...text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"([^"]+)"/g),
	].map((match) => {
		const spec = match[2];
		const candidates = spec.startsWith(".")
			? [path.join(dir, `${spec}.ts`), path.join(dir, `${spec}.d.ts`)]
			: [path.join(checkerRoot ?? dir, "node_modules", spec, "index.d.ts")];
		return { match, candidates };
	});
}

/** Whether the open document `uri` imports the file `savedUri` names. */
function importsFile(uri, savedUri) {
	const saved = fileURLToPath(savedUri);
	const text = openDocuments.get(uri) ?? "";
	return importsOf(text, path.dirname(fileURLToPath(uri))).some(
		({ candidates }) => candidates.includes(saved),
	);
}

/** The names a module's text exports, `export * from "./x"` followed. */
function exportsOf(text, dir) {
	const names = [
		...text.matchAll(
			/export\s+(?:declare\s+)?(?:function|const|let|type|interface|class)\s+(\w+)/g,
		),
	].map((m) => m[1]);
	for (const [, spec] of text.matchAll(/export\s*\*\s*from\s*"(\.[^"]+)"/g))
		names.push(...exportsOf(viewOf(path.join(dir, `${spec}.ts`)) ?? "", dir));
	return new Set(names);
}

function checkerDiagnostics(uri) {
	// #6547: tsserver's shape: no registered watcher, it reads the disk itself.
	if (process.env.FAKE_LSP_READS_DISK === "1") closedViews.clear();
	const text = openDocuments.get(uri) ?? "";
	const dir = path.dirname(fileURLToPath(uri));
	const diagnostics = [];
	const range = {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	};
	const report = (code, message) =>
		diagnostics.push({ severity: 1, source: "fake-checker", code, message, range });
	for (const { match, candidates } of importsOf(text, dir)) {
		const spec = match[2];
		const view = candidates
			.map((candidate) => viewOf(candidate))
			.find((candidate) => candidate !== undefined);
		if (view === undefined) {
			report(2307, `Cannot find module '${spec}'.`);
			continue;
		}
		const exported = exportsOf(view, dir);
		for (const name of match[1]
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean)) {
			if (!exported.has(name))
				report(2305, `Module '"${spec}"' has no exported member '${name}'.`);
		}
	}
	const declared = new Set();
	for (const file of ambientFiles) {
		for (const m of (viewOf(file) ?? "").matchAll(/declare\s+const\s+(G_\w+)/g))
			declared.add(m[1]);
	}
	for (const name of new Set([...text.matchAll(/\bG_\w+\b/g)].map((m) => m[0]))) {
		if (!declared.has(name)) report(2304, `Cannot find name '${name}'.`);
	}
	return diagnostics;
}

// Push mode republishes every open document on each change to a view; pull
// mode (`FAKE_LSP_NO_DIAGNOSTIC_PROVIDER` unset) answers each pull from the
// views it holds at that moment.
//
// #4782: `FAKE_LSP_DEFER_DEPENDENTS_MS` re-checks only the document whose
// change or open triggered the pass (`changedUri`) at once; every other open
// document is re-checked that many ms later, against the views held then
// (pyright's and typescript-language-server's dependent re-check is a
// debounced timer, measured +360..400 ms). A watched-files event names no open
// document, so it defers them all. A drain reply can then come before the
// dependents' answers.
//
// #4535: `FAKE_LSP_DEPENDENTS_ON_SAVE=1` is the shape measured on clangd 22.1
// (raw-server controls in #4535): a didOpen or didChange re-checks only that
// document, a didSave re-checks the open documents that import the saved
// file (its dependents; #6289 r2 narrowed it from every open document), a
// watched-files event only drops the closed view it names (no re-check: the
// next re-send of a dependent reads the new bytes), and a document is
// published only when its answer differs from the last one published for it,
// so an identical re-send after the answer already went out is silent.
// Pyrefly 1.3.2 also re-checks dependents on the watched-files event.
const DEPENDENTS_ON_SAVE = process.env.FAKE_LSP_DEPENDENTS_ON_SAVE === "1";
const lastPublished = new Map();
function checkEveryOpenDocument(changedUri, saved = false) {
	if (process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER !== "1") return;
	const publish = (uri) => {
		const diagnostics = checkerDiagnostics(uri);
		if (DEPENDENTS_ON_SAVE) {
			const answer = JSON.stringify(diagnostics);
			if (lastPublished.get(uri) === answer) return;
			lastPublished.set(uri, answer);
		}
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: { uri, diagnostics },
		});
	};
	const deferMs = Number(process.env.FAKE_LSP_DEFER_DEPENDENTS_MS ?? "");
	const defer = Number.isFinite(deferMs) && deferMs > 0;
	if (DEPENDENTS_ON_SAVE) {
		if (changedUri !== undefined && !saved) {
			if (openDocuments.has(changedUri)) publish(changedUri);
			return;
		}
	} else if (!defer) {
		for (const uri of openDocuments.keys()) publish(uri);
		return;
	} else if (changedUri !== undefined) publish(changedUri);
	// A save re-checks the saved file's dependents only, as clangd does; the
	// other profile re-checks every other open document. Both wait
	// `FAKE_LSP_DEFER_DEPENDENTS_MS` when set (#6294: clangd 22.1.1 published
	// the dependent 55-60 ms after the save).
	const dependents = [...openDocuments.keys()].filter(
		(uri) =>
			uri !== changedUri &&
			(!DEPENDENTS_ON_SAVE ||
				changedUri === undefined ||
				importsFile(uri, changedUri)),
	);
	if (!defer) {
		for (const uri of dependents) publish(uri);
		return;
	}
	setTimeout(() => {
		for (const uri of dependents)
			if (openDocuments.has(uri)) publish(uri);
	}, deferMs);
}

// #5675: a jdtls-shaped push server (1.63.0, wire-captured in the issue). It
// answers a change by re-checking, never because it was asked. A change to the
// exporter (`FAKE_LSP_JDTLS_EXPORTER`, a basename) republishes ONLY the importer
// named by `FAKE_LSP_JDTLS_EARLY` (empty: none), 50 ms later; the other
// importers keep the answer from their own open. A change to any importer
// (identical bytes included) republishes every open importer 50 ms later, like
// jdtls revalidating on a didChange. `FAKE_LSP_JDTLS_REVALIDATE=0` turns that
// second rule off: the server then never answers a re-ask.
// #6708: jdtls drops documents from a validation batch that a later change
// cancels. A change to a basename in `FAKE_LSP_JDTLS_DROP` publishes nothing
// the first time and answers the next; one in `FAKE_LSP_JDTLS_NEVER` is never
// answered. Both publish only the changed document, so no other change
// answers for them.
const JDTLS_LIKE = process.env.FAKE_LSP_JDTLS_LIKE === "1";
const jdtlsDropped = new Set();
function jdtlsPublish(uris) {
	for (const uri of uris)
		if (openDocuments.has(uri))
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri, diagnostics: checkerDiagnostics(uri) },
			});
}
function jdtlsOnOpen(uri) {
	jdtlsPublish([uri]);
}
function jdtlsOnChange(uri) {
	const exporter = process.env.FAKE_LSP_JDTLS_EXPORTER ?? "";
	const early = process.env.FAKE_LSP_JDTLS_EARLY ?? "";
	const base = (u) => path.basename(fileURLToPath(u));
	if (base(uri) === exporter) {
		setTimeout(
			() =>
				jdtlsPublish(
					[...openDocuments.keys()].filter((u) => early !== "" && base(u) === early),
				),
			50,
		).unref?.();
		return;
	}
	if (process.env.FAKE_LSP_JDTLS_REVALIDATE === "0") return;
	const drop = process.env.FAKE_LSP_JDTLS_DROP;
	if (drop) {
		if (base(uri) === process.env.FAKE_LSP_JDTLS_NEVER) return;
		if (base(uri) === drop && !jdtlsDropped.has(uri)) {
			jdtlsDropped.add(uri);
			return;
		}
		setTimeout(() => jdtlsPublish([uri]), 50).unref?.();
		return;
	}
	setTimeout(
		() => jdtlsPublish([...openDocuments.keys()].filter((u) => base(u) !== exporter)),
		50,
	).unref?.();
}

// #4763: opengrep's rule-load window. A `refreshed` element sends the param-less
// `semgrep/rulesRefreshed` notification (opengrep@60ed3b3
// `Scan_helpers.refresh_rules`): `empty,refreshed,dirty` is the measured cold
// open of `--config auto` (`[]` at +10 ms, the notification at +0.7..1.0 s, the
// findings after it). Once it has been sent the rules are loaded, so a LATER
// open publishes only what follows the `refreshed` element (the warm shape:
// `dirty` alone). Without a `refreshed` element nothing changes.
let sequenceRefreshed = false;

// #5131: a recompile-from-disk server (groovy-language-server). It "compiles"
// one document at a time: `didOpen` and `didChange` publish one error when the
// text holds `Foo` (an unresolved class), else an empty set, after
// `FAKE_LSP_RECOMPILE_CLEARS_MS` of compile time for the open. A
// `workspace/didChangeWatchedFiles` naming an open document recompiles it from
// the tracker's reset state and publishes an EMPTY set 5 ms after the compile
// queue drains, whatever the document holds (measured on the real server: the
// `unable to resolve class Foo` error, then its `[]` 5 ms later, 100 ms after
// the client's own watched-files notice). Publishes are version-less unless
// `FAKE_LSP_RECOMPILE_VERSIONED=1` stamps the document version the server last
// read; `FAKE_LSP_RECOMPILE_NO_WATCHED_CLEAR=1` leaves the notice unanswered;
// `FAKE_LSP_RECOMPILE_MARK_PUBLISHES=1` follows each publish with a
// `$/test/publishSent` notification (a `FAKE_LSP_PUBLISH_SEQUENCE` publish too).
// #6524: `FAKE_LSP_RECOMPILE_SIBLINGS=1` adds what the same server does to the
// OTHER files. Each compile publishes `[]` for every file that had an error in
// the last publish and is not the file just sent, whether or not that error is
// fixed (measured: A broken, then a didOpen or didChange of B, gives `[]` for
// A; a re-send of A gives the error again). A clean file that had no error
// gets no publish at all. `Foo` resolves once an open document holds
// `class Foo`.
const RECOMPILE_CLEARS_MS = Number(
	process.env.FAKE_LSP_RECOMPILE_CLEARS_MS ?? "-1",
);
const RECOMPILE_VERSIONED = process.env.FAKE_LSP_RECOMPILE_VERSIONED === "1";
const RECOMPILE_NO_WATCHED_CLEAR =
	process.env.FAKE_LSP_RECOMPILE_NO_WATCHED_CLEAR === "1";
const RECOMPILE_MARK_PUBLISHES =
	process.env.FAKE_LSP_RECOMPILE_MARK_PUBLISHES === "1";
const RECOMPILE_SIBLINGS = process.env.FAKE_LSP_RECOMPILE_SIBLINGS === "1";
const recompileTexts = new Map();
const recompileDirty = new Set();
const recompileVersions = new Map();
let recompileBusyUntil = 0;
function recompilePublish(uri, diagnostics, compileMs = 0) {
	const version = recompileVersions.get(uri);
	const at = Math.max(Date.now() + compileMs, recompileBusyUntil) + 5;
	recompileBusyUntil = at;
	const timer = setTimeout(() => {
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				diagnostics,
				...(RECOMPILE_VERSIONED && version !== undefined ? { version } : {}),
			},
		});
		// The client has handled the publish by the time it reads this marker, so
		// a test joins on it instead of polling.
		if (RECOMPILE_MARK_PUBLISHES)
			send({
				jsonrpc: "2.0",
				method: "$/test/publishSent",
				params: { uri, count: diagnostics.length },
			});
	}, at - Date.now());
	timer.unref?.();
}
function recompileClearDirty(uris, compileMs = 0) {
	for (const uri of uris)
		if (recompileDirty.delete(uri)) recompilePublish(uri, [], compileMs);
}
function recompileCompile(uri, text, compileMs) {
	let broken = text.includes("Foo");
	if (RECOMPILE_SIBLINGS) {
		recompileTexts.set(uri, text);
		if ([...recompileTexts.values()].some((t) => t.includes("class Foo")))
			broken = false;
		recompileClearDirty(
			[...recompileDirty].filter((other) => other !== uri),
			compileMs,
		);
		if (!broken) {
			recompileClearDirty([uri], compileMs);
			return;
		}
		recompileDirty.add(uri);
	}
	recompilePublish(
		uri,
		broken
			? [
					{
						severity: 1,
						source: "fake-recompile",
						code: "P5131",
						message: "unable to resolve class Foo",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
					},
				]
			: [],
		compileMs,
	);
}

// #6055: the measured publish policy of marksman and lua-language-server.
// `changes`: publish only when the document's diagnostic set changes, so a
// clean open and an edit that keeps the same error are both silent, and a fix
// publishes the empty set. `every`: publish the set on every open and change.
// The set is one finding while the text holds `ERROR`, else empty.
const PUBLISH_ON_CHANGE = process.env.FAKE_LSP_PUBLISH_ON_CHANGE ?? "";
const publishedDirty = new Map();
function publishOnChange(uri, text, version) {
	if (PUBLISH_ON_CHANGE !== "changes" && PUBLISH_ON_CHANGE !== "every") return;
	if (typeof text !== "string") return;
	const dirty = text.includes("ERROR");
	if (PUBLISH_ON_CHANGE === "changes" && (publishedDirty.get(uri) ?? false) === dirty)
		return;
	publishedDirty.set(uri, dirty);
	send({
		jsonrpc: "2.0",
		method: "textDocument/publishDiagnostics",
		params: {
			uri,
			version,
			diagnostics: dirty
				? [
						{
							severity: 1,
							source: "fake-change",
							code: "E6055",
							message: "ERROR marker in the text",
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
						},
					]
				: [],
		},
	});
}

// #6506: `FAKE_LSP_FOLDER_SCAN=1` is opengrep behind its private-root
// transport: rules load after `initialized` (only when the publish sequence
// holds `refreshed`; else never), then each added workspace folder is scanned,
// a scan progress followed by the post-`refreshed` sequence for each file.
const FOLDER_SCAN = process.env.FAKE_LSP_FOLDER_SCAN === "1";
function sendScanProgress() {
	const token = `scan-${Math.random()}`;
	for (const kind of ["begin", "end"]) {
		send({
			jsonrpc: "2.0",
			method: "$/progress",
			params: { token, value: { kind, title: "scan" } },
		});
	}
}
function scanAddedFolders(params) {
	for (const { uri } of params.event.added) {
		const folder = fileURLToPath(uri);
		for (const name of fs.readdirSync(folder, { recursive: true })) {
			const file = path.join(folder, name);
			if (name.startsWith(".") || !fs.statSync(file).isFile()) continue;
			sendScanProgress();
			publishSequenceFor(pathToFileURL(file).href);
		}
	}
}

function publishSequenceFor(uri) {
	if (PUBLISH_SEQUENCE.length === 0) return false;
	const sequence = sequenceRefreshed
		? PUBLISH_SEQUENCE.slice(PUBLISH_SEQUENCE.indexOf("refreshed") + 1)
		: PUBLISH_SEQUENCE;
	sequence.forEach((shape, index) => {
		const emit = () => {
			if (shape === "refreshed") {
				sequenceRefreshed = true;
				send({ jsonrpc: "2.0", method: "semgrep/rulesRefreshed" });
				return;
			}
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					diagnostics:
						shape === "dirty"
							? [
									{
										severity: 1,
										source: "fake-indexing",
										code: "P3310",
										message: "diagnostic published after the index warmed",
										range: {
											start: { line: 0, character: 0 },
											end: { line: 0, character: 1 },
										},
									},
								]
							: [],
				},
			});
			// #5131 round 2: the join marker a recompile publish carries, so a test
			// reads each sequence publish's handled state off the wire, not a sleep.
			if (RECOMPILE_MARK_PUBLISHES)
				send({
					jsonrpc: "2.0",
					method: "$/test/publishSent",
					params: { uri, count: shape === "dirty" ? 1 : 0 },
				});
		};
		if (index === 0 && PUBLISH_SEQUENCE_FIRST_MS <= 0) {
			emit();
			if (SHOW_MESSAGES_AFTER_FIRST_PUBLISH) scheduleShowMessages();
			return;
		}
		const hold = process.env.FAKE_LSP_PUBLISH_HOLD_FILE;
		if (hold && shape !== "refreshed") {
			const poll = setInterval(() => {
				if (!fs.existsSync(hold)) return;
				clearInterval(poll);
				emit();
			}, 20);
			poll.unref?.();
			return;
		}
		const timer = setTimeout(
			() => {
				emit();
				if (index === 0 && SHOW_MESSAGES_AFTER_FIRST_PUBLISH) {
					scheduleShowMessages();
				}
			},
			PUBLISH_SEQUENCE_FIRST_MS + index * PUBLISH_SEQUENCE_GAP_MS,
		);
		timer.unref?.();
	});
	return true;
}

// #6050: replay a recorded publish trace. `FAKE_LSP_REPLAY_TRACE` names a JSON
// file holding a list of steps; each didOpen or didChange plays the next one for
// its document and version. A step is a list of `{ atMs, publish: <count> }` and
// `{ atMs, analyzed: true }` events (fsautocomplete's `fsharp/documentAnalyzed`)
// or `{ atMs, processing: [[startLine, endLine]] }` (Lean's `$/lean/fileProgress`);
// `version` overrides the event's version and `uri` its document.
const REPLAY_STEPS = process.env.FAKE_LSP_REPLAY_TRACE
	? JSON.parse(fs.readFileSync(process.env.FAKE_LSP_REPLAY_TRACE, "utf8"))
	: [];
let replayStep = 0;
function replayTraceFor(uri, version) {
	for (const event of REPLAY_STEPS[replayStep++] ?? []) {
		const target = { uri: event.uri ?? uri, version: event.version ?? version };
		setTimeout(() => {
			if (event.analyzed) {
				send({
					jsonrpc: "2.0",
					method: "fsharp/documentAnalyzed",
					params: { textDocument: target },
				});
				return;
			}
			if (event.processing) {
				send({
					jsonrpc: "2.0",
					method: "$/lean/fileProgress",
					params: {
						textDocument: target,
						processing: event.processing.map(([start, end]) => ({
							range: {
								start: { line: start, character: 0 },
								end: { line: end, character: 0 },
							},
							kind: 1,
						})),
					},
				});
				return;
			}
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					...target,
					diagnostics: Array.from({ length: event.publish }, (_, line) => ({
						severity: 1,
						source: "F# Compiler",
						code: "1",
						message: "replayed type error",
						range: {
							start: { line, character: 0 },
							end: { line, character: 1 },
						},
					})),
				},
			});
		}, event.atMs).unref?.();
	}
}

function sendPullCompletion() {
	if (!PULL_COMPLETION_SIGNAL) return;
	send({
		jsonrpc: "2.0",
		method: "$/test/pullCompleted",
		params: { response: PULL_RESPONSE ?? "default" },
	});
}

// #1714: a single-threaded scanner with a finite intake ceiling, for the
// full-sweep throttle tests.
//
// Opt in with `FAKE_LSP_NOTIFY_BACKLOG_WEDGE=<N>`. Decoded messages then go into
// a work QUEUE that drains one message at a time, and each `didOpen` costs
// `FAKE_LSP_NOTIFY_COST_MS` of real synchronous work — the shape of a scanner
// that re-parses the whole file on every open. Two properties follow, and both
// are the ones the production failure turned on:
//
//   - a caller that opens documents faster than the cost grows the queue, and
//     past N the server's input path dies: it stops reading stdin and answers
//     nothing again, exactly the end state ast-grep reached twice in two
//     `lens_diagnostics mode=full` exposures;
//   - a reply to a REQUEST proves every message queued before it was processed,
//     because one queue is drained in order.
//
// Off by default, so every existing test keeps the incumbent behaviour.
const NOTIFY_BACKLOG_WEDGE = Number(
	process.env.FAKE_LSP_NOTIFY_BACKLOG_WEDGE ?? "",
);
const HAS_BACKLOG_WEDGE =
	Number.isFinite(NOTIFY_BACKLOG_WEDGE) && NOTIFY_BACKLOG_WEDGE > 0;
const NOTIFY_COST_MS = Number(process.env.FAKE_LSP_NOTIFY_COST_MS ?? "200");
const workQueue = [];
let draining = false;
let wedged = false;

function burnCpu(ms) {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		/* the scanner is busy; nothing else runs */
	}
}

function drainWorkQueue() {
	if (draining || wedged) return;
	draining = true;
	const step = () => {
		if (wedged || workQueue.length === 0) {
			draining = false;
			return;
		}
		const next = workQueue.shift();
		handle(next);
		setImmediate(step);
	};
	setImmediate(step);
}

process.stdin.on("data", (chunk) => {
	if (wedged) return;
	readBuffer = Buffer.concat([readBuffer, chunk]);
	const { messages, rest } = decodeFrames(readBuffer);
	readBuffer = rest;
	if (!HAS_BACKLOG_WEDGE) {
		for (const m of messages) handle(m);
		return;
	}
	for (const m of messages) {
        // #4528 r3: a separate request task can reply before queued notifications.
        if (process.env.FAKE_LSP_PING_OVERTAKES === "1" &&
            JSON.parse(m).method === "textDocument/documentSymbol") {
            handle(m);
            continue;
        }
		if (workQueue.length >= NOTIFY_BACKLOG_WEDGE) {
			// More work outstanding than this server can hold. It stops reading and
			// never comes back.
			wedged = true;
			process.stdin.pause();
			return;
		}
		workQueue.push(m);
	}
	drainWorkQueue();
});

function send(msg) {
	process.stdout.write(encode(msg));
}

// #6503: sourcekit-lsp answers an empty pull while it prepares the package and
// says so with `workspace/diagnostic/refresh`. `FAKE_LSP_REFRESH_GATE_MS=N`
// gates every pull after `initialized`, and the pulls of each file first opened
// or Created since, and sends the refresh N ms after the first gated pull was
// answered, so a slow client cannot miss the gate; `never` sends none. A new
// file draws its refresh, and is ungated by one, only once its Created arrived.
// One whose name starts `Outside` is in no target: it stays gated and draws no
// refresh. Text with `fake-lsp-foreign-refresh` sends one at the file's open,
// as if about another file.
const REFRESH_GATE = process.env.FAKE_LSP_REFRESH_GATE_MS;
const REFRESH_GATE_ID = "fake-gate-refresh";
let startGated = false;
/** Gated file -> has its Created arrived, was an empty pull answered. */
const gatedFiles = new Map();
const openedUnderGate = new Set();
let refreshGateTimer;
const isOutsideTarget = (uri) => uri.split("/").pop().startsWith("Outside");
const sendGateRefresh = () =>
	send({ jsonrpc: "2.0", id: REFRESH_GATE_ID, method: "workspace/diagnostic/refresh" });
function gateFile(uri, change) {
	const gate = { created: false, answered: false, ...gatedFiles.get(uri), ...change };
	gatedFiles.set(uri, gate);
	const drawsRefresh = gate.created && gate.answered && !isOutsideTarget(uri);
	if (REFRESH_GATE !== "never" && drawsRefresh) scheduleGateRefresh();
}
function scheduleGateRefresh() {
	refreshGateTimer ??= setTimeout(() => {
		refreshGateTimer = undefined;
		startGated = false;
		for (const [uri, { created }] of gatedFiles) {
			if (created && !isOutsideTarget(uri)) gatedFiles.delete(uri);
		}
		sendGateRefresh();
	}, Number.parseInt(REFRESH_GATE, 10));
}

// #5487: rust-analyzer's cold start. `FAKE_LSP_LOADING_MS=N` models a server that
// is still loading its workspace for N ms after `initialized`: every pull is
// answered with an EMPTY authoritative report (whatever the document holds),
// and, with `FAKE_LSP_LOADING_PUSH_EMPTY=1`, each didOpen draws an empty publish.
// When the client asked for it (`capabilities.experimental.serverStatusNotification`,
// as rust-analyzer requires) the server also announces
// `experimental/serverStatus` quiescent:false at `initialized` and quiescent:true
// when loading ends. `FAKE_LSP_LOADING_NO_STATUS=1` withholds the announcements
// (a server that loads without announcing, the pre-#5487 shape) and
// `FAKE_LSP_LOADING_MALFORMED_STATUS=1` sends them without a boolean `quiescent`
// (`done`: only the completion notice).
// Further #5487 knobs: `FAKE_LSP_LOADING_HEALTH=error|warning` sets the status
// `health` (`error` is a workspace that failed to load: message "Failed to load
// workspaces." and every pull stays empty after loading ends, as rust-analyzer's
// does; `warning` is ready); `FAKE_LSP_LOADING_RELATED=1` adds a finding for
// ANOTHER document to every pull reply as `relatedDocuments`;
// `FAKE_LSP_LOADING_PUSH_FINDING=1` draws a NON-empty publish on each didOpen
// during loading; `FAKE_LSP_LOADING_IGNORE_PULL_AFTER=1` answers no pull once
// loading has ended.
// `FAKE_LSP_LOADING_ANNOUNCE_AT_FIRST_PULL=1` holds the quiescent:false notice
// until the first pull arrives and sends it just before that pull's reply, the
// order rust-analyzer 1.99.1 produced on every recorded cold start (the request
// left before any notice, then `quiescent:false`, then the empty reply), so the
// client can never have read the notice before it sent the request.
// `FAKE_LSP_LOADING_HEALTH_RECOVERS=1` (with `HEALTH=error`): a document whose
// text holds `fake-lsp-workspace-fixed` turns the health to `ok` and announces
// it with `quiescent` still true, with no loading phase between.
// `FAKE_LSP_LOADING_REFRESH=1` also sends `workspace/diagnostic/refresh` when
// loading starts, as rust-analyzer does. Off by default.
// `FAKE_LSP_LOADING_AFTER_PULL_MS=N` (#6073): the server is silent until it has
// answered a pull. It answers that one EMPTY, then starts the loading phase
// above N ms later, so the client already holds the empty answer when
// `quiescent:false` arrives; with 0 the notice travels with the answer.
// `FAKE_LSP_LOADING_AFTER_EVERY_PULL=1` does so after
// every pull and never finds anything: a server that never settles.
// `FAKE_LSP_LOADING_PUBLISH_BEFORE_START=1` publishes an empty set right before
// the notice: still in the client's quiet window when loading is announced.
const LOADING_AFTER_PULL_MS = Number.parseInt(
	process.env.FAKE_LSP_LOADING_AFTER_PULL_MS ?? "-1",
	10,
);
const LOADING_AFTER_EVERY_PULL =
	process.env.FAKE_LSP_LOADING_AFTER_EVERY_PULL === "1";
let loadingAfterPullSpent = false;
const LOADING_MS = Number.parseInt(process.env.FAKE_LSP_LOADING_MS ?? "0", 10);
const LOADING_REFRESH_ID = "fake-loading-refresh";
const OPEN_REFRESH_ID = "fake-open-refresh";
let loadingUntil = 0;
let clientAsksServerStatus = false;
let loadingFlipSpent = false;
let loadingCancelSpent = false;
let loadingAnnounceSpent = false;
let workspaceHealth = process.env.FAKE_LSP_LOADING_HEALTH ?? "ok";
const isLoading = () => Date.now() < loadingUntil;
const workspaceFailed = () => workspaceHealth === "error";
const announceAtFirstPull = () =>
	process.env.FAKE_LSP_LOADING_ANNOUNCE_AT_FIRST_PULL === "1";
// "1" garbles every notice; "done" garbles only the quiescent:true one, so the
// server stays loading as far as a client that ignores garbage can tell.
const malformedStatusFor = (quiescent) =>
	process.env.FAKE_LSP_LOADING_MALFORMED_STATUS === "1" ||
	(process.env.FAKE_LSP_LOADING_MALFORMED_STATUS === "done" && quiescent === true);
function announceStatus(quiescent) {
	if (!clientAsksServerStatus || process.env.FAKE_LSP_LOADING_NO_STATUS === "1") return;
	send({
		jsonrpc: "2.0",
		method: "experimental/serverStatus",
		params: {
			health: workspaceHealth,
			quiescent: malformedStatusFor(quiescent) ? "no" : quiescent,
			message: workspaceFailed() ? "Failed to load workspaces." : null,
		},
	});
}
function loadAfterPull(uri) {
	if (LOADING_AFTER_PULL_MS < 0) return;
	if (loadingAfterPullSpent && !LOADING_AFTER_EVERY_PULL) return;
	loadingAfterPullSpent = true;
	const start = () => {
		if (process.env.FAKE_LSP_LOADING_PUBLISH_BEFORE_START === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri, diagnostics: [] },
			});
		}
		startLoading();
	};
	if (LOADING_AFTER_PULL_MS === 0) start();
	else setTimeout(start, LOADING_AFTER_PULL_MS).unref?.();
}
function startLoading() {
	if (!(LOADING_MS > 0)) return;
	loadingUntil = Date.now() + LOADING_MS;
	// `FAKE_LSP_LOADING_FLIP_AROUND_FIRST_PULL=1`: the whole loading window passes
	// inside the first pull's flight (status false, status true, then the empty
	// reply it computed while loading), so no status is loading when the reply
	// is read, yet the reply describes a workspace that was not loaded.
	if (process.env.FAKE_LSP_LOADING_FLIP_AROUND_FIRST_PULL === "1") return;
	if (announceAtFirstPull()) {
		setTimeout(() => announceStatus(true), LOADING_MS).unref?.();
		return;
	}
	announceStatus(false);
	if (process.env.FAKE_LSP_LOADING_REFRESH === "1") {
		send({ jsonrpc: "2.0", id: LOADING_REFRESH_ID, method: "workspace/diagnostic/refresh" });
	}
	setTimeout(() => {
		announceStatus(true);
		// #6014 r2: `FAKE_LSP_LOADING_REFRESH_AT_END=1` sends the refresh when
		// loading ends, as rust-analyzer does when its analysis settles: the
		// client re-pulls every open document and the answer lands after the
		// touch that was waiting for it has returned.
		if (process.env.FAKE_LSP_LOADING_REFRESH_AT_END === "1") {
			send({ jsonrpc: "2.0", id: LOADING_REFRESH_ID, method: "workspace/diagnostic/refresh" });
		}
	}, LOADING_MS).unref?.();
}
/** `FAKE_LSP_LOADING_ANNOUNCE_AT_FIRST_PULL`: the held notice, once, before a reply. */
function announceHeldLoading() {
	if (!announceAtFirstPull() || loadingAnnounceSpent || !isLoading()) return;
	loadingAnnounceSpent = true;
	announceStatus(false);
}
/** `FAKE_LSP_LOADING_HEALTH_RECOVERS`: the manifest was fixed in place. */
function recoverHealthOn(text) {
	if (
		process.env.FAKE_LSP_LOADING_HEALTH_RECOVERS !== "1" ||
		!workspaceFailed() ||
		typeof text !== "string" ||
		!text.includes("fake-lsp-workspace-fixed")
	)
		return;
	workspaceHealth = "ok";
	announceStatus(true);
}
/** True when this pull is answered with the flip above; ends the loading window. */
function flipAroundPull() {
	if (process.env.FAKE_LSP_LOADING_FLIP_AROUND_FIRST_PULL !== "1" || loadingFlipSpent) return false;
	loadingFlipSpent = true;
	announceStatus(false);
	announceStatus(true);
	return true;
}
/**
 * `FAKE_LSP_LOADING_CANCEL_FIRST_PULL_AFTER=1`: the first pull received once
 * loading has ended is cancelled with -32802 (rust-analyzer's retrigger), as
 * the pulls it had queued were when it went quiescent.
 */
function cancelPullAfterLoading() {
	if (process.env.FAKE_LSP_LOADING_CANCEL_FIRST_PULL_AFTER !== "1" || loadingCancelSpent || isLoading()) return false;
	loadingCancelSpent = true;
	return true;
}

// #6073 r3: an exact wire order for the diagnostics wait. `FAKE_LSP_WIRE_SCRIPT`
// is JSON `{ edits?: Step[][], firstPull?: Step[], pulls?: string[] }`, a Step
// being `[ms, event]`. `edits[n]` plays after the n-th didOpen or didChange,
// `firstPull` after the first pull's reply. Events: `empty`, `finding` (PUB1)
// and `superseded` (empty, one version old) publish; `ready`, `warning`,
// `loading` and `failed` send `experimental/serverStatus`. `pulls` answers the
// pulls in order, the last entry repeating: `empty`, `finding`, `unchanged`,
// `fail`. A `+` joins modifiers: `new` distinguishes PUB2 from PUB1, a status
// or `refresh` goes out just before the reply. `related` reports the first pulled
// document as `unchanged` and `related-empty` as a full report with no finding.
// `after<ms>` holds the reply across a notice. The step `refresh` sends
// `workspace/diagnostic/refresh`. #6230: `versionless: true` publishes
// `{ uri, diagnostics }` alone, the shape typescript-language-server 5.3.0,
// yaml-language-server 2.0.0 and marksman send (tests/fixtures/lsp-conformance).
const WIRE_SCRIPT = JSON.parse(process.env.FAKE_LSP_WIRE_SCRIPT ?? "{}");
let wireEdits = 0;
let wirePulls = 0;
let wireWorkspacePulls = 0;
let firstPulledUri;
const WIRE_FINDING = {
	severity: 1,
	code: "PUB1",
	message: "scripted finding",
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};
/** These signals can accompany a particular reply or run on a timer. */
function sendWireSignal(event) {
	if (event === "refresh") {
		send({ jsonrpc: "2.0", id: OPEN_REFRESH_ID, method: "workspace/diagnostic/refresh" });
		return true;
	}
	if (!["ready", "warning", "loading", "failed"].includes(event)) return false;
	send({
		jsonrpc: "2.0",
		method: "experimental/serverStatus",
		params: {
			quiescent: event !== "loading",
			health: { failed: "error", warning: "warning" }[event] ?? "ok",
		},
	});
	return true;
}
function playWireSteps(steps, uri, version) {
	for (const [ms, event] of steps ?? []) {
		setTimeout(() => {
			if (sendWireSignal(event)) return;
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					...(version !== undefined &&
						WIRE_SCRIPT.versionless !== true && {
							version: event === "superseded" ? version - 1 : version,
						}),
					diagnostics: event === "finding" ? [WIRE_FINDING] : [],
				},
			});
		}, ms).unref?.();
	}
}
/** True when the script answered this pull. */
function answerScriptedPull(id, uri) {
	if (!WIRE_SCRIPT.pulls) return false;
	const answer = WIRE_SCRIPT.pulls[Math.min(wirePulls, WIRE_SCRIPT.pulls.length - 1)];
	const first = wirePulls === 0;
	wirePulls += 1;
	firstPulledUri ??= uri;
	const holdMs = /(?:^|\+)after(\d+)/.exec(answer)?.[1];
	if (holdMs === undefined) replyToScriptedPull(id, uri, answer, first);
	else setTimeout(() => replyToScriptedPull(id, uri, answer, first), Number(holdMs)).unref?.();
	return true;
}
function isServerCancelledAnswer(words) {
	return (
		words.includes("cancel") ||
		words.includes("cancel-false") ||
		words.includes("cancel-no-data")
	);
}
function sendServerCancelledAnswer(id, words) {
	send({
		jsonrpc: "2.0",
		id,
		error: {
			code: -32802,
			message: "server cancelled the request (retriggerRequest)",
			...(words.includes("cancel-no-data")
				? {}
				: {
						data: { retriggerRequest: words.includes("cancel") },
					}),
		},
	});
}
function replyToScriptedPull(id, uri, answer, first) {
	const words = answer.split("+").filter((word) => !sendWireSignal(word));
	if (isServerCancelledAnswer(words)) {
		sendServerCancelledAnswer(id, words);
	} else if (words.includes("fail")) {
		send({ jsonrpc: "2.0", id, error: { code: -32603, message: "scripted failure" } });
	} else {
		const unchanged = { kind: "unchanged", resultId: "wire" };
		const full = (items) => ({ kind: "full", resultId: "wire", items });
		const related = words.includes("related")
			? unchanged
			: words.includes("related-empty") && full([]);
		const finding = words.includes("new")
			? { ...WIRE_FINDING, code: "PUB2", message: "replacement finding" }
			: WIRE_FINDING;
		const result = {
			...(words.includes("unchanged") ? unchanged : full(words.includes("finding") ? [finding] : [])),
			...(related && uri !== firstPulledUri && { relatedDocuments: { [firstPulledUri]: related } }),
		};
		send({ jsonrpc: "2.0", id, result });
	}
	if (first) playWireSteps(WIRE_SCRIPT.firstPull, uri);
}

// #4758: the settings a client delivers, read off the wire. With
// FAKE_LSP_TRACE_CONFIG=1 the trace file gets one line each for the
// initializationOptions, a didChangeConfiguration payload, and (when
// FAKE_LSP_PULL_SECTIONS is a JSON array of section names) the client's answer
// to a `workspace/configuration` request the server sends after `initialized`.
const CONFIG_PULL_ID = "fake-config-pull";
// #5970: the id of the workspace/workspaceFolders request FAKE_LSP_ASK_WORKSPACE_FOLDERS=1 sends.
const WORKSPACE_FOLDERS_ID = "fake-workspace-folders";
// #6014: the measured pull shapes that depend on the client's
// `textDocument.diagnostic` capability. `FAKE_LSP_PULL_NEEDS_CLIENT_CAPABILITY=1`
// answers every pull with -32601 unless the client declared the capability
// (vscode-json-languageservice 1.x, css, html and svelte-language-server:
// "Unhandled method textDocument/diagnostic"). `FAKE_LSP_REGISTER_PULL_DYNAMICALLY=1`
// registers `textDocument/diagnostic` after `initialized` only when the client
// declared `dynamicRegistration` (pyright 1.1.414). Off by default.
const REGISTER_PULL_ID = "fake-register-pull";
const REGISTER_WATCH_ID = "fake-register-watch";
let clientDeclaresPull = false;
let clientRegistersPullDynamically = false;
// #6073: csharp-ls registers its pull about 50 ms after `initialize`, while the
// first wait is armed. A `$/test/registerPull` notification sends the same
// registration on demand, so a test places it after the wait without a timer.
// `FAKE_LSP_REGISTER_PULL_AFTER_OPEN_MS=N` sends it N ms after each didOpen, for
// a test that drives the whole touch and has no handle on the connection.
function registerPull() {
	send({
		jsonrpc: "2.0",
		id: REGISTER_PULL_ID,
		method: "client/registerCapability",
		params: {
			registrations: [
				{
					id: "fake-pull-registration",
					method: "textDocument/diagnostic",
					registerOptions: {
						interFileDependencies: false,
						workspaceDiagnostics: false,
						...(process.env.FAKE_LSP_PULL_IDENTIFIER && { identifier: process.env.FAKE_LSP_PULL_IDENTIFIER }),
					},
				},
			],
		},
	});
}

/**
 * #5970: every URI-valued field a message carries (a key named `uri` or ending
 * in `Uri`), depth first, as `[path, value]`. FAKE_LSP_TRACE_URIS=1 writes one
 * `uri <method> <path> <value>` line per field, so a test reads the URIs the
 * client put on the wire instead of trusting the helper that built them.
 */
function uriFields(value, at, out) {
	if (Array.isArray(value)) {
		value.forEach((item, index) => uriFields(item, at + "[" + index + "]", out));
	} else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			const where = at === "" ? key : at + "." + key;
			if (typeof item === "string" && (key === "uri" || key.endsWith("Uri")))
				out.push([where, item]);
			else uriFields(item, where, out);
		}
	}
	return out;
}
function traceConfig(what) {
	if (process.env.FAKE_LSP_TRACE_CONFIG !== "1") return;
	if (!process.env.FAKE_LSP_TRACE_FILE) return;
	try {
		fs.appendFileSync(process.env.FAKE_LSP_TRACE_FILE, `${what}\n`);
	} catch {}
}

function handle(raw) {
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return;
	}
	// The client's reply to our loading-time refresh request: nothing to answer.
	if (
		(data.id === LOADING_REFRESH_ID ||
			data.id === OPEN_REFRESH_ID ||
			data.id === REFRESH_GATE_ID) &&
		data.method === undefined
	)
		return;
	if (
		process.env.FAKE_LSP_TRACE_URIS === "1" &&
		process.env.FAKE_LSP_TRACE_FILE
	) {
		const label =
			data.method ??
			(data.id === WORKSPACE_FOLDERS_ID ? "workspace/workspaceFolders:result" : "<response>");
		for (const [where, uri] of uriFields(
			data.method === undefined ? { result: data.result } : data.params,
			"",
			[],
		))
			try {
				fs.appendFileSync(
					process.env.FAKE_LSP_TRACE_FILE,
					"uri " + label + " " + where + " " + uri + "\n",
				);
			} catch {}
	}
	if (data.id === WORKSPACE_FOLDERS_ID && data.method === undefined) return;
	if (data.id === "test-request" && data.method === undefined) {
		send({ jsonrpc: "2.0", method: "$/test/answered", params: {} });
		return;
	}
	if (data.id === CONFIG_PULL_ID && data.method === undefined) {
		traceConfig(`config-pull-answer ${JSON.stringify(data.result ?? null)}`);
		return;
	}
	if (data.method === "initialize") {
		traceConfig(
			`init-options ${JSON.stringify(data.params?.initializationOptions ?? null)}`,
		);
	}
	if (data.method === "workspace/didChangeConfiguration") {
		traceConfig(`config-push ${JSON.stringify(data.params?.settings ?? null)}`);
	}
	if (process.env.FAKE_LSP_TRACE_FILE) {
		const trace = (what) => {
			try {
				fs.appendFileSync(process.env.FAKE_LSP_TRACE_FILE, `${what}\n`);
			} catch {}
		};
		trace(
			`recv ${data.method ?? "<response>"} ${data.params?.textDocument?.uri ?? ""}`.trim(),
		);
		// #4493: which bytes each didOpen/didChange carried, as a short sha256,
		// so a test reads what the server holds from the wire. Off by default.
		if (process.env.FAKE_LSP_TRACE_TEXT === "1") {
			const text =
				data.method === "textDocument/didOpen"
					? data.params?.textDocument?.text
					: data.method === "textDocument/didChange"
						? data.params?.contentChanges?.at(-1)?.text
						: undefined;
			if (typeof text === "string")
				trace(
					`text ${data.params?.textDocument?.uri} ${createHash("sha256").update(text).digest("hex").slice(0, 12)}`,
				);
		}
		// #4636: the `languageId` each `didOpen` announced, so a test reads the
		// classifier's answer off the wire instead of from the helper behind it.
		// Off by default: the line would join every existing trace assertion.
		if (
			process.env.FAKE_LSP_TRACE_LANGUAGE_ID === "1" &&
			data.method === "textDocument/didOpen" &&
			typeof data.params?.textDocument?.languageId === "string"
		) {
			trace(
				`language ${data.params.textDocument.uri} ${data.params.textDocument.languageId}`,
			);
		}
		// #4787: the URIs of each didCreateFiles notification, one line per
		// notification, so a test counts batches and orders them against didOpen.
		if (data.method === "workspace/didCreateFiles") {
			trace(
				`created ${(data.params?.files ?? []).map((file) => file.uri).join(" ")}`,
			);
		}
		// #4320 r3: which watched-files changes reached this server.
		if (data.method === "workspace/didChangeWatchedFiles") {
			for (const change of data.params?.changes ?? []) {
				trace(`watched ${change.uri} ${change.type}`);
			}
		}
		if (
			process.env.FAKE_LSP_ECHO_NOTIFY_METHODS === "1" &&
			data.id === undefined
		) {
			trace(`echo-eligible ${data.method}`);
		}
	}

	if (data.method === "$/cancelRequest" && openPulls.delete(data.params?.id)) {
		send({
			jsonrpc: "2.0",
			id: data.params.id,
			error: { code: -32800, message: "cancelled" },
		});
		return;
	}

	if (
		process.env.FAKE_LSP_HANG_PROJECT_INFO === "cancel" &&
		data.method === "$/cancelRequest" &&
		hungProjectInfoId !== null &&
		data.params?.id === hungProjectInfoId
	) {
		send({
			jsonrpc: "2.0",
			id: hungProjectInfoId,
			error: { code: -32800, message: "cancelled" },
		});
		hungProjectInfoId = null;
		return;
	}

	if (data.id !== undefined && HANG_METHODS.includes(data.method)) return;

	// Initialize handshake. FAKE_LSP_IGNORE_INITIALIZE simulates a hung server
	// that never completes the handshake, so createLSPClient's
	// initializeTimeoutMs/withDeadline fires and exercises the initialize-
	// timeout kill + 2s SIGKILL-backstop path (#1114).
	if (data.method === "initialize") {
		if (process.env.FAKE_LSP_IGNORE_INITIALIZE === "1") return;
		if (CONFIG_FILE !== "" && typeof data.params?.rootUri === "string") {
			configRoot = fileURLToPath(data.params.rootUri);
			readServerConfig();
		}
		if (CLOSED_FILE_CACHE && typeof data.params?.rootUri === "string") {
			checkerRoot = fileURLToPath(data.params.rootUri);
			walkAmbient(checkerRoot);
		}
		const clientCapabilities = data.params?.capabilities;
		clientWorkspaceEdits = {
			applyEdit: clientCapabilities?.workspace?.applyEdit === true,
			documentChanges:
				clientCapabilities?.workspace?.workspaceEdit?.documentChanges === true,
		};
		clientAsksServerStatus =
			clientCapabilities?.experimental?.serverStatusNotification === true;
		clientWorkDoneProgress =
			clientCapabilities?.window?.workDoneProgress === true;
		clientDeclaresPull =
			typeof clientCapabilities?.textDocument?.diagnostic === "object" &&
			clientCapabilities.textDocument.diagnostic !== null;
		clientRegistersPullDynamically =
			clientCapabilities?.textDocument?.diagnostic?.dynamicRegistration ===
			true;
		const clientCodeAction = clientCapabilities?.textDocument?.codeAction;
		const clientSupportsCodeActionResolve =
			clientCodeAction?.dataSupport === true &&
			Array.isArray(clientCodeAction?.resolveSupport?.properties) &&
			clientCodeAction.resolveSupport.properties.includes("edit");
		const clientSupportsWillRename =
			clientCapabilities?.workspace?.fileOperations?.willRename === true;
		const clientSupportsDidRename =
			clientCapabilities?.workspace?.fileOperations?.didRename === true;
		const clientSupportsDidCreate =
			clientCapabilities?.workspace?.fileOperations?.didCreate === true;
		const renameFilter = (globEnv, globDefault) => ({
			scheme: "file",
			pattern: {
				glob: process.env[globEnv] ?? globDefault,
			},
		});
		const renameFilters = (operation, globEnv, globDefault) => {
			const encoded = process.env[`FAKE_LSP_${operation}_FILTERS`];
			return encoded === undefined
				? [renameFilter(globEnv, globDefault)]
				: JSON.parse(encoded);
		};
		const codeActionProvider =
			process.env.FAKE_LSP_CODE_ACTION_PROVIDER === "false"
				? { resolveProvider: false }
				: process.env.FAKE_LSP_CODE_ACTION_PROVIDER === "malformed"
					? { resolveProvider: "yes" }
					: process.env.FAKE_LSP_NO_CODE_ACTION_RESOLVE === "1" ||
						  !clientSupportsCodeActionResolve
						? {}
						: { resolveProvider: true };
		// #4787: merged into the rename operations below, so a case that sets
		// FAKE_LSP_DID_CREATE and FAKE_LSP_WILL_RENAME keeps both.
		const didCreateFileOperations =
			process.env.FAKE_LSP_DID_CREATE === "true" && clientSupportsDidCreate
				? {
						didCreate: {
							filters: renameFilters(
								"DID_CREATE",
								"FAKE_LSP_DID_CREATE_GLOB",
								"**/*",
							),
						},
					}
				: undefined;
		const renameFileOperations =
			process.env.FAKE_LSP_WILL_RENAME === "true"
				? {
						willRename: clientSupportsWillRename
							? {
									filters: renameFilters(
										"WILL_RENAME",
										"FAKE_LSP_WILL_RENAME_GLOB",
										"**/*",
									),
								}
							: undefined,
						...(process.env.FAKE_LSP_DID_RENAME === "true" &&
						clientSupportsDidRename
							? {
									didRename: {
										filters: renameFilters(
											"DID_RENAME",
											"FAKE_LSP_DID_RENAME_GLOB",
											"**/*",
										),
									},
								  }
							: {}),
				  }
				: process.env.FAKE_LSP_WILL_RENAME === "false"
					? { willRename: false }
					: process.env.FAKE_LSP_WILL_RENAME === "empty-object"
						? { willRename: {} }
						: process.env.FAKE_LSP_WILL_RENAME === "malformed"
							? { willRename: "yes" }
							: undefined;
		const workspaceFileOperations =
			didCreateFileOperations || renameFileOperations
				? { ...didCreateFileOperations, ...renameFileOperations }
				: undefined;
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: {
				capabilities: {
					// #6173: `FAKE_LSP_SYNC_BARE_NUMBER=1` advertises the legacy bare
					// number shape (`textDocumentSync: 1`, fallow-lsp's), which cannot
					// express save options at all.
					textDocumentSync:
						process.env.FAKE_LSP_SYNC_BARE_NUMBER === "1"
							? 1
							: {
						openClose: true,
						// #1669 review F5: only advertise a non-default sync kind when
						// asked, so the bulk of the integration tests stay on Full — the
						// default this fixture has always advertised.
						change: process.env.FAKE_LSP_SYNC_KIND
							? Number(process.env.FAKE_LSP_SYNC_KIND)
							: 1,
						// #3405: `save` is ABSENT by default, the shape this fixture has
						// always advertised — upstream's rule is "If omitted the
						// notification should not be sent", so the default fixture must
						// receive no `textDocument/didSave`. `FAKE_LSP_SAVE=true` declares
						// the bare boolean (Expert's shape), `=includeText` declares
						// `{ includeText: true }`, `=false` declares an explicit refusal.
						...(process.env.FAKE_LSP_SAVE === "true"
							? { save: true }
							: process.env.FAKE_LSP_SAVE === "includeText"
								? { save: { includeText: true } }
								: process.env.FAKE_LSP_SAVE === "emptyObject"
									? { save: {} }
									: process.env.FAKE_LSP_SAVE === "false"
										? { save: false }
										: {}),
					},
					// #269: only advertise a non-default position encoding when asked,
					// so the bulk of the integration tests stay on the UTF-16 default.
					...(process.env.FAKE_LSP_POSITION_ENCODING
						? { positionEncoding: process.env.FAKE_LSP_POSITION_ENCODING }
						: {}),
					// #1969: capability knobs, so a test can build a server that
					// advertises no symbol provider — the ast-grep shape, where
					// the old ungated `workspace/symbol` liveness probe wrote an
					// unimplemented-method error into the server on every ping.
					// Default stays "advertise everything", as it always was.
					...(process.env.FAKE_LSP_NO_HOVER === "1"
						? {}
						: { hoverProvider: true }),
					definitionProvider: true,
					referencesProvider: true,
					// #5248: a real rename only when asked, so the capability set the
					// other suites pin does not move.
					...(process.env.FAKE_LSP_RENAME === "1" ? { renameProvider: true } : {}),
					...(process.env.FAKE_LSP_NO_DOCUMENT_SYMBOL === "1"
						? {}
						: { documentSymbolProvider: true }),
					...(process.env.FAKE_LSP_NO_WORKSPACE_SYMBOL === "1"
						? {}
						: { workspaceSymbolProvider: true }),
					codeActionProvider,
					...(workspaceFileOperations || FOLDER_SCAN
						? {
								workspace: {
									...(workspaceFileOperations
										? { fileOperations: workspaceFileOperations }
										: {}),
									...(FOLDER_SCAN
										? {
												workspaceFolders: {
													supported: true,
													changeNotifications: true,
												},
											}
										: {}),
								},
							}
						: {}),
					executeCommandProvider: {
						commands: [
							"fake.doThing",
							"fake.applyEdit",
							"fake.applyEditDeferred",
							"fake.releaseDeferredApplyEdit",
							// #4801: the tsserver escape hatch, whose `projectInfo` request
							// the server accepts and never answers. "1" ignores a cancel for
							// it; "cancel" answers the cancel with RequestCancelled. Off by
							// default so the advertised list the other suites pin does not
							// move.
							...(HANG_PROJECT_INFO ||
							TSSERVER_SYNC ||
							(TSSERVER_STALE && !process.env.FAKE_LSP_STALE_MODULE_NO_COMMAND)
								? ["typescript.tsserverRequest"]
								: []),
							...(HOLD_RELOAD_INDICES.size > 0 ? ["fake.releaseHeldReload"] : []),
						],
					},
					// #3310: `FAKE_LSP_NO_DIAGNOSTIC_PROVIDER=1` advertises NO pull
					// provider, the measured shape of the push-only servers whose
					// wait policy this fixture stands in for (intelephense 1.18.5
					// answers `initialize` with no `diagnosticProvider` at all). Without
					// it every fixture session is Tier 1 pull-authoritative and the
					// push wait is never exercised. Default unchanged.
					...(process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER === "1"
						? {}
						: {
								diagnosticProvider: {
									interFileDependencies: false,
									workspaceDiagnostics:
										process.env.FAKE_LSP_WORKSPACE_DIAGNOSTICS === "1",
								},
							}),
				},
			},
		});
		return;
	}

	if (
		process.env.FAKE_LSP_ECHO_REQUEST_METHODS === "1" &&
		data.id !== undefined
	) {
		send({
			jsonrpc: "2.0",
			method: "$/test/requestReceived",
			params: { method: data.method },
		});
	}

	// #1971: notification twin of the request echo above, so tests can assert
	// WHETHER a notification (e.g. workspace/didRenameFiles) was sent at all.
	if (
		process.env.FAKE_LSP_ECHO_NOTIFY_METHODS === "1" &&
		data.id === undefined &&
		typeof data.method === "string"
	) {
		send({
			jsonrpc: "2.0",
			method: "$/test/notifyReceived",
			params: { method: data.method },
		});
	}

	// #5961: the test chooses the server-to-client request (a watcher
	// registration or its withdrawal) and when it goes out.
	if (data.method === "$/test/sendRequest") {
		send({ jsonrpc: "2.0", id: data.params.id, ...data.params.request });
		return;
	}

	// #6538: a publication the test chooses, for a document it never opened.
	if (data.method === "$/test/publish") {
		send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: data.params,
		});
		return;
	}

	if (data.method === "$/test/registerPull") {
		if (clientRegistersPullDynamically) registerPull();
		return;
	}

	if (FOLDER_SCAN && data.method === "workspace/didChangeWorkspaceFolders") {
		scanAddedFolders(data.params);
		return;
	}

	// Ignore notifications without id
	if (data.method === "initialized") {
		startGated = REFRESH_GATE !== undefined;
		if (FOLDER_SCAN && PUBLISH_SEQUENCE.includes("refreshed")) {
			setTimeout(() => {
				sequenceRefreshed = true;
				send({ jsonrpc: "2.0", method: "semgrep/rulesRefreshed" });
				sendScanProgress();
			}, PUBLISH_SEQUENCE_GAP_MS);
		}
		if (LOADING_AFTER_PULL_MS >= 0) loadingUntil = Number.POSITIVE_INFINITY;
		else startLoading();
		if (
			process.env.FAKE_LSP_REGISTER_PULL_DYNAMICALLY === "1" &&
			clientRegistersPullDynamically
		) {
			registerPull();
		}
		// #4535: comma-separated globs the server asks to be told of, as pyright
		// (`**`), gopls and rust-analyzer do. #6637: FAKE_LSP_WATCH_WATCHERS takes
		// the whole watcher array as JSON, so a probe can send a RelativePattern.
		if (process.env.FAKE_LSP_WATCH_GLOBS || process.env.FAKE_LSP_WATCH_WATCHERS) {
			send({
				jsonrpc: "2.0",
				id: REGISTER_WATCH_ID,
				method: "client/registerCapability",
				params: {
					registrations: [
						{
							id: "fake-watch-registration",
							method: "workspace/didChangeWatchedFiles",
							registerOptions: {
								watchers: process.env.FAKE_LSP_WATCH_WATCHERS
									? JSON.parse(process.env.FAKE_LSP_WATCH_WATCHERS)
									: process.env.FAKE_LSP_WATCH_GLOBS.split(",").map(
											(globPattern) => ({
												globPattern,
												...(process.env.FAKE_LSP_WATCH_KIND !== undefined && {
													kind: Number(process.env.FAKE_LSP_WATCH_KIND),
												}),
											}),
										),
							},
						},
					],
				},
			});
		}
		if (process.env.FAKE_LSP_ASK_WORKSPACE_FOLDERS === "1") {
			send({
				jsonrpc: "2.0",
				id: WORKSPACE_FOLDERS_ID,
				method: "workspace/workspaceFolders",
			});
		}
		if (process.env.FAKE_LSP_PULL_SECTIONS) {
			send({
				jsonrpc: "2.0",
				id: CONFIG_PULL_ID,
				method: "workspace/configuration",
				params: {
					items: JSON.parse(process.env.FAKE_LSP_PULL_SECTIONS).map(
						(section) => ({ section }),
					),
				},
			});
		}
		if (SHOW_MESSAGES.length > 0 && !SHOW_MESSAGES_AFTER_FIRST_PUBLISH) {
			scheduleShowMessages();
		}
		// #1969: die mid-session with a chosen exit code and NOTHING on stderr —
		// the exact ast-grep shape (code=1, empty stderr) whose cause used to
		// leave no record. Silent by construction: this path writes no stderr.
		if (process.env.FAKE_LSP_SELF_EXIT_CODE) {
			const code = Number(process.env.FAKE_LSP_SELF_EXIT_CODE);
			const delayMs = Number(process.env.FAKE_LSP_SELF_EXIT_DELAY_MS ?? "50");
			setTimeout(() => process.exit(code), delayMs);
			return;
		}
		// #1620 residual: a live-process fixture for "stdin stops draining"
		// (distinct from FAKE_LSP_NOTIFY_BACKLOG_WEDGE's queue-depth trigger,
		// which still reads N messages first). Pausing right after the
		// handshake means every byte the client writes afterward — the padding
		// notifications AND clientShutdown's own "shutdown"/"exit" writes —
		// sits unread in the OS pipe buffer. A single small write still
		// resolves once the OS accepts it into that buffer; only once enough
		// bytes are queued does a write's own callback stop firing. The test
		// pads with a few MB of unread traffic first to exhaust that buffer
		// before exercising clientShutdown.
		//
		// `pause()` alone is not enough: with no other active handle, Node
		// decides the event loop is empty and exits the process right here —
		// a probe caught this exiting with code 0 within milliseconds, which
		// then makes every subsequent write fail FAST with EPIPE/EOF instead
		// of genuinely hanging (a fast rejection, not the unbounded-await
		// bug). Keep a harmless interval alive so the process (and its stdin
		// pipe) stays open and unread indefinitely, like a real wedged
		// server whose main loop is busy elsewhere.
		//
		// #2358: two stop-reading-but-alive liveness profiles for the
		// notify-stall breaker's CPU discriminator. `FAKE_LSP_BURN_CPU_AFTER_INIT`
		// makes the "dead but spinning" server real — one core busy-looping
		// forever while nothing drains (the breaker must NOT kill it); without
		// it the server is idle and flat (the breaker must kill it). Whether the
		// fixture's burns are visible depends on the discriminator sampling
		// this same process's cumulative CPU, which both Windows and POSIX
		// do via kernel counters.
		//
		// `FAKE_LSP_BURN_CPU_MS=<n>` is the THIRD profile and the one #2358's
		// production evidence actually had: the scanner burns a core for a
		// bounded stretch (draining the burst it was handed) and THEN wedges,
		// flat and silent. Its CPU history therefore carries a burn the process
		// is no longer doing — which is exactly what a liveness verdict must not
		// mistake for progress.
		if (process.env.FAKE_LSP_WEDGE_STDIN_AFTER_INIT === "1") {
			process.stdin.pause();
			const boundedBurnMs = Number(process.env.FAKE_LSP_BURN_CPU_MS ?? "");
			if (process.env.FAKE_LSP_BURN_CPU_AFTER_INIT === "1") {
				const burnHandle = setInterval(() => burnCpu(100), 100);
				process.on("exit", () => clearInterval(burnHandle));
			} else if (Number.isFinite(boundedBurnMs) && boundedBurnMs > 0) {
				const burnUntil = Date.now() + boundedBurnMs;
				const burnHandle = setInterval(() => {
					if (Date.now() >= burnUntil) {
						clearInterval(burnHandle);
						return;
					}
					burnCpu(90);
				}, 100);
				process.on("exit", () => clearInterval(burnHandle));
				// Outlives the burn, so the process stays alive and flat after it.
				setInterval(() => {}, 60_000);
			} else {
				setInterval(() => {}, 60_000);
			}
		}
		return;
	}
	// #6706: a document holding UNREGISTER-WATCH withdraws the registration.
	if (
		data.method === "textDocument/didOpen" &&
		data.params?.textDocument?.text?.includes("UNREGISTER-WATCH")
	) {
		send({
			jsonrpc: "2.0",
			id: "fake-unregister-watch",
			method: "client/unregisterCapability",
			params: {
				unregisterations: [
					{
						id: "fake-watch-registration",
						method: "workspace/didChangeWatchedFiles",
					},
				],
			},
		});
	}
	if (data.method === "textDocument/didOpen") {
		const opened = data.params.textDocument;
		if (REFRESH_GATE !== undefined && !startGated && !openedUnderGate.has(opened.uri)) {
			gateFile(opened.uri, {});
			if (opened.text.includes("fake-lsp-foreign-refresh")) sendGateRefresh();
		}
		openedUnderGate.add(opened.uri);
		if (process.env.FAKE_LSP_DID_CREATE_REQUIRED === "1") {
			const uri = data.params?.textDocument?.uri;
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					diagnostics: didCreateUris.has(uri)
						? [{
								severity: 1,
								code: "P4787",
								message: "finding after didCreate",
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
							}]
						: [],
				},
			});
		}
		openDocuments.set(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.text ?? "",
		);
		openDocumentVersions.set(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version ?? 0,
		);
		recoverHealthOn(data.params?.textDocument?.text);
		if (PUSH_DIAGNOSTIC_POSITION !== undefined) {
			const publish = () => {
				const uri = PUSH_DIAGNOSTIC_UNOPENED_SUFFIX
					? `${data.params?.textDocument?.uri}${PUSH_DIAGNOSTIC_UNOPENED_SUFFIX}`
					: data.params?.textDocument?.uri;
				const range = wirePositionRange(PUSH_DIAGNOSTIC_POSITION);
				send({
					jsonrpc: "2.0",
					method: "textDocument/publishDiagnostics",
					params: {
						uri,
						diagnostics: [
							{
								severity: 1,
								code: "FAKE-6233",
								message: "finding after a multibyte glyph",
								range,
								...(PUSH_DIAGNOSTIC_RELATED
									? {
										relatedInformation: [
											{
												location: { uri, range },
												message: "related finding",
											},
										],
									}
									: {}),
							},
						],
					},
				});
			};
			if (PUSH_DIAGNOSTIC_DELAY_MS > 0) {
				setTimeout(publish, PUSH_DIAGNOSTIC_DELAY_MS);
			} else {
				publish();
			}
		}
		playWireSteps(
			WIRE_SCRIPT.edits?.[wireEdits++],
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		if (
			clientRegistersPullDynamically &&
			process.env.FAKE_LSP_REGISTER_PULL_AFTER_OPEN_MS !== undefined
		) {
			setTimeout(
				registerPull,
				Number.parseInt(process.env.FAKE_LSP_REGISTER_PULL_AFTER_OPEN_MS, 10),
			).unref?.();
		}
		if (JDTLS_LIKE) jdtlsOnOpen(data.params?.textDocument?.uri);
		// #5097: "FAKE_LSP_REFRESH_ON_OPEN=1" sends a server-initiated
		// `workspace/diagnostic/refresh` shortly after each didOpen, so a client
		// holding an open document answers it with a re-pull of that document.
		if (process.env.FAKE_LSP_REFRESH_ON_OPEN === "1") {
			setTimeout(
				() =>
					send({
						jsonrpc: "2.0",
						id: OPEN_REFRESH_ID,
						method: "workspace/diagnostic/refresh",
					}),
				20,
			).unref?.();
		}
		if (isLoading() && process.env.FAKE_LSP_LOADING_PUSH_EMPTY === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri: data.params?.textDocument?.uri, diagnostics: [] },
			});
		}
		if (isLoading() && process.env.FAKE_LSP_LOADING_PUSH_FINDING === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: data.params?.textDocument?.uri,
					diagnostics: [
						{
							severity: 1,
							code: "LOADPUSH1",
							message: "finding pushed while loading",
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
						},
					],
				},
			});
		}
		pushThenRefresh(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		progressCheck(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		publishSequenceFor(data.params?.textDocument?.uri);
		replayTraceFor(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		publishOnChange(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.text,
			data.params?.textDocument?.version,
		);
		if (RECOMPILE_CLEARS_MS >= 0) {
			recompileVersions.set(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.version,
			);
			recompileCompile(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.text ?? "",
				RECOMPILE_CLEARS_MS,
			);
		}
		if (STALE_MODULE_LOOKUP) {
			releaseHeldModulePublications(data.params?.textDocument?.uri);
			publishModuleLookups(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.version,
			);
		}
		if (CLOSED_FILE_CACHE)
			checkEveryOpenDocument(data.params?.textDocument?.uri);
		if (process.env.FAKE_LSP_PUSH_DIAGNOSTIC === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: data.params?.textDocument?.uri,
					diagnostics: [{
						severity: 1,
						source: "fake-push",
						code: "P2780",
						message: "diagnostic from pushed custom server",
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
					}],
				},
			});
		}
		// Gated on the wedge profile so every existing test keeps the incumbent
		// silent-on-open behaviour it was written against.
		if (HAS_BACKLOG_WEDGE) {
			burnCpu(NOTIFY_COST_MS);
			// Push-model scanner: report clean for the content just received, so a
			// throttled sweep can tell "answered, nothing found" from "never
			// answered".
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: data.params?.textDocument?.uri,
					version: data.params?.textDocument?.version,
					diagnostics: [],
				},
			});
		}
		return;
	}
	if (data.method === "textDocument/didChange") {
		const text = data.params?.contentChanges?.at(-1)?.text;
		// #4528 r1 F1: a server that dies on reading one change (after the
		// trace line), so a request queued behind it can never be answered.
		const exitMarker = process.env.FAKE_LSP_EXIT_ON_CHANGE_TEXT;
		if (exitMarker && typeof text === "string" && text.includes(exitMarker))
			process.exit(0);
		if (typeof text === "string") {
			openDocuments.set(data.params?.textDocument?.uri, text);
		}
		if (typeof data.params?.textDocument?.version === "number") {
			openDocumentVersions.set(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.version,
			);
		}
		recoverHealthOn(text);
		playWireSteps(
			WIRE_SCRIPT.edits?.[wireEdits++],
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		if (JDTLS_LIKE) jdtlsOnChange(data.params?.textDocument?.uri);
		// #4782: a dependency whose change takes the checker long to analyze.
		// The work runs BEFORE the republish below, so the dependents' previous
		// answers (checked against the old bytes) are the latest the client
		// holds until this change's answers arrive, right before the reply to
		// any request queued behind it.
		const slowMarker = process.env.FAKE_LSP_SLOW_CHANGE_TEXT;
		if (slowMarker && typeof text === "string" && text.includes(slowMarker))
			burnCpu(Number(process.env.FAKE_LSP_SLOW_CHANGE_MS ?? "400"));
		pushThenRefresh(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		progressCheck(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		publishSequenceFor(data.params?.textDocument?.uri);
		replayTraceFor(
			data.params?.textDocument?.uri,
			data.params?.textDocument?.version,
		);
		publishOnChange(
			data.params?.textDocument?.uri,
			text,
			data.params?.textDocument?.version,
		);
		if (RECOMPILE_CLEARS_MS >= 0 && typeof text === "string") {
			recompileVersions.set(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.version,
			);
			recompileCompile(data.params?.textDocument?.uri, text, 0);
		}
		if (EMPTY_ECHO && data.params?.textDocument?.version > 0) {
			const stamped = data.params.textDocument.version - 1;
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: data.params.textDocument.uri,
					version: stamped,
					diagnostics: [],
				},
			});
			if (process.env.FAKE_LSP_TRACE_FILE)
				fs.appendFileSync(
					process.env.FAKE_LSP_TRACE_FILE,
					`echo v${stamped}\n`,
				);
		}
		if (STALE_MODULE_LOOKUP)
			publishModuleLookups(
				data.params?.textDocument?.uri,
				data.params?.textDocument?.version,
			);
		if (CLOSED_FILE_CACHE)
			checkEveryOpenDocument(data.params?.textDocument?.uri);
		// #4493 r2: a scanner that re-parses on every change (ast-grep's live
		// shape). Synchronous, so a request queued behind the changes is answered
		// only after all of them: what the #1714 aux pacing barrier waits on.
		const changeCostMs = Number(process.env.FAKE_LSP_CHANGE_COST_MS ?? "");
		if (Number.isFinite(changeCostMs) && changeCostMs > 0) burnCpu(changeCostMs);
		// #1669 review F5: echo the received contentChanges back so a real-init
		// integration test can assert the ON-THE-WIRE shape (ranged vs
		// whole-document) that the client actually sent, proving
		// `negotiateSyncKind` at the real `createLSPClient` init call site
		// drove `buildContentChanges` end to end. Off by default.
		if (process.env.FAKE_LSP_ECHO_DID_CHANGE) {
			send({
				jsonrpc: "2.0",
				method: "$/test/didChangeReceived",
				params: { contentChanges: data.params?.contentChanges ?? [] },
			});
		}
		return;
	}
	// #3405: twin of the didChange echo above — a real-init integration test
	// asserts WHETHER a didSave arrived and whether it carried `text`, so the
	// capability gate is proved over the wire and not only in the negotiation
	// unit. Off by default.
	if (data.method === "textDocument/didSave") {
		if (CLOSED_FILE_CACHE && DEPENDENTS_ON_SAVE)
			checkEveryOpenDocument(data.params?.textDocument?.uri, true);
		// #3405: a save-triggered server's WHOLE diagnose pass runs here and
		// nowhere else (Expert recompiles the Mix project on didSave and on
		// nothing else). `FAKE_LSP_PUBLISH_ON_SAVE=1` reproduces that shape: the
		// fixture publishes a diagnostic only from this branch, so a real-init
		// test reads the production consequence — the diagnostics a save-only
		// server answers are reachable through pi-lens exactly when the save is.
		if (process.env.FAKE_LSP_PUBLISH_ON_SAVE === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: data.params?.textDocument?.uri,
					diagnostics: [
						{
							severity: 1,
							source: "fake-save",
							code: "P3405",
							message: "diagnostic published only after didSave",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
						},
					],
				},
			});
		}
		if (process.env.FAKE_LSP_ECHO_DID_SAVE) {
			send({
				jsonrpc: "2.0",
				method: "$/test/didSaveReceived",
				params: {
					uri: data.params?.textDocument?.uri,
					hasText: typeof data.params?.text === "string",
				},
			});
		}
		return;
	}
	// #4535: a closed module is read from disk again, by its importers too.
	if (data.method === "textDocument/didClose" && CLOSED_FILE_CACHE) {
		const uri = data.params?.textDocument?.uri;
		openDocuments.delete(uri);
		closedViews.delete(fileURLToPath(uri));
		if (!DEPENDENTS_ON_SAVE) checkEveryOpenDocument();
		return;
	}
	if (data.method === "workspace/didChangeConfiguration") return;

	if (data.method === "workspace/didChangeWatchedFiles") {
		for (const change of data.params?.changes ?? []) {
			if (REFRESH_GATE !== undefined && change.type === 1) {
				gateFile(change.uri, { created: true });
			}
		}
		// #271 smoke: echo each received batch back so an integration test can
		// assert the client coalesced N file opens into ONE wire frame. Off by
		// default (the bulk of tests neither send nor care about watched-files).
		if (STALE_MODULE_LOOKUP) {
			let created = false;
			for (const change of data.params?.changes ?? []) {
				if (
					CONFIG_FILE !== "" &&
					path.basename(fileURLToPath(change.uri)) === CONFIG_FILE
				) {
					readServerConfig();
					failedModuleLookups.clear();
					created = true;
				}
				if (change.type !== 1 || TSSERVER_STALE) continue;
				created = failedModuleLookups.delete(fileURLToPath(change.uri)) || created;
			}
			if (created) for (const uri of openDocuments.keys()) publishModuleLookups(uri);
		}
		if (CLOSED_FILE_CACHE) {
			for (const change of data.params?.changes ?? []) {
				const changed = fileURLToPath(change.uri);
				closedViews.delete(changed);
				if (
					!changed.endsWith(".d.ts") ||
					changed.includes(`${path.sep}node_modules${path.sep}`)
				)
					continue;
				if (change.type === 3) ambientFiles.delete(changed);
				else ambientFiles.add(changed);
			}
			if (!DEPENDENTS_ON_SAVE) checkEveryOpenDocument();
		}
		if (RECOMPILE_CLEARS_MS >= 0 && !RECOMPILE_NO_WATCHED_CLEAR) {
			for (const change of data.params?.changes ?? [])
				if (RECOMPILE_SIBLINGS) recompileClearDirty([change.uri]);
				else if (openDocuments.has(change.uri))
					recompilePublish(change.uri, []);
		}
		if (process.env.FAKE_LSP_ECHO_WATCHED_FILES) {
			send({
				jsonrpc: "2.0",
				method: "$/test/watchedFilesReceived",
				params: { changes: data.params?.changes ?? [] },
			});
		}
		return;
	}
	if (data.method === "workspace/didCreateFiles") {
		for (const file of data.params?.files ?? []) didCreateUris.add(file.uri);
		return;
	}
	if (data.method === "textDocument/publishDiagnostics") return;
	if (data.method === "exit") {
		process.exit(0);
	}

	// Document symbol
	if (data.method === "textDocument/documentSymbol") {
		if (HANG_DOCUMENT_SYMBOL) return;
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: [
				{
					name: "greet",
					kind: 12, // Function
					range: {
						start: { line: 0, character: 0 },
						end: { line: 4, character: 1 },
					},
					selectionRange: {
						start: { line: 0, character: 9 },
						end: { line: 0, character: 14 },
					},
					children: [
						{
							name: "message",
							kind: 13, // Variable
							range: {
								start: { line: 1, character: 2 },
								end: { line: 1, character: 30 },
							},
							selectionRange: {
								start: { line: 1, character: 6 },
								end: { line: 1, character: 13 },
							},
						},
					],
				},
				{
					name: "Person",
					kind: 5, // Class
					range: {
						start: { line: 6, character: 0 },
						end: { line: 10, character: 1 },
					},
					selectionRange: {
						start: { line: 6, character: 6 },
						end: { line: 6, character: 12 },
					},
				},
			],
		});
		return;
	}

	// Hover
	if (data.method === "textDocument/hover") {
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: {
				contents: { kind: "markdown", value: "**string** — greeting message" },
				range:
					HOVER_POSITION !== undefined
						? wirePositionRange(HOVER_POSITION)
						: {
								start: { line: 1, character: 6 },
								end: { line: 1, character: 13 },
							},
			},
		});
		return;
	}

	// Definition. Echo the received position into the result range so a test can
	// assert the exact on-the-wire offset the client sent (#269 encoding check).
	// FAKE_LSP_DEFINITION_DELAY_MS delays the reply so a test can bump the
	// document version mid-request and exercise the stale-drop path (#276).
	if (data.method === "textDocument/definition") {
		if (HANG_DEFINITION) return;
		const ln = data.params?.position?.line ?? 1;
		const ch = data.params?.position?.character ?? 6;
		const reply = () =>
			send({
				jsonrpc: "2.0",
				id: data.id,
				result: {
					uri: data.params?.textDocument?.uri ?? "file:///test.ts",
					range: {
						start: { line: ln, character: ch },
						end: { line: ln, character: ch + 1 },
					},
				},
			});
		const delay = Number.parseInt(
			process.env.FAKE_LSP_DEFINITION_DELAY_MS ?? "0",
			10,
		);
		if (delay > 0) setTimeout(reply, delay);
		else reply();
		return;
	}

	// References
	if (data.method === "textDocument/references") {
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: [
				{
					uri: data.params?.textDocument?.uri ?? "file:///test.ts",
					range: {
						start: { line: 1, character: 6 },
						end: { line: 1, character: 13 },
					},
				},
				{
					uri: data.params?.textDocument?.uri ?? "file:///test.ts",
					range: {
						start: { line: 3, character: 10 },
						end: { line: 3, character: 17 },
					},
				},
			],
		});
		return;
	}

	// Pull diagnostics
	if (data.method === "textDocument/diagnostic") {
		if (process.env.FAKE_LSP_IGNORE_PULL === "1") return;
		if (
			process.env.FAKE_LSP_PULL_NEEDS_CLIENT_CAPABILITY === "1" &&
			!clientDeclaresPull
		) {
			send({
				jsonrpc: "2.0",
				id: data.id,
				error: {
					code: -32601,
					message: "Unhandled method textDocument/diagnostic",
				},
			});
			return;
		}
		if (process.env.FAKE_LSP_ERROR_FIRST_PULL === "1" && !errorFirstPullSpent) {
			errorFirstPullSpent = true;
			send({
				jsonrpc: "2.0",
				id: data.id,
				error: { code: -32603, message: "fake first pull failed" },
			});
			return;
		}
		// #6162: every document pull after the first is answered with an error.
		if (process.env.FAKE_LSP_ERROR_PULLS_AFTER_FIRST === "1" && delayedOnePull) {
			send({
				jsonrpc: "2.0",
				id: data.id,
				error: { code: -32603, message: "fake pull failed" },
			});
			return;
		}
		const text = openDocuments.get(data.params?.textDocument?.uri) ?? "";
		const uri = data.params?.textDocument?.uri;
		if (answerScriptedPull(data.id, uri)) return;
		if (process.env.FAKE_LSP_LOADING_IGNORE_PULL_AFTER === "1" && LOADING_MS > 0 && !isLoading()) return;
		if (cancelPullAfterLoading()) {
			send({
				jsonrpc: "2.0",
				id: data.id,
				error: { code: -32802, message: "server cancelled the request (retriggerRequest)" },
			});
			return;
		}
		const pulled = data.params.textDocument.uri;
		if (startGated || gatedFiles.has(pulled)) {
			if (gatedFiles.has(pulled)) gateFile(pulled, { answered: true });
			else if (REFRESH_GATE !== "never" && !isOutsideTarget(pulled)) scheduleGateRefresh();
			send({ jsonrpc: "2.0", id: data.id, result: { kind: "full", items: text.includes("fake-lsp-early-finding") ? [{ severity: 1, code: "EARLY1", message: "early", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] : [] } });
			return;
		}
		const flipped = flipAroundPull();
		announceHeldLoading();
		// `FAKE_LSP_LOADING_REPEAT_STATUS=1`: a ready server repeats its quiescent
		// notice before every answer (rust-analyzer re-sends its status on health
		// and message changes). The value does not change, so nothing is loading.
		if (process.env.FAKE_LSP_LOADING_REPEAT_STATUS === "1" && !isLoading()) {
			announceStatus(true);
		}
		if (HONOUR_PULL_CANCEL) openPulls.add(data.id);
		const sendPullResponse = () => {
			if (PULL_RESPONSE === "timeout") return;
			// #6162: a cancelled pull was already answered RequestCancelled.
			if (HONOUR_PULL_CANCEL && !openPulls.delete(data.id)) return;
			if (PULL_RESPONSE === "-32601") {
				send({
					jsonrpc: "2.0",
					id: data.id,
					error: { code: -32601, message: "method not found" },
				});
				return;
			}
			// #6233: the default finding can land at a configured wire position.
			let defaultFindingRange = {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			};
			if (PULL_DIAGNOSTIC_POSITION !== undefined) {
				defaultFindingRange = wirePositionRange(PULL_DIAGNOSTIC_POSITION);
			}
			const items = CLOSED_FILE_CACHE
				? checkerDiagnostics(uri)
				: isLoading() ||
				LOADING_AFTER_EVERY_PULL ||
				workspaceFailed() ||
				PULL_RESPONSE === "empty" ||
				(text.includes("fake-lsp-clean") && PULL_RESPONSE !== "items")
					? []
					: [
							{
								severity: PULL_DIAGNOSTIC_SEVERITY,
								code: process.env.FAKE_LSP_DIAGNOSTIC_CODE ?? "FAKE1001",
								source: PULL_DIAGNOSTIC_SOURCE,
								message: PULL_DIAGNOSTIC_MESSAGE,
								range: defaultFindingRange,
							},
						];
			send({
				jsonrpc: "2.0",
				id: data.id,
				result: {
					kind: "full",
					items,
					...(process.env.FAKE_LSP_LOADING_RELATED === "1" && {
						relatedDocuments: {
							"file:///elsewhere/other.fkr": {
								kind: "full",
								items: [
									{
										severity: 1,
										code: "RELATED1",
										message: "a finding for another document",
										range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
									},
								],
							},
						},
					}),
				},
			});
			if (flipped) loadingUntil = 0;
			loadAfterPull(uri);
		};
		pullCount += 1;
		// #6162: the document pulls numbered FROM to TO are never answered.
		if (
			pullCount >= Number(process.env.FAKE_LSP_SILENT_PULL_FROM ?? Infinity) &&
			pullCount <= Number(process.env.FAKE_LSP_SILENT_PULL_TO ?? Infinity)
		) {
			// `FAKE_LSP_SILENT_PULL_ERROR=1`: such a pull is closed with an error
			// instead, so no request stays open.
			if (process.env.FAKE_LSP_SILENT_PULL_ERROR === "1") {
				send({
					jsonrpc: "2.0",
					id: data.id,
					error: { code: -32603, message: "fake pull failed" },
				});
			}
			return;
		}
		// #6162: a server that is late once: only one document pull waits, the
		// first, or the one numbered by `FAKE_LSP_DELAY_ONLY_PULL_NUMBER`.
		const firstPullDelayMs = Number(process.env.FAKE_LSP_DELAY_ONLY_FIRST_PULL_MS ?? 0);
		const delayedPull = Number(process.env.FAKE_LSP_DELAY_ONLY_PULL_NUMBER ?? 1);
		if (firstPullDelayMs > 0 && pullCount === delayedPull) {
			delayedOnePull = true;
			setTimeout(sendPullResponse, firstPullDelayMs).unref?.();
			return;
		}
		// #6162: one pull is held until the test creates the file.
		if (pullCount === Number(process.env.FAKE_LSP_HOLD_PULL_NUMBER ?? 0)) {
			const held = setInterval(() => {
				if (!fs.existsSync(process.env.FAKE_LSP_HOLD_PULL_UNTIL_FILE)) return;
				clearInterval(held);
				sendPullResponse();
			}, 20);
			held.unref?.();
			return;
		}
		if (pullCount > 1 && DELAY_AFTER_FIRST_PULL_MS > 0) {
			setTimeout(sendPullResponse, DELAY_AFTER_FIRST_PULL_MS).unref?.();
			return;
		}
		if (PULL_PUSH_BEFORE_RESPONSE) sendPullPush(uri);
		sendPullResponse();
		if (PULL_PUSH_AFTER_RESPONSE) sendPullPush(uri);
		sendPullCompletion();
		return;
	}

	// Programmable project-wide pull for real-wire workspace sweep tests.
	if (data.method === "workspace/diagnostic") {
		if (Array.isArray(WIRE_SCRIPT.workspacePulls)) {
			const answer =
				WIRE_SCRIPT.workspacePulls[
					Math.min(wireWorkspacePulls, WIRE_SCRIPT.workspacePulls.length - 1)
				];
			wireWorkspacePulls += 1;
			const words = answer.split("+").filter((word) => !sendWireSignal(word));
			if (isServerCancelledAnswer(words)) {
				sendServerCancelledAnswer(data.id, words);
				return;
			}
			if (words.includes("finding")) {
				const uri = process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_URI;
				send({
					jsonrpc: "2.0",
					id: data.id,
					result: {
						items: uri
							? [{ uri, kind: "full", items: [WIRE_FINDING] }]
							: [],
					},
				});
				return;
			}
			send({ jsonrpc: "2.0", id: data.id, result: { items: [] } });
			return;
		}
		const reply = () => {
			if (process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_ERROR === "1") {
				send({
					jsonrpc: "2.0",
					id: data.id,
					error: { code: -32603, message: "fake workspace pull failed" },
				});
				return;
			}
			const uri = process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_URI;
			// #4528 r1 F3: the closed-file-cache profile answers a project-wide
			// pull from the views it holds, one full report per open document.
			const items = CLOSED_FILE_CACHE
				? [...openDocuments.keys()].map((open) => ({
						uri: open,
						kind: "full",
						items: checkerDiagnostics(open),
					}))
				: uri
					? [{ uri, kind: "full", items: [] }]
					: [];
			send({ jsonrpc: "2.0", id: data.id, result: { items } });
		};
		const delay = Number.parseInt(
			process.env.FAKE_LSP_WORKSPACE_DIAGNOSTIC_DELAY_MS ?? "0",
			10,
		);
		if (delay > 0) setTimeout(reply, delay);
		else reply();
		return;
	}

	// #5248: `FAKE_LSP_RENAME=1`. A real single-identifier rename over the
	// documents the client opened: every whole-word occurrence of the identifier
	// at the requested position becomes `newName`, in every open document, so a
	// rename that spans two files answers a two-file WorkspaceEdit.
	if (data.method === "textDocument/rename" && process.env.FAKE_LSP_RENAME === "1") {
		const { uri } = data.params.textDocument;
		const { line, character } = data.params.position;
		const lines = (openDocuments.get(uri) ?? "").split("\n");
		const word = [...(lines[line] ?? "").matchAll(/[A-Za-z_$][\w$]*/g)].find(
			(m) => m.index <= character && character <= m.index + m[0].length,
		)?.[0];
		if (!word) {
			send({ jsonrpc: "2.0", id: data.id, result: null });
			return;
		}
		const changes = {};
		const documentChanges = [];
		const versionMode = process.env.FAKE_LSP_RENAME_VERSION;
		for (const [docUri, text] of openDocuments) {
			const edits = [];
			text.split("\n").forEach((docLine, docLineIndex) => {
				for (const m of docLine.matchAll(/[A-Za-z_$][\w$]*/g)) {
					if (m[0] !== word) continue;
					edits.push({
						range: {
							start: { line: docLineIndex, character: m.index },
							end: { line: docLineIndex, character: m.index + word.length },
						},
						newText: data.params.newName,
					});
				}
			});
			if (edits.length === 0) continue;
			if (versionMode) {
				documentChanges.push({
					textDocument: {
						uri: docUri,
						version: editTextDocumentVersion(versionMode, docUri),
					},
					edits,
				});
			} else {
				changes[docUri] = edits;
			}
		}
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: versionMode ? { documentChanges } : { changes },
		});
		return;
	}

	if (data.method === "workspace/willRenameFiles") {
		send({ jsonrpc: "2.0", id: data.id, result: null });
		return;
	}

	// #5258: `FAKE_LSP_CODE_ACTION_REPLY` picks the codeAction answer: `null` is
	// the server's own "no actions"; `exit` kills the server mid-request;
	// `content-modified` answers -32801 every time; `malformed` is not a list.
	if (data.method === "textDocument/codeAction") {
		const reply = process.env.FAKE_LSP_CODE_ACTION_REPLY;
		if (reply === "null") {
			send({ jsonrpc: "2.0", id: data.id, result: null });
			return;
		}
		if (reply === "exit") process.exit(0);
		if (reply === "content-modified") {
			send({
				jsonrpc: "2.0",
				id: data.id,
				error: { code: -32801, message: "content modified" },
			});
			return;
		}
		if (reply === "malformed") {
			send({ jsonrpc: "2.0", id: data.id, result: { title: "not a list" } });
			return;
		}
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: [
				{
					title: "Replace greeting",
					kind: "quickfix",
					data: {
						uri: data.params?.textDocument?.uri ?? "file:///test.ts",
						// #6233: echo the request range back so a test can read the
						// wire characters the client sent, observed server-side.
						...(process.env.FAKE_LSP_CODE_ACTION_ECHO_RANGE === "1"
							? {
								echoRange: data.params?.range ?? null,
								echoContextChars: (
									data.params?.context?.diagnostics ?? []
								).map(
									(d) => d?.range?.start?.character ?? null,
								),
							}
							: {}),
					},
				},
			],
		});
		return;
	}

	if (data.method === "codeAction/resolve") {
		const uri = data.params?.data?.uri ?? "file:///test.ts";
		const textEdit = {
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 5 },
			},
			newText: "hello",
		};
		const versionMode = process.env.FAKE_LSP_CODE_ACTION_EDIT_VERSION;
		send({
			jsonrpc: "2.0",
			id: data.id,
			result: {
				...data.params,
				edit: versionMode
					? {
							documentChanges: [
								{
									textDocument: {
										uri,
										version: editTextDocumentVersion(versionMode, uri),
									},
									edits: [textEdit],
								},
							],
						}
					: { changes: { [uri]: [textEdit] } },
			},
		});
		return;
	}

	// Workspace symbol. #6055 r2: FAKE_LSP_WORKSPACE_SYMBOL_DELAY_MS answers it
	// late, the way an idle lua-language-server answers the liveness probe
	// (up to about 1.1 s while its loop is parked).
	if (data.method === "workspace/symbol") {
		const symbolDelay = Number.parseInt(
			process.env.FAKE_LSP_WORKSPACE_SYMBOL_DELAY_MS ?? "0",
			10,
		);
		const answer = () =>
			send({
				jsonrpc: "2.0",
				id: data.id,
				result: [
					{
						name: "greet",
						kind: 12,
						location: {
							uri: "file:///test.ts",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 0 },
							},
						},
					},
					{
						name: "Person",
						kind: 5,
						location: {
							uri: "file:///test.ts",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 0 },
							},
						},
					},
					{
						name: "config",
						kind: 13,
						location: {
							uri: "file:///test.ts",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 0 },
							},
						},
					},
					{
						name: "stringLiteral",
						kind: 15,
						location: {
							uri: "file:///test.ts",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 0 },
							},
						},
					},
				],
			});
		if (symbolDelay > 0) setTimeout(answer, symbolDelay);
		else answer();
		return;
	}

	// Execute command. "fake.applyEdit" exercises the server-initiated edit path:
	// it sends a workspace/applyEdit request and only returns the executeCommand
	// result once the client has responded (so tests are race-free).
	if (data.method === "workspace/executeCommand") {
		const cmd = data.params?.command;
		// #4801: accepted, never answered; a `$/cancelRequest` for it is
		// ignored, like a wedged server. The trace file shows the cancel.
		if (
			HANG_PROJECT_INFO &&
			cmd === "typescript.tsserverRequest" &&
			data.params?.arguments?.[0] === "projectInfo"
		) {
			hungProjectInfoId = data.id;
			return;
		}
		if (
			TSSERVER_STALE &&
			cmd === "typescript.tsserverRequest" &&
			data.params?.arguments?.[0] === "reloadProjects"
		) {
			reloadProjectsCount++;
			if (process.env.FAKE_LSP_TRACE_FILE)
				fs.appendFileSync(
					process.env.FAKE_LSP_TRACE_FILE,
					"tsserver reloadProjects\n",
				);
			const thisReloadIndex = reloadProjectsCount;
			const reply = () => {
				if (
					TSSERVER_STALE === "reject" ||
					(TSSERVER_STALE === "reject-first" && thisReloadIndex === 1)
				) {
					send({
						jsonrpc: "2.0",
						id: data.id,
						error: { code: -32603, message: "transient reloadProjects error" },
					});
					return;
				}
				const success =
					TSSERVER_STALE === "ok" ||
					((TSSERVER_STALE === "reject-first" ||
						TSSERVER_STALE === "false-first") &&
						thisReloadIndex > 1);
				if (success) failedModuleLookups.clear();
				send({ jsonrpc: "2.0", id: data.id, result: { success } });
			};
			if (HOLD_RELOAD_INDICES.has(thisReloadIndex)) {
				heldReloadResponses.push(reply);
				return;
			}
			reply();
			return;
		}
		if (cmd === "typescript.tsserverRequest") {
			const sub = data.params?.arguments?.[0];
			const reqArgs = data.params?.arguments?.[1];
			if (
				reqArgs &&
				typeof reqArgs === "object" &&
				!Array.isArray(reqArgs) &&
				typeof reqArgs.file === "string"
			) {
				const openUri = resolveTsserverOpenDocument(reqArgs.file);
				if (!openUri) {
					send({
						jsonrpc: "2.0",
						id: data.id,
						error: { code: -32603, message: "No Project." },
					});
					return;
				}
				if (
					sub === "semanticDiagnosticsSync" ||
					sub === "syntacticDiagnosticsSync" ||
					sub === "suggestionDiagnosticsSync"
				) {
					const answer = () =>
						send({
							jsonrpc: "2.0",
							id: data.id,
							result: {
								seq: 0,
								type: "response",
								command: sub,
								request_seq: 1,
								success: true,
								body: [],
							},
						});
					if (TSSERVER_SYNC_DELAY_MS > 0)
						setTimeout(answer, TSSERVER_SYNC_DELAY_MS);
					else answer();
					return;
				}
				if (sub === "projectInfo") {
					send({
						jsonrpc: "2.0",
						id: data.id,
						result: {
							seq: 0,
							type: "response",
							command: "projectInfo",
							request_seq: 1,
							success: true,
							body: {
								configFileName: path.join(
									path.dirname(fileURLToPath(openUri)),
									"tsconfig.json",
								),
								languageServiceDisabled: false,
							},
						},
					});
					return;
				}
			}
		}
		if (cmd === "fake.releaseHeldReload") {
			const fn = heldReloadResponses.shift() ?? null;
			const released = fn !== null;
			if (fn) {
				fn();
			}
			send({
				jsonrpc: "2.0",
				id: data.id,
				result: { ran: cmd, released },
			});
			return;
		}
		if (cmd === "fake.applyEdit" || cmd === "fake.applyEditDeferred") {
			const spec = buildApplyEditSpec(data.params?.arguments);
			if (spec.gated && !clientWorkspaceEdits.applyEdit) {
				// ruff 0.17.3's refusal, word for word but the command title.
				send({
					jsonrpc: "2.0",
					id: data.id,
					error: {
						code: -32603,
						message: `Cannot execute the '${cmd}' command: the client does not support \`workspace/applyEdit\``,
					},
				});
				return;
			}
			pendingExec = { execId: data.id, command: cmd };
			// #2479: hold the edit until released, so the client-side
			// executeCommand window stays open across an unrelated nested call.
			if (cmd === "fake.applyEditDeferred") {
				deferredApplyEdit = spec;
				return;
			}
			sendApplyEdit(spec);
			return;
		}
		if (cmd === "fake.releaseDeferredApplyEdit") {
			// Answered immediately; the held edit then rides the STILL-OPEN
			// window of whichever call armed it (#2479).
			send({
				jsonrpc: "2.0",
				id: data.id,
				result: { ran: cmd, released: deferredApplyEdit !== null },
			});
			if (deferredApplyEdit) {
				const spec = deferredApplyEdit;
				deferredApplyEdit = null;
				sendApplyEdit(spec);
			}
			return;
		}
		send({ jsonrpc: "2.0", id: data.id, result: { ran: cmd } });
		return;
	}

	// Response from the client to our workspace/applyEdit request (no method,
	// id in the applyEdit range). Now release the pending executeCommand result.
	if (
		typeof data.method === "undefined" &&
		pendingExec &&
		typeof data.id === "number" &&
		data.id > 9000
	) {
		send({
			jsonrpc: "2.0",
			id: pendingExec.execId,
			result: {
				ran: pendingExec.command,
				applied: data.result?.applied === true,
				// #6247 slice 3: the client's whole ApplyWorkspaceEditResult,
				// and which shape the edit was sent in.
				answer: data.result ?? null,
				sentShape: lastSentEditShape,
			},
		});
		pendingExec = null;
		return;
	}

	// Shutdown
	if (data.method === "shutdown") {
		if (process.env.FAKE_LSP_IGNORE_SHUTDOWN === "1") return;
		send({ jsonrpc: "2.0", id: data.id, result: null });
		return;
	}

	// Default: respond null to keep transport flowing
	if (typeof data.id !== "undefined") {
		send({ jsonrpc: "2.0", id: data.id, result: null });
	}
}
