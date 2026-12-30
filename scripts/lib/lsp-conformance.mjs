// The pure half of the nightly LSP conformance matrix (#6247): wire rows,
// the probe classifiers and the matrix assembly behind
// `scripts/probe-lsp-conformance.mjs`.
//
// The driver records every JSON-RPC message a real client exchanges with a
// real server through the client's wire tap (`setLspWireTap`,
// clients/lsp/client.ts) and turns each into one wire row. A probe reads only
// rows, so the tests drive every classifier over committed real-server wire
// logs, with no server running.
//
// A wire row:
//   { t, dir: "send" | "recv", kind: "request" | "notification" | "response",
//     method?, id?, uri?, version?, count?, ranges?, errorCode?,
//     errorMessageLength?, reason?, paramsShape?, result? }
// `t` is milliseconds since the first row. `ranges` holds the first
// MAX_RANGES diagnostic starts as [line, character]. `result` is kept only on
// the `initialize` reply, as { capabilities, serverInfo }. A response error
// keeps only its numeric `errorCode`, the UTF-16 `errorMessageLength`, and a
// closed `reason` label looked up from the server's literal message prefixes;
// no server text, hash, or `error.data` is retained. `paramsShape` is a
// request's method-level params shape with ordered child-type lists and no
// keys or values.
//
// Every cell is one of CELLS. `inconclusive` means the log cannot tell (no
// publish at all, so a silent server and a dead one look alike); it is never
// read as `no`. `n/a` means the server lacks the prerequisite, such as a pull
// server for a push rule.
//
// Node builtins only, and no `dist/` import: the rule list arrives as an
// argument, so a test passes the real `SPEC_RULES` and the driver the built one.

import { createHash } from "node:crypto";
import { elapsedDays } from "./md-matrix.mjs";

/** The cell vocabulary. */
export const CELLS = [
	"yes",
	"no",
	"n/a",
	"inconclusive",
	"unavailable",
	"pending",
];

/**
 * Bump when a classifier or a sequence changes, so a diff can tell. 5 is
 * #6276's edit family; 6 (#6279) adds the identical re-send, the verdicts,
 * the client row and the flag evidence on top of it, so a schema-5 night is
 * never compared cell by cell with a schema-6 one. 7 (#6279 slice 2) adds the
 * save, the burst and the save-order sends and their seven probes. 8 (#6279
 * slice 3) adds the cancel, pull, watched-files and client steps, the
 * graceful shutdown, and the client row's cells. 9 (#6279 slice 4) is the
 * twelve slice-4 classifiers, the fresh-document control and its watched-span
 * evidence. 10 (#6279 slice 5) adds the result-shape and edit-family probes,
 * their wire fields (resultShape, resultEdit, command, files, filePairs), and
 * the measured request window, so a slice-4 night is never compared cell by
 * cell with one. 11 (#6315 review) adds the call-hierarchy item field
 * (`callItem`/`callItems`) and the empty-edit result shape, so a schema-10
 * night is not compared cell by cell with a corrected one. 12 (#6247 remainder)
 * judges unexercised optional diagnostic refresh as n/a only without pull
 * diagnostics, so earlier verdicts are not carried forward as repeated
 * evidence. 13 (#6247 slice S8) removes the message-text rename refusal
 * classifier and changes the probe sequence (prepareRename gating and
 * position, snake_case new name, a longer workspace/symbol wait), so earlier
 * verdicts are not carried forward as repeated evidence. 14 (#6247 S3) adds
 * the probe's pulls after opens, changes, watched events and refresh
 * requests, the pull reports' classifier branches and raw fields (`pulls`,
 * `pull`), so schema-13 nights are never compared cell by cell with one.
 * 16 (#6247 S3 review C1-C6) adds full-set digests, id presence, and invalid-id null sentinels.
 * 17 admits envelopes before summarization and attributes refresh repulls by occurrence; earlier rows cannot certify S3 windows.
 * 18 (#6247 R12 CodeRabbit folds) drains refreshes that arrive during an
 * awaited repull, advances retained result IDs through unchanged reports, limits
 * the save baseline to the known same-bytes windows, and selects watched pull
 * evidence from observed watched-URI requests; earlier verdicts cannot carry.
 * 15 (#6247 S3 review N1) keeps the pull resultId and previousResultId values
 * in the wire row instead of booleans, so schema-14 nights are never compared
 * cell by cell with one.
 * 19 (#6247 S5) judges a zero-refresh pull server from its declared
 * DIAGNOSTIC_REFRESH deviation, so a schema-18 inconclusive cell is never
 * compared with a judged one. 20 (#6247 S6) reads a server whose row declares
 * it publishes no diagnostics, and whose capture agrees (initialize
 * capabilities present, no publish), as n/a on the diagnostic rules, so a
 * schema-19 inconclusive cell is never compared with an unexercisable one.
 * 21 (#6247 S8) kept a bounded, redacted `errorMessage` on error responses and
 * a value-free `paramsShape` on requests; 22 (#6424) replaces the message text
 * with the error code, message length and a per-server reason label, and drops
 * copied property names from `paramsShape`, so schema-20 and schema-21
 * captures are never compared cell by cell with one or relabelled. 23
 * (#6247 S8 remainder) judges spec-allowed rename refusals from those closed
 * reason labels and resolves the shape probes from a server documentSymbol,
 * so a schema-22 inconclusive cell is never compared with a judged one. 24
 * (#6247 L5 slice 3a) makes `nights` count UTC capture days instead of runs,
 * so a schema-23 run count is never added to.
 */
export const MATRIX_SCHEMA = 24;

const MAX_CONFORMANCE_IDLE_EVICT_MS = 2_147_483_647;

/**
 * The idle-eviction window the probe asks the client registry for while it
 * drives one server. The driver's scratch workspace lives under TMPDIR, which
 * the registry classifies as an ephemeral checkout (60 s idle eviction), while
 * one server's measurement can run past 60 s on 6 s windows. Keeping the window
 * past the per-server bound means the probe's own client is never evicted
 * mid-measurement and a real server exit still reads as a crash.
 *
 * The registry parses PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS with positiveIntEnv
 * and clamps at Node's largest timer delay, so the computed window is
 * serialized as an integer capped at that ceiling.
 */
export function conformanceIdleEvictMs(perServerMs) {
	const perServer = Number(perServerMs);
	return Math.min(
		MAX_CONFORMANCE_IDLE_EVICT_MS,
		Math.max(0, Math.ceil(perServer || 0)) + 60_000,
	);
}

/**
 * Set the client registry's idle window for one server's measurement. The probe
 * calls this before its first dist/ import so the registry reads this window
 * when it schedules the ephemeral client.
 */
export function setConformanceIdleEvictEnv(perServerMs, env = process.env) {
	env.PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS = String(
		conformanceIdleEvictMs(perServerMs),
	);
}

/**
 * The document texts the driver sends, in order: the first opens the
 * document as version 1, and each later one is a full-text didChange with
 * the next version. With clean text (#6255 r4):
 *
 *   v1 seed (has the error)   the first publish
 *   v2 clean                  dirty to clean, read as `emptyOnClean`
 *   v3 clean + edit           clean to clean, an unchanged result, read as
 *                             `cleanToClean`
 *   v4 seed + edit            clean to dirty
 *
 * A silent change reads `no` only once a later change is answered, so every
 * unchanged-result change is followed by a changed one: v4's answer turns
 * v3's silence into `no`. Without clean text the sequence is v1 seed and v2
 * seed + edit, and a silence on v2 stays `inconclusive`.
 *
 * After the drain the driver sends the last text again, unchanged, as
 * `resendVersion` (#6279, RESEND_IDENTICAL_ANSWERED): only the version
 * moves. It follows the drain, so a late answer to the last change lands in
 * that change's window, not in the re-send's.
 *
 * #6279 slice 2 adds three steps after the re-send (`sendPlan` lists them):
 * a bare didSave (SAVE_CHANGES_ANSWER); with clean text, the `burst`, the
 * seed as `older` and the clean text as `newer` in one tick
 * (STALE_AFTER_BURST); and `saveOrderVersion`, the last text again as a
 * ranged change from the burst's sent text with a didSave in the same tick
 * (SAVE_AFTER_CHANGE_ORDER). Without clean text no two contents can be told
 * apart, so the last two are not sent; one more change back to the seed
 * (`confirmVersion`) follows the save instead, so an answer after it can
 * confirm a silent save.
 *
 * @param {{ seed: string, clean?: string, edit: string, burstText?: string }} texts
 */
export function probeSequence({ seed, clean, edit, burstText }) {
	if (clean === undefined)
		return {
			texts: [seed, `${seed}${edit}`],
			resendVersion: 3,
			confirmVersion: 4,
		};
	return {
		texts: [seed, clean, `${clean}${edit}`, `${seed}${edit}`],
		cleanVersion: 2,
		cleanAgainVersion: 3,
		resendVersion: 5,
		burst: { older: 6, newer: 7, text: burstText ?? clean },
		saveOrderVersion: 8,
	};
}

/**
 * The range a ranged change replaces when it replaces all of `text`: 0:0 to
 * its last line and that line's length, the form the client sends an
 * incremental server (#6218 measured fsautocomplete on it). Characters are
 * UTF-16 code units, the default position encoding.
 *
 * @param {string} text
 */
export function wholeRange(text) {
	const lines = text.split("\n");
	return {
		start: { line: 0, character: 0 },
		end: { line: lines.length - 1, character: lines.at(-1).length },
	};
}

/**
 * The conformance probe plan for one fixture row: the sequence fields the
 * classifiers read, the pre-spawn watched-control write, and the sends the
 * driver makes. A fixture may carry a separate `kit.conformanceCleanText`
 * (e.g. gleam) for the burst's newer text only, so the clean-only steps
 * (cleanVersion, cleanAgainVersion, MIDWRITE_RECOVERY) keep the genuinely
 * clean `kit.cleanText`. `kit.rangedChanges` turns each didChange on an
 * incremental server into a ranged whole-document change.
 */
export function probeSequenceForFixture(
	fx,
	{ seed, edit, controlFile, incremental = false },
) {
	const watchedControl = watchedControlSpec(fx, {
		controlFile,
		fallbackText: seed,
	});
	const sequence = probeSequence({
		seed,
		clean: fx?.kit?.cleanText,
		edit,
		burstText: fx?.kit?.conformanceCleanText,
	});
	const ranged = fx?.kit?.rangedChanges === true;
	let currentText = sequence.texts[0];
	const sends = sendPlan(sequence).map((step) => {
		if (step.method !== "textDocument/didChange") return step;
		const change = probeChangeRange({
			incremental,
			ranged,
			currentText,
			range: step.range,
		});
		const { range: _explicit, ...rest } = step;
		currentText = step.text;
		return change ? { ...rest, range: change } : rest;
	});
	return {
		...sequence,
		watchedControl,
		preload: watchedControl.preloaded
			? { file: watchedControl.file, text: watchedControl.text }
			: undefined,
		sends,
	};
}

/**
 * The fresh control document for WATCHED_FILES_NOTICE. A fixture that names
 * `kit.watchedControlText` has that text written before the server starts, so
 * the control open is a known project document rather than a brand-new file
 * the server never indexes.
 */
export function watchedControlSpec(fx, { controlFile, fallbackText }) {
	const preloadedText = fx?.kit?.watchedControlText;
	return {
		file: controlFile,
		text:
			typeof preloadedText === "string" && preloadedText.length > 0
				? preloadedText
				: fallbackText,
		preloaded: typeof preloadedText === "string" && preloadedText.length > 0,
	};
}

/**
 * The range for a didChange on an incremental-sync server whose fixture opts
 * into ranged full-document changes (`kit.rangedChanges`). Servers that
 * otherwise ignore a full-text contentChanges entry on incremental sync (ruby,
 * elixir) then receive a spec-shaped replacement range; all other servers keep
 * the existing full-text change shape. An explicit step range always wins.
 */
export function probeChangeRange({ incremental, ranged, currentText, range }) {
	if (range) return range;
	return incremental && ranged ? wholeRange(currentText) : undefined;
}

/**
 * Writes a fixture's pre-spawn preload files and then starts its server, so
 * a preloaded watched-control document exists when client startup begins.
 */
export function startFixtureWithPreload(plan, { writeFile, start }) {
	if (plan.preload) writeFile(plan.preload.file, plan.preload.text);
	return start();
}

/**
 * Writes the watched-control document after the watched-files step for a
 * fixture that did not preload it before spawn.
 */
export function writeWatchedControlIfNeeded(watchedControl, writeFile) {
	if (!watchedControl.preloaded)
		writeFile(watchedControl.file, watchedControl.text);
}

/** Diagnostic starts kept per publish. */
const MAX_RANGES = 20;
const MAX_PARAMS_SHAPE_KEYS = 12;
const MAX_PARAMS_SHAPE_DEPTH = 2;
const MAX_PARAMS_SHAPE_NODES = 48;

/** Longest pull resultId or previousResultId kept in a wire row. */
const MAX_RESULT_ID_LENGTH = 256;

/** A bounded nonempty LSP resultId, or undefined when absent, empty or too long. */
function boundedResultId(value) {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_RESULT_ID_LENGTH
		? value
		: undefined;
}

/** Wire rows no probe reads, kept per server in the artifact. */
const MAX_OTHER_WIRE_ROWS = 200;

/** Incoming request rows kept per server beyond the recognized evidence. */
const MAX_REQUEST_WIRE_ROWS = 200;

/** Malformed rows kept per server as rejection evidence. */
const MAX_MALFORMED_WIRE_ROWS = 200;

/** A nonnegative integer LSP Position coordinate (#6247 S3). */
const isNonNegativeInt = (value) =>
	typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * Validate both endpoints of every item before sampling starts for display.
 * Hash all complete items, independent of report and object-key order (C1/C2).
 */
function fullPullSummary(items) {
	if (!Array.isArray(items)) return undefined;
	const ranges = [];
	const hashes = [];
	for (const item of items) {
		if (!(
			isRange(item?.range) &&
			typeof item.message === "string" &&
			(item.severity === undefined ||
				(Number.isInteger(item.severity) &&
					item.severity >= 1 &&
					item.severity <= 4))
		))
			return undefined;
		const { start, end } = item.range;
		if (
			end.line < start.line ||
			(end.line === start.line && end.character < start.character)
		)
			return undefined;
		const { line, character } = item.range.start;
		if (ranges.length < MAX_RANGES) ranges.push([line, character]);
		// Canonicalize JSON objects, preserving arrays inside each diagnostic.
		const text = JSON.stringify(item, (_key, value) =>
			isRecord(value)
				? Object.fromEntries(
						Object.keys(value)
							.sort()
							.map((key) => [key, value[key]]),
					)
				: value,
		);
		hashes.push(createHash("sha256").update(text).digest("hex"));
	}
	// Only fixed-size hashes are sorted; the retained evidence is constant size.
	const digest = createHash("sha256")
		.update(hashes.sort().join(""))
		.digest("hex");
	return { count: items.length, ranges, digest };
}

const DID_SAVE = "textDocument/didSave";
const DOC_SENDS = new Set([
	"textDocument/didOpen",
	"textDocument/didChange",
	DID_SAVE,
]);
const PUBLISH = "textDocument/publishDiagnostics";
/** LSP ServerCancelled: a server cancelled a request (3.17). */
const SERVER_CANCELLED = -32802;
const WATCHED = "workspace/didChangeWatchedFiles";
const PULL = "textDocument/diagnostic";
const PROGRESS = "$/progress";

/**
 * Replace an array longer than this with its length, so a server's command
 * list does not bloat the artifact.
 */
const MAX_CAPABILITY_ARRAY = 50;

function pruneCapabilities(value) {
	if (Array.isArray(value)) {
		return value.length > MAX_CAPABILITY_ARRAY
			? { prunedCount: value.length }
			: value.map(pruneCapabilities);
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, pruneCapabilities(v)]),
		);
	}
	return value;
}

/**
 * `uri` with the workspace prefix replaced by `file:///workspace`, so an
 * artifact and a committed fixture carry no host path.
 *
 * @param {string | undefined} uri
 * @param {string} workspaceUri the workspace's `file://` URI, no trailing slash
 */
export function relativizeUri(uri, workspaceUri) {
	if (typeof uri !== "string") return uri;
	if (uri === workspaceUri) return "file:///workspace";
	return uri.startsWith(`${workspaceUri}/`)
		? `file:///workspace${uri.slice(workspaceUri.length)}`
		: uri;
}

/**
 * A watcher's absolute string glob, rewritten to the artifact's workspace
 * namespace (`/workspace/...`) when it names the workspace, and a placeholder
 * outside it so no host path reaches the artifact (#6279 C2.1, C9.1).
 */
function relativizeWatcherGlob(pattern, workspaceUri) {
	if (typeof pattern !== "string" || !pattern.startsWith("/")) return pattern;
	const root = String(workspaceUri)
		.replace(/^file:\/\//, "")
		.replace(/\/+$/, "");
	if (pattern === root || pattern.startsWith(`${root}/`))
		return `/workspace${pattern.slice(root.length)}`;
	return "/outside-workspace";
}

/** A watcher basis URI within the workspace, or the redacted placeholder (#6279 C9.1). */
function relativizeWatcherBase(uri, workspaceUri) {
	if (typeof uri !== "string") return uri;
	const rel = relativizeUri(uri, workspaceUri);
	return rel === "file:///workspace" || rel.startsWith("file:///workspace/")
		? rel
		: "file:///outside-workspace";
}

/**
 * Per-server literal error-message prefixes, mapped to the closed `reason`
 * label a wire row keeps instead of any server text (#6424). Matching is
 * `String.prototype.startsWith` against our own literals; no regex runs over
 * server text. The common protocol prefixes seed the standard JSON-RPC/LSP
 * error messages the current nightly captures report; ocaml's dune refusal is
 * the observed server-specific prefix. Any other message is `unrecognized`.
 */
const PROBE_RENAME_NAME = "conformance_probe_rename";
const COMMON_ERROR_PREFIXES = Object.freeze([
	{
		// gleam-lang/gleam language-server/src/rename.rs at v1.19.2 sends
		// `{name} is not a valid name` with INVALID_PARAMS (-32602).
		prefix: `${PROBE_RENAME_NAME} is not a valid name`,
		reason: "invalid-name",
	},
	{ prefix: "Parse error", reason: "parse-error" },
	{ prefix: "parse error", reason: "parse-error" },
	{ prefix: "Invalid Request", reason: "invalid-request" },
	{ prefix: "Invalid request", reason: "invalid-request" },
	{ prefix: "invalid request", reason: "invalid-request" },
	{ prefix: "Method not found", reason: "method-not-found" },
	{ prefix: "Method Not Found", reason: "method-not-found" },
	{ prefix: "method not found", reason: "method-not-found" },
	{ prefix: "Invalid params", reason: "invalid-params" },
	{ prefix: "Invalid Params", reason: "invalid-params" },
	{ prefix: "invalid params", reason: "invalid-params" },
	{ prefix: "Internal error", reason: "internal-error" },
	{ prefix: "internal error", reason: "internal-error" },
	{ prefix: "Request cancelled", reason: "request-cancelled" },
	{ prefix: "request cancelled", reason: "request-cancelled" },
	{ prefix: "Content modified", reason: "content-modified" },
	{ prefix: "content modified", reason: "content-modified" },
	{ prefix: "Server cancelled", reason: "server-cancelled" },
	{ prefix: "server cancelled", reason: "server-cancelled" },
	{ prefix: "Request failed", reason: "request-failed" },
	{ prefix: "request failed", reason: "request-failed" },
	{ prefix: "Server not initialized", reason: "server-not-initialized" },
	{ prefix: "server not initialized", reason: "server-not-initialized" },
]);
const OCAML_ERROR_PREFIXES = Object.freeze([
	...COMMON_ERROR_PREFIXES,
	{ prefix: "dune binary not found", reason: "dune-binary-not-found" },
]);
const SHUCK_ERROR_PREFIXES = Object.freeze([
	...COMMON_ERROR_PREFIXES,
	{
		// ewhauser/shuck crates/shuck-server/src/editor_features.rs at v0.2.13
		// sends `rename is not available here: {reason:?}` with InvalidRequest
		// (-32600).
		prefix: "rename is not available here",
		reason: "rename-not-available",
	},
]);
const ERROR_REASON_PREFIXES = Object.freeze({
	"ast-grep": COMMON_ERROR_PREFIXES,
	bash: COMMON_ERROR_PREFIXES,
	clojure: COMMON_ERROR_PREFIXES,
	cmake: COMMON_ERROR_PREFIXES,
	cpp: COMMON_ERROR_PREFIXES,
	csharp: COMMON_ERROR_PREFIXES,
	css: COMMON_ERROR_PREFIXES,
	cue: COMMON_ERROR_PREFIXES,
	dart: COMMON_ERROR_PREFIXES,
	deno: COMMON_ERROR_PREFIXES,
	docker: COMMON_ERROR_PREFIXES,
	"docker-official": COMMON_ERROR_PREFIXES,
	elixir: COMMON_ERROR_PREFIXES,
	expert: COMMON_ERROR_PREFIXES,
	fallow: COMMON_ERROR_PREFIXES,
	fish: COMMON_ERROR_PREFIXES,
	fsharp: COMMON_ERROR_PREFIXES,
	gleam: COMMON_ERROR_PREFIXES,
	go: COMMON_ERROR_PREFIXES,
	groovy: COMMON_ERROR_PREFIXES,
	haskell: COMMON_ERROR_PREFIXES,
	html: COMMON_ERROR_PREFIXES,
	java: COMMON_ERROR_PREFIXES,
	json: COMMON_ERROR_PREFIXES,
	kotlin: COMMON_ERROR_PREFIXES,
	lean: COMMON_ERROR_PREFIXES,
	lua: COMMON_ERROR_PREFIXES,
	marksman: COMMON_ERROR_PREFIXES,
	nix: COMMON_ERROR_PREFIXES,
	ocaml: OCAML_ERROR_PREFIXES,
	omnisharp: COMMON_ERROR_PREFIXES,
	opengrep: COMMON_ERROR_PREFIXES,
	php: COMMON_ERROR_PREFIXES,
	powershell: COMMON_ERROR_PREFIXES,
	prisma: COMMON_ERROR_PREFIXES,
	python: COMMON_ERROR_PREFIXES,
	"python-jedi": COMMON_ERROR_PREFIXES,
	ruby: COMMON_ERROR_PREFIXES,
	rust: COMMON_ERROR_PREFIXES,
	shuck: SHUCK_ERROR_PREFIXES,
	svelte: COMMON_ERROR_PREFIXES,
	swift: COMMON_ERROR_PREFIXES,
	terraform: COMMON_ERROR_PREFIXES,
	tinymist: COMMON_ERROR_PREFIXES,
	toml: COMMON_ERROR_PREFIXES,
	typescript: COMMON_ERROR_PREFIXES,
	typos: COMMON_ERROR_PREFIXES,
	vue: COMMON_ERROR_PREFIXES,
	yaml: COMMON_ERROR_PREFIXES,
	zig: COMMON_ERROR_PREFIXES,
	zizmor: COMMON_ERROR_PREFIXES,
});

/** A closed reason label for one server error message, or `unrecognized`. */
function errorReason(serverId, message) {
	const entries =
		serverId && Object.hasOwn(ERROR_REASON_PREFIXES, serverId)
			? ERROR_REASON_PREFIXES[serverId]
			: undefined;
	if (!entries) return "unrecognized";
	for (const entry of entries) {
		if (message.startsWith(entry.prefix)) return entry.reason;
	}
	return "unrecognized";
}

/** A request params shape of ordered child types only, never values or keys (#6247 S8). */
function paramsShape(params) {
	if (params === undefined) return "absent";
	return shapeValue(params, 0, { nodes: MAX_PARAMS_SHAPE_NODES });
}

function shapeValue(value, depth, budget) {
	budget.nodes -= 1;
	if (value === null) return "null";
	if (Array.isArray(value)) return `array(${value.length})`;
	if (isRecord(value)) {
		if (depth >= MAX_PARAMS_SHAPE_DEPTH) return "object";
		const children = [];
		for (const key of Object.keys(value).slice(0, MAX_PARAMS_SHAPE_KEYS)) {
			if (budget.nodes <= 0) break;
			children.push(shapeValue(value[key], depth + 1, budget));
		}
		return { object: children };
	}
	return typeof value;
}

/** Admit only the four JSON-RPC envelope forms before lossy summarization. */
function admitEnvelope(message) {
	if (!isRecord(message) || message.jsonrpc !== "2.0") return "malformed";
	const has = (key) => Object.hasOwn(message, key);
	if (
		has("method") &&
		typeof message.method === "string" &&
		(message.params === undefined ||
			isRecord(message.params) ||
			Array.isArray(message.params)) &&
		!has("result") &&
		!has("error")
	) {
		if (!has("id")) return "notification";
		if (validJsonRpcId(message.id)) return "request";
	}
	if (!has("method") && has("result") !== has("error")) {
		if (has("result")) return "response";
		if (
			isRecord(message.error) &&
			Number.isInteger(message.error.code) &&
			typeof message.error.message === "string"
		)
			return "response";
	}
	return "malformed";
}

/**
 * One wire row from one vscode-jsonrpc JSON trace record
 * (`{ type: "send-request" | "receive-notification" | ..., message, timestamp }`).
 *
 * @param {{ type: string, message: Record<string, any>, timestamp: number }} record
 * @param {{ t0: number, workspaceUri: string }} opts
 */
export function wireRow(record, { t0, workspaceUri, serverId }) {
	const [direction, kind] = String(record.type).split("-");
	const message = record.message ?? {};
	const row = {
		t: record.timestamp - t0,
		dir: direction === "send" ? "send" : "recv",
		kind,
		envelope: admitEnvelope(record.message),
	};
	if (record.refreshOccurrence !== undefined)
		row.refreshOccurrence = record.refreshOccurrence;
	if (typeof message.method === "string") row.method = message.method;
	if (direction === "send" && kind === "request")
		row.paramsShape = paramsShape(message.params);
	const idValid = validJsonRpcId(message.id);
	if (message.id !== undefined && message.id !== null) row.id = message.id;
	if (row.dir === "recv" && row.kind === "response") {
		row.responseIdPresent = message.id !== undefined;
		row.responseIdValid = idValid;
	}
	const params = message.params ?? {};
	const uri = params.textDocument?.uri ?? params.uri;
	if (typeof uri === "string") row.uri = relativizeUri(uri, workspaceUri);
	const version = params.textDocument?.version ?? params.version;
	if (Number.isInteger(version)) row.version = version;
	if (Array.isArray(params.diagnostics)) {
		row.count = params.diagnostics.length;
		row.ranges = params.diagnostics
			.slice(0, MAX_RANGES)
			.map((d) => [d?.range?.start?.line, d?.range?.start?.character]);
	}
	// Dynamic registration (`client/registerCapability`) is how pyright
	// announces pull diagnostics and how servers register file watchers, so the
	// methods — and for watched files, their watcher globs and kinds (#6279
	// CR-2) — are kept.
	const registrations = params.registrations ?? params.unregisterations;
	if (Array.isArray(registrations))
		row.registrations = registrations.map((r) => {
			const entry = { id: r?.id, method: r?.method };
			if (
				r?.method === WATCHED &&
				Array.isArray(r?.registerOptions?.watchers)
			) {
				entry.watchers = r.registerOptions.watchers.map((w) => {
					const gp = w?.globPattern;
					let globPattern;
					if (typeof gp === "string")
						globPattern = relativizeWatcherGlob(gp, workspaceUri);
					else if (gp && typeof gp === "object") {
						const base =
							typeof gp.baseUri === "string" ? gp.baseUri : gp.baseUri?.uri;
						globPattern = {
							baseUri: relativizeWatcherBase(base, workspaceUri),
							pattern: typeof gp.pattern === "string" ? gp.pattern : "",
						};
					}
					return {
						...(globPattern !== undefined ? { globPattern } : {}),
						...(typeof w?.kind === "number" ? { kind: w.kind } : {}),
					};
				});
			}
			if (
				r?.method === "workspace/executeCommand" &&
				Array.isArray(r?.registerOptions?.commands)
			)
				entry.commands = r.registerOptions.commands.filter(
					(c) => typeof c === "string",
				);
			return entry;
		});
	if (message.error && typeof message.error.code === "number")
		row.errorCode = message.error.code;
	if (
		row.envelope === "response" &&
		message.error &&
		typeof message.error.message === "string"
	) {
		row.errorMessageLength = message.error.message.length;
		row.reason = errorReason(serverId, message.error.message);
	}
	// #6279 slice 2: a ranged change (SAVE_AFTER_CHANGE_ORDER sends one), and
	// the kind of each work-done progress report (WORKDONE_PROGRESS_READY).
	if (
		message.method === "textDocument/didChange" &&
		params.contentChanges?.[0]?.range !== undefined
	)
		row.ranged = true;
	if (message.method === DID_SAVE)
		row.saveText = typeof params.text === "string";
	if (message.method === PROGRESS)
		row.progress = {
			token: String(params.token),
			kind: params.value?.kind ?? null,
		};
	// #6247 slice 3, the edit family: what the client declared about edits at
	// initialize, the shape of each edit a server sent with applyEdit, and the
	// client's answer to it (a failure reason is counted, never kept: it names
	// host paths).
	if (direction === "send" && message.method === "initialize") {
		const workspace = params.capabilities?.workspace;
		row.declares = {
			applyEdit: workspace?.applyEdit === true,
			documentChanges: workspace?.workspaceEdit?.documentChanges === true,
			workDoneProgress: params.capabilities?.window?.workDoneProgress === true,
			// #6279 slice 3: the offer POSITION_ENCODING judges the choice
			// against, and the two declarations the pull family is gated on.
			positionEncodings: Array.isArray(
				params.capabilities?.general?.positionEncodings,
			)
				? params.capabilities.general.positionEncodings
				: null,
			relatedDocuments:
				params.capabilities?.textDocument?.diagnostic
					?.relatedDocumentSupport === true,
			refreshSupport: workspace?.diagnostics?.refreshSupport === true,
			// #6279 slice 4: experimental.serverStatusNotification (SERVER_STATUS_READY).
			serverStatusNotification:
				params.capabilities?.experimental?.serverStatusNotification === true,
			// #6279 slice 5: LocationLink support and workspace symbol resolveSupport.
			linkSupport:
				params.capabilities?.textDocument?.definition?.linkSupport === true ||
				params.capabilities?.textDocument?.declaration?.linkSupport === true ||
				params.capabilities?.textDocument?.typeDefinition?.linkSupport ===
					true ||
				params.capabilities?.textDocument?.implementation?.linkSupport === true,
			workspaceSymbolResolveSupport:
				Array.isArray(
					params.capabilities?.workspace?.symbol?.resolveSupport?.properties,
				) &&
				params.capabilities.workspace.symbol.resolveSupport.properties.length >
					0,
		};
	}
	// #6279 slice 3: the request a `$/cancelRequest` names (CANCEL_REQUEST),
	// whether a pull carried a previous result id (PULL_UNCHANGED), the uri
	// and kind of each watched-files event (WATCHED_FILES_NOTICE), and the
	// shape of a pull's report or its ServerCancelled error.
	if (message.method === "$/cancelRequest") row.cancels = params.id;
	if (message.method === PULL) {
		row.previousResultIdPresent = typeof params.previousResultId === "string";
		const previousResultId = boundedResultId(params.previousResultId);
		if (previousResultId !== undefined) row.previousResultId = previousResultId;
	}
	if (
		message.method === "workspace/didChangeWatchedFiles" &&
		Array.isArray(params.changes)
	)
		row.watched = params.changes.map((c) => ({
			uri: relativizeUri(c?.uri, workspaceUri),
			type: c?.type,
		}));
	if (message.error?.code === SERVER_CANCELLED)
		row.retrigger =
			typeof message.error.data?.retriggerRequest === "boolean"
				? message.error.data.retriggerRequest
				: null;
	if (message.method === "workspace/applyEdit")
		row.edit = editShape(params.edit);
	// #6279 slice 5: executeCommand requests, file-operation notices and pairs.
	if (direction === "send" && message.method === "workspace/executeCommand")
		row.command = typeof params.command === "string" ? params.command : null;
	if (message.method === "workspace/didCreateFiles") {
		row.files = Array.isArray(params.files)
			? params.files
					.slice(0, 10)
					.map((f) => relativizeUri(f?.uri, workspaceUri))
					.filter((u) => typeof u === "string")
			: [];
	}
	if (message.method === "workspace/didRenameFiles") {
		// Spec 3.18 FileRename carries oldUri/newUri, never uri.
		row.filePairs = Array.isArray(params.files)
			? params.files.slice(0, 10).map((f) => ({
					oldUri: relativizeUri(f?.oldUri, workspaceUri),
					newUri: relativizeUri(f?.newUri, workspaceUri),
				}))
			: [];
	}
	if (
		message.method === "workspace/willRenameFiles" &&
		Array.isArray(params.files)
	)
		row.filePairs = params.files.slice(0, 10).map((f) => ({
			oldUri: relativizeUri(f?.oldUri, workspaceUri),
			newUri: relativizeUri(f?.newUri, workspaceUri),
		}));
	const result = message.result;
	// #6315 F3: capture the item a calls request asks for, and the items a
	// prepare reply returned, so the classifier compares identity and order.
	if (
		direction === "send" &&
		kind === "request" &&
		(message.method === "callHierarchy/incomingCalls" ||
			message.method === "callHierarchy/outgoingCalls")
	)
		row.callItem = isRecord(params.item)
			? wireCallItem(params.item, workspaceUri)
			: null;
	if (direction !== "send" && kind === "response" && result !== undefined) {
		const items = Array.isArray(result) ? result : [result];
		const captured = items
			.map((item) => wireCallItem(item, workspaceUri))
			.filter(Boolean)
			.slice(0, 10);
		if (captured.length > 0) row.callItems = captured;
	}
	// #6279 slice 4: workspace, registration and server-status wire fields.
	if (message.method === "experimental/serverStatus")
		row.serverStatus = {
			health: typeof params.health === "string" ? params.health : null,
			quiescent: params.quiescent === true,
		};
	if (message.method === "workspace/configuration")
		row.configItems = Array.isArray(params.items) ? params.items.length : null;
	if (message.method === "window/showMessage")
		row.showMessage = {
			type: typeof params.type === "number" ? params.type : null,
			hasMessage: typeof params.message === "string",
		};
	if (direction === "send" && kind === "response") {
		if (Array.isArray(result)) row.resultLength = result.length;
		else if (result === null) row.resultNull = true;
		else if (
			result !== undefined &&
			!(typeof result === "object" && "applied" in result)
		)
			row.resultType = typeof result;
	}
	if (
		direction === "send" &&
		kind === "response" &&
		result &&
		typeof result === "object" &&
		"applied" in result
	) {
		row.answer = {
			applied: result.applied,
			reason: typeof result.failureReason === "string",
			...(Number.isInteger(result.failedChange)
				? { failedChange: result.failedChange }
				: {}),
		};
	}
	if (direction !== "send" && kind === "response" && result !== undefined) {
		if (Array.isArray(result)) row.resultLength = result.length;
		else if (result === null) row.resultNull = true;
		else row.resultType = typeof result;
	}
	if (kind === "response" && result !== undefined && result !== null) {
		if (typeof result === "object" && direction !== "send")
			row.resultShape = resultShape(result);
		if (isRecord(result) && !("applied" in result)) {
			const shape = editShape(result);
			if (shape.shape !== "none") row.resultEdit = shape;
			else if (Object.keys(result).length === 0)
				row.resultEdit = { shape: "empty" };
		}
	}
	if (
		kind === "response" &&
		(result?.kind === "full" || result?.kind === "unchanged")
	) {
		const resultId = boundedResultId(result.resultId);
		row.report = {
			kind: result.kind,
			// null distinguishes a supplied invalid id from an optional absent id.
			...(result.resultId === undefined ? {} : { resultId: resultId ?? null }),
			related:
				result.relatedDocuments && typeof result.relatedDocuments === "object"
					? Object.keys(result.relatedDocuments).length
					: 0,
		};
		// #6247 S3: what a full pull report carries, as a publish row does.
		// The validation runs on the full items array before MAX_RANGES cuts
		// the starts, so a malformed late item cannot pass as a valid summary.
		if (result.kind === "full") {
			const pull = fullPullSummary(result.items);
			if (pull) row.pull = pull;
		}
	}
	if (
		kind === "response" &&
		result &&
		typeof result === "object" &&
		"capabilities" in result
	) {
		row.result = {
			capabilities: pruneCapabilities(result.capabilities),
			...(result.serverInfo ? { serverInfo: result.serverInfo } : {}),
		};
	}
	return row;
}

/**
 * Which of a WorkspaceEdit's two shapes an edit carries: `changes`,
 * `documentChanges`, `both`, or `none` (no edit object, or neither field).
 */
function editShape(edit) {
	const changes = edit?.changes !== undefined;
	const documentChanges = edit?.documentChanges !== undefined;
	if (changes && documentChanges)
		return { shape: "both", ...documentChangeCounts(edit) };
	if (documentChanges)
		return { shape: "documentChanges", ...documentChangeCounts(edit) };
	return { shape: changes ? "changes" : "none" };
}

/**
 * #6247 RESOURCE_OPERATION_ORDER: how many entries a `documentChanges` list
 * holds and how many of them are resource operations (they carry `kind`).
 */
function documentChangeCounts(edit) {
	if (!Array.isArray(edit.documentChanges)) return {};
	let versionedTextEdits = 0;
	let unversionedTextEdits = 0;
	for (const change of edit.documentChanges) {
		if (typeof change?.kind === "string") continue;
		if (change?.textDocument && typeof change.textDocument.uri === "string") {
			if (Number.isInteger(change.textDocument.version))
				versionedTextEdits += 1;
			else unversionedTextEdits += 1;
		}
	}
	return {
		entries: edit.documentChanges.length,
		resourceOps: edit.documentChanges.filter(
			(change) => typeof change?.kind === "string",
		).length,
		versionedTextEdits,
		unversionedTextEdits,
	};
}

/** #6279 slice 5: structural helpers for the result-shape probes. */
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
const isInt = (v) => typeof v === "number" && Number.isInteger(v);
/** A JSON-RPC request or response id: a string (including empty) or an integer (#6247 S3). */
const validJsonRpcId = (value) => typeof value === "string" || isInt(value);
function isPosition(p) {
	return (
		isRecord(p) &&
		isInt(p.line) &&
		p.line >= 0 &&
		isInt(p.character) &&
		p.character >= 0
	);
}
function isRange(r) {
	return isRecord(r) && isPosition(r.start) && isPosition(r.end);
}
function isLocation(v) {
	return isRecord(v) && typeof v.uri === "string" && isRange(v.range);
}
function isLocationLink(v) {
	return (
		isRecord(v) &&
		typeof v.targetUri === "string" &&
		isRange(v.targetRange) &&
		isRange(v.targetSelectionRange)
	);
}
function isDocumentSymbol(v) {
	return (
		isRecord(v) &&
		typeof v.name === "string" &&
		isInt(v.kind) &&
		isRange(v.range) &&
		isRange(v.selectionRange) &&
		(v.children === undefined || Array.isArray(v.children))
	);
}
function isSymbolInformation(v) {
	return (
		isRecord(v) &&
		typeof v.name === "string" &&
		isInt(v.kind) &&
		isLocation(v.location)
	);
}
function isWorkspaceSymbol(v) {
	return (
		isRecord(v) &&
		typeof v.name === "string" &&
		isInt(v.kind) &&
		isRecord(v.location) &&
		typeof v.location.uri === "string" &&
		(v.location.range === undefined || isRange(v.location.range))
	);
}
function isCallHierarchyItem(v) {
	return (
		isRecord(v) &&
		typeof v.name === "string" &&
		isInt(v.kind) &&
		typeof v.uri === "string" &&
		isRange(v.range) &&
		isRange(v.selectionRange)
	);
}
function canonicalRange(r) {
	return {
		start: { line: r.start.line, character: r.start.character },
		end: { line: r.end.line, character: r.end.character },
	};
}
/** #6315 F3: the comparable identity of a CallHierarchyItem on a wire row. */
function wireCallItem(item, workspaceUri) {
	if (!isCallHierarchyItem(item)) return null;
	return {
		name: item.name,
		kind: item.kind,
		uri: relativizeUri(item.uri, workspaceUri),
		range: canonicalRange(item.range),
		selectionRange: canonicalRange(item.selectionRange),
		...(typeof item.detail === "string" ? { detail: item.detail } : {}),
		...(Array.isArray(item.tags) && item.tags.every(isInt)
			? { tags: item.tags }
			: {}),
	};
}
function isIncomingCall(v) {
	return (
		isRecord(v) &&
		isCallHierarchyItem(v.from) &&
		Array.isArray(v.fromRanges) &&
		v.fromRanges.every(isRange)
	);
}
function isOutgoingCall(v) {
	return (
		isRecord(v) &&
		isCallHierarchyItem(v.to) &&
		Array.isArray(v.fromRanges) &&
		v.fromRanges.every(isRange)
	);
}
function isCodeActionLike(v) {
	return isRecord(v) && typeof v.title === "string";
}
/** Bounded structural facts about one response result (#6279 slice 5). */
function resultShape(result) {
	const array = Array.isArray(result);
	const items = array ? result : isRecord(result) ? [result] : [];
	const out = {
		array,
		count: array ? result.length : isRecord(result) ? 1 : 0,
		locations: 0,
		locationLinks: 0,
		documentSymbols: 0,
		symbolInformations: 0,
		documentSymbolItems: 0,
		workspaceSymbols: 0,
		workspaceSymbolsMissingRange: 0,
		callHierarchyItems: 0,
		incomingCalls: 0,
		outgoingCalls: 0,
		codeActions: 0,
		codeActionsWithData: 0,
		codeActionsWithoutEdit: 0,
		hoverValid: false,
		signatureHelpValid: false,
	};
	for (const item of items) {
		const loc = isLocation(item);
		const link = isLocationLink(item);
		if (loc) out.locations += 1;
		if (link) out.locationLinks += 1;
		const docSym = isDocumentSymbol(item);
		const symInfo = isSymbolInformation(item);
		if (docSym) out.documentSymbols += 1;
		if (symInfo) out.symbolInformations += 1;
		if (docSym || symInfo) out.documentSymbolItems += 1;
		if (isWorkspaceSymbol(item)) {
			out.workspaceSymbols += 1;
			if (item.location.range === undefined)
				out.workspaceSymbolsMissingRange += 1;
		}
		if (isCallHierarchyItem(item)) out.callHierarchyItems += 1;
		if (isIncomingCall(item)) out.incomingCalls += 1;
		if (isOutgoingCall(item)) out.outgoingCalls += 1;
		if (isCodeActionLike(item)) {
			out.codeActions += 1;
			if (item.data !== undefined) out.codeActionsWithData += 1;
			if (!isRecord(item.edit)) out.codeActionsWithoutEdit += 1;
		}
	}
	if (!array && isRecord(result)) {
		out.hoverValid = "contents" in result;
		out.signatureHelpValid = Array.isArray(result.signatures);
	}
	return out;
}

/** The `initialize` reply among the rows, or undefined. */
function initializeReply(rows) {
	const request = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	if (!request) return undefined;
	return rows.find(
		(r) => r.dir === "recv" && r.kind === "response" && r.id === request.id,
	);
}

/**
 * Whether the server announced pull diagnostics (3.17): a static
 * `diagnosticProvider`, or a `textDocument/diagnostic` registration in force
 * at row `until` (#6279 CR-3: a post-close unregistration does not rewrite
 * the mode in force during an earlier interval).
 */
export function isPullServer(capabilities, rows, until = rows.length) {
	if (capabilities?.diagnosticProvider) return true;
	const live = new Set();
	for (const row of rows.slice(0, until)) {
		if (row.dir !== "recv" || !row.registrations) continue;
		for (const { id, method } of row.registrations) {
			if (method !== "textDocument/diagnostic") continue;
			if (row.method === "client/registerCapability") live.add(id);
			else if (row.method === "client/unregisterCapability") live.delete(id);
		}
	}
	return live.size > 0;
}

/**
 * The probe's pull driver (#6247 S3): one path for every pull the driver
 * sends. A pull is sent only while `isPullServer` (the shared predicate) says
 * the server has pull diagnostics live, and each fresh
 * `workspace/diagnostic/refresh` request triggers one repull. `rows` reads the
 * server's wire rows seen so far, so a registration that arrives after the
 * `initialize` reply is live for the pulls that follow it.
 */
export function createPullProbe({ capabilities, rows, sendPull, messages }) {
	const seenRefreshes = new Set();
	const active = () => isPullServer(capabilities, rows());
	const pullDocument = async (uri, refreshOccurrence) => {
		if (!active()) return false;
		const before = messages?.().length;
		await sendPull(uri);
		if (messages) {
			const sent = messages()
				.slice(before)
				.find(
					(record) =>
						record.type === "send-request" && record.message?.method === PULL,
				);
			sent.refreshOccurrence = refreshOccurrence;
		}
		return true;
	};
	const repullOnRefresh = async (uri) => {
		if (!active()) return;
		let cursor = 0;
		let occurrence = -1;
		while (true) {
			const current = rows();
			let sentOne = false;
			while (cursor < current.length) {
				const index = cursor++;
				const row = current[index];
				if (
					row.dir === "recv" &&
					row.kind === "request" &&
					row.method === "workspace/diagnostic/refresh"
				) {
					occurrence++;
					if (seenRefreshes.has(index)) continue;
					if (!(await pullDocument(uri, occurrence))) return;
					seenRefreshes.add(index);
					sentOne = true;
					break;
				}
			}
			if (!sentOne) return;
		}
	};
	const watchPull = async (uri) => {
		await pullDocument(uri);
		await repullOnRefresh(uri);
	};
	const controlPulls = async (uri, waitControlWindow) => {
		await pullDocument(uri);
		await waitControlWindow();
		await pullDocument(uri);
		await repullOnRefresh(uri);
	};
	return {
		isPull: active,
		pullDocument,
		repullOnRefresh,
		watchPull,
		controlPulls,
	};
}

/** The textDocumentSync kind a server declared: none | full | incremental. */
export function syncKind(capabilities) {
	const sync = capabilities?.textDocumentSync;
	const change = typeof sync === "number" ? sync : sync?.change;
	return ["none", "full", "incremental"][change] ?? "absent";
}

/**
 * The save notices a server declared: none | save | save+text. A bare-number
 * `textDocumentSync` declares none.
 */
export function saveKind(capabilities) {
	const save = capabilities?.textDocumentSync?.save;
	if (save === undefined || save === false) return "none";
	return save?.includeText ? "save+text" : "save";
}

/**
 * INITIALIZE_RAW: did the server answer `initialize` with capabilities, and
 * what did it announce. `yes` with the raw record; `no` when the reply carried
 * an error or no capabilities object (`InitializeResult.capabilities` is
 * required; `{}` is a valid empty one); `inconclusive` when no reply is in
 * the log.
 */
export function classifyInitializeRaw(rows) {
	const reply = initializeReply(rows);
	if (!reply)
		return { cell: "inconclusive", raw: { reason: "no initialize reply" } };
	const announced = reply.result?.capabilities;
	if (!announced || typeof announced !== "object" || Array.isArray(announced)) {
		return {
			cell: "no",
			raw: { reason: "reply without capabilities", errorCode: reply.errorCode },
		};
	}
	const { capabilities, serverInfo } = reply.result;
	return {
		cell: "yes",
		raw: {
			serverInfo: serverInfo ?? null,
			textDocumentSync: syncKind(capabilities),
			save: saveKind(capabilities),
			diagnosticProvider: capabilities?.diagnosticProvider ?? null,
			positionEncoding: capabilities?.positionEncoding ?? null,
		},
		capabilities,
	};
}

/**
 * The one window predicate (#6247 S3): a row index belongs to `[from, to)`.
 */
function inWindow(index, from, to, requestIndex = index) {
	return typeof index === "number" && requestIndex >= from && index < to;
}

/**
 * The document sends on `uri` and the publishes on `uri` that arrived after
 * each one and before the next: one window per send. The last window runs
 * to the didClose (the driver drains before it); a publish after the close
 * answers no send, so none is kept. `index` is the row's position in the
 * log, which is the order the client saw the messages in; `t` is the clock,
 * whose milliseconds tie (tinymist's v2 answer shares its send's t6011), so
 * no classifier orders by it.
 *
 * A didSave opens a window too (#6279 slice 2). The save itself carries no
 * version, so its window takes the version of the send before it: the
 * document it saved. A change and the save the client sends with it in one
 * tick (the #6222 logs, the save-order step) leave the change's window empty
 * and the answers in the save's, under the same version.
 *
 * A pull answer belongs to a window only when BOTH its request row and its
 * response row fall inside the window's `[index, end)` (#6247 S3); a late
 * response after the next send or didClose belongs to no window.
 */
export function sendWindows(rows, uri) {
	const windows = [];
	let end = rows.length;
	for (const [index, row] of rows.entries()) {
		if (
			row.dir === "send" &&
			row.method === "textDocument/didClose" &&
			row.uri === uri
		) {
			end = index;
			break;
		}
		if (row.uri === uri) {
			if (row.dir === "send" && DOC_SENDS.has(row.method)) {
				windows.push({
					method: row.method,
					version:
						row.method === DID_SAVE ? windows.at(-1)?.version : row.version,
					index,
					t: row.t,
					publishes: [],
					pulls: [],
				});
			} else if (
				row.dir === "recv" &&
				row.method === PUBLISH &&
				windows.length
			) {
				windows.at(-1).publishes.push({
					index,
					t: row.t,
					version: Number.isInteger(row.version) ? row.version : null,
					count: row.count ?? 0,
					ranges: row.ranges ?? [],
				});
			}
		}
	}
	for (const [i, window] of windows.entries()) {
		const to = windows[i + 1]?.index ?? end;
		const { pairs, malformedResponse } = pullPairsIn(rows, {
			from: window.index,
			to,
			uri,
		});
		window.pulls = pairs;
		window.pullResponseRejected = malformedResponse;
	}
	return windows;
}

/** Pair admitted envelopes in observation order, consuming each pending request once. */
function pairEnvelopes(rows) {
	const pending = { send: new Map(), recv: new Map() };
	const pairs = new Map();
	const malformed = new Set();
	let duplicatePendingId = false;
	for (const [index, row] of rows.entries()) {
		if (row.envelope !== row.kind) {
			malformed.add(index);
			continue;
		}
		if (row.kind === "request") {
			const queue = pending[row.dir].get(row.id) ?? [];
			if (queue.length) {
				duplicatePendingId = true;
				malformed.add(index);
			}
			queue.push(index);
			pending[row.dir].set(row.id, queue);
		} else if (row.kind === "response") {
			const requests = pending[row.dir === "send" ? "recv" : "send"];
			const queue = requests.get(row.id);
			if (queue?.length !== 1) {
				malformed.add(index);
				continue;
			}
			pairs.set(queue.shift(), index);
			if (!queue.length) requests.delete(row.id);
		}
	}
	return { pairs, malformed, duplicatePendingId };
}

/** Pull pairs bounded at both the window and the document close. */
function pullPairsIn(rows, { from = 0, to = rows.length, uri } = {}) {
	const admitted = pairEnvelopes(rows);
	const pairs = [];
	for (const [requestIndex, request] of rows.entries()) {
		if (
			!inWindow(requestIndex, from, to) ||
			!clientSend(request) ||
			request.kind !== "request" ||
			request.method !== PULL ||
			(uri !== undefined && request.uri !== uri)
		)
			continue;
		const close = rows.findIndex(
			(row, index) =>
				index > requestIndex &&
				clientSend(row) &&
				row.method === "textDocument/didClose" &&
				row.uri === request.uri,
		);
		const replyEnd = close < 0 ? to : Math.min(to, close);
		const replyIndex = admitted.pairs.get(requestIndex);
		const reply = inWindow(replyIndex, from, replyEnd, requestIndex)
			? rows[replyIndex]
			: undefined;
		pairs.push({
			request,
			reply,
			late: replyIndex !== undefined && reply === undefined,
			requestIndex,
			replyIndex,
			index: replyIndex,
			t: reply?.t,
		});
	}
	return {
		pairs,
		malformedResponse: [...admitted.malformed].some((index) =>
			inWindow(index, from, to),
		),
		admitted,
	};
}

/**
 * The one pull-evidence validator (#6247 S3): a request/reply pair's verdict.
 * `full` needs a summary validated on the full items array before MAX_RANGES
 * (nonnegative integer endpoints and a full-set digest); `unchanged` needs a
 * bounded resultId and its request's previousResultId tied to a prior validated
 * report, resolves to that report's set, and carries the reply's resultId
 * forward; a successful reply with no valid kind (result null or no kind) is
 * malformed; an error response and a missing reply stay distinct (error refuses
 * a verdict; missing may establish observed silence).
 */
function validatePullAnswer(pair, priorFull) {
	const request = pair?.request;
	const refresh = request.method === "workspace/diagnostic/refresh";
	const uri = request.uri;
	if (!refresh && (typeof uri !== "string" || uri.length === 0))
		return { status: "malformed" };
	if (pair?.late) return { status: "late" };
	const reply = pair?.reply;
	if (!reply) return { status: "none" };
	if (reply.errorCode !== undefined) return { status: "error" };
	if (refresh)
		return { status: reply.resultNull === true ? "refresh" : "malformed" };
	const report = reply.report;
	const kind = report?.kind;
	if (
		report?.resultId !== undefined &&
		boundedResultId(report.resultId) === undefined
	)
		return { status: "malformed" };
	if (kind === "full") {
		const pull = reply.pull;
		if (
			isRecord(pull) &&
			isNonNegativeInt(pull.count) &&
			typeof pull.digest === "string" &&
			/^[a-f0-9]{64}$/.test(pull.digest) &&
			pull.ranges?.length === Math.min(pull.count, MAX_RANGES) &&
			Array.isArray(pull.ranges) &&
			pull.ranges.every(
				(r) =>
					Array.isArray(r) &&
					r.length === 2 &&
					isNonNegativeInt(r[0]) &&
					isNonNegativeInt(r[1]),
			)
		)
			return {
				status: "full",
				kind: "full",
				uri,
				resultId: report.resultId,
				digest: pull.digest,
				count: pull.count,
				ranges: pull.ranges,
			};
		return { status: "malformed", kind: "full" };
	}
	if (kind === "unchanged") {
		const previous = pair?.request?.previousResultId;
		const resultId = report.resultId;
		const priorId = priorFull?.resultId;
		if (
			boundedResultId(resultId) !== undefined &&
			boundedResultId(previous) !== undefined &&
			priorFull?.uri === uri &&
			inWindow(priorFull.replyIndex, 0, pair.requestIndex) &&
			previous === priorId
		)
			return {
				status: "unchanged",
				kind: "unchanged",
				uri: priorFull.uri,
				resultId,
				digest: priorFull.digest,
				count: priorFull.count,
				ranges: priorFull.ranges,
			};
		return { status: "malformed", kind: "unchanged" };
	}
	return { status: "malformed", kind: kind ?? null };
}

/**
 * Read a sequence of pull pairs through the validator in row order, resolving
 * each unchanged answer to the last validated report before it. Returns the
 * validated answers (publish-shaped), whether any pair was rejected, and the
 * last resolved report (its inherited set with the latest returned token) for a
 * continuing sequence.
 */
function readPullEvidence(pairs, priorFull, malformedResponse = false) {
	const answers = [];
	let rejected = malformedResponse === true;
	let lastFull = priorFull;
	for (const pair of [...(pairs ?? [])].sort(
		(a, b) => (a.replyIndex ?? Infinity) - (b.replyIndex ?? Infinity),
	)) {
		const evidence = validatePullAnswer(pair, lastFull);
		if (evidence.status === "full" || evidence.status === "unchanged") {
			lastFull = { ...evidence, replyIndex: pair.replyIndex };
			answers.push({
				index: pair.index,
				requestIndex: pair.requestIndex,
				t: pair.t,
				version: pair.version ?? null,
				digest: evidence.digest,
				count: evidence.count,
				ranges: evidence.ranges,
				kind: evidence.kind,
			});
		} else if (evidence.status !== "none") rejected = true;
	}
	return { answers, rejected, priorFull: lastFull };
}

/** The validated pull answers of every send window, and whether one was rejected. */
function readPullAnswers(windows) {
	const byWindow = new Map();
	let priorFull;
	let rejected = false;
	for (const w of windows ?? []) {
		const result = readPullEvidence(
			(w?.pulls ?? []).map((pair) => ({ ...pair, version: w.version })),
			priorFull,
			w?.pullResponseRejected === true,
		);
		priorFull = result.priorFull;
		rejected ||= result.rejected;
		byWindow.set(w, result.answers);
	}
	return { answersOf: (w) => byWindow.get(w) ?? [], rejected };
}

/**
 * A publish's diagnostic set, as far as a row keeps it: count and sorted
 * starts (#6279 CR-4: order-independent, so reordered diagnostics do not
 * read as a different set).
 */
const setKey = (p) => {
	if (p.digest !== undefined) return p.digest;
	const ranges = [...(p.ranges ?? [])].sort(
		(a, b) =>
			(a?.[0] ?? -1) - (b?.[0] ?? -1) || (a?.[1] ?? -1) - (b?.[1] ?? -1),
	);
	return `${p.count}:${JSON.stringify(ranges)}`;
};

/**
 * The publishes that answer the send which opened window `w`, out of every
 * publish on the document (the #6255 r3 state table):
 *
 * - On a server that stamps any publish with a version, the publishes after
 *   the send, in row order, that carry exactly the sent version. A publish
 *   for an earlier version is a stale re-send, and one for a later version
 *   answers that later change, never this one (the sequence spaces its sends
 *   by the wait window, so no two changes are coalesced). A version-less
 *   publish from such a server answers nothing: nothing ties it to a change.
 * - On a server that stamps none, the publishes in the send's own window,
 *   as nothing else ties a publish to a send.
 */
function answersTo(w, publishes) {
	if (!publishes.some((p) => p.version !== null)) return w.publishes;
	return publishes.filter((p) => p.index > w.index && p.version === w.version);
}

/**
 * The step's own answers: `answersTo(w)` that arrived before the next change
 * or open on the document. A didSave saves the same version, so it does not
 * cut. A publish stamped with w's version after the next change is a lagging
 * stamp, PUBLISH_VERSION's question: FSAC stamps its answer to v8 as v7
 * (tool-smoke run 49952482867, #6279 slice 2 review r1 F1), and v1 after v2
 * (the #6222 E log).
 */
function stepAnswers(w, windows, publishes) {
	const next = windows.find((x) => x.index > w.index && x.method !== DID_SAVE);
	return answersTo(w, publishes).filter(
		(p) => next === undefined || p.index < next.index,
	);
}

const PUSH_DIAGNOSTIC_RULES = new Set([
	"PUBLISH_VERSION",
	"REPUBLISH_ON_CHANGE",
	"FIRST_PUBLISH",
	"STALE_AFTER_BURST",
	"RESEND_IDENTICAL_ANSWERED",
	"SAVE_CHANGES_ANSWER",
	"SAVE_AFTER_CHANGE_ORDER",
	"MIDWRITE_RECOVERY",
]);

/** Whether a server-row declaration is a complete, measured no-diagnostics fact. */
function declaresNoDiagnostics(declared) {
	if (!isRecord(declared)) return false;
	if (!PUSH_DIAGNOSTIC_RULES.has(declared.rule)) return false;
	if (typeof declared.observed !== "string" || !declared.observed.trim())
		return false;
	const measured = declared.measuredIn;
	return (
		isRecord(measured) &&
		typeof measured.probe === "string" &&
		measured.probe !== "pending" &&
		typeof measured.server === "string" &&
		Boolean(measured.server.trim()) &&
		typeof measured.asOf === "string" &&
		Boolean(measured.asOf.trim()) &&
		typeof measured.evidence === "string" &&
		Boolean(measured.evidence.trim())
	);
}

/**
 * The diagnostics prerequisite (#6247 S6): a server whose row declares it
 * publishes no diagnostics, and whose capture agrees (initialize capabilities
 * present, no publish anywhere), has no diagnostics route to exercise, so a
 * diagnostics rule reads `n/a`. An undeclared server stays `inconclusive`: push
 * diagnostics need no capability, so a silent capture alone cannot prove the
 * server never offers them. A server that published anywhere still offers
 * diagnostics even when this document's windows hold none (ocaml-lsp's late
 * publish), and a log without an initialize reply stays inconclusive.
 */
function diagnosticsPrerequisite(capabilities, rows, declared) {
	if (!declaresNoDiagnostics(declared)) return undefined;
	if (!isRecord(capabilities)) return undefined;
	if (rows.some((row) => row.dir === "recv" && row.method === PUBLISH))
		return undefined;
	return {
		cell: "n/a",
		raw: {
			reason: "no diagnostics provider",
			diagnosticProvider: capabilities.diagnosticProvider ?? null,
		},
	};
}

/**
 * Push rules are `n/a` for a server that pulls and published nothing. Only a
 * classifier that consumes pull answers admits a pure pull server past this
 * prerequisite (#6247 S3 B4); publish-only rules stay `n/a`.
 */
function pushPrerequisite(
	windows,
	rows,
	capabilities,
	consumesPulls = false,
	noDiagnostics,
) {
	const publishes = windows.reduce((n, w) => n + w.publishes.length, 0);
	if (publishes > 0) return undefined;
	if (isPullServer(capabilities, rows)) {
		if (consumesPulls && windows.some((w) => w.pulls.length > 0))
			return undefined;
		return { cell: "n/a", raw: { reason: "pull server, no publish" } };
	}
	const none = diagnosticsPrerequisite(capabilities, rows, noDiagnostics);
	if (none) return none;
	return {
		cell: "inconclusive",
		raw: { reason: "no publish for the document", sends: windows.length },
	};
}

/**
 * PUBLISH_VERSION. The 3.18 text makes the field optional ("Optionally, the
 * version number of the document the diagnostics are published for"), so a
 * server that never sends it conforms (`shape: absent`, cell `yes`), and so
 * does one that stamps some publishes and not others (`mixed`, #6279 F3). A
 * sent version names the document the set was computed for, so one thing
 * departs: a `lagging` send, whatever the shape.
 *
 * A send is `lagging` when the last publish in its window carries an older
 * version and no publish stamped with the sent version arrives later in the
 * capture (the #6222 FSAC `v1 []` after v2 bytes, never followed by a `v2`).
 * Arrival order alone is not the verdict: a slow server whose v1 answer lands
 * after the v2 send, and whose v2 answer lands later still, conforms. A send
 * whose window is empty is FIRST_PUBLISH's or REPUBLISH_ON_CHANGE's question,
 * not this rule's.
 */
export function classifyPublishVersion(
	rows,
	{ uri, capabilities, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		false,
		noDiagnostics,
	);
	if (missing) return missing;
	const publishes = windows.flatMap((w) => w.publishes);
	const versioned = publishes.filter((p) => p.version !== null).length;
	const answered = windows.filter((w) => w.publishes.length > 0);
	const lagging = answered.filter((w) => {
		const last = w.publishes.at(-1).version;
		if (last === null || last >= w.version) return false;
		return answersTo(w, publishes).length === 0;
	});
	const staleInWindow = windows.reduce(
		(n, w) =>
			n +
			w.publishes.filter((p) => p.version !== null && p.version < w.version)
				.length,
		0,
	);
	const shape =
		versioned === 0
			? "absent"
			: versioned < publishes.length
				? "mixed"
				: lagging.length > 0
					? "lagging"
					: "versioned";
	return {
		// #6279 F3: 3.18 makes `version` optional per publish, so `absent` and
		// `mixed` hold the rule; only a stamp naming another version departs.
		cell: lagging.length > 0 ? "no" : "yes",
		raw: {
			shape,
			publishes: publishes.length,
			versioned,
			answeredSends: answered.length,
			laggingSends: lagging.map((w) => ({
				sent: w.version,
				answeredAs: w.publishes.at(-1).version,
			})),
			staleInWindow,
		},
	};
}

/**
 * REPUBLISH_ON_CHANGE, as the rule's `expected` text in
 * `clients/lsp/spec-contract.ts` reads the specification: every change owes
 * a publish, also one whose result equals the last publish. Per didChange
 * the question is whether a publish answering it arrived (see `answersTo`).
 * didOpen windows are FIRST_PUBLISH's question and are only reported.
 *
 * A change nothing answered is `no` only when a later change was answered,
 * which shows the server was live and publishing (marksman: v2 silent, v3
 * answered). Otherwise the silence may be the capture's edge or a server that
 * answers through pull, so the change is listed under `unconfirmedSilent`. A
 * change followed only by version-less publishes from a server that stamps
 * versions is listed under `versionlessOnly`. Either reads `inconclusive`
 * unless a confirmed silence reads `no`; only every change answered reads
 * `yes`.
 *
 * The identical re-send (`resendVersion`) is RESEND_IDENTICAL_ANSWERED's
 * question, so it is left out of the changes here.
 *
 * `emptyOnClean` reads the answers to the send whose version is
 * `cleanVersion` (dirty to clean), and `cleanToClean` those to
 * `cleanAgainVersion` (clean to clean, the #6175 case; `probeSequence` names
 * both): `yes` an empty one, `nonempty` only non-empty ones, `silent` none
 * with the silence confirmed by a later answered change, and `unconfirmed`
 * none with nothing later answered (a departure is never read from it).
 */
// LSP 3.18 #textDocument_publishDiagnostics requires recomputation after a
// change but gives no deadline; an unconfirmed bounded silence stays unknown.
export function classifyRepublishOnChange(
	rows,
	{
		uri,
		capabilities,
		cleanVersion,
		cleanAgainVersion,
		resendVersion,
		noDiagnostics,
	},
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		true,
		noDiagnostics,
	);
	if (missing) return missing;
	// The re-send and every send after it (#6279 slice 2: the save, the burst
	// and the save-order change) are other rules' questions.
	const changes = windows.filter(
		(w) =>
			w.method === "textDocument/didChange" &&
			(resendVersion === undefined || w.version < resendVersion),
	);
	if (changes.length === 0)
		return { cell: "inconclusive", raw: { reason: "no didChange sent" } };
	const pull = isPullServer(capabilities, rows);
	const pullEvidence = pull ? readPullAnswers(windows) : null;
	const publishes = windows.flatMap((w) => w.publishes);
	const stamps = publishes.some((p) => p.version !== null);
	// Uncut on purpose, unlike `stepAnswers`: on a stamped server a publish
	// stamped v2 after the v3 send is a slow genuine v2 answer or a lagging
	// stamp, and the version cannot tell which. Cutting would read a slow
	// server's change as a confirmed silence (#6279 slice 2 review r2 Q1);
	// STALE and DOCUMENT_ANALYZED cut because the next step's text tells
	// the lagging set apart.
	const answersOf = (w) =>
		pullEvidence ? pullEvidence.answersOf(w) : answersTo(w, publishes);
	const unanswered = changes.filter((w) => answersOf(w).length === 0);
	const versionless = pull
		? []
		: unanswered.filter(
				(w) => stamps && w.publishes.some((p) => p.version === null),
			);
	const silent = unanswered.filter((w) => !versionless.includes(w));
	const confirmed = silent.filter(
		(w) =>
			(!pull || w.pulls.length > 0) &&
			changes.some(
				(later) => later.index > w.index && answersOf(later).length > 0,
			),
	);
	const answerKind = (version) => {
		const w = windows.find(
			(x) => version !== undefined && x.version === version,
		);
		if (!w) return null;
		const answers = answersOf(w);
		if (answers.some((p) => p.count === 0)) return "yes";
		if (answers.length > 0) return "nonempty";
		// #6279: a silence departs only once a later change is answered.
		return confirmed.includes(w) ? "silent" : "unconfirmed";
	};
	// #6279 slice 2 (silentQuietWindowMs): how long after its send the last
	// answer to a change arrived, the slowest change's.
	const latencies = changes
		.map((w) => answersOf(w).at(-1)?.t - w.t)
		.filter(Number.isFinite);
	if (pullEvidence?.rejected)
		return {
			cell: "inconclusive",
			raw: { reason: "malformed pull report, failed pull, or late pull reply" },
		};
	return {
		cell:
			confirmed.length > 0
				? "no"
				: unanswered.length > 0
					? "inconclusive"
					: "yes",
		raw: {
			// A pull server that also publishes may push only part of its
			// answer (rust-analyzer pushes cargo check, pulls the rest).
			...(pull ? { alsoPulls: true } : {}),
			changes: changes.length,
			publishesPerSend: windows.map((w) => ({
				method: w.method,
				version: w.version,
				publishes: w.publishes.length,
				pulls: w.pulls.length,
				answers: answersOf(w).length,
			})),
			silentAfter: confirmed.map((w) => w.version),
			unconfirmedSilent: silent
				.filter((w) => !confirmed.includes(w))
				.map((w) => w.version),
			versionlessOnly: versionless.map((w) => w.version),
			answerLatencyMs: latencies.length > 0 ? Math.max(...latencies) : null,
			emptyOnClean: answerKind(cleanVersion),
			cleanToClean: answerKind(cleanAgainVersion),
			...(confirmed.length === 0 && unanswered.length > 0
				? {
						reason:
							"unanswered changes lack a later answered change to confirm silence, or have only unversioned publishes",
					}
				: {}),
		},
	};
}

/**
 * LSP 3.18 #textDocument_publishDiagnostics supplies no answer deadline.
 * Unconfirmed silence stays inconclusive; it never certifies conformance.
 *
 * RESEND_IDENTICAL_ANSWERED (#6279): does a didChange that carries the bytes
 * the server already holds, with only the version moved, get a publish? The
 * `resendRecheck` trait decides whether the client re-sends a document and
 * then waits for that answer, so a wrong `yes` is a false clean.
 *
 * The re-send is the change with version `resendVersion`; the change before
 * it is the last real change, and the drain sits between the two.
 *
 * Answers are read as `answersTo` reads them. The cell is `yes` when the
 * re-send has an answer and `no` when it has none, both only once the last
 * change had an answer: that shows the server was live and publishing, and
 * on a server that stamps no version it shows a publish in the re-send's
 * window is not the last change's late answer. Otherwise it is
 * `inconclusive`. A server that answers the re-send stamped with an older
 * version reads `no`: the version it owes never came.
 */
export function classifyResendIdentical(
	rows,
	{ uri, capabilities, resendVersion, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		true,
		noDiagnostics,
	);
	if (missing) return missing;
	const at = windows.findIndex((w) => w.version === resendVersion);
	if (at < 0)
		return { cell: "inconclusive", raw: { reason: "no identical re-send" } };
	const preceding = windows
		.slice(0, at)
		.findLast((w) => w.method === "textDocument/didChange");
	if (!preceding)
		return { cell: "inconclusive", raw: { reason: "no preceding didChange" } };
	const pull = isPullServer(capabilities, rows);
	const pullEvidence = pull ? readPullAnswers(windows) : null;
	const publishes = windows.flatMap((w) => w.publishes);
	// #6279 slice 2: the bare didSave after the re-send saves the same
	// version, and a publish after it may be the save's own (a rescan).
	const save = windows.slice(at + 1).find((w) => w.method === DID_SAVE);
	const answers = pullEvidence
		? pullEvidence.answersOf(windows[at])
		: answersTo(windows[at], publishes).filter(
				(p) => save === undefined || p.index < save.index,
			);
	const lastAnswered = pullEvidence
		? pullEvidence.answersOf(preceding).length > 0
		: answersTo(preceding, publishes).length > 0;
	if (pullEvidence?.rejected)
		return {
			cell: "inconclusive",
			raw: { reason: "malformed pull report, failed pull, or late pull reply" },
		};
	const raw = {
		sent: resendVersion,
		answers: pull && windows[at].pulls.length === 0 ? null : answers.length,
		lastAnswered,
	};
	if (!lastAnswered || (pull && windows[at].pulls.length === 0))
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason:
					answers.length > 0
						? "the preceding change was not answered; the re-send answer cannot be attributed"
						: "the preceding change was not answered or the re-send was not measured; resend silence cannot be attributed",
			},
		};
	return { cell: answers.length > 0 ? "yes" : "no", raw };
}

/** The last answer to the change or open whose version is `version`. */
function settledAnswer(windows, publishes, version) {
	if (version === undefined) return undefined;
	const w = windows.find((x) => x.method !== DID_SAVE && x.version === version);
	return w ? answersTo(w, publishes).at(-1) : undefined;
}

/**
 * The last text of `probeSequence` is the seed plus a comment, so its answer
 * is the seed's findings again; it is the text just before the re-send.
 */
const seedAgainVersion = (resendVersion) =>
	resendVersion === undefined ? undefined : resendVersion - 1;

/**
 * FIRST_PUBLISH (#6279 slice 2), pi-lens policy: the first publish after
 * didOpen is the answer for the opened content. Read off the answers to
 * didOpen v1 (`answersTo`) and the settled answer to the last text, the seed
 * plus a comment (`seedAgain`), whose count is the seed's.
 *
 * Only the answers before the next change count: a publish stamped v1 after
 * a change is a lagging stamp, PUBLISH_VERSION's question (the #6222 E log).
 *
 * `no`: a later answer to v1 carries another set (the first was partial or
 * provisional), or the first is empty and the seed-again answer is not (an
 * indexing server's empty first publish, #3310). `yes`: neither, with a
 * non-empty first or an empty seed-again answer to compare against.
 * `inconclusive`: no answer to v1, or an empty first with nothing to judge it
 * by. A non-empty first is never compared with the seed-again count: the
 * comment the edit adds is itself a finding on some servers (docker's
 * `[7,0]` in tool-smoke run 49848293687).
 */
export function classifyFirstPublish(
	rows,
	{ uri, capabilities, resendVersion, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		false,
		noDiagnostics,
	);
	if (missing) return missing;
	const open = windows.find((w) => w.method === "textDocument/didOpen");
	const publishes = windows.flatMap((w) => w.publishes);
	// A save saves v1 itself (the #6222 logs send one with didOpen).
	const answers = open ? stepAnswers(open, windows, publishes) : [];
	if (answers.length === 0)
		return { cell: "inconclusive", raw: { reason: "no answer to didOpen" } };
	const first = answers[0];
	const again = settledAnswer(
		windows,
		publishes,
		seedAgainVersion(resendVersion),
	);
	const raw = {
		answers: answers.length,
		first: first.count,
		settled: answers.at(-1).count,
		seedAgain: again?.count ?? null,
	};
	const firstIsAnswer = answers.some((p) => setKey(p) !== setKey(first))
		? false
		: first.count > 0
			? true
			: again
				? again.count === 0
				: null;
	return {
		cell:
			firstIsAnswer === null ? "inconclusive" : firstIsAnswer ? "yes" : "no",
		raw: { ...raw, firstIsAnswer },
	};
}

/**
 * The order of a documentSymbol reply against the first publish after the
 * send `w`, when the driver asked for symbols right after it (the
 * `diagnosticsFence` measurement, #3484): `reply-first`, `publish-first`, or
 * null when either is missing.
 */
function replyOrder(rows, w, uri) {
	const request = rows.findIndex(
		(r, i) =>
			i > w.index &&
			r.dir === "send" &&
			r.kind === "request" &&
			r.method === "textDocument/documentSymbol" &&
			r.uri === uri,
	);
	if (request < 0) return null;
	const reply = rows.findIndex(
		(r, i) =>
			i > request &&
			r.dir === "recv" &&
			r.kind === "response" &&
			r.id === rows[request].id,
	);
	const publish = w.publishes[0]?.index;
	if (reply < 0 || publish === undefined) return null;
	return reply < publish ? "reply-first" : "publish-first";
}

/**
 * What the reply-first fence would do with the window (#6279 slice 2): it
 * drops every version-less publish before the documentSymbol reply. `no`
 * when a fresh publish (not stale) came before the reply, the answer the
 * fence would drop (docker-langserver's shape), or a stale one came after
 * it, the older analysis the released fence lets through (prisma and
 * tinymist, review r1; client.ts names it the FenceAsyncServer case);
 * `yes` when only stale ones came before and a fresh one after; null
 * without a reply.
 */
function fenceHolds(rows, w, uri, isStale) {
	const request = rows.findIndex(
		(r, i) =>
			i > w.index &&
			r.dir === "send" &&
			r.kind === "request" &&
			r.method === "textDocument/documentSymbol" &&
			r.uri === uri,
	);
	if (request < 0) return null;
	const reply = rows.findIndex(
		(r, i) =>
			i > request &&
			r.dir === "recv" &&
			r.kind === "response" &&
			r.id === rows[request].id,
	);
	if (reply < 0) return null;
	const before = w.publishes.filter((p) => p.index < reply);
	const after = w.publishes.filter((p) => p.index > reply);
	if (before.some((p) => !isStale(p)) || after.some(isStale)) return false;
	return after.length > 0 ? true : null;
}

/**
 * LSP 3.18 #textDocument_didChange binds versions to changed content.
 * Without distinguishable seed/clean answers, staleness cannot be judged.
 *
 * STALE_AFTER_BURST (#6279 slice 2): after the seed (`burst.older`) and the
 * clean text (`burst.newer`) are sent in one tick, no publish the client
 * reads as the newer version carries the seed's findings. The publishes read
 * as the newer version are its answers (`stepAnswers`, cut at the
 * save-order change): stamped with it, or, from a server that stamps none,
 * every publish in its window, which the client cannot tell from the newer
 * answer.
 *
 * The references are where each text left the document: the last publish in
 * the window of v1 and of the seed-again change (the seed's findings), and in
 * the window of `cleanVersion` (the clean text's), version-less or not. lua
 * stamps the clean change with a seed finding and clears it with a
 * version-less empty publish a millisecond later, so its stamped answer is
 * no reference. A seed start is a diagnostic start in a seed reference and
 * not in the clean one. An answer is stale when it is not empty and every
 * start it carries is a seed start: part or all of the older content's
 * findings, read as the newer version's. `no`: a stale answer. `yes`:
 * answered, and none is stale. `inconclusive`: no burst (no clean text), no
 * answer, no seed start to tell the texts apart by, or a stale answer the
 * clean change sent alone also got stamped with its version (`cleanAlone`,
 * the control: lua answers the clean text that way at v2 too).
 *
 * A server that stamps no version cannot stamp the older content as the
 * newer version, and its answer to the older change lands in the newer
 * window in order (docker, toml, zig, fish, prisma and tinymist in tool-smoke
 * run 49940379817). Its cell reads the settled publish alone: `no` only when
 * the window ends on the older findings.
 *
 * `fence` holds what `diagnosticsFence` reads on such a server: every stale
 * publish in the window, the ones the fence drops, and the order of the
 * documentSymbol reply the driver asked for after the newer send.
 */
export function classifyStaleAfterBurst(
	rows,
	{ uri, capabilities, burst, cleanVersion, resendVersion, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		true,
		noDiagnostics,
	);
	if (missing) return missing;
	if (!burst)
		return {
			cell: "inconclusive",
			raw: { reason: "no burst sent: the fixture has no clean text" },
		};
	const newer = windows.find(
		(w) => w.method === "textDocument/didChange" && w.version === burst.newer,
	);
	if (!newer)
		return { cell: "inconclusive", raw: { reason: "no burst in the log" } };
	const pull = isPullServer(capabilities, rows);
	const pullEvidence = pull ? readPullAnswers(windows) : null;
	const publishes = windows.flatMap((w) => w.publishes);
	const left = (version) => {
		const w = windows.find(
			(x) => x.method !== DID_SAVE && x.version === version,
		);
		return pullEvidence
			? pullEvidence.answersOf(w).at(-1)
			: w?.publishes.at(-1);
	};
	const starts = (p) => (p?.ranges ?? []).map((r) => JSON.stringify(r));
	const clean = left(cleanVersion);
	const cleanStarts = new Set(starts(clean));
	const seedStarts = new Set(
		[left(1), left(seedAgainVersion(resendVersion))]
			.flatMap(starts)
			.filter((s) => !cleanStarts.has(s)),
	);
	const stamped = publishes.some((p) => p.version !== null);
	const answers = pullEvidence
		? pullEvidence.answersOf(newer)
		: stepAnswers(newer, windows, publishes);
	const seedKeys = new Set(
		[left(1), left(seedAgainVersion(resendVersion))]
			.filter((p) => p && setKey(p) !== (clean && setKey(clean)))
			.map(setKey),
	);
	const isStale = (p) =>
		p.count > 0 &&
		(pull
			? seedKeys.has(setKey(p))
			: starts(p).every((s) => seedStarts.has(s)));
	const inWindow = answers.filter(isStale).length;
	// The control (review r1 F2): the clean change sent alone. A stale-shaped
	// answer stamped with its own version there too (lua's [4,0] at v2 and
	// at v7) is how the server answers that text, not the burst's doing.
	const cleanSent = windows.find(
		(w) => w.method !== DID_SAVE && w.version === cleanVersion,
	);
	const cleanAlone = pullEvidence
		? cleanSent
			? pullEvidence.answersOf(cleanSent).filter(isStale).length
			: 0
		: stamped && cleanSent
			? stepAnswers(cleanSent, windows, publishes).filter(isStale).length
			: 0;
	const stale = pull
		? inWindow
		: stamped
			? inWindow
			: answers.length > 0 && isStale(answers.at(-1))
				? 1
				: 0;
	const raw = {
		stamped,
		answers: answers.length,
		stale,
		clean: clean?.count ?? null,
		cleanAlone,
		fence: pull
			? { stale: inWindow, replyOrder: null, holds: null }
			: {
					stale: inWindow,
					replyOrder: replyOrder(rows, newer, uri),
					// Review r1 F4: with no clean answer or no seed start, nothing
					// tells a stale publish from a fresh one.
					holds:
						stamped || !clean || seedStarts.size === 0
							? null
							: fenceHolds(rows, newer, uri, isStale),
				},
	};
	if (pullEvidence?.rejected)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "malformed pull report, failed pull, or late pull reply",
			},
		};
	if (!clean)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "the clean change got no answer to compare against",
			},
		};
	if (pull ? seedKeys.size === 0 : seedStarts.size === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no seed start that the clean text lacks" },
		};
	if (stale > 0 && cleanAlone > 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "the clean change sent alone got the same stale-shaped answer",
			},
		};
	if (stale > 0) return { cell: "no", raw };
	if (pull && answers.some((p) => setKey(p) !== setKey(clean)))
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "burst set matches neither validated seed nor clean control",
			},
		};
	return {
		cell: answers.length > 0 ? "yes" : "inconclusive",
		raw:
			answers.length > 0 ? raw : { ...raw, reason: "the burst got no answer" },
	};
}

/**
 * LSP 3.18 #textDocument_didSave defines a notification, not an answer
 * deadline or a prohibition on recomputing diagnostics. This policy needs
 * observed publishes; missing evidence stays inconclusive.
 *
 * SAVE_CHANGES_ANSWER (#6279 slice 2), pi-lens policy: the answer for synced
 * content does not wait for didSave, and a save adds no new content. Read at
 * the first didSave, which the driver sends bare after the re-send: was the
 * seed-again change answered before it (`changeAnswered`), and how many
 * publishes the save's own window holds (`savePublishes`).
 *
 * `no`: the change went unanswered and the save was answered (the answer
 * waited for the save, fallow's shape), or the change was answered and the
 * save published again (opengrep's rescan). `yes`: the change answered, the
 * save window silent, and a later window answered, which shows the server
 * was live after the save. `inconclusive` otherwise. A late answer to the
 * re-send lands in the save's window too; the re-send gets a full wait first.
 *
 * A pull server answers a change through the probe's diagnostic pull after
 * each change; `changeAnswered` reads that pull's report, and a save-window
 * pull repeating the last pre-save report is a refresh repull, not a
 * save-added answer.
 */
export function classifySaveChangesAnswer(
	rows,
	{ uri, capabilities, resendVersion, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		true,
		noDiagnostics,
	);
	if (missing) return missing;
	const at = windows.findIndex((w) => w.method === DID_SAVE);
	if (at < 0)
		return { cell: "inconclusive", raw: { reason: "no didSave sent" } };
	const pull = isPullServer(capabilities, rows);
	const pullEvidence = pull ? readPullAnswers(windows) : null;
	if (pull) {
		const changeWindow = windows.find(
			(x) =>
				x.method !== DID_SAVE && x.version === seedAgainVersion(resendVersion),
		);
		if (!changeWindow || changeWindow.pulls.length === 0)
			return {
				cell: "inconclusive",
				raw: {
					changeAnswered: null,
					savePublishes: 0,
					confirmed: false,
					reason:
						"pull server: the change was not measured through a diagnostic pull",
				},
			};
		if (pullEvidence.rejected)
			return {
				cell: "inconclusive",
				raw: {
					changeAnswered: null,
					savePublishes: 0,
					confirmed: false,
					reason:
						"pull server: a pull report is malformed, failed, or its reply is late",
				},
			};
		const seedAgain = seedAgainVersion(resendVersion);
		const sameBytesVersions = new Set(
			[seedAgain, resendVersion].filter((v) => v !== undefined),
		);
		const resendWindow = windows
			.slice(0, at)
			.find((x) => x.method !== DID_SAVE && x.version === resendVersion);
		const changeAnswered =
			pullEvidence.answersOf(changeWindow).length > 0 ||
			(resendWindow !== undefined &&
				pullEvidence.answersOf(resendWindow).length > 0);
		const savedVersion = windows[at].version;
		const selectedBaseline = windows
			.slice(0, at)
			.filter((w) => w.method !== DID_SAVE && sameBytesVersions.has(w.version))
			.flatMap((w) => pullEvidence.answersOf(w))
			.at(-1);
		const saveAnswers = pullEvidence.answersOf(windows[at]);
		if (
			saveAnswers.length === 0 ||
			saveAnswers.length !== windows[at].pulls.length
		)
			return {
				cell: "inconclusive",
				raw: {
					reason:
						"pull server: every save pull must answer with a valid report",
				},
			};
		if (!sameBytesVersions.has(savedVersion))
			return {
				cell: "inconclusive",
				raw: {
					reason:
						"pull server: didSave did not follow a known same-bytes change",
				},
			};
		if (!selectedBaseline)
			return {
				cell: "inconclusive",
				raw: {
					reason:
						"pull server: no validated same-bytes pull report before didSave",
				},
			};
		const lastPreSave = selectedBaseline;
		const savePublishes = pullEvidence
			.answersOf(windows[at])
			.filter((answer) => setKey(answer) !== setKey(lastPreSave)).length;
		const confirmed = windows
			.slice(at + 1)
			.some((w) => pullEvidence.answersOf(w).length > 0);
		const raw = {
			changeAnswered,
			savePublishes,
			confirmed,
			pulls: changeWindow.pulls.length,
			saveText: rows[windows[at].index].saveText ?? null,
		};
		if (savePublishes > 0) return { cell: "no", raw };
		if (changeAnswered && confirmed) return { cell: "yes", raw };
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: changeAnswered
					? "no later pull confirms the server remained live after didSave"
					: "the preceding change pull was not answered",
			},
		};
	}
	const publishes = windows.flatMap((w) => w.publishes);
	const answered =
		settledAnswer(windows, publishes, seedAgainVersion(resendVersion)) !==
		undefined;
	const changeAnswered = answered;
	const savePublishes = windows[at].publishes.length;
	const confirmed = windows.slice(at + 1).some((w) => w.publishes.length > 0);
	const raw = {
		changeAnswered,
		savePublishes,
		confirmed,
		saveText: rows[windows[at].index].saveText ?? null,
	};
	if (savePublishes > 0) return { cell: "no", raw };
	if (changeAnswered && confirmed) return { cell: "yes", raw };
	return {
		cell: "inconclusive",
		raw: {
			...raw,
			reason: changeAnswered
				? "no later publish confirms the server remained live after didSave"
				: "neither the preceding change nor didSave produced a publish",
		},
	};
}

/**
 * SAVE_AFTER_CHANGE_ORDER (#6279 slice 2): a server handles a didSave after
 * every didChange sent ahead of it. The driver sends the last text as a
 * ranged change from the burst's sent text (`wholeRange`) and a didSave in
 * the same tick (`saveOrderVersion`), only to an incremental server: a
 * server that handles the save first applies the range to the saved text a
 * second time
 * (#6218, fsautocomplete 0.87.0), so its answer is not the one the same text
 * got as the seed-again change.
 *
 * The answers are the publishes stamped with the change's version or, from a
 * server that stamps none, the save's window. `yes`: the settled answer
 * carries the seed-again set. `no`: other starts. `n/a`: a server without
 * incremental sync, which takes no ranged change. `inconclusive`: no clean
 * text, no answer, no seed-again answer to compare with, or the same starts
 * counted another number of times (`sameStarts`, a duplicate report).
 */
export function classifySaveAfterChangeOrder(
	rows,
	{ uri, capabilities, saveOrderVersion, resendVersion, noDiagnostics },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(
		windows,
		rows,
		capabilities,
		false,
		noDiagnostics,
	);
	if (missing) return missing;
	const sync = syncKind(capabilities);
	if (saveKind(capabilities) === "none")
		return {
			cell: "n/a",
			raw: { reason: "server declared textDocumentSync.save none" },
		};
	if (sync !== "incremental")
		return {
			cell: "n/a",
			raw: { reason: `${sync} sync takes no ranged change` },
		};
	if (saveOrderVersion === undefined)
		return {
			cell: "inconclusive",
			raw: { reason: "no save-order change: the fixture has no clean text" },
		};
	const at = windows.findIndex(
		(w) =>
			w.method === "textDocument/didChange" && w.version === saveOrderVersion,
	);
	if (at < 0)
		return {
			cell: "inconclusive",
			raw: { reason: "no save-order change in the log" },
		};
	const save = windows[at + 1];
	if (save?.method !== DID_SAVE)
		return {
			cell: "inconclusive",
			raw: { reason: "no didSave after the save-order change" },
		};
	const publishes = windows.flatMap((w) => w.publishes);
	const answers = publishes.some((p) => p.version !== null)
		? publishes.filter(
				(p) => p.index > windows[at].index && p.version === saveOrderVersion,
			)
		: save.publishes;
	// The seed-again change's answer, or, from a server silent on changes
	// (rust-analyzer pushes on save), the bare save's: the same text.
	const expected =
		settledAnswer(windows, publishes, seedAgainVersion(resendVersion)) ??
		windows.find((w) => w.method === DID_SAVE)?.publishes.at(-1);
	const settled = answers.at(-1);
	const raw = {
		answers: answers.length,
		expected: expected?.count ?? null,
		settled: settled?.count ?? null,
	};
	if (!expected || !settled) return { cell: "inconclusive", raw };
	const sameSet = setKey(settled) === setKey(expected);
	if (sameSet) return { cell: "yes", raw: { ...raw, sameSet } };
	// Review r1 F3: the same starts, only counted another number of times
	// (expert's [3,4] then [3,4],[3,4]), is a duplicate report. A save
	// handled before the change applies the range to the wrong text, which
	// gives other starts.
	const distinct = (p) =>
		JSON.stringify(
			[...new Set(p.ranges.map(String))].sort((a, b) =>
				String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
			),
		);
	const sameStarts = distinct(settled) === distinct(expected);
	// r3 V1: a duplicate judges no set, so `sameSet` carries nothing for the
	// didSaveOvertakesChange subject to read.
	return {
		cell: sameStarts ? "inconclusive" : "no",
		raw: { ...raw, sameSet: sameStarts ? null : sameSet, sameStarts },
	};
}

/**
 * RULES_REFRESHED (#6279 slice 2), pi-lens policy for opengrep's
 * `semgrep/rulesRefreshed`: an empty publish before the notice is not an
 * answer. `notice` counts the document's publishes before it (`emptyBefore`,
 * `findingsBefore`) and after it (`after`).
 *
 * `no`: a publish with findings came before the notice, so the server scanned
 * with rules before it said they loaded and an empty set then may be an
 * answer too. `yes`: none did, and either nothing came before the notice or a
 * publish followed it. `n/a`: no notice. `inconclusive`: only empty
 * publishes before it and none after, or no publish at all.
 */
export function classifyRulesRefreshed(rows, { uri }) {
	const at = rows.findIndex(
		(r) => r.dir === "recv" && r.method === "semgrep/rulesRefreshed",
	);
	if (at < 0)
		return {
			cell: "n/a",
			raw: { reason: "the server sent no semgrep/rulesRefreshed" },
		};
	const publishes = sendWindows(rows, uri).flatMap((w) => w.publishes);
	const before = publishes.filter((p) => p.index < at);
	const notice = {
		emptyBefore: before.filter((p) => p.count === 0).length,
		findingsBefore: before.filter((p) => p.count > 0).length,
		after: publishes.length - before.length,
	};
	if (notice.findingsBefore > 0) return { cell: "no", raw: { notice } };
	const unsettled =
		publishes.length === 0 || (notice.emptyBefore > 0 && notice.after === 0);
	return { cell: unsettled ? "inconclusive" : "yes", raw: { notice } };
}

/**
 * DOCUMENT_ANALYZED (#6279 slice 2), pi-lens policy for fsautocomplete's
 * `fsharp/documentAnalyzed` ({ textDocument: { uri, version } }): the
 * notice says the server finished with that version, so an empty publish for
 * it before the notice is not an answer. Per notice, the answers to its
 * version (`stepAnswers`, cut at the next change) before and after it.
 *
 * `no`: a publish stamped with a noticed version arrived after the notice
 * with a set other than the last one before it (`lateAfterNotice`): the
 * notice did not mean finished. `yes`: notices, and none of that. `held`
 * counts the versions whose empty publish before the notice was followed by
 * findings, the case the hold exists for. `n/a`: no notice.
 * `inconclusive`: no notice with an integer version and a publish stamped
 * with it (`judged`, review r1 F6).
 */
export function classifyDocumentAnalyzed(rows, { uri }) {
	const notices = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" &&
			r.method === "fsharp/documentAnalyzed" &&
			r.uri === uri,
	);
	if (notices.length === 0)
		return {
			cell: "n/a",
			raw: { reason: "the server sent no fsharp/documentAnalyzed" },
		};
	const windows = sendWindows(rows, uri);
	const publishes = windows.flatMap((w) => w.publishes);
	const lateAfterNotice = [];
	let held = 0;
	let judged = 0;
	for (const [index, notice] of notices) {
		// The noticed version's own answers, cut at the next change (F1).
		const sent = windows.find(
			(w) => w.method !== DID_SAVE && w.version === notice.version,
		);
		const stamped = (sent ? stepAnswers(sent, windows, publishes) : []).filter(
			(p) => p.version === notice.version,
		);
		// Review r1 F6: a notice judges something only with an integer
		// version and a publish stamped with it.
		if (Number.isInteger(notice.version) && stamped.length > 0) judged += 1;
		const before = stamped.filter((p) => p.index < index);
		const last = before.at(-1);
		if (before.some((p) => p.count === 0) && last && last.count > 0) held += 1;
		const late = stamped.some(
			(p) => p.index > index && (!last || setKey(p) !== setKey(last)),
		);
		if (late) lateAfterNotice.push(notice.version);
	}
	return {
		cell:
			lateAfterNotice.length > 0 ? "no" : judged > 0 ? "yes" : "inconclusive",
		raw: {
			analyzed: {
				notices: notices.length,
				judged,
				held,
				lateAfterNotice,
			},
		},
	};
}

/**
 * WORKDONE_PROGRESS_READY (#6279 slice 2), pi-lens policy: analysis reported
 * through work-done progress is finished when its `end` arrives. Per send on
 * the document, the `$/progress` tokens begun after it and before the next
 * send, against the publishes in its window.
 *
 * `no`: a publish arrived after every token begun since the send had ended,
 * with a set other than the last publish before (`late`): the end did not
 * mean finished. `yes`: a cycle bracketed at least one send, every token
 * it began ended, and nothing was late. `n/a`: the client did not advertise `window.workDoneProgress` (it
 * does only for a server whose strategy sets `workDoneProgress`), or the
 * server sent no progress. `early` counts the windows whose first publish
 * came before the first begin and was followed by another set, the case
 * `progressBeginGraceMs` holds an empty answer for; `beginDelayMs` is the
 * longest wait from a send to its first begin.
 */
export function classifyWorkDoneProgress(rows, { uri }) {
	const init = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	if (init?.declares?.workDoneProgress !== true)
		return {
			cell: "n/a",
			raw: { reason: "the client did not advertise window.workDoneProgress" },
		};
	if (!rows.some((r) => r.dir === "recv" && r.progress))
		return { cell: "n/a", raw: { reason: "the server sent no $/progress" } };
	const windows = sendWindows(rows, uri);
	const close = rows.findIndex(
		(r) =>
			r.dir === "send" && r.uri === uri && r.method === "textDocument/didClose",
	);
	const late = [];
	let early = 0;
	let beginDelayMs = null;
	// Review r1 F6, r2 V2: a cycle counts only once each begin in it has the
	// `end` that follows it for the same token. rust-analyzer reuses its
	// flycheck token every cycle, so an end from an earlier cycle answers
	// nothing; a begin never ended, or ended under another kind, is no cycle.
	const endedBegins = new Set();
	const open = new Map();
	for (const [i, r] of rows.entries()) {
		if (r.dir !== "recv" || !r.progress) continue;
		const { token, kind } = r.progress;
		if (kind === "begin") open.set(token, i);
		else if (kind === "end" && open.has(token))
			endedBegins.add(open.get(token));
	}
	const beginsPerWindow = [];
	for (const [k, w] of windows.entries()) {
		const bound = windows[k + 1]?.index ?? (close < 0 ? rows.length : close);
		const begun = new Set();
		const begins = [];
		beginsPerWindow.push(begins);
		const active = new Set();
		let ended = false;
		let previous;
		let beforeBegin;
		for (let i = w.index + 1; i < bound; i += 1) {
			const r = rows[i];
			if (r.dir === "recv" && r.progress) {
				const { token, kind } = r.progress;
				if (kind === "begin") {
					if (begun.size === 0)
						beginDelayMs = Math.max(beginDelayMs ?? 0, r.t - w.t);
					begun.add(token);
					begins.push(i);
					active.add(token);
				} else if (kind === "end" && active.delete(token) && active.size === 0)
					ended = true;
				continue;
			}
			const p = w.publishes.find((x) => x.index === i);
			if (!p) continue;
			if (begun.size === 0) beforeBegin ??= p;
			else if (beforeBegin && setKey(p) !== setKey(beforeBegin)) {
				early += 1;
				beforeBegin = undefined;
			}
			if (
				ended &&
				active.size === 0 &&
				(!previous || setKey(p) !== setKey(previous))
			)
				late.push(w.version ?? w.method);
			previous = p;
		}
	}
	const cycles = beginsPerWindow.filter(
		(begins) =>
			begins.length > 0 && begins.every((index) => endedBegins.has(index)),
	).length;
	const raw = { cycles, late, early, beginDelayMs };
	if (late.length > 0) return { cell: "no", raw };
	return { cell: cycles > 0 ? "yes" : "inconclusive", raw };
}

/**
 * #6247 slice 3: the edit commands the driver knows how to run, one per
 * server, with the document it opens for the command and the arguments it
 * passes. A command's arguments are the server's own (`ExecuteCommandParams`
 * leaves them opaque), so each entry is measured, not derived:
 * typescript-language-server 5.3.0 answers `_typescript.organizeImports` on
 * a file path with a `workspace/applyEdit` that drops the unused import. A
 * server that advertises none of these reads `n/a` on the edit rules.
 */
export const EDIT_COMMAND_PROBES = [
	{
		command: "_typescript.organizeImports",
		file: "edit-probe.ts",
		languageId: "typescript",
		text: 'import { unused } from "./edit-probe-a";\nimport { used } from "./edit-probe-b";\nexport const value = used;\n',
		args: (filePath) => [filePath],
	},
];

/** The first edit command probe whose command the server advertised. */
export function editCommandProbe(advertised) {
	return EDIT_COMMAND_PROBES.find((p) => advertised.includes(p.command));
}

/**
 * #6276 r1 C5: the cell when the server sent no `workspace/applyEdit`. An
 * edit command that timed out, was rejected or did not execute measured
 * nothing, so it reads inconclusive with its outcome; an executed command
 * that sent no edit, or no command run at all, reads n/a with the reason.
 */
function noApplyEdit(editProbe) {
	if (editProbe && editProbe.outcome !== "executed")
		return {
			cell: "inconclusive",
			raw: {
				reason: `edit command ${editProbe.command}: ${editProbe.outcome}`,
			},
		};
	return {
		cell: "n/a",
		raw: {
			reason: editProbe
				? `edit command ${editProbe.command} sent no workspace/applyEdit`
				: "no edit command probe ran",
		},
	};
}

/** The client's answer to one `workspace/applyEdit` request, if logged. */
function answerTo(rows, request) {
	return rows.find(
		(r) =>
			r.dir === "send" &&
			r.kind === "response" &&
			r.id === request.id &&
			r.answer !== undefined,
	)?.answer;
}

/** Every `workspace/applyEdit` request the server sent. */
function applyEditRequests(rows) {
	return rows.filter(
		(r) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "workspace/applyEdit",
	);
}

/**
 * WORKSPACE_EDIT_SHAPE, the server's half: every edit the server sent with
 * `workspace/applyEdit` carries `changes` or `documentChanges`, not both
 * ("The edit should either provide changes or documentChanges"). `no` names
 * the count of edits that carried both; `n/a` means the server sent no edit,
 * or only edits with neither container, which say nothing about the rule
 * (#6276 r1 C7). The client's half (it applies
 * `documentChanges` and ignores `changes`) is tested against the real
 * handler in `tests/clients/lsp/integration.test.ts`.
 */
export function classifyWorkspaceEditShape(rows, ctx = {}) {
	const requests = applyEditRequests(rows);
	if (requests.length === 0) return noApplyEdit(ctx.editProbe);
	const shapes = {};
	for (const r of requests) {
		const shape = r.edit?.shape ?? "none";
		shapes[shape] = (shapes[shape] ?? 0) + 1;
	}
	if (shapes.both) return { cell: "no", raw: { shapes } };
	return {
		cell: shapes.none === requests.length ? "n/a" : "yes",
		raw: { shapes },
	};
}

/**
 * APPLY_EDIT_ANSWER, read off one server's wire: the client declared
 * `workspace.applyEdit` at initialize, and every `workspace/applyEdit` the
 * server sent got an answer whose `applied` is a boolean, with a
 * `failureReason` when it is false. `inconclusive` when a request has no
 * answer in the log; `n/a` when the server sent none.
 */
export function classifyApplyEditAnswer(rows, ctx = {}) {
	const requests = applyEditRequests(rows);
	if (requests.length === 0) return noApplyEdit(ctx.editProbe);
	const init = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	if (init?.declares?.applyEdit !== true)
		return {
			cell: "no",
			raw: { reason: "the client did not declare workspace.applyEdit" },
		};
	const answers = requests.map((req) => answerTo(rows, req));
	const malformed = answers.filter(
		(a) =>
			a !== undefined &&
			(typeof a.applied !== "boolean" || (!a.applied && !a.reason)),
	).length;
	const unanswered = answers.filter((a) => a === undefined).length;
	const applied = answers.filter((a) => a?.applied === true).length;
	const raw = { requests: requests.length, applied, unanswered, malformed };
	if (malformed > 0) return { cell: "no", raw };
	if (unanswered > 0) return { cell: "inconclusive", raw };
	return { cell: "yes", raw };
}

/**
 * RESOURCE_OPERATION_ORDER, the client's act read off one server's wire:
 * every `workspace/applyEdit` whose `documentChanges` carry a create, rename
 * or delete got an answer, and a refusal that names a change names one the
 * edit holds. Under the declared `abort`, that index is where the ordered
 * apply stopped. The order itself is on disk, not on the wire: the
 * real-handler tests in `tests/clients/lsp/integration.test.ts` pin it.
 * `n/a` when no edit carried a resource operation (no server the nightly
 * drives sends one today), `inconclusive` when an answer is missing, `no`
 * when a `failedChange` falls outside its edit.
 */
export function classifyResourceOperationOrder(rows, ctx = {}) {
	const requests = applyEditRequests(rows);
	if (requests.length === 0) return noApplyEdit(ctx.editProbe);
	const ordered = requests.filter((r) => (r.edit?.resourceOps ?? 0) > 0);
	if (ordered.length === 0)
		return {
			cell: "n/a",
			raw: {
				reason: "no workspace/applyEdit carried a resource operation",
			},
		};
	let applied = 0;
	let unanswered = 0;
	let misplaced = 0;
	for (const request of ordered) {
		const answer = answerTo(rows, request);
		if (answer === undefined) unanswered += 1;
		else if (answer.applied === true) applied += 1;
		else if (
			answer.failedChange !== undefined &&
			!(answer.failedChange >= 0 && answer.failedChange < request.edit.entries)
		)
			misplaced += 1;
	}
	const raw = { requests: ordered.length, applied, unanswered, misplaced };
	if (misplaced > 0) return { cell: "no", raw };
	if (unanswered > 0) return { cell: "inconclusive", raw };
	return { cell: "yes", raw };
}

/** The client's `initialize` request row, or undefined. */
function initializeRequest(rows) {
	return rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
}

/** A client request or notification (not a response to the server). */
const clientSend = (r) =>
	r.dir === "send" && (r.kind === "request" || r.kind === "notification");

/** The first response the server sent to request `id` after row `from`. */
function responseTo(rows, id, from) {
	return rows.find(
		(r, i) =>
			i > from && r.dir === "recv" && r.kind === "response" && r.id === id,
	);
}

/** Request ids the driver's CANCEL_REQUEST probe cancelled; shape probes skip them. */
function cancelledRequestIds(rows) {
	const ids = new Set();
	for (const r of rows)
		if (
			clientSend(r) &&
			r.method === "$/cancelRequest" &&
			r.cancels !== undefined
		)
			ids.add(r.cancels);
	return ids;
}

/**
 * INITIALIZED_ONCE (#6279 slice 3), the client's act on the real spawn path
 * (the driver sends nothing before it): `initialized` goes once, after a
 * successful `initialize` reply (one carrying a `result`) and before any
 * other client request or notification. The client's answers to requests the
 * server sent meanwhile are responses, which the rule does not count.
 *
 * `no`: no `initialized`, more than one, one before the reply, or another
 * request or notification sent before it (`sendsBefore`). `inconclusive`:
 * no `initialize` request, no reply, or a reply without a `result` (an error
 * reply).
 */
export function classifyInitializedOnce(rows) {
	const request = initializeRequest(rows);
	if (!request)
		return { cell: "inconclusive", raw: { reason: "no initialize request" } };
	const at = rows.indexOf(request);
	const replyRow = responseTo(rows, request.id, at);
	if (!replyRow)
		return { cell: "inconclusive", raw: { reason: "no initialize reply" } };
	if (!replyRow.result)
		return {
			cell: "inconclusive",
			raw: {
				reason: "initialize reply had no result",
				...(replyRow.errorCode !== undefined
					? { errorCode: replyRow.errorCode }
					: {}),
			},
		};
	const reply = rows.indexOf(replyRow);
	const sent = [...rows.entries()]
		.filter(([, r]) => clientSend(r) && r.method === "initialized")
		.map(([i]) => i);
	const first = sent[0] ?? rows.length;
	const sendsBefore = rows
		.filter((r, i) => i > at && i < first && clientSend(r))
		.map((r) => r.method);
	const raw = {
		initialized: sent.length,
		beforeReply: sent.some((i) => i < reply),
		sendsBefore,
	};
	const once = sent.length === 1 && !raw.beforeReply;
	return { cell: once && sendsBefore.length === 0 ? "yes" : "no", raw };
}

/**
 * SHUTDOWN_THEN_EXIT (#6279 slice 3), the client's act: the driver ends each
 * server with the client's graceful shutdown. `shutdown` first, `exit` after
 * its response, and no other request or notification after `shutdown`.
 *
 * `no`: `exit` sent before a received shutdown response, more than one
 * `exit`, or another send after `shutdown` (`sendsAfter`). `inconclusive`:
 * no `shutdown` or no `exit` in the log (a server cut by its bound is shut
 * down fast, with neither), or the server never answered `shutdown` while
 * the client sent one `exit` and nothing else after `shutdown`.
 */
export function classifyShutdownThenExit(rows) {
	const at = rows.findIndex(
		(r) => clientSend(r) && r.kind === "request" && r.method === "shutdown",
	);
	if (at < 0)
		return { cell: "inconclusive", raw: { reason: "no shutdown in the log" } };
	const exits = [...rows.entries()]
		.filter(([i, r]) => i > at && clientSend(r) && r.method === "exit")
		.map(([i]) => i);
	const reply = rows.indexOf(responseTo(rows, rows[at].id, at));
	const sendsAfter = rows
		.filter((r, i) => i > at && clientSend(r) && r.method !== "exit")
		.map((r) => r.method);
	const raw = {
		answered: reply >= 0,
		exitAfterAnswer: exits.length > 0 && reply >= 0 && reply < exits[0],
		exits: exits.length,
		sendsAfter,
	};
	// #6279 CR-1: a post-shutdown send violates 3.18 even when `exit` is absent.
	if (sendsAfter.length > 0) return { cell: "no", raw };
	if (exits.length === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no exit in the log" },
		};
	if (exits.length !== 1) return { cell: "no", raw };
	if (reply < 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "server did not answer shutdown before exit" },
		};
	return { cell: raw.exitAfterAnswer ? "yes" : "no", raw };
}

/**
 * The client's own document sends on `uri` (#6279 slice 3): the driver opens,
 * changes and closes one document through the real client
 * (`client.notify.open`, `client.closeDocument`), so these rows are the
 * client's document logic, unlike the driver's raw sequence on the probed
 * document.
 */
function clientDocumentSends(rows, uri) {
	if (uri === undefined) return [];
	return rows.filter(
		(r) =>
			clientSend(r) &&
			r.uri === uri &&
			(r.method === "textDocument/didOpen" ||
				r.method === "textDocument/didChange" ||
				r.method === "textDocument/didClose"),
	);
}

const NO_CLIENT_DOCUMENT = {
	cell: "inconclusive",
	raw: { reason: "no document the client itself opened is in the log" },
};

/**
 * OPEN_CLOSE_BALANCED (#6279 slice 3) on the client's own document
 * (`clientUri`): no didOpen while the document is already open. `no` counts
 * such opens (`reopened`); `inconclusive` with no client open.
 */
export function classifyOpenCloseBalanced(rows, { clientUri }) {
	const sends = clientDocumentSends(rows, clientUri);
	if (!sends.some((r) => r.method === "textDocument/didOpen"))
		return NO_CLIENT_DOCUMENT;
	let open = false;
	let reopened = 0;
	for (const r of sends) {
		if (r.method === "textDocument/didOpen") {
			if (open) reopened += 1;
			open = true;
		} else if (r.method === "textDocument/didClose") open = false;
	}
	return { cell: reopened > 0 ? "no" : "yes", raw: { reopened } };
}

/**
 * CLOSE_AFTER_OPEN (#6279 slice 3) on the client's own document: every
 * didClose follows a didOpen with no didClose between. `no` counts the
 * others (`unopened`); `inconclusive` with no client close.
 */
export function classifyCloseAfterOpen(rows, { clientUri }) {
	const sends = clientDocumentSends(rows, clientUri);
	if (!sends.some((r) => r.method === "textDocument/didClose"))
		return NO_CLIENT_DOCUMENT;
	let open = false;
	let unopened = 0;
	for (const r of sends) {
		if (r.method === "textDocument/didOpen") open = true;
		else if (r.method === "textDocument/didClose") {
			if (!open) unopened += 1;
			open = false;
		}
	}
	return { cell: unopened > 0 ? "no" : "yes", raw: { unopened } };
}

/**
 * CHANGE_VERSION_INCREASES (#6279 slice 3) on the client's own document:
 * each didChange carries an integer version above the one before it (the
 * open's or the last change's; a close starts again). `no` lists the pairs
 * that did not increase (`stale`); `inconclusive` with no client change.
 */
export function classifyChangeVersionIncreases(rows, { clientUri }) {
	const sends = clientDocumentSends(rows, clientUri);
	if (!sends.some((r) => r.method === "textDocument/didChange"))
		return NO_CLIENT_DOCUMENT;
	let last;
	const stale = [];
	for (const r of sends) {
		if (r.method === "textDocument/didClose") last = undefined;
		else if (r.method === "textDocument/didOpen") last = r.version;
		else {
			const increases =
				Number.isInteger(r.version) && (last === undefined || r.version > last);
			if (!increases) stale.push([last ?? null, r.version ?? null]);
			last = r.version;
		}
	}
	return { cell: stale.length > 0 ? "no" : "yes", raw: { stale } };
}

/**
 * CANCEL_REQUEST (#6279 slice 3), the server's half: "A request that got
 * canceled still needs to return from the server and send a response back."
 * The driver sends one documentSymbol request with its `$/cancelRequest`
 * right behind it, where the server provides document symbols.
 *
 * `yes`: every cancelled request got a response (a result or an error).
 * `no`: one got none, while the server answered a request the client sent
 * after the cancel (the graceful `shutdown`), so it was live. `inconclusive`:
 * unanswered, with nothing later answered. `n/a`: nothing was cancelled.
 */
export function classifyCancelRequest(rows) {
	const cancels = [...rows.entries()].filter(
		([, r]) => clientSend(r) && r.method === "$/cancelRequest",
	);
	if (cancels.length === 0)
		return {
			cell: "n/a",
			raw: { reason: "no request was cancelled (no documentSymbol provider)" },
		};
	const outcomes = cancels.map(([i, r]) => {
		const request = rows.findIndex(
			(x, j) =>
				j < i && clientSend(x) && x.kind === "request" && x.id === r.cancels,
		);
		const reply =
			request < 0 ? undefined : responseTo(rows, r.cancels, request);
		const live = rows.some(
			(x, j) =>
				j > i &&
				clientSend(x) &&
				x.kind === "request" &&
				responseTo(rows, x.id, j) !== undefined,
		);
		return { answered: reply !== undefined, errorCode: reply?.errorCode, live };
	});
	const unanswered = outcomes.filter((o) => !o.answered);
	const raw = {
		cancelled: outcomes.length,
		answered: outcomes.length - unanswered.length,
		errorCodes: outcomes.map((o) => o.errorCode ?? null),
	};
	if (unanswered.length === 0) return { cell: "yes", raw };
	return { cell: unanswered.some((o) => o.live) ? "no" : "inconclusive", raw };
}

/** Each pull the client sent on `uri`, and the response to it if logged. */
function pullsOn(rows, uri) {
	return [...rows.entries()]
		.filter(
			([, r]) =>
				clientSend(r) &&
				r.kind === "request" &&
				r.method === PULL &&
				r.uri === uri,
		)
		.map(([i, request]) => ({
			request,
			reply: responseTo(rows, request.id, i),
		}));
}

const NO_PULL = {
	cell: "n/a",
	raw: { reason: "no pull sent: the server announced no pull diagnostics" },
};

/**
 * PULL_UNCHANGED (#6279 slice 3): "A server can only return `unchanged` if
 * result IDs are provided." On a pull server the driver pulls the probed
 * document twice, the second time with the first report's `resultId` when it
 * carried one.
 *
 * `no`: an `unchanged` report answered a pull that carried no previous
 * result id. `yes`: every pull got a report, and none did that.
 * `inconclusive`: a pull failed or went unanswered (`errorCodes`), so the
 * second pull, the one that can earn `unchanged`, may not have been
 * judged. `n/a`: no pull sent.
 */
export function classifyPullUnchanged(rows, { uri }) {
	const pulls = pullsOn(rows, uri);
	if (pulls.length === 0) return NO_PULL;
	const reports = pulls.filter((p) => p.reply?.report);
	const raw = {
		pulls: pulls.length,
		reports: reports.map((p) => p.reply.report.kind),
		withPrevious: pulls.filter(
			(p) =>
				p.request.previousResultIdPresent ??
				(p.request.previousResultId === true ||
					typeof p.request.previousResultId === "string"),
		).length,
		errorCodes: pulls
			.map((p) => p.reply?.errorCode)
			.filter((c) => c !== undefined),
	};
	const unasked = reports.some(
		(p) =>
			p.reply.report.kind === "unchanged" &&
			!(
				p.request.previousResultIdPresent ??
				(p.request.previousResultId === true ||
					typeof p.request.previousResultId === "string")
			),
	);
	if (unasked) return { cell: "no", raw };
	if (
		pulls.some(
			(p) =>
				p.request.previousResultIdPresent &&
				boundedResultId(p.request.previousResultId) === undefined,
		)
	)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason:
					"a sent previousResultId could not be retained within the wire-row bound",
			},
		};
	return {
		cell: reports.length === pulls.length ? "yes" : "inconclusive",
		raw,
	};
}

/**
 * PULL_RELATED_DOCUMENTS (#6279 slice 3): related documents are the client's
 * to ask for (`textDocument.diagnostic.relatedDocumentSupport`), and pi-lens
 * does not declare it (#6231 measured rust-analyzer 1.99.1 returning none
 * either way), so no server is promised anything: `n/a`, with the count of
 * related documents a report carried anyway (`related`). Were the client to
 * declare it, the cell reads `inconclusive` until the probe judges the
 * reports (fail closed). `n/a` also with no pull sent.
 */
export function classifyPullRelatedDocuments(rows, { uri }) {
	const pulls = pullsOn(rows, uri);
	if (pulls.length === 0) return NO_PULL;
	const related = pulls.reduce(
		(n, p) => n + (p.reply?.report?.related ?? 0),
		0,
	);
	if (initializeRequest(rows)?.declares?.relatedDocuments === true)
		return {
			cell: "inconclusive",
			raw: {
				reason:
					"the client declares relatedDocumentSupport: the probe does not judge the reports yet",
				related,
			},
		};
	return {
		cell: "n/a",
		raw: {
			reason: "the client does not declare relatedDocumentSupport",
			related,
		},
	};
}

/**
 * DIAGNOSTIC_REFRESH (#6279 slice 3): a server asks the client to pull again
 * with `workspace/diagnostic/refresh` where the client declared
 * `workspace.diagnostics.refreshSupport`. pi-lens declares it since #6231;
 * a log whose initialize predates the declaration reads `n/a`.
 * LSP 3.18 #diagnostic_refresh: "Note that this event is global and will
 * force the client to refresh all pulled diagnostics currently shown." A
 * server that provides no pull diagnostics has none to refresh, so an
 * unexercised request there is `n/a`. On a pull server "Servers can use it"
 * does not require a request after a change, so zero requests is unexercised
 * and stays `inconclusive`, unless the server declares the measured
 * DIAGNOSTIC_REFRESH deviation: then the zero requests are the admitted
 * departure and the cell reads `no` (#6247 S5). An observed request reads
 * `yes` only when its reply arrived and the probe sent a validated pull after
 * it; a missing reply or repull stays `inconclusive`.
 */
export function classifyDiagnosticRefresh(rows, { declared } = {}) {
	const refreshes = rows.filter(
		(r) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "workspace/diagnostic/refresh",
	).length;
	if (initializeRequest(rows)?.declares?.refreshSupport === true) {
		const capabilities = classifyInitializeRaw(rows).capabilities;
		const pull = isPullServer(capabilities, rows);
		if (refreshes === 0) {
			if (!pull && capabilities === undefined)
				return {
					cell: "inconclusive",
					raw: {
						reason:
							"the initialize reply is missing, so whether the server provides pull diagnostics is unknown",
						refreshes: 0,
					},
				};
			if (!pull)
				return {
					cell: "n/a",
					raw: {
						reason:
							"the server provides no pull diagnostics; workspace/diagnostic/refresh does not apply",
						refreshes: 0,
					},
				};
			if (declared?.rule === "DIAGNOSTIC_REFRESH")
				return {
					cell: "no",
					raw: {
						reason:
							"the server provides pull diagnostics and sent no workspace/diagnostic/refresh; its declared DIAGNOSTIC_REFRESH deviation admits the departure",
						refreshes: 0,
					},
				};
			return {
				cell: "inconclusive",
				raw: {
					reason:
						"the server provides pull diagnostics but sent no workspace/diagnostic/refresh in this capture",
					refreshes: 0,
				},
			};
		}
		const requests = rows
			.map((row, index) => ({ row, index }))
			.filter(
				({ row }) =>
					row.dir === "recv" &&
					row.kind === "request" &&
					row.method === "workspace/diagnostic/refresh",
			);
		const {
			pairs: pullPairs,
			malformedResponse,
			admitted,
		} = pullPairsIn(rows, {
			from: 0,
			to: rows.length,
		});
		const pullEvidence = readPullEvidence(
			pullPairs,
			undefined,
			malformedResponse,
		);
		const answeredPullRequests = new Set(
			pullEvidence.answers.map((answer) => answer.requestIndex),
		);
		const { duplicatePendingId } = admitted;
		const replyTo = (request) => admitted.pairs.get(request.index);
		const replyEvidence = (request) => {
			const replyAt = replyTo(request);
			return validatePullAnswer({
				request: request.row,
				reply: replyAt === undefined ? undefined : rows[replyAt],
			});
		};
		const replied = requests.filter(
			(r) => replyEvidence(r).status === "refresh",
		).length;
		const failedReply = requests.filter(
			(r) => replyEvidence(r).status === "error",
		).length;
		const missingRepull = requests.filter((request, occurrence) => {
			const replyAt = replyTo(request);
			return !pullPairs.some(
				(pair) =>
					pair.request.refreshOccurrence === occurrence &&
					pair.requestIndex > request.index &&
					(replyAt === undefined || pair.requestIndex > replyAt) &&
					answeredPullRequests.has(pair.requestIndex),
			);
		}).length;
		const pullRejected = pullEvidence.rejected;
		const raw = {
			refreshes,
			replied,
			missingReply: refreshes - replied,
			...(failedReply > 0 ? { failedReply } : {}),
			...(duplicatePendingId ? { duplicatePendingId: true } : {}),
			...(pullRejected ? { pullRejected: true } : {}),
			missingRepull,
		};
		if (
			!duplicatePendingId &&
			!pullRejected &&
			replied === refreshes &&
			missingRepull === 0
		)
			return { cell: "yes", raw };
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: duplicatePendingId
					? "two pending refresh requests share an id"
					: replied !== refreshes || missingRepull > 0
						? "refresh requests observed; missing reply or repull after a refresh"
						: "malformed or unpaired pull evidence in the capture",
			},
		};
	}
	return {
		cell: "n/a",
		raw: {
			reason:
				"the client does not declare workspace.diagnostics.refreshSupport",
			refreshes,
		},
	};
}

/**
 * SERVER_CANCELLED_RETRIGGER (#6279 slice 3): a pull answered with
 * ServerCancelled (-32802) is asked again when `retriggerRequest` is true or
 * absent. Asking again is the client's act, and the driver's raw pulls do
 * not retrigger, so the probe records only whether a server cancelled a pull
 * and what it said (`retrigger`): `inconclusive` when one did, `n/a` when
 * none did or no pull was sent.
 */
export function classifyServerCancelledRetrigger(rows, { uri }) {
	const pulls = pullsOn(rows, uri);
	if (pulls.length === 0) return NO_PULL;
	const cancelled = pulls.filter(
		(p) => p.reply?.errorCode === SERVER_CANCELLED,
	);
	if (cancelled.length === 0)
		return {
			cell: "n/a",
			raw: {
				reason: "no pull was answered with ServerCancelled",
				pulls: pulls.length,
			},
		};
	return {
		cell: "inconclusive",
		raw: {
			reason:
				"asking again is the client's act; the driver's raw pull does not",
			serverCancelled: cancelled.length,
			retrigger: cancelled.map((p) => p.reply.retrigger ?? null),
		},
	};
}

/**
 * POSITION_ENCODING (#6279 slice 3): "The server can pick one of the
 * encodings offered by the client and signals that encoding back to the
 * client via the initialize result's property
 * capabilities.positionEncoding." Read off the `initialize` pair: the
 * client's offer (`offered`) and the server's choice (`chosen`). An absent
 * choice is UTF-16 ("If omitted it defaults to 'utf-16'"), which every
 * client supports, so it holds, and so does UTF-16 itself.
 *
 * `yes`: absent, UTF-16, or one the client offered. `no`: another encoding.
 * `inconclusive`: no reply, or a log older than the recorded offer. The
 * positions themselves are not compared.
 */
export function classifyPositionEncoding(rows) {
	const reply = initializeReply(rows);
	const offered = initializeRequest(rows)?.declares?.positionEncodings;
	if (!reply?.result || !Array.isArray(offered))
		return {
			cell: "inconclusive",
			raw: {
				reason: reply?.result
					? "the client's offer is not in the log"
					: "no initialize reply",
			},
		};
	const chosen = reply.result.capabilities?.positionEncoding ?? null;
	const holds =
		chosen === null || chosen === "utf-16" || offered.includes(chosen);
	return { cell: holds ? "yes" : "no", raw: { offered, chosen } };
}

/**
 * #6279 C1.1: a watcher glob is server-supplied and synchronous, so bound its
 * length and wildcard count before compiling; a refused pattern returns null
 * and the caller reads the declaration as unproven.
 */
const MAX_GLOB_LENGTH = 128;
const MAX_GLOB_WILDCARDS = 8;

function globComplexityOk(pattern) {
	if (typeof pattern !== "string" || pattern.length > MAX_GLOB_LENGTH)
		return false;
	let wildcards = 0;
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i];
		if (ch === "*") {
			wildcards += 1;
			if (pattern[i + 1] === "*") i += 1;
		} else if (ch === "?") wildcards += 1;
		if (wildcards > MAX_GLOB_WILDCARDS) return false;
	}
	return true;
}

/**
 * Compile an LSP 3.18 glob pattern (`*`, `**`, `?`, `{a,b}`, `[!a-z]`) to a
 * token list matched in linear time (#6279 CR-2, R3-1). Null when the pattern
 * is over the #6279 C1.1 input bound or has an invalid character class.
 */
function compileGlob(pattern) {
	if (!globComplexityOk(pattern)) return null;
	const tokens = [];
	let literal = "";
	const flushLiteral = () => {
		if (literal) {
			tokens.push({ type: "literal", value: literal });
			literal = "";
		}
	};
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i];
		if (ch === "*") {
			flushLiteral();
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					tokens.push({ type: "globstarSlash" });
					i += 2;
				} else {
					tokens.push({ type: "globstar" });
					i += 1;
				}
			} else {
				tokens.push({ type: "star" });
			}
		} else if (ch === "?") {
			flushLiteral();
			tokens.push({ type: "qmark" });
		} else if (ch === "{") {
			const end = pattern.indexOf("}", i + 1);
			if (end > i) {
				flushLiteral();
				tokens.push({
					type: "alt",
					values: pattern.slice(i + 1, end).split(","),
				});
				i = end;
			} else {
				literal += ch;
			}
		} else if (ch === "[") {
			const end = pattern.indexOf("]", i + 1);
			if (end > i) {
				flushLiteral();
				let cls = pattern.slice(i + 1, end);
				if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
				let re;
				try {
					re = new RegExp(`^[${cls}]$`);
				} catch {
					return null;
				}
				tokens.push({ type: "class", re });
				i = end;
			} else {
				literal += ch;
			}
		} else {
			literal += ch;
		}
	}
	flushLiteral();
	return tokens;
}

/**
 * Whether `pattern` matches all of `input`, with no backtracking: each token
 * maps the reachable positions to the next ones in one left-to-right pass,
 * so the cost is O(pattern length * input length) in the worst case (#6279
 * R3-1). Null when `compileGlob` refuses the pattern.
 */
function globMatches(pattern, input) {
	const tokens = compileGlob(pattern);
	if (!tokens) return null;
	const n = input.length;
	let cur = new Uint8Array(n + 1);
	cur[0] = 1;
	for (const token of tokens) {
		const next = new Uint8Array(n + 1);
		if (token.type === "literal") {
			const len = token.value.length;
			for (let p = 0; p + len <= n; p += 1) {
				if (cur[p] && input.startsWith(token.value, p)) next[p + len] = 1;
			}
		} else if (token.type === "alt") {
			for (const value of token.values) {
				const len = value.length;
				for (let p = 0; p + len <= n; p += 1) {
					if (cur[p] && input.startsWith(value, p)) next[p + len] = 1;
				}
			}
		} else if (token.type === "qmark") {
			for (let p = 0; p < n; p += 1) {
				if (cur[p] && input[p] !== "/") next[p + 1] = 1;
			}
		} else if (token.type === "class") {
			for (let p = 0; p < n; p += 1) {
				if (cur[p] && token.re.test(input[p])) next[p + 1] = 1;
			}
		} else if (token.type === "star") {
			let reach = false;
			for (let p = 0; p <= n; p += 1) {
				if (p > 0 && input[p - 1] === "/") reach = false;
				if (cur[p]) reach = true;
				if (reach) next[p] = 1;
			}
		} else if (token.type === "globstar") {
			let reach = false;
			for (let p = 0; p <= n; p += 1) {
				if (cur[p]) reach = true;
				if (reach) next[p] = 1;
			}
		} else if (token.type === "globstarSlash") {
			next.set(cur);
			let slash = 0;
			for (let p = 0; p <= n; p += 1) {
				if (!next[p] || p >= n || input[p] === "/") continue;
				if (slash < p + 1) slash = p + 1;
				while (slash < n && input[slash] !== "/") slash += 1;
				if (slash < n && input[slash] === "/") next[slash + 1] = 1;
			}
		}
		cur = next;
	}
	return cur[n] === 1;
}

/**
 * Whether one `FileSystemWatcher` covers `uri` for at least one WatchKind bit
 * in `kindMask` (#6279 CR-2). Default kind when omitted is 7 (Create|Change|Delete).
 */
function watcherCovers(watcher, uri, kindMask) {
	const kind = typeof watcher?.kind === "number" ? watcher.kind : 7;
	if ((kind & kindMask) === 0) return "no";
	const gp = watcher?.globPattern;
	if (typeof gp === "string") {
		const target = gp.startsWith("/")
			? uri.replace(/^file:\/\//, "")
			: uri.replace(/^file:\/\/\/workspace\/?/, "");
		const matched = globMatches(gp, target);
		if (matched === null) return "refused";
		return matched ? "yes" : "no";
	}
	if (gp && typeof gp === "object" && typeof gp.pattern === "string") {
		const base = String(gp.baseUri ?? "").replace(/\/+$/, "");
		if (!base || !uri.startsWith(`${base}/`)) return "no";
		const matched = globMatches(gp.pattern, uri.slice(base.length + 1));
		if (matched === null) return "refused";
		return matched ? "yes" : "no";
	}
	return "no";
}

/**
 * Whether the server registered for watched-file events
 * (`client/registerCapability` naming `workspace/didChangeWatchedFiles`,
 * not unregistered). When `uri` is given and the registration recorded its
 * `watchers` (#6279 CR-2), at least one watcher must match `uri` and
 * `kindMask` (Create=1 | Change=2); legacy logs without `watchers` fall back
 * to matching any URI.
 */
function registeredWatcher(rows, until = rows.length, uri, kindMask = 1 | 2) {
	const live = new Map();
	for (const row of rows.slice(0, until)) {
		if (row.dir !== "recv" || !row.registrations) continue;
		for (const { id, method, watchers } of row.registrations) {
			if (method !== WATCHED) continue;
			if (row.method === "client/registerCapability") live.set(id, watchers);
			else if (row.method === "client/unregisterCapability") live.delete(id);
		}
	}
	if (live.size === 0) return { registered: false, refused: false };
	if (uri === undefined) return { registered: true, refused: false };
	let refused = false;
	for (const watchers of live.values()) {
		if (!Array.isArray(watchers)) return { registered: true, refused: false };
		for (const watcher of watchers) {
			const covers = watcherCovers(watcher, uri, kindMask);
			if (covers === "yes") return { registered: true, refused: false };
			if (covers === "refused") refused = true;
		}
	}
	return { registered: false, refused };
}

/**
 * #6279 R3-2: the fresh-document control must be observed for at least the
 * watched document's real open-to-close span (which includes the watched
 * event send), plus a margin for wire-tap timestamp drift.
 */
export const WATCHED_CONTROL_MARGIN_MS = 1000;

export function watchedControlWindowMs(watchedSpanMs) {
	const span =
		Number.isFinite(watchedSpanMs) && watchedSpanMs > 0 ? watchedSpanMs : 0;
	return Math.ceil(span) + WATCHED_CONTROL_MARGIN_MS;
}

/**
 * LSP 3.18 #workspace_didChangeWatchedFiles defines a notification, not
 * a diagnostic response. Missing controls or an unprobed pull answer cannot
 * establish the diagnostic effect, so those cells remain inconclusive.
 *
 * WATCHED_FILES_NOTICE (#6279 slice 3): how the server handles the
 * watched-file events the client sends for its own writes. After the probed
 * document closes, the driver writes a second document (`watchedUri`) with
 * the seed text, sends a Created event for it while it is unopened, opens
 * it, and after a settle sends a Changed event for its unchanged bytes, then
 * waits. It does so on a server that registered a watcher, or that carries
 * a flag naming the rule (`skipUnopenedCreatedWatch`, kotlin;
 * `echoesOwnNotice`, groovy).
 *
 * `createdOpen`: `answered` when the open got a publish before the Changed
 * event; `silent` when it got none at all while the probed document's open
 * was answered within the same span (the control: the server answers
 * opens) and the server does not pull; null otherwise. `echo`: whether a publish after the Changed event
 * carries a set other than the last one before it (null with none before).
 *
 * `no`: `silent`, or an echo. `yes`: answered, and no echo. `inconclusive`:
 * neither. `n/a`: no watched step in the log. `registered` is what the
 * verdict reads as the declaration: a server that registered no watcher is
 * owed no event, so its `no` is no departure from anything it declared.
 */
export function classifyWatchedFilesNotice(
	rows,
	{ uri, watchedUri, watchedControlUri, capabilities },
) {
	const event = (type) =>
		rows.findIndex(
			(r) =>
				clientSend(r) &&
				r.method === WATCHED &&
				r.watched?.some((c) => c.uri === watchedUri && c.type === type),
		);
	const created = watchedUri === undefined ? -1 : event(1);
	// The watcher in force when the Created event went out: a later
	// withdrawal does not undo what the server had declared for it.
	const { registered, refused } = registeredWatcher(
		rows,
		created < 0 ? rows.length : created,
		watchedUri,
	);
	if (created < 0)
		return {
			cell: "n/a",
			raw: {
				reason: "no watched-files step in the log",
				registered,
				...(refused ? { refusedWatcherGlob: true } : {}),
			},
		};
	if (refused && !registered)
		return {
			cell: "inconclusive",
			raw: {
				registered: false,
				refusedWatcherGlob: true,
				reason: "a watcher glob was refused",
			},
		};
	const sendOn = (method, from) =>
		rows.findIndex(
			(r, i) =>
				i > from &&
				clientSend(r) &&
				r.uri === watchedUri &&
				r.method === method,
		);
	const open = sendOn("textDocument/didOpen", created);
	const changed = event(2);
	if (open < 0 || changed < open)
		return {
			cell: "inconclusive",
			raw: { reason: "the watched step is incomplete in the log", registered },
		};
	const close = sendOn("textDocument/didClose", changed);
	const end = close < 0 ? rows.length : close;
	const { pairs: watchedPairs, malformedResponse: watchedMalformedResponse } =
		pullPairsIn(rows, {
			from: open,
			to: end,
			uri: watchedUri,
		});
	const watchedEvidence = readPullEvidence(
		watchedPairs,
		undefined,
		watchedMalformedResponse,
	);
	const pullDuringWatch =
		isPullServer(capabilities, rows, open) ||
		isPullServer(capabilities, rows, end) ||
		watchedPairs.length > 0;
	let malformedPull = pullDuringWatch && watchedEvidence.rejected;
	const watchedPulls = watchedEvidence.answers;
	const publishes = [...rows.entries()]
		.filter(
			([i, r]) =>
				i > open &&
				i < end &&
				r.dir === "recv" &&
				r.method === PUBLISH &&
				r.uri === watchedUri,
		)
		.map(([index, r]) => ({
			index,
			count: r.count ?? 0,
			ranges: r.ranges ?? [],
		}));
	const answers = pullDuringWatch ? watchedPulls : publishes;
	// pullPairsIn already bounds requests at open; a reply before Changed
	// therefore also has its request before Changed.
	const before = answers.filter((p) => inWindow(p.index, open, changed));
	const after = answers.filter((p) =>
		inWindow(
			p.index,
			changed + 1,
			end,
			pullDuringWatch ? p.requestIndex : p.index,
		),
	);
	// The control: the probed document's first answer to its open came within
	// the span the watched document had open.
	const span = (close < 0 ? rows.at(-1) : rows[close]).t - rows[open].t;
	const probedOpen = sendWindows(rows, uri).find(
		(w) => w.method === "textDocument/didOpen",
	);
	const controlMs = pullDuringWatch
		? (() => {
				const evidence = readPullAnswers(probedOpen ? [probedOpen] : []);
				const answer = evidence.rejected
					? undefined
					: evidence.answersOf(probedOpen)[0];
				return answer ? answer.t - probedOpen.t : null;
			})()
		: probedOpen?.publishes[0]
			? probedOpen.publishes[0].t - probedOpen.t
			: null;
	// #6279 slice 4: fresh-document control (terraform, gleam). When the log
	// opened a second fresh post-start document without a Created watched-files
	// notice, check whether it was answered before didClose. If it stayed
	// silent too, silence on watchedUri cannot be attributed to Created.
	let freshControlAnswered = null;
	if (watchedControlUri !== undefined) {
		const ctrlOpen = rows.findIndex(
			(r) =>
				clientSend(r) &&
				r.uri === watchedControlUri &&
				r.method === "textDocument/didOpen",
		);
		if (ctrlOpen >= 0) {
			const ctrlClose = rows.findIndex(
				(r, i) =>
					i > ctrlOpen &&
					clientSend(r) &&
					r.uri === watchedControlUri &&
					r.method === "textDocument/didClose",
			);
			const ctrlEnd = ctrlClose < 0 ? rows.length : ctrlClose;
			const ctrlSpan =
				(ctrlClose < 0 ? (rows.at(-1)?.t ?? 0) : rows[ctrlClose].t) -
				rows[ctrlOpen].t;
			// #6279 F4: only a control observed for at least the watched span can
			// downgrade watched silence; a shorter observation proves nothing.
			if (ctrlSpan >= span) {
				if (pullDuringWatch) {
					const {
						pairs: controlPairs,
						malformedResponse: controlMalformedResponse,
					} = pullPairsIn(rows, {
						from: ctrlOpen,
						to: ctrlEnd,
						uri: watchedControlUri,
					});
					const controlEvidence = readPullEvidence(
						controlPairs,
						undefined,
						controlMalformedResponse,
					);
					if (controlEvidence.rejected) malformedPull = true;
					freshControlAnswered = controlEvidence.answers.some(
						(answer) => answer.t - rows[ctrlOpen].t <= span,
					);
				} else
					freshControlAnswered = rows.some(
						(r, i) =>
							i > ctrlOpen &&
							i < ctrlEnd &&
							r.dir === "recv" &&
							r.method === PUBLISH &&
							r.uri === watchedControlUri,
					);
			}
		}
	}
	// #6279 R3-2: when a fresh control was sent, only a full-span answer clears
	// watched silence; a shorter or missing observation proves nothing.
	const controlSatisfied =
		watchedControlUri === undefined || freshControlAnswered === true;
	const pullWitness =
		!pullDuringWatch ||
		watchedPairs.some((p) => inWindow(p.requestIndex, open, changed));
	const confirmed =
		controlMs !== null && controlMs <= span && controlSatisfied && pullWitness;
	const createdOpen = !pullWitness
		? null
		: before.length > 0
			? "answered"
			: !malformedPull && answers.length === 0 && confirmed
				? "silent"
				: null;
	const echo =
		malformedPull ||
		before.length === 0 ||
		(pullDuringWatch && after.length === 0)
			? null
			: after.some((p) => setKey(p) !== setKey(before.at(-1)));
	const raw = {
		registered,
		createdOpen,
		echo,
		before: before.length,
		after: after.length,
		controlMs,
		...(pullDuringWatch ? { pull: true } : {}),
		...(freshControlAnswered !== null ? { freshControlAnswered } : {}),
	};
	if (
		malformedPull ||
		(pullDuringWatch && createdOpen === "answered" && echo === null)
	)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason:
					"malformed, failed, late, or unmeasured pull evidence in the watched window",
			},
		};
	if (createdOpen === "silent" || echo === true) return { cell: "no", raw };
	if (createdOpen === "answered") return { cell: "yes", raw };
	return {
		cell: "inconclusive",
		raw: {
			...raw,
			reason: !pullWitness
				? "pull server: no diagnostic pull after the watched event"
				: freshControlAnswered === false
					? "the fresh control open was not answered in the watched span"
					: createdOpen === null && !confirmed
						? "the probed open was unanswered or slower than the watched span"
						: "the watched open and echo were not observed",
		},
	};
}

/**
 * The rows the artifact keeps for one server: every row a probe reads (the
 * `initialize` pair, capability registrations, every row on the probed
 * document, and the applyEdit requests and their answers), plus the first
 * MAX_REQUEST_WIRE_ROWS request and MAX_MALFORMED_WIRE_ROWS malformed rows
 * even when they match a probe read, and the first MAX_OTHER_WIRE_ROWS of
 * the rest (rust-analyzer sends about 160 `$/progress` notifications before
 * its first publish).
 */
export function artifactRows(rows, uri, also = []) {
	const init = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	// #6279 slice 3: the documents of the watched-files step and the client's
	// own sequence (`also`), and every request and notification the client
	// sent, which the client row reads (initialized, shutdown, exit and what
	// came between them).
	const uris = new Set([uri, ...also].filter((u) => typeof u === "string"));
	// #6279 slice 2: every progress report and the rules notice, which carry
	// no document URI. Slice 3: every reply to a client request. The driver
	// sends a fixed handful, and CANCEL_REQUEST reads any of them (the
	// executeCommand replies included) as the server still answering.
	const read = (r) =>
		uris.has(r.uri) ||
		(r.dir === "send" && r.kind !== "response") ||
		(r.dir === "send" && r.kind === "response") ||
		(r.dir === "recv" && r.method === "workspace/diagnostic/refresh") ||
		(r.dir === "recv" && r.method === "experimental/serverStatus") ||
		(r.dir === "recv" && r.method === "window/showMessage") ||
		(r.dir === "recv" && r.method === "telemetry/event") ||
		(r.dir === "recv" && r.method === "workspace/configuration") ||
		(r.dir === "recv" && r.method === "workspace/workspaceFolders") ||
		(r.dir === "recv" && r.method === "window/workDoneProgress/create") ||
		r.registrations !== undefined ||
		r.edit !== undefined ||
		r.answer !== undefined ||
		r.progress !== undefined ||
		r.method === "semgrep/rulesRefreshed" ||
		r === init ||
		(r.dir === "recv" && r.kind === "response");
	const kept = [];
	let others = 0;
	let omitted = 0;
	let requests = 0;
	let malformed = 0;
	let truncated;
	for (const row of rows) {
		if (truncated) {
			omitted += 1;
			continue;
		}
		if (row.kind === "request" || row.envelope === "malformed") {
			const kind = row.kind === "request" ? "request" : "malformed";
			const limit =
				kind === "request" ? MAX_REQUEST_WIRE_ROWS : MAX_MALFORMED_WIRE_ROWS;
			const used = kind === "request" ? requests : malformed;
			if (used >= limit) {
				truncated = kind;
				kept.push({
					t: row.t,
					dir: row.dir,
					kind: row.kind,
					envelope: "malformed",
					overflow: kind,
				});
				continue;
			}
			if (kind === "request") requests += 1;
			else malformed += 1;
			kept.push(row);
			continue;
		}
		if (read(row)) {
			kept.push(row);
			continue;
		}
		if (others < MAX_OTHER_WIRE_ROWS) {
			others += 1;
			kept.push(row);
		} else omitted += 1;
	}
	return { rows: kept, omitted };
}

/**
 * LSP 3.18 #textDocument_publishDiagnostics requires an empty push to
 * clear former diagnostics. No replacement in a bounded capture does not
 * establish whether the server recomputed them; it stays inconclusive.
 *
 * MIDWRITE_RECOVERY (#6279 slice 4): newly pushed diagnostics replace every
 * earlier push for the document (nothing merges). On a push server with a
 * clean step (`cleanVersion`), check whether the seed document had findings
 * (`count > 0`) and the settled publish for `cleanVersion` cleared them
 * (`count === 0`).
 */
export function classifyMidwriteRecovery(
	rows,
	{ uri, cleanVersion, capabilities, noDiagnostics },
) {
	if (isPullServer(capabilities, rows))
		return { cell: "n/a", raw: { reason: "pull server" } };
	if (cleanVersion === undefined)
		return { cell: "n/a", raw: { reason: "no clean step in sequence" } };
	const none = diagnosticsPrerequisite(capabilities, rows, noDiagnostics);
	if (none) return none;
	const windows = sendWindows(rows, uri);
	const publishes = windows.flatMap((w) => w.publishes);
	const openW = windows.find((w) => w.method === "textDocument/didOpen");
	const cleanW = windows.find(
		(w) => w.method === "textDocument/didChange" && w.version === cleanVersion,
	);
	// #6279 F9: cut each settled answer at the next change, so a lagging
	// publish stamped with the clean version cannot overwrite it.
	const openAnswers = openW ? stepAnswers(openW, windows, publishes) : [];
	const cleanAnswers = cleanW ? stepAnswers(cleanW, windows, publishes) : [];
	const seedCount = openAnswers.at(-1)?.count ?? null;
	const cleanCount = cleanAnswers.at(-1)?.count ?? null;
	const raw = { seedCount, cleanCount };
	if (seedCount === null || seedCount === 0 || cleanCount === null)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason:
					seedCount === null || seedCount === 0
						? "seed did not publish findings to clear"
						: "clean change was not answered",
			},
		};
	return { cell: cleanCount === 0 ? "yes" : "no", raw };
}

/**
 * SERVER_STATUS_READY (#6279 slice 4): a server reporting
 * `experimental/serverStatus` signals readiness with `quiescent: true`; an
 * empty publish before it followed by a non-empty publish after it means the
 * early empty answer was not clean (`policy-unmet`).
 */
export function classifyServerStatusReady(rows, { uri }) {
	const notices = [...rows.entries()].filter(
		([, r]) => r.dir === "recv" && r.method === "experimental/serverStatus",
	);
	if (notices.length === 0)
		return {
			cell: "n/a",
			raw: { reason: "no experimental/serverStatus in the log" },
		};
	if (!notices.some(([, r]) => r.serverStatus?.quiescent === true))
		return {
			cell: "inconclusive",
			raw: {
				notices: notices.length,
				quiescent: false,
				reason: "no quiescent serverStatus recorded",
			},
		};
	// Ready intervals: each quiescent:true notice until the next quiescent:false
	// (or the end of the log), so later readiness transitions are accounted for.
	const intervals = [];
	let open = null;
	for (const [i, r] of notices) {
		const q = r.serverStatus?.quiescent === true;
		if (q && open === null) open = i;
		else if (!q && open !== null) {
			intervals.push({ start: open, end: i });
			open = null;
		}
	}
	if (open !== null) intervals.push({ start: open, end: rows.length });
	const publishes = [...rows.entries()].filter(
		([, r]) => r.dir === "recv" && r.method === PUBLISH && r.uri === uri,
	);
	if (publishes.length === 0)
		return {
			cell: "inconclusive",
			raw: {
				notices: notices.length,
				quiescent: true,
				emptyBefore: 0,
				nonEmptyAfter: 0,
				reason: "no document publish in the log",
			},
		};
	const sendVersionBefore = (index) => {
		for (let j = index - 1; j >= 0; j -= 1) {
			const r = rows[j];
			if (
				r.dir === "send" &&
				r.uri === uri &&
				DOC_SENDS.has(r.method) &&
				r.method !== DID_SAVE &&
				Number.isInteger(r.version)
			)
				return r.version;
		}
		return null;
	};
	const states = publishes.map(([i, r]) => ({
		index: i,
		count: r.count ?? 0,
		state: Number.isInteger(r.version) ? r.version : sendVersionBefore(i),
	}));
	const firstStart = intervals[0].start;
	const emptyBefore = states.filter(
		(s) => s.index < firstStart && s.count === 0,
	).length;
	const nonEmptyAfter = states.filter(
		(s) => s.index > firstStart && s.count > 0,
	).length;
	const raw = {
		notices: notices.length,
		quiescent: true,
		emptyBefore,
		nonEmptyAfter,
	};
	// #6279 F2/C3.1: pair an empty publish before quiescence with a non-empty
	// publish after it only when both describe the same document state.
	let unmetSameState = false;
	for (const { start } of intervals) {
		const emptyStates = new Set(
			states
				.filter((s) => s.index < start && s.count === 0)
				.map((s) => s.state),
		);
		const nonEmptyStates = new Set(
			states.filter((s) => s.index > start && s.count > 0).map((s) => s.state),
		);
		if ([...emptyStates].some((state) => nonEmptyStates.has(state)))
			unmetSameState = true;
	}
	if (unmetSameState) return { cell: "no", raw };
	// #6279 C4.1: yes needs a publish inside a ready interval, never a
	// loading-time answer alone.
	const readyPublish = states.some((s) =>
		intervals.some(({ start, end }) => s.index > start && s.index < end),
	);
	if (!readyPublish)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no publish in the ready interval" },
		};
	return { cell: "yes", raw };
}

/**
 * CONTENT_MODIFIED_RETRY (#6279 slice 4): record every ContentModified
 * (-32801) error response from the server. Like SERVER_CANCELLED_RETRIGGER,
 * the raw driver does not exercise client retries, so any observed -32801
 * reads inconclusive and zero reads n/a.
 */
const CONTENT_MODIFIED = -32801;
export function classifyContentModifiedRetry(rows) {
	const hits = rows.filter(
		(r) =>
			r.dir === "recv" &&
			r.kind === "response" &&
			r.errorCode === CONTENT_MODIFIED,
	);
	if (hits.length === 0) return { cell: "n/a", raw: { contentModified: 0 } };
	return {
		cell: "inconclusive",
		raw: {
			contentModified: hits.length,
			reason: "ContentModified observed; raw driver does not exercise retry",
		},
	};
}

/** Client's response to a server-to-client request `id` sent at index `at`. */
function clientResponseTo(rows, id, at) {
	if (id === undefined) return undefined;
	return rows.find(
		(r, i) =>
			i > at && r.dir === "send" && r.kind === "response" && r.id === id,
	);
}

/**
 * CONFIGURATION_ANSWER (#6279 slice 4, client row): every server
 * `workspace/configuration` request must get a client array response with one
 * entry per requested item.
 */
export function classifyConfigurationAnswer(rows) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "workspace/configuration",
	);
	if (requests.length === 0) return { cell: "n/a", raw: { requests: 0 } };
	let answered = 0;
	let checked = 0;
	let bad = 0;
	for (const [i, req] of requests) {
		const res = clientResponseTo(rows, req.id, i);
		if (!res || res.errorCode !== undefined) {
			bad += 1;
			continue;
		}
		answered += 1;
		if (
			typeof req.configItems === "number" &&
			typeof res.resultLength === "number"
		) {
			checked += 1;
			if (res.resultLength !== req.configItems) bad += 1;
		} else if (res.resultNull === true || res.resultType !== undefined) {
			checked += 1;
			bad += 1;
		}
	}
	const raw = { requests: requests.length, answered, checked, bad };
	if (bad > 0) return { cell: "no", raw };
	if (checked === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "legacy log without item/result lengths" },
		};
	if (checked < answered)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "an answered request had no shape to check" },
		};
	return { cell: "yes", raw };
}

/**
 * CONFIGURATION_PUSH (#6279 slice 4): `workspace/didChangeConfiguration`
 * notifications pushed by the client arrive after `initialized` and leave the
 * server responsive.
 */
export function classifyConfigurationPush(rows) {
	const pushes = [...rows.entries()].filter(
		([, r]) => clientSend(r) && r.method === "workspace/didChangeConfiguration",
	);
	if (pushes.length === 0) return { cell: "n/a", raw: { pushes: 0 } };
	const initializedAt = rows.findIndex(
		(r) => clientSend(r) && r.method === "initialized",
	);
	const beforeInit =
		initializedAt < 0
			? pushes.length
			: pushes.filter(([i]) => i < initializedAt).length;
	const lastPush = pushes.at(-1)[0];
	const recvAfter = rows.some((r, i) => i > lastPush && r.dir === "recv");
	const raw = { pushes: pushes.length, beforeInit, recvAfter };
	if (beforeInit > 0) return { cell: "no", raw };
	return { cell: recvAfter ? "yes" : "inconclusive", raw };
}

/**
 * WORKSPACE_FOLDERS_ANSWER (#6279 slice 4, client row): every server
 * `workspace/workspaceFolders` request gets an array (or null) response from
 * the client.
 */
export function classifyWorkspaceFoldersAnswer(rows) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "workspace/workspaceFolders",
	);
	if (requests.length === 0) return { cell: "n/a", raw: { requests: 0 } };
	let answered = 0;
	let checked = 0;
	let bad = 0;
	for (const [i, req] of requests) {
		const res = clientResponseTo(rows, req.id, i);
		if (!res || res.errorCode !== undefined) {
			bad += 1;
			continue;
		}
		answered += 1;
		if (typeof res.resultLength === "number" || res.resultNull === true) {
			checked += 1;
		} else if (res.resultType !== undefined) {
			checked += 1;
			bad += 1;
		}
	}
	const raw = { requests: requests.length, answered, checked, bad };
	if (bad > 0) return { cell: "no", raw };
	if (checked === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "legacy log without response shape" },
		};
	if (checked < answered)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "an answered request had no shape to check" },
		};
	return { cell: "yes", raw };
}

/** Static capability check for a capability-gated client request method. */
const STATIC_CAPABILITY_FOR = {
	"textDocument/documentSymbol": (c) => Boolean(c?.documentSymbolProvider),
	"textDocument/hover": (c) => Boolean(c?.hoverProvider),
	"textDocument/definition": (c) => Boolean(c?.definitionProvider),
	"textDocument/declaration": (c) => Boolean(c?.declarationProvider),
	"textDocument/typeDefinition": (c) => Boolean(c?.typeDefinitionProvider),
	"textDocument/implementation": (c) => Boolean(c?.implementationProvider),
	"textDocument/references": (c) => Boolean(c?.referencesProvider),
	"textDocument/signatureHelp": (c) => Boolean(c?.signatureHelpProvider),
	"workspace/symbol": (c) => Boolean(c?.workspaceSymbolProvider),
	"textDocument/prepareCallHierarchy": (c) => Boolean(c?.callHierarchyProvider),
	"textDocument/diagnostic": (c) => Boolean(c?.diagnosticProvider),
	"workspace/executeCommand": (c) => Boolean(c?.executeCommandProvider),
	"textDocument/rename": (c) => Boolean(c?.renameProvider),
	"textDocument/codeAction": (c) => Boolean(c?.codeActionProvider),
	"codeAction/resolve": (c) => Boolean(c?.codeActionProvider?.resolveProvider),
	"workspace/willRenameFiles": (c) =>
		Boolean(c?.workspace?.fileOperations?.willRename),
};

/**
 * CAPABILITY_GATED_REQUEST (#6279 slice 4, client row): every capability-gated
 * request the client sends must be advertised statically in `initialize` or
 * dynamically registered (and not unregistered) at the time it is sent.
 */
export function classifyCapabilityGatedRequest(rows) {
	const reply = initializeReply(rows);
	const capabilities = reply?.result?.capabilities;
	if (!capabilities || typeof capabilities !== "object")
		return {
			cell: "inconclusive",
			raw: { reason: "no initialize capabilities in the log" },
		};
	const dynamic = new Map();
	let checked = 0;
	const ungated = [];
	for (const row of rows) {
		if (row.dir === "recv" && Array.isArray(row.registrations)) {
			for (const { id, method } of row.registrations) {
				if (!method) continue;
				if (row.method === "client/registerCapability") {
					if (!dynamic.has(method)) dynamic.set(method, new Set());
					dynamic.get(method).add(id);
				} else if (row.method === "client/unregisterCapability") {
					dynamic.get(method)?.delete(id);
				}
			}
			continue;
		}
		if (
			clientSend(row) &&
			row.kind === "request" &&
			row.method &&
			Object.hasOwn(STATIC_CAPABILITY_FOR, row.method)
		) {
			checked += 1;
			const staticOk = STATIC_CAPABILITY_FOR[row.method](capabilities);
			const dynamicOk = (dynamic.get(row.method)?.size ?? 0) > 0;
			if (!staticOk && !dynamicOk) ungated.push(row.method);
		}
	}
	if (checked === 0) return { cell: "n/a", raw: { checked: 0, ungated: [] } };
	return {
		cell: ungated.length === 0 ? "yes" : "no",
		raw: { checked, ungated },
	};
}

/**
 * DYNAMIC_REGISTRATION (#6279 slice 4): every `client/registerCapability`
 * request carries well-formed `{ id, method }` entries and receives a
 * non-error client response.
 */
export function classifyDynamicRegistration(rows) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "client/registerCapability",
	);
	if (requests.length === 0) return { cell: "n/a", raw: { requests: 0 } };
	let entries = 0;
	let malformed = 0;
	let unanswered = 0;
	for (const [i, req] of requests) {
		const list = req.registrations;
		if (!Array.isArray(list)) {
			malformed += 1;
		} else {
			for (const reg of list) {
				entries += 1;
				if (
					typeof reg?.id !== "string" ||
					reg.id.length === 0 ||
					typeof reg?.method !== "string" ||
					reg.method.length === 0
				)
					malformed += 1;
			}
		}
		const res = clientResponseTo(rows, req.id, i);
		if (!res || res.errorCode !== undefined) unanswered += 1;
	}
	const raw = { requests: requests.length, entries, malformed, unanswered };
	return { cell: malformed === 0 && unanswered === 0 ? "yes" : "no", raw };
}

/**
 * DYNAMIC_UNREGISTRATION (#6279 slice 4): every `client/unregisterCapability`
 * request withdraws a previously registered `(id, method)` and receives a
 * non-error client response.
 */
export function classifyDynamicUnregistration(rows) {
	const live = new Map();
	let requests = 0;
	let entries = 0;
	let malformed = 0;
	let unknown = 0;
	let unanswered = 0;
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i];
		if (row.dir !== "recv" || row.kind !== "request") continue;
		if (row.method === "client/registerCapability") {
			for (const reg of row.registrations ?? []) {
				if (typeof reg?.id === "string" && typeof reg?.method === "string")
					live.set(reg.id, reg.method);
			}
		} else if (row.method === "client/unregisterCapability") {
			requests += 1;
			const list = row.registrations;
			if (!Array.isArray(list)) {
				malformed += 1;
			} else {
				for (const reg of list) {
					entries += 1;
					if (
						typeof reg?.id !== "string" ||
						reg.id.length === 0 ||
						typeof reg?.method !== "string" ||
						reg.method.length === 0
					)
						malformed += 1;
					else if (live.get(reg.id) !== reg.method) unknown += 1;
					else live.delete(reg.id);
				}
			}
			const res = clientResponseTo(rows, row.id, i);
			if (!res || res.errorCode !== undefined) unanswered += 1;
		}
	}
	if (requests === 0) return { cell: "n/a", raw: { requests: 0 } };
	const raw = { requests, entries, malformed, unknown, unanswered };
	return {
		cell: malformed === 0 && unknown === 0 && unanswered === 0 ? "yes" : "no",
		raw,
	};
}

/**
 * PROGRESS_CREATE_ANSWER (#6279 slice 4, client row): every server
 * `window/workDoneProgress/create` request receives a non-error client answer.
 */
export function classifyProgressCreateAnswer(rows) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" &&
			r.kind === "request" &&
			r.method === "window/workDoneProgress/create",
	);
	if (requests.length === 0) return { cell: "n/a", raw: { requests: 0 } };
	let answered = 0;
	let bad = 0;
	for (const [i, req] of requests) {
		const res = clientResponseTo(rows, req.id, i);
		if (!res || res.errorCode !== undefined) bad += 1;
		else answered += 1;
	}
	return {
		cell: bad === 0 ? "yes" : "no",
		raw: { requests: requests.length, answered, bad },
	};
}

/**
 * SHOW_MESSAGE (#6279 slice 4, client row): `window/showMessage` is a
 * notification (no client response) with valid MessageType (1..4) and string
 * message when recorded.
 */
export function classifyShowMessage(rows) {
	const notices = [...rows.entries()].filter(
		([, r]) => r.dir === "recv" && r.method === "window/showMessage",
	);
	if (notices.length === 0) return { cell: "n/a", raw: { notices: 0 } };
	let bad = 0;
	for (const [i, row] of notices) {
		if (row.kind !== "notification") {
			bad += 1;
			continue;
		}
		if (row.id !== undefined && clientResponseTo(rows, row.id, i)) {
			bad += 1;
			continue;
		}
		if (row.showMessage) {
			const { type, hasMessage } = row.showMessage;
			if (
				typeof type !== "number" ||
				!Number.isInteger(type) ||
				type < 1 ||
				type > 5 ||
				hasMessage !== true
			)
				bad += 1;
		}
	}
	return {
		cell: bad === 0 ? "yes" : "no",
		raw: { notices: notices.length, bad },
	};
}

/**
 * TELEMETRY_EVENT (#6279 slice 4, client row): `telemetry/event` is a
 * notification; the client accepts any payload and sends no response.
 */
export function classifyTelemetryEvent(rows) {
	const events = [...rows.entries()].filter(
		([, r]) => r.dir === "recv" && r.method === "telemetry/event",
	);
	if (events.length === 0) return { cell: "n/a", raw: { events: 0 } };
	let bad = 0;
	for (const [i, row] of events) {
		if (row.kind !== "notification") bad += 1;
		else if (row.id !== undefined && clientResponseTo(rows, row.id, i))
			bad += 1;
	}
	return {
		cell: bad === 0 ? "yes" : "no",
		raw: { events: events.length, bad },
	};
}

/** #6279 slice 5: a provider capability is declared when truthy or an object. */
function providerDeclared(capabilities, key) {
	const value = capabilities?.[key];
	return (
		value === true ||
		isRecord(value) ||
		(Array.isArray(value) && value.length > 0)
	);
}

/** #6279 slice 5: the client's linkSupport declaration for location results. */
function linkSupportDeclared(rows) {
	const init = initializeRequest(rows);
	return init?.declares?.linkSupport === true;
}

/** #6279 slice 5: a response carried enough captured shape to judge. */
function responseShapeChecked(res) {
	return (
		res !== undefined &&
		(res.resultNull === true ||
			res.resultShape !== undefined ||
			res.resultEdit !== undefined ||
			res.resultLength !== undefined ||
			res.resultType !== undefined)
	);
}

const LOCATION_METHODS = [
	["textDocument/definition", "definitionProvider"],
	["textDocument/declaration", "declarationProvider"],
	["textDocument/typeDefinition", "typeDefinitionProvider"],
	["textDocument/implementation", "implementationProvider"],
];

/**
 * LOCATION_RESULT_SHAPES (#6279 slice 5): each location reply is a Location,
 * Location[], LocationLink[] or null, and LocationLink[] only when the client
 * declared linkSupport. `no` on an invalid shape or an undeclared link;
 * `inconclusive` when a reply is missing, errored, or a legacy log has no
 * captured shape; `n/a` when no location request was sent.
 */
export function classifyLocationResultShapes(rows, { capabilities } = {}) {
	const advertised = LOCATION_METHODS.filter(([, key]) =>
		providerDeclared(capabilities, key),
	);
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			LOCATION_METHODS.some(([method]) => method === r.method),
	);
	if (requests.length === 0)
		return advertised.length === 0
			? { cell: "n/a", raw: { reason: "server advertised no location method" } }
			: {
					cell: "inconclusive",
					raw: { reason: "no location request in the log" },
				};
	const linkSupport = linkSupportDeclared(rows);
	let checked = 0;
	let invalid = 0;
	let linksWithoutSupport = 0;
	let unanswered = 0;
	let errored = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) continue;
		const shape = res.resultShape;
		if (!shape) {
			invalid += 1;
			continue;
		}
		if (shape.array) {
			if (shape.locations + shape.locationLinks !== shape.count) {
				invalid += 1;
				continue;
			}
			if (shape.locations > 0 && shape.locationLinks > 0) {
				invalid += 1;
				continue;
			}
			if (shape.locationLinks > 0 && !linkSupport) {
				linksWithoutSupport += 1;
				continue;
			}
		} else if (shape.locations === 1 && shape.locationLinks === 0) {
			continue;
		} else {
			invalid += 1;
		}
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		linksWithoutSupport,
		unanswered,
		errored,
		unchecked,
	};
	if (invalid > 0 || linksWithoutSupport > 0) return { cell: "no", raw };
	if (unanswered > 0 || errored > 0 || unchecked > 0 || checked === 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "a location request was unanswered, errored or unchecked",
			},
		};
	return { cell: "yes", raw };
}

const NULL_RESULT_METHODS = [
	["textDocument/references", "referencesProvider"],
	["textDocument/hover", "hoverProvider"],
	["textDocument/signatureHelp", "signatureHelpProvider"],
];

/**
 * NULL_IS_NO_RESULT (#6279 slice 5): a references, hover or signatureHelp
 * reply is null, an empty array, or a valid result shape; null is no result.
 * `no` on an invalid non-null result, `inconclusive` when a reply is missing
 * or a legacy log has no shape, `n/a` when no such request was sent.
 */
export function classifyNullIsNoResult(rows, { capabilities } = {}) {
	const advertised = NULL_RESULT_METHODS.filter(([, key]) =>
		providerDeclared(capabilities, key),
	);
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			NULL_RESULT_METHODS.some(([method]) => method === r.method),
	);
	if (requests.length === 0)
		return advertised.length === 0
			? {
					cell: "n/a",
					raw: { reason: "server advertised no null-result method" },
				}
			: {
					cell: "inconclusive",
					raw: { reason: "no null-result request in the log" },
				};
	let checked = 0;
	let invalid = 0;
	let nulls = 0;
	let empties = 0;
	let unanswered = 0;
	let errored = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) {
			nulls += 1;
			continue;
		}
		const shape = res.resultShape;
		if (!shape) {
			invalid += 1;
			continue;
		}
		if (shape.array && shape.count === 0) {
			empties += 1;
			continue;
		}
		const ok =
			req.method === "textDocument/references"
				? shape.array && shape.locations === shape.count
				: req.method === "textDocument/hover"
					? !shape.array && shape.hoverValid === true
					: !shape.array && shape.signatureHelpValid === true;
		if (!ok) invalid += 1;
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		nulls,
		empties,
		unanswered,
		errored,
		unchecked,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (unanswered > 0 || errored > 0 || unchecked > 0 || checked === 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "a null-result request was unanswered, errored or unchecked",
			},
		};
	return { cell: "yes", raw };
}

/**
 * DOCUMENT_SYMBOL_SHAPES (#6279 slice 5): each documentSymbol reply is
 * DocumentSymbol[], SymbolInformation[] or null. `no` on any other shape,
 * `inconclusive` when a reply is missing or a legacy log has no shape, `n/a`
 * when the server declared no documentSymbolProvider.
 */
export function classifyDocumentSymbolShapes(rows, { capabilities } = {}) {
	if (!providerDeclared(capabilities, "documentSymbolProvider"))
		return {
			cell: "n/a",
			raw: { reason: "server declared no documentSymbolProvider" },
		};
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			r.method === "textDocument/documentSymbol",
	);
	if (requests.length === 0)
		return {
			cell: "inconclusive",
			raw: { reason: "no documentSymbol request in the log" },
		};
	let checked = 0;
	let invalid = 0;
	let unanswered = 0;
	let errored = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) continue;
		const shape = res.resultShape;
		if (
			!shape ||
			!shape.array ||
			(shape.documentSymbols !== shape.count &&
				shape.symbolInformations !== shape.count)
		)
			invalid += 1;
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		unanswered,
		errored,
		unchecked,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (unanswered > 0 || errored > 0 || unchecked > 0 || checked === 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "a documentSymbol request was unanswered, errored or unchecked",
			},
		};
	return { cell: "yes", raw };
}

/**
 * WORKSPACE_SYMBOL_SHAPES (#6279 slice 5): each workspace/symbol reply is
 * SymbolInformation[], WorkspaceSymbol[] or null; a range-less location only
 * when the client declared workspace.symbol.resolveSupport.
 */
export function classifyWorkspaceSymbolShapes(rows, { capabilities } = {}) {
	if (!providerDeclared(capabilities, "workspaceSymbolProvider"))
		return {
			cell: "n/a",
			raw: { reason: "server declared no workspaceSymbolProvider" },
		};
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			r.method === "workspace/symbol",
	);
	if (requests.length === 0)
		return {
			cell: "inconclusive",
			raw: { reason: "no workspace/symbol request in the log" },
		};
	const resolveSupport =
		initializeRequest(rows)?.declares?.workspaceSymbolResolveSupport === true;
	let checked = 0;
	let invalid = 0;
	let missingRange = 0;
	let unanswered = 0;
	let errored = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) continue;
		const shape = res.resultShape;
		if (!shape || !shape.array || shape.workspaceSymbols !== shape.count) {
			invalid += 1;
			continue;
		}
		if (shape.workspaceSymbolsMissingRange > 0) {
			if (resolveSupport) missingRange += shape.workspaceSymbolsMissingRange;
			else invalid += 1;
		}
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		missingRange,
		unanswered,
		errored,
		unchecked,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (unanswered > 0 || errored > 0 || unchecked > 0 || checked === 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason:
					"a workspace/symbol request was unanswered, errored or unchecked",
			},
		};
	return { cell: "yes", raw };
}

/**
 * CALL_HIERARCHY_TWO_STEP (#6279 slice 5): incoming/outgoing calls are asked
 * only for an item prepareCallHierarchy returned, of a server providing call
 * hierarchy, and their replies are arrays of calls or null.
 */
export function classifyCallHierarchyTwoStep(rows, { capabilities } = {}) {
	if (!providerDeclared(capabilities, "callHierarchyProvider"))
		return {
			cell: "n/a",
			raw: { reason: "server declared no callHierarchyProvider" },
		};
	const cancelled = cancelledRequestIds(rows);
	const prepare = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			r.method === "textDocument/prepareCallHierarchy",
	);
	if (prepare.length === 0)
		return {
			cell: "inconclusive",
			raw: { reason: "no prepareCallHierarchy request in the log" },
		};
	let prepareItems = 0;
	let prepareEmpty = 0;
	let prepareUnanswered = 0;
	let prepareErrored = 0;
	let invalid = 0;
	const prepared = [];
	for (const [i, req] of prepare) {
		const resIndex = rows.findIndex(
			(r, j) =>
				j > i && r.dir === "recv" && r.kind === "response" && r.id === req.id,
		);
		const res = resIndex < 0 ? undefined : rows[resIndex];
		if (!res) {
			prepareUnanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			prepareErrored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			prepareUnanswered += 1;
			continue;
		}
		if (res.resultNull === true) {
			prepareEmpty += 1;
			prepared.push({ resIndex, items: [] });
			continue;
		}
		const shape = res.resultShape;
		if (!shape || !shape.array || shape.callHierarchyItems !== shape.count) {
			invalid += 1;
			continue;
		}
		if (shape.count === 0) {
			prepareEmpty += 1;
			prepared.push({ resIndex, items: [] });
			continue;
		}
		prepareItems += shape.count;
		prepared.push({
			resIndex,
			items: Array.isArray(res.callItems) ? res.callItems : null,
		});
	}
	const calls = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			(r.method === "callHierarchy/incomingCalls" ||
				r.method === "callHierarchy/outgoingCalls"),
	);
	let callUnanswered = 0;
	let callErrored = 0;
	let callUnchecked = 0;
	let callChecked = 0;
	let beforePrepare = 0;
	let unpreparedItem = 0;
	for (const [i, req] of calls) {
		const earlier = prepared.filter((p) => p.resIndex < i);
		if (earlier.length === 0) {
			beforePrepare += 1;
			continue;
		}
		if (req.callItem === undefined) {
			callUnchecked += 1;
		} else if (req.callItem === null) {
			unpreparedItem += 1;
		} else {
			const known = earlier.filter((p) => p.items !== null);
			const wanted = JSON.stringify(req.callItem);
			const matched = known.some((p) =>
				p.items.some((item) => JSON.stringify(item) === wanted),
			);
			if (!matched) {
				if (known.length < earlier.length) callUnchecked += 1;
				else unpreparedItem += 1;
			}
		}
		const res = responseTo(rows, req.id, i);
		if (!res) {
			callUnanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			callErrored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			callUnanswered += 1;
			continue;
		}
		callChecked += 1;
		if (res.resultNull === true) continue;
		const shape = res.resultShape;
		const okShape =
			req.method === "callHierarchy/incomingCalls"
				? shape && shape.array && shape.incomingCalls === shape.count
				: shape && shape.array && shape.outgoingCalls === shape.count;
		if (!okShape) invalid += 1;
	}
	const raw = {
		prepare: prepare.length,
		prepareItems,
		prepareEmpty,
		calls: calls.length,
		callChecked,
		callUnchecked,
		beforePrepare,
		unpreparedItem,
		invalid,
		prepareUnanswered,
		prepareErrored,
		callUnanswered,
		callErrored,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (beforePrepare > 0)
		return {
			cell: "no",
			raw: { ...raw, reason: "calls sent before a prepareCallHierarchy reply" },
		};
	if (unpreparedItem > 0)
		return {
			cell: "no",
			raw: { ...raw, reason: "calls asked for an unprepared item" },
		};
	if (prepareItems === 0 && calls.length > 0)
		return {
			cell: "no",
			raw: { ...raw, reason: "calls asked with no prepared item" },
		};
	if (
		prepareUnanswered > 0 ||
		prepareErrored > 0 ||
		callUnanswered > 0 ||
		callErrored > 0
	)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "a call-hierarchy request was unanswered or errored",
			},
		};
	if (prepareItems === 0)
		return {
			cell: "n/a",
			raw: { ...raw, reason: "prepareCallHierarchy returned no item" },
		};
	if (calls.length === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no incoming/outgoing call request in the log" },
		};
	if (callUnchecked > 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "a call request carried no captured item" },
		};
	if (callChecked === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no call reply had a captured shape" },
		};
	return { cell: "yes", raw };
}

/**
 * VERSIONED_EDIT_STALE (#6279 slice 5): every textDocument edit in a
 * documentChanges list names the version it was computed for, in applyEdit
 * requests and rename results. `no` when one lacks a version, `n/a` when no
 * documentChanges text edit was observed, `inconclusive` for a legacy log
 * whose edit carries no version counts.
 */
export function classifyVersionedEditStale(rows, ctx = {}) {
	const edits = [];
	for (const row of rows) {
		if (row.edit?.shape === "documentChanges" || row.edit?.shape === "both")
			edits.push(row.edit);
		if (
			row.resultEdit?.shape === "documentChanges" ||
			row.resultEdit?.shape === "both"
		)
			edits.push(row.resultEdit);
	}
	if (edits.length === 0) {
		const editProbe = ctx.editProbe;
		if (editProbe && editProbe.outcome !== "executed")
			return {
				cell: "inconclusive",
				raw: {
					reason: `edit command ${editProbe.command}: ${editProbe.outcome}`,
				},
			};
		return {
			cell: "n/a",
			raw: { reason: "no documentChanges text edit observed" },
		};
	}
	let versioned = 0;
	let unversioned = 0;
	let unchecked = 0;
	for (const edit of edits) {
		if (
			typeof edit.versionedTextEdits !== "number" ||
			typeof edit.unversionedTextEdits !== "number"
		) {
			unchecked += 1;
			continue;
		}
		versioned += edit.versionedTextEdits;
		unversioned += edit.unversionedTextEdits;
	}
	const raw = { versioned, unversioned, unchecked };
	if (unversioned > 0) return { cell: "no", raw };
	if (unchecked > 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "legacy log without version counts" },
		};
	if (versioned === 0)
		return {
			cell: "n/a",
			raw: { ...raw, reason: "no documentChanges text edit observed" },
		};
	return { cell: "yes", raw };
}

/**
 * EXECUTE_COMMAND_EDITS (#6279 slice 5): each workspace/executeCommand was
 * advertised statically or by registration, and any workspace/applyEdit it
 * caused arrived before its response. `no` on an ungated command or an edit
 * after the response, `inconclusive` when unanswered, `n/a` when no command
 * ran or the command produced no edit.
 */
export function classifyExecuteCommandEdits(rows, ctx = {}) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			r.method === "workspace/executeCommand",
	);
	if (requests.length === 0) {
		const editProbe = ctx.editProbe;
		if (editProbe && editProbe.outcome !== "executed")
			return {
				cell: "inconclusive",
				raw: {
					reason: `edit command ${editProbe.command}: ${editProbe.outcome}`,
				},
			};
		return {
			cell: "n/a",
			raw: { reason: "no executeCommand request in the log" },
		};
	}
	const reply = initializeReply(rows);
	const capabilities = reply?.result?.capabilities;
	const advertised = new Set();
	const provider = capabilities?.executeCommandProvider;
	if (Array.isArray(provider?.commands))
		for (const c of provider.commands)
			if (typeof c === "string") advertised.add(c);
	for (const row of rows) {
		if (row.dir !== "recv" || row.method !== "client/registerCapability")
			continue;
		for (const reg of row.registrations ?? []) {
			if (reg?.method !== "workspace/executeCommand") continue;
			for (const c of reg.commands ?? [])
				if (typeof c === "string") advertised.add(c);
		}
	}
	let ungated = 0;
	let unanswered = 0;
	let inWindow = 0;
	let afterResponse = 0;
	for (const [i, req] of requests) {
		if (typeof req.command !== "string") {
			unanswered += 1;
			continue;
		}
		if (!advertised.has(req.command)) ungated += 1;
		const resIndex = rows.findIndex(
			(r, j) =>
				j > i && r.dir === "recv" && r.kind === "response" && r.id === req.id,
		);
		if (resIndex < 0) {
			unanswered += 1;
			continue;
		}
		for (let j = 0; j < rows.length; j += 1) {
			const r = rows[j];
			if (!(
				r.dir === "recv" &&
				r.kind === "request" &&
				r.method === "workspace/applyEdit"
			))
				continue;
			if (j > i && j < resIndex) inWindow += 1;
			else if (j > resIndex) afterResponse += 1;
		}
	}
	const raw = {
		requests: requests.length,
		advertised: advertised.size,
		ungated,
		unanswered,
		inWindow,
		afterResponse,
	};
	if (ungated > 0 || afterResponse > 0) return { cell: "no", raw };
	if (unanswered > 0) return { cell: "inconclusive", raw };
	if (inWindow === 0)
		return {
			cell: "n/a",
			raw: { ...raw, reason: "the command produced no workspace/applyEdit" },
		};
	return { cell: "yes", raw };
}

/**
 * #6247 slice S8: a rename refusal the LSP 3.18 response permits, keyed by the
 * closed reason label and the exact refusal code its upstream server sends.
 * RequestFailed is -32803; gleam's invalid-name is INVALID_PARAMS (-32602) and
 * shuck's rename-not-available is InvalidRequest (-32600). A label under any
 * other code, an unrecognized reason or a protocol fault stays inconclusive.
 */
const RENAME_REFUSAL_CODES = new Map([
	["request-failed", -32803],
	["rename-not-available", -32600],
	["invalid-name", -32602],
]);

function specAllowedRenameRefusal(res) {
	return (
		res?.errorCode !== undefined &&
		RENAME_REFUSAL_CODES.get(res.reason) === res.errorCode
	);
}

/**
 * RENAME_RESULT (#6279 slice 5, #6247 slice S8): LSP 3.18 #textDocument_rename
 * permits WorkspaceEdit | null, or an error when the element cannot be
 * renamed. A closed spec-allowed refusal reads `n/a` only when the probe
 * position resolved to a named symbol; a refusal at a lexical fallback
 * position stays inconclusive, as a prepareRename null or refusal does. A
 * checked valid reply still reads `yes`, and an unmatched error, absent reply
 * or uncaptured shape stays inconclusive. The probe sends no rename at a
 * position where prepareRename returned null or a refusal.
 */
export function classifyRenameResult(
	rows,
	{ capabilities, positionResolved } = {},
) {
	const declared = providerDeclared(capabilities, "renameProvider");
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			r.method === "textDocument/rename",
	);
	if (requests.length === 0) {
		if (!declared)
			return {
				cell: "n/a",
				raw: { reason: "server declared no renameProvider" },
			};
		const prepare = [...rows.entries()].filter(
			([, r]) =>
				clientSend(r) &&
				r.kind === "request" &&
				!cancelled.has(r.id) &&
				r.method === "textDocument/prepareRename",
		);
		let prepareState = "none";
		for (const [i, req] of prepare) {
			const res = responseTo(rows, req.id, i);
			if (!res) prepareState = "unanswered";
			else if (res.errorCode !== undefined)
				prepareState = specAllowedRenameRefusal(res) ? "refused" : "errored";
			else if (res.resultNull === true) prepareState = "null";
			else prepareState = "ready";
		}
		if (prepareState === "null")
			return positionResolved === true
				? {
						cell: "n/a",
						raw: { reason: "prepareRename returned null" },
					}
				: {
						cell: "inconclusive",
						raw: {
							reason:
								"prepareRename returned null at a fallback probe position",
						},
					};
		if (prepareState === "refused")
			return positionResolved === true
				? {
						cell: "n/a",
						raw: {
							reason: "prepareRename refused with a spec-allowed refusal",
						},
					}
				: {
						cell: "inconclusive",
						raw: {
							reason: "prepareRename refused at a fallback probe position",
						},
					};
		if (prepareState === "errored")
			return {
				cell: "inconclusive",
				raw: { reason: "prepareRename errored" },
			};
		return {
			cell: "inconclusive",
			raw: { reason: "no rename request in the log" },
		};
	}
	let checked = 0;
	let invalid = 0;
	let unanswered = 0;
	let errored = 0;
	let refused = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			if (specAllowedRenameRefusal(res)) refused += 1;
			else errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) continue;
		if (
			res.resultEdit !== undefined &&
			res.resultShape?.array === false &&
			["changes", "documentChanges", "both", "empty"].includes(
				res.resultEdit.shape,
			)
		)
			continue;
		invalid += 1;
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		unanswered,
		errored,
		refused,
		unchecked,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (errored > 0 || unanswered > 0 || unchecked > 0)
		return {
			cell: "inconclusive",
			raw: {
				...raw,
				reason: "a rename request was unanswered, errored or unchecked",
			},
		};
	if (refused > 0 && positionResolved !== true)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "rename refused at a fallback probe position" },
		};
	if (checked === 0 && refused > 0)
		return {
			cell: "n/a",
			raw: { ...raw, reason: "rename refused with a spec-allowed refusal" },
		};
	if (checked === 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: "no rename reply had a captured shape" },
		};
	return { cell: "yes", raw };
}

/**
 * CODE_ACTION_RESOLVE (#6279 slice 5): codeAction/resolve is sent only to a
 * server whose codeActionProvider declares resolveProvider. `yes` when a
 * resolvable action was returned and resolve was not sent to a server not
 * declaring resolveProvider; `no` when it was sent to one; `n/a` when no
 * resolvable action was observed.
 */
export function classifyCodeActionResolve(rows, { capabilities } = {}) {
	const provider = capabilities?.codeActionProvider;
	const declared = isRecord(provider) && provider.resolveProvider === true;
	const codeActionRequests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			r.method === "textDocument/codeAction",
	);
	const resolveRequests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			r.method === "codeAction/resolve",
	);
	let codeActionResponses = 0;
	let resolvableActions = 0;
	let unanswered = 0;
	for (const [i, req] of codeActionRequests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) continue;
		if (!responseShapeChecked(res)) {
			unanswered += 1;
			continue;
		}
		codeActionResponses += 1;
		if (res.resultShape)
			resolvableActions += res.resultShape.codeActionsWithoutEdit ?? 0;
	}
	const resolveSentToUndeclared = !declared ? resolveRequests.length : 0;
	const raw = {
		declaredResolve: declared,
		codeActionRequests: codeActionRequests.length,
		codeActionResponses,
		resolveRequests: resolveRequests.length,
		resolvableActions,
		resolveSentToUndeclared,
	};
	if (resolveSentToUndeclared > 0) return { cell: "no", raw };
	if (resolveRequests.length > 0) return { cell: "yes", raw };
	if (codeActionRequests.length === 0)
		return {
			cell: "n/a",
			raw: { ...raw, reason: "no codeAction request in the log" },
		};
	if (unanswered > 0) return { cell: "inconclusive", raw };
	if (resolvableActions > 0 && !declared) return { cell: "yes", raw };
	return {
		cell: "n/a",
		raw: { ...raw, reason: "no codeAction/resolve request observed" },
	};
}

/** #6279 slice 5: whether workspace.fileOperations names a file operation. */
function fileOperationDeclared(capabilities, operation) {
	const fileOps = capabilities?.workspace?.fileOperations;
	return (
		isRecord(fileOps) &&
		fileOps[operation] !== undefined &&
		fileOps[operation] !== false
	);
}

/**
 * WILL_RENAME_EDIT (#6279 slice 5): a willRenameFiles reply is a WorkspaceEdit
 * or null; a slow or failing answer may be dropped, so a missing answer is
 * inconclusive.
 */
export function classifyWillRenameEdit(rows, { capabilities } = {}) {
	const declared = fileOperationDeclared(capabilities, "willRename");
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			r.method === "workspace/willRenameFiles",
	);
	if (requests.length === 0) {
		if (!declared)
			return {
				cell: "n/a",
				raw: { reason: "server declared no willRename file operation" },
			};
		return {
			cell: "inconclusive",
			raw: { reason: "no willRenameFiles request in the log" },
		};
	}
	let checked = 0;
	let invalid = 0;
	let unanswered = 0;
	let errored = 0;
	let unchecked = 0;
	for (const [i, req] of requests) {
		const res = responseTo(rows, req.id, i);
		if (!res) {
			unanswered += 1;
			continue;
		}
		if (res.errorCode !== undefined) {
			errored += 1;
			continue;
		}
		if (!responseShapeChecked(res)) {
			unchecked += 1;
			continue;
		}
		checked += 1;
		if (res.resultNull === true) continue;
		if (
			res.resultEdit !== undefined &&
			res.resultShape?.array === false &&
			["changes", "documentChanges", "both", "empty"].includes(
				res.resultEdit.shape,
			)
		)
			continue;
		invalid += 1;
	}
	const raw = {
		requests: requests.length,
		checked,
		invalid,
		unanswered,
		errored,
		unchecked,
	};
	if (invalid > 0) return { cell: "no", raw };
	if (unanswered > 0 || errored > 0 || unchecked > 0 || checked === 0)
		return { cell: "inconclusive", raw };
	return { cell: "yes", raw };
}

/**
 * #6315 F10: which file-operation probes the driver drives, and why not others.
 * `createdFileNotice` is the server's trait: the driver must not send a notice
 * production withholds, or the row reads `yes` for a message nobody sends (#6712).
 */
export function fileOperationProbePlan(
	capabilities,
	{ createdFileNotice = "send" } = {},
) {
	const declaresCreate = fileOperationDeclared(capabilities, "didCreate");
	const createWithheld = declaresCreate && createdFileNotice !== "send";
	const sends = {
		willRename: fileOperationDeclared(capabilities, "willRename"),
		didRename: fileOperationDeclared(capabilities, "didRename"),
		didCreate: declaresCreate && !createWithheld,
	};
	const didDelete = fileOperationDeclared(capabilities, "didDelete");
	return {
		sends,
		notDriven: {
			...(didDelete
				? {
						didDelete:
							"pi-lens client declares no didDelete capability and FILE_OPERATION_NOTICES covers didRenameFiles and didCreateFiles",
					}
				: {}),
			...(createWithheld
				? {
						didCreate: `pi-lens does not send didCreateFiles to this server (createdFileNotice: ${createdFileNotice})`,
					}
				: {}),
		},
	};
}

/** #6315 F10: run the planned file-operation probes through the given handlers. */
export async function driveFileOperationProbes(
	plan,
	{ oldPath, newPath, createUri },
	handlers,
) {
	const driven = [];
	if (plan.sends.willRename) {
		driven.push("willRename");
		await handlers.willRename(oldPath, newPath);
	}
	if (plan.sends.didRename) {
		driven.push("didRename");
		await handlers.didRename(oldPath, newPath);
	}
	if (plan.sends.didCreate) {
		driven.push("didCreate");
		await handlers.didCreate(createUri);
	}
	return driven;
}

function createNoticeValid(row) {
	if (row.files === undefined) return null;
	return (
		Array.isArray(row.files) &&
		row.files.length > 0 &&
		row.files.every((u) => typeof u === "string" && u.length > 0)
	);
}

function renameNoticeValid(row) {
	if (row.filePairs === undefined)
		return row.files === undefined ? null : false;
	return (
		Array.isArray(row.filePairs) &&
		row.filePairs.length > 0 &&
		row.filePairs.every(
			(p) =>
				isRecord(p) &&
				typeof p.oldUri === "string" &&
				p.oldUri.length > 0 &&
				typeof p.newUri === "string" &&
				p.newUri.length > 0,
		)
	);
}

/**
 * FILE_OPERATION_NOTICES (#6279 slice 5, #6315 F1/F2/F10): after a client
 * rename or create the server is told with didRenameFiles or didCreateFiles.
 * A legacy schema-9 row with no captured file field is unchecked and reads
 * inconclusive, never malformed; a new notice wireRow captured as malformed
 * reads `no`. Each declared operation is judged separately.
 */
export function classifyFileOperationNotices(rows, { capabilities } = {}) {
	const didRename = fileOperationDeclared(capabilities, "didRename");
	const didCreate = fileOperationDeclared(capabilities, "didCreate");
	const didDelete = fileOperationDeclared(capabilities, "didDelete");
	const notDriven = didDelete
		? {
				didDelete:
					"pi-lens client declares no didDelete capability; FILE_OPERATION_NOTICES covers didRenameFiles and didCreateFiles",
			}
		: undefined;
	const notices = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "notification" &&
			(r.method === "workspace/didRenameFiles" ||
				r.method === "workspace/didCreateFiles"),
	);
	if (notices.length === 0) {
		if (!didRename && !didCreate)
			return {
				cell: "n/a",
				raw: {
					reason: "server declared no didRename or didCreate file operation",
					declaredDidRename: didRename,
					declaredDidCreate: didCreate,
					...(notDriven ? { notDriven } : {}),
				},
			};
		return {
			cell: "inconclusive",
			raw: {
				reason: "no file-operation notice in the log",
				declaredDidRename: didRename,
				declaredDidCreate: didCreate,
				...(notDriven ? { notDriven } : {}),
			},
		};
	}
	let invalid = 0;
	let unchecked = 0;
	const seen = { didRename: false, didCreate: false };
	for (const [, row] of notices) {
		const isRename = row.method === "workspace/didRenameFiles";
		if (isRename) seen.didRename = true;
		else seen.didCreate = true;
		const valid = isRename ? renameNoticeValid(row) : createNoticeValid(row);
		if (valid === null) unchecked += 1;
		else if (!valid) invalid += 1;
	}
	const missing = [];
	if (didRename && !seen.didRename) missing.push("didRenameFiles");
	if (didCreate && !seen.didCreate) missing.push("didCreateFiles");
	const raw = {
		notices: notices.length,
		invalid,
		unchecked,
		missing,
		declaredDidRename: didRename,
		declaredDidCreate: didCreate,
		declaredDidDelete: didDelete,
		...(notDriven ? { notDriven } : {}),
	};
	if (invalid > 0) return { cell: "no", raw };
	if (unchecked > 0) return { cell: "inconclusive", raw };
	if (missing.length > 0)
		return {
			cell: "inconclusive",
			raw: { ...raw, reason: `no notice for declared ${missing.join(", ")}` },
		};
	return { cell: "yes", raw };
}

/**
 * #6279 slice 5: the driver's batched request window, derived from a measured
 * request-response span on the same server (never a fixed cap): twice the
 * measured span plus the same margin the watched control uses.
 */
export function probeRequestWindowMs(measuredSpanMs) {
	const span =
		Number.isFinite(measuredSpanMs) && measuredSpanMs > 0 ? measuredSpanMs : 0;
	return Math.ceil(span) * 2 + WATCHED_CONTROL_MARGIN_MS;
}

const PROBE_KEYWORDS = new Set([
	"fn",
	"func",
	"function",
	"fun",
	"def",
	"defn",
	"defmodule",
	"let",
	"var",
	"const",
	"pub",
	"class",
	"module",
	"package",
	"import",
	"export",
	"return",
	"void",
	"int",
	"string",
	"if",
	"else",
	"end",
	"echo",
	"true",
	"false",
	"null",
	"nil",
	"output",
	"value",
	"local",
	"static",
	"public",
	"private",
	"type",
	"struct",
	"enum",
	"impl",
	"use",
	"mod",
	"match",
	"while",
	"for",
	"in",
	"lambda",
	"do",
]);

const PROBE_COMMENT_PREFIXES = ["//", "#", "--", "/*", "(*", "*", ";", "<!--"];

function probeHeaderLine(trimmed) {
	return /^(?:package|import)\b/.test(trimmed) || /^\(ns\b/.test(trimmed);
}

/** Identifiers on one line, skipping quoted strings. */
function lineIdentifiers(line) {
	const tokens = [];
	let i = 0;
	while (i < line.length) {
		const ch = line[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			i += 1;
			while (i < line.length) {
				if (line[i] === "\\") i += 2;
				else if (line[i] === ch) {
					i += 1;
					break;
				} else i += 1;
			}
			continue;
		}
		const m = /[A-Za-z_][A-Za-z0-9_]*/y;
		m.lastIndex = i;
		const match = m.exec(line);
		if (!match) {
			i += 1;
			continue;
		}
		tokens.push({ word: match[0], index: i });
		i += match[0].length;
	}
	return tokens;
}

function isIdentifierAt(text, pos) {
	if (!isPosition(pos)) return false;
	const lines = String(text ?? "").split("\n");
	const line = lines[pos.line];
	if (typeof line !== "string") return false;
	const trimmed = line.trimStart();
	if (probeHeaderLine(trimmed)) return false;
	const ch = line[pos.character];
	if (typeof ch !== "string") return false;
	let quote;
	for (let i = 0; i < pos.character; i += 1) {
		const c = line[i];
		if (quote) {
			if (c === "\\") i += 1;
			else if (c === quote) quote = undefined;
		} else if (c === '"' || c === "'" || c === "`") quote = c;
	}
	if (quote !== undefined) return false;
	return /[A-Za-z_$"'`]/.test(ch);
}

function namePositionInRange(text, range, name) {
	if (typeof name !== "string" || name.length === 0 || !isRange(range))
		return undefined;
	const lines = String(text ?? "").split("\n");
	const lastLine = Math.min(range.end.line, lines.length - 1);
	for (let line = range.start.line; line <= lastLine; line += 1) {
		const lineText = lines[line];
		if (typeof lineText !== "string") continue;
		const from = line === range.start.line ? range.start.character : 0;
		const to = line === range.end.line ? range.end.character : lineText.length;
		let index = lineText.indexOf(name, Math.max(0, from));
		while (index !== -1 && index + name.length <= to) {
			const before = index > 0 ? lineText[index - 1] : "";
			const after = lineText[index + name.length] ?? "";
			if (
				!/[A-Za-z0-9_$]/.test(before) &&
				!/[A-Za-z0-9_$]/.test(after) &&
				isIdentifierAt(text, { line, character: index })
			)
				return { line, character: index };
			index = lineText.indexOf(name, index + 1);
		}
	}
	return undefined;
}

function symbolProbePosition(symbols, text) {
	const stack = Array.isArray(symbols)
		? [...symbols].reverse()
		: symbols
			? [symbols]
			: [];
	while (stack.length > 0) {
		const item = stack.pop();
		if (!isRecord(item)) continue;
		const named = typeof item.name === "string" && item.name.length > 0;
		if (named && isRange(item.selectionRange)) {
			if (isIdentifierAt(text, item.selectionRange.start))
				return item.selectionRange.start;
		} else if (named && isRange(item.location?.range)) {
			const pos = namePositionInRange(text, item.location.range, item.name);
			if (pos) return pos;
		}
		if (Array.isArray(item.children))
			for (let i = item.children.length - 1; i >= 0; i -= 1)
				stack.push(item.children[i]);
	}
	return undefined;
}

/**
 * The probe position a seeded document carries: a resolvable symbol from the
 * server's documentSymbol reply when one points at a name position (a
 * DocumentSymbol selectionRange, its children included, or the exact name text
 * inside a SymbolInformation location.range), else the first identifier on the
 * first non-comment, non-header line that is not a language keyword and not
 * inside a quoted string. Returns `resolved: true` only for the symbol source;
 * the lexical guess is `resolved: false` and falls back to 0:0.
 */
export function probePosition(text, symbols) {
	const fromSymbols = symbolProbePosition(symbols, text);
	if (fromSymbols) return { ...fromSymbols, resolved: true };
	const lines = String(text ?? "").split("\n");
	for (let line = 0; line < lines.length; line += 1) {
		const trimmed = lines[line].trimStart();
		if (
			trimmed === "" ||
			probeHeaderLine(trimmed) ||
			PROBE_COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
		)
			continue;
		for (const token of lineIdentifiers(lines[line])) {
			if (token.word.length < 2 || PROBE_KEYWORDS.has(token.word)) continue;
			return { line, character: token.index, resolved: false };
		}
	}
	return { line: 0, character: 0, resolved: false };
}

/**
 * #6247 slice S8: the LSP 3.18 PrepareRenameResult range.start when the server
 * supports prepareRename and says the position is renameable, else `fallback`.
 */
export function renameProbePosition(prepareResult, fallback) {
	if (!isRecord(prepareResult)) return fallback;
	const range = isRange(prepareResult) ? prepareResult : prepareResult.range;
	if (isRange(range)) return range.start;
	return fallback;
}

/**
 * #6247 slice S8: the result-shape probe's prepareRename, rename and
 * workspace/symbol sends. A server declaring renameProvider.prepareProvider
 * is asked first at `position`: a null prepareRename result means LSP 3.18
 * deems a rename invalid there, so no rename is sent, and a non-null result
 * yields the prepared range start (or the probe position for
 * defaultBehavior). workspace/symbol gets twice the measured request window.
 */
export function resultShapeProbePlan({
	capabilities,
	uri,
	position,
	workspaceSymbolQuery,
	windowMs,
}) {
	const cap = capabilities ?? {};
	const provider = (v) => v !== undefined && v !== null && v !== false;
	const prepare =
		provider(cap.renameProvider) &&
		typeof cap.renameProvider === "object" &&
		cap.renameProvider.prepareProvider === true
			? {
					method: "textDocument/prepareRename",
					params: { textDocument: { uri }, position },
				}
			: null;
	return {
		prepare,
		rename: (prepareResult) => {
			if (!provider(cap.renameProvider)) return null;
			if (
				prepare !== null &&
				(prepareResult === null || prepareResult === undefined)
			)
				return null;
			return {
				method: "textDocument/rename",
				params: {
					textDocument: { uri },
					position:
						prepare === null
							? position
							: renameProbePosition(prepareResult, position),
					newName: PROBE_RENAME_NAME,
				},
			};
		},
		workspaceSymbol: provider(cap.workspaceSymbolProvider)
			? {
					method: "workspace/symbol",
					params: { query: workspaceSymbolQuery },
					waitMs: windowMs * 2,
				}
			: null,
	};
}

export const PROBES = {
	"initialize-raw": (rows) => classifyInitializeRaw(rows),
	"publish-version": (rows, ctx) => classifyPublishVersion(rows, ctx),
	"republish-on-change": (rows, ctx) => classifyRepublishOnChange(rows, ctx),
	"resend-identical": (rows, ctx) => classifyResendIdentical(rows, ctx),
	"workspace-edit-shape": (rows, ctx) => classifyWorkspaceEditShape(rows, ctx),
	"apply-edit-answer": (rows, ctx) => classifyApplyEditAnswer(rows, ctx),
	"first-publish": (rows, ctx) => classifyFirstPublish(rows, ctx),
	"stale-after-burst": (rows, ctx) => classifyStaleAfterBurst(rows, ctx),
	"save-changes-answer": (rows, ctx) => classifySaveChangesAnswer(rows, ctx),
	"save-after-change-order": (rows, ctx) =>
		classifySaveAfterChangeOrder(rows, ctx),
	"rules-refreshed": (rows, ctx) => classifyRulesRefreshed(rows, ctx),
	"document-analyzed": (rows, ctx) => classifyDocumentAnalyzed(rows, ctx),
	"workdone-progress": (rows, ctx) => classifyWorkDoneProgress(rows, ctx),
	"resource-operation-order": (rows, ctx) =>
		classifyResourceOperationOrder(rows, ctx),
	// #6279 slice 3.
	"watched-files-notice": (rows, ctx) => classifyWatchedFilesNotice(rows, ctx),
	"initialized-once": (rows) => classifyInitializedOnce(rows),
	"shutdown-then-exit": (rows) => classifyShutdownThenExit(rows),
	"open-close-balanced": (rows, ctx) => classifyOpenCloseBalanced(rows, ctx),
	"close-after-open": (rows, ctx) => classifyCloseAfterOpen(rows, ctx),
	"change-version-increases": (rows, ctx) =>
		classifyChangeVersionIncreases(rows, ctx),
	"cancel-request": (rows) => classifyCancelRequest(rows),
	"pull-unchanged": (rows, ctx) => classifyPullUnchanged(rows, ctx),
	"pull-related-documents": (rows, ctx) =>
		classifyPullRelatedDocuments(rows, ctx),
	"diagnostic-refresh": (rows, ctx) => classifyDiagnosticRefresh(rows, ctx),
	"server-cancelled-retrigger": (rows, ctx) =>
		classifyServerCancelledRetrigger(rows, ctx),
	"position-encoding": (rows) => classifyPositionEncoding(rows),
	// #6279 slice 4.
	"midwrite-recovery": (rows, ctx) => classifyMidwriteRecovery(rows, ctx),
	"server-status-ready": (rows, ctx) => classifyServerStatusReady(rows, ctx),
	"content-modified-retry": (rows) => classifyContentModifiedRetry(rows),
	"configuration-answer": (rows) => classifyConfigurationAnswer(rows),
	"configuration-push": (rows) => classifyConfigurationPush(rows),
	"workspace-folders-answer": (rows) => classifyWorkspaceFoldersAnswer(rows),
	"capability-gated-request": (rows) => classifyCapabilityGatedRequest(rows),
	"dynamic-registration": (rows) => classifyDynamicRegistration(rows),
	"dynamic-unregistration": (rows) => classifyDynamicUnregistration(rows),
	"progress-create-answer": (rows) => classifyProgressCreateAnswer(rows),
	"show-message": (rows) => classifyShowMessage(rows),
	"telemetry-event": (rows) => classifyTelemetryEvent(rows),
	// #6279 slice 5.
	"versioned-edit-stale": (rows, ctx) => classifyVersionedEditStale(rows, ctx),
	"execute-command-edits": (rows, ctx) =>
		classifyExecuteCommandEdits(rows, ctx),
	"rename-result": (rows, ctx) => classifyRenameResult(rows, ctx),
	"code-action-resolve": (rows, ctx) => classifyCodeActionResolve(rows, ctx),
	"will-rename-edit": (rows, ctx) => classifyWillRenameEdit(rows, ctx),
	"file-operation-notices": (rows, ctx) =>
		classifyFileOperationNotices(rows, ctx),
	"location-result-shapes": (rows, ctx) =>
		classifyLocationResultShapes(rows, ctx),
	"null-is-no-result": (rows, ctx) => classifyNullIsNoResult(rows, ctx),
	"document-symbol-shapes": (rows, ctx) =>
		classifyDocumentSymbolShapes(rows, ctx),
	"workspace-symbol-shapes": (rows, ctx) =>
		classifyWorkspaceSymbolShapes(rows, ctx),
	"call-hierarchy-two-step": (rows, ctx) =>
		classifyCallHierarchyTwoStep(rows, ctx),
};

/** A server that takes didChange: a full or incremental sync kind. */
const TAKES_CHANGES = {
	path: "textDocumentSync.change",
	read: (capabilities) => syncKind(capabilities),
	promises: (kind) => kind === "full" || kind === "incremental",
};

/**
 * #6279: per probed rule, the capability in the `initialize` reply that
 * promises the behaviour (`path`, read by `read`, a promise when `promises`
 * holds), and the fields of the probe's raw record that state what the server
 * did. A rule with no `path` binds every server that reaches the probe: a
 * `spec` rule through the 3.18 text, a `policy` rule through pi-lens's
 * assumption. A probed rule missing here reads `unjudged`.
 *
 * `measures` says what the rule's probe reads off the wire (#6279 slice 2);
 * the matrix carries it beside each rule, so a reader of a verdict sees what
 * stood behind it.
 */
export const DECLARED = {
	INITIALIZE_RAW: {
		measures: "the initialize reply's capabilities and serverInfo",
		observe: (raw) => raw.textDocumentSync ?? null,
	},
	PUBLISH_VERSION: {
		measures:
			"whether publishes carry a version, and whether a send's last publish names an older version no later publish corrects",
		observe: (raw) => ({
			shape: raw.shape ?? null,
			lagging: raw.laggingSends?.length ?? null,
		}),
	},
	REPUBLISH_ON_CHANGE: {
		...TAKES_CHANGES,
		measures:
			"whether each didChange before the re-send is answered, a silence counted once a later change is answered",
		observe: (raw) => ({
			silentAfter: raw.silentAfter ?? null,
			cleanToClean: raw.cleanToClean ?? null,
		}),
	},
	// A declared sync promises to take changes, not to publish for unchanged
	// bytes, so this policy rule is gated on nothing (#6279 F1).
	RESEND_IDENTICAL_ANSWERED: {
		measures:
			"whether the last text sent again, only the version moved, is answered once the change before it was",
		observe: (raw) => ({ answers: raw.answers ?? null }),
	},
	// The server's act: the edit it sends carries one container.
	WORKSPACE_EDIT_SHAPE: {
		measures:
			"the containers of each workspace/applyEdit an advertised edit command sent",
		observe: (raw) => ({ shapes: raw.shapes ?? null }),
	},
	// The client's act (#6279 F7): the server only sends the request; the
	// declaration and the answer the cell judges are the client's.
	APPLY_EDIT_ANSWER: {
		actor: "client",
		measures:
			"the client's declaration of workspace.applyEdit and its answer to each request",
		observe: (raw) =>
			raw.reason !== undefined
				? { reason: raw.reason }
				: {
						requests: raw.requests ?? null,
						applied: raw.applied ?? null,
						malformed: raw.malformed ?? null,
					},
	},
	// #6279 slice 2.
	FIRST_PUBLISH: {
		measures:
			"whether every answer to didOpen carries the first one's set, and the first one's count is the seed-again change's",
		observe: (raw) => ({
			first: raw.first ?? null,
			seedAgain: raw.seedAgain ?? null,
		}),
	},
	// A server that takes no change cannot see a burst of them.
	STALE_AFTER_BURST: {
		...TAKES_CHANGES,
		measures:
			"whether a publish stamped as the second of two changes sent in one tick carries the first one's findings; on a server that stamps none, whether the window settles on them",
		observe: (raw) => ({
			stamped: raw.stamped ?? null,
			stale: raw.stale ?? null,
		}),
	},
	SAVE_CHANGES_ANSWER: {
		measures:
			"whether the last change is answered before any save, and whether a bare didSave after it adds a publish",
		observe: (raw) => ({
			changeAnswered: raw.changeAnswered ?? null,
			savePublishes: raw.savePublishes ?? null,
		}),
	},
	// The client sends didSave only to a server that declared it, so the
	// order is a promise only there.
	SAVE_AFTER_CHANGE_ORDER: {
		path: "textDocumentSync.save",
		read: (capabilities) => saveKind(capabilities),
		promises: (kind) => kind !== "none",
		measures:
			"whether a ranged change and a didSave in one tick are answered with the set the same text got before",
		observe: (raw) => ({
			expected: raw.expected ?? null,
			settled: raw.settled ?? null,
		}),
	},
	RULES_REFRESHED: {
		measures:
			"the document's publishes before and after semgrep/rulesRefreshed",
		observe: (raw) => raw.notice ?? null,
	},
	DOCUMENT_ANALYZED: {
		measures:
			"the publishes stamped with a version after fsharp/documentAnalyzed names that version",
		observe: (raw) => raw.analyzed ?? null,
	},
	WORKDONE_PROGRESS_READY: {
		measures:
			"whether a publish arrives after every $/progress token begun since its send has ended",
		observe: (raw) => ({ late: raw.late ?? null, early: raw.early ?? null }),
	},
	// The client's act too: the server lists the operations, the client runs
	// them in order and answers where it stopped.
	RESOURCE_OPERATION_ORDER: {
		actor: "client",
		measures:
			"whether every workspace/applyEdit carrying a create, rename or delete got an answer, and a refusal names a change the edit holds",
		observe: (raw) =>
			raw.reason !== undefined
				? { reason: raw.reason }
				: {
						requests: raw.requests ?? null,
						applied: raw.applied ?? null,
						misplaced: raw.misplaced ?? null,
					},
	},
	// #6279 slice 3. A watcher has no static capability: the declaration is
	// the registration, read off the probe's own record.
	WATCHED_FILES_NOTICE: {
		path: "client/registerCapability workspace/didChangeWatchedFiles",
		readRaw: (raw) => raw.registered ?? null,
		promises: (registered) => registered === true,
		measures:
			"on a server that registered a watcher or carries a watch flag: whether a document opened after a Created event for it is answered, and whether a Changed event for its unchanged bytes brings another set",
		observe: (raw) => ({
			createdOpen: raw.createdOpen ?? null,
			echo: raw.echo ?? null,
		}),
	},
	CANCEL_REQUEST: {
		measures:
			"whether a documentSymbol request cancelled right after it was sent still gets a response, the server shown live by a later answer",
		observe: (raw) => ({
			answered: raw.answered ?? null,
			cancelled: raw.cancelled ?? null,
		}),
	},
	PULL_UNCHANGED: {
		measures:
			"two pulls of the probed document on a pull server, the second with the first report's resultId: whether an unchanged report answers a pull that carried none",
		observe: (raw) => ({ reports: raw.reports ?? null }),
	},
	PULL_RELATED_DOCUMENTS: {
		measures:
			"the related documents the pull reports carry; the client declares no relatedDocumentSupport (#6231 measured rust-analyzer sending none either way), so nothing is judged",
		observe: (raw) => ({ related: raw.related ?? null }),
	},
	DIAGNOSTIC_REFRESH: {
		measures:
			"the workspace/diagnostic/refresh requests a server sent; the optional request is n/a only without pull diagnostics; an observed request conforms only with its reply and a validated pull after it",
		observe: (raw) => ({ refreshes: raw.refreshes ?? null }),
	},
	SERVER_CANCELLED_RETRIGGER: {
		measures:
			"whether a pull is answered with ServerCancelled, and its retriggerRequest; asking again is the client's act, which the raw pull does not exercise",
		observe: (raw) => ({ serverCancelled: raw.serverCancelled ?? null }),
	},
	POSITION_ENCODING: {
		measures:
			"the encoding the initialize reply chose against the client's offer; the positions themselves are not compared",
		observe: (raw) => ({
			offered: raw.offered ?? null,
			chosen: raw.chosen ?? null,
		}),
	},
	// The client row (#6279 slice 3): each rule judged on every measured
	// server's trace and reported once; `observe` reads the aggregate.
	INITIALIZED_ONCE: {
		actor: "client",
		measures:
			"on every measured server's trace, one initialized after the initialize reply and before any other client request or notification",
		observe: (raw) => clientAggregate(raw),
	},
	SHUTDOWN_THEN_EXIT: {
		actor: "client",
		measures:
			"on every measured server's trace, the client's graceful shutdown: exit once, after the shutdown response, and nothing else after shutdown",
		observe: (raw) => clientAggregate(raw),
	},
	OPEN_CLOSE_BALANCED: {
		actor: "client",
		measures:
			"a document the client itself opens, changes and closes on every measured server: no second didOpen before a didClose",
		observe: (raw) => clientAggregate(raw),
	},
	CLOSE_AFTER_OPEN: {
		actor: "client",
		measures:
			"a document the client itself opens, changes and closes on every measured server: no didClose without an open",
		observe: (raw) => clientAggregate(raw),
	},
	CHANGE_VERSION_INCREASES: {
		actor: "client",
		measures:
			"a document the client itself opens, changes and closes on every measured server: each didChange version above the last",
		observe: (raw) => clientAggregate(raw),
	},
	// #6279 slice 4.
	MIDWRITE_RECOVERY: {
		...TAKES_CHANGES,
		measures:
			"whether the settled publish for the clean change replaces and clears the seed document's findings (count 0)",
		observe: (raw) => ({
			seedCount: raw.seedCount ?? null,
			cleanCount: raw.cleanCount ?? null,
		}),
	},
	SERVER_STATUS_READY: {
		measures:
			"whether an empty publish before experimental/serverStatus quiescent:true is followed by a non-empty publish after it",
		observe: (raw) => ({
			quiescent: raw.quiescent ?? null,
			emptyBefore: raw.emptyBefore ?? null,
			nonEmptyAfter: raw.nonEmptyAfter ?? null,
		}),
	},
	CONTENT_MODIFIED_RETRY: {
		measures:
			"whether any server response carried ContentModified (-32801); client retry is not exercised by the raw driver",
		observe: (raw) => ({ contentModified: raw.contentModified ?? null }),
	},
	CONFIGURATION_ANSWER: {
		actor: "client",
		measures:
			"on every measured server's trace, whether each workspace/configuration request got a client array response matching the requested item count",
		observe: (raw) => clientAggregate(raw),
	},
	CONFIGURATION_PUSH: {
		measures:
			"whether workspace/didChangeConfiguration notifications went after initialized and left the server responsive",
		observe: (raw) => ({
			pushes: raw.pushes ?? null,
			beforeInit: raw.beforeInit ?? null,
		}),
	},
	WORKSPACE_FOLDERS_ANSWER: {
		actor: "client",
		measures:
			"on every measured server's trace, whether each workspace/workspaceFolders request got an array or null response",
		observe: (raw) => clientAggregate(raw),
	},
	CAPABILITY_GATED_REQUEST: {
		actor: "client",
		measures:
			"on every measured server's trace, whether every capability-gated client request was advertised statically or dynamically registered",
		observe: (raw) => clientAggregate(raw),
	},
	DYNAMIC_REGISTRATION: {
		measures:
			"whether each client/registerCapability request carried well-formed registrations and got a non-error client answer",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			malformed: raw.malformed ?? null,
			unanswered: raw.unanswered ?? null,
		}),
	},
	DYNAMIC_UNREGISTRATION: {
		measures:
			"whether each client/unregisterCapability withdrew a previously registered id/method and got a non-error client answer",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			unknown: raw.unknown ?? null,
			unanswered: raw.unanswered ?? null,
		}),
	},
	PROGRESS_CREATE_ANSWER: {
		actor: "client",
		measures:
			"on every measured server's trace, whether every window/workDoneProgress/create request got a non-error client response",
		observe: (raw) => clientAggregate(raw),
	},
	SHOW_MESSAGE: {
		actor: "client",
		measures:
			"on every measured server's trace, whether window/showMessage arrived as a valid notification with no client response",
		observe: (raw) => clientAggregate(raw),
	},
	TELEMETRY_EVENT: {
		actor: "client",
		measures:
			"on every measured server's trace, whether telemetry/event arrived as a notification with no client response",
		observe: (raw) => clientAggregate(raw),
	},
	// #6279 slice 5.
	VERSIONED_EDIT_STALE: {
		measures:
			"whether each textDocument edit in a documentChanges list names its document version, in applyEdit requests and rename results",
		observe: (raw) => ({
			versioned: raw.versioned ?? null,
			unversioned: raw.unversioned ?? null,
		}),
	},
	EXECUTE_COMMAND_EDITS: {
		// #6315 F9: the ungated command is the client's send; an applyEdit
		// arriving after the response is the server's act.
		actorOf: (raw) => {
			if (raw?.afterResponse > 0) return "server";
			if (raw?.ungated > 0) return "client";
			return null;
		},
		measures:
			"whether each workspace/executeCommand was advertised statically or by registration, and its applyEdit requests arrived before its response",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			ungated: raw.ungated ?? null,
			inWindow: raw.inWindow ?? null,
			afterResponse: raw.afterResponse ?? null,
		}),
	},
	RENAME_RESULT: {
		path: "renameProvider",
		read: (capabilities) =>
			providerDeclared(capabilities, "renameProvider") ? "declared" : "absent",
		promises: (value) => value === "declared",
		measures: "the shape of each rename reply: null or a WorkspaceEdit",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
		}),
	},
	CODE_ACTION_RESOLVE: {
		actor: "client",
		measures:
			"whether codeAction/resolve was sent only to a server whose codeActionProvider declares resolveProvider",
		observe: (raw) => ({
			declaredResolve: raw.declaredResolve ?? null,
			resolveRequests: raw.resolveRequests ?? null,
			resolvableActions: raw.resolvableActions ?? null,
		}),
	},
	WILL_RENAME_EDIT: {
		path: "workspace.fileOperations.willRename",
		read: (capabilities) =>
			fileOperationDeclared(capabilities, "willRename") ? "declared" : "absent",
		promises: (value) => value === "declared",
		measures:
			"the shape of each willRenameFiles reply: null or a WorkspaceEdit, or no reply",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
		}),
	},
	FILE_OPERATION_NOTICES: {
		actor: "client",
		path: "workspace.fileOperations.didRename or didCreate",
		read: (capabilities) =>
			fileOperationDeclared(capabilities, "didRename") ||
			fileOperationDeclared(capabilities, "didCreate")
				? "declared"
				: "absent",
		promises: (value) => value === "declared",
		measures:
			"whether a workspace/didRenameFiles or workspace/didCreateFiles notice was sent with a file list",
		observe: (raw) => ({
			notices: raw.notices ?? null,
			invalid: raw.invalid ?? null,
		}),
	},
	LOCATION_RESULT_SHAPES: {
		measures:
			"the result shape of each definition/declaration/typeDefinition/implementation reply against the client's declared linkSupport",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
			linksWithoutSupport: raw.linksWithoutSupport ?? null,
		}),
	},
	NULL_IS_NO_RESULT: {
		measures:
			"whether each references/hover/signatureHelp reply is null, empty, or a valid result shape",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
			nulls: raw.nulls ?? null,
		}),
	},
	DOCUMENT_SYMBOL_SHAPES: {
		path: "documentSymbolProvider",
		read: (capabilities) =>
			providerDeclared(capabilities, "documentSymbolProvider")
				? "declared"
				: "absent",
		promises: (value) => value === "declared",
		measures:
			"the result shape of each documentSymbol reply: DocumentSymbol[], SymbolInformation[] or null",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
		}),
	},
	WORKSPACE_SYMBOL_SHAPES: {
		path: "workspaceSymbolProvider",
		read: (capabilities) =>
			providerDeclared(capabilities, "workspaceSymbolProvider")
				? "declared"
				: "absent",
		promises: (value) => value === "declared",
		measures:
			"the result shape of each workspace/symbol reply, and whether a range-less location appeared without resolveSupport",
		observe: (raw) => ({
			requests: raw.requests ?? null,
			checked: raw.checked ?? null,
			invalid: raw.invalid ?? null,
			missingRange: raw.missingRange ?? null,
		}),
	},
	CALL_HIERARCHY_TWO_STEP: {
		path: "callHierarchyProvider",
		read: (capabilities) =>
			providerDeclared(capabilities, "callHierarchyProvider")
				? "declared"
				: "absent",
		promises: (value) => value === "declared",
		measures:
			"whether incoming/outgoing calls were asked only for an item prepareCallHierarchy returned, and their reply shapes",
		observe: (raw) => ({
			prepare: raw.prepare ?? null,
			prepareItems: raw.prepareItems ?? null,
			calls: raw.calls ?? null,
			invalid: raw.invalid ?? null,
		}),
	},
};

/** What a client-row verdict observed: the servers whose trace departed. */
function clientAggregate(raw) {
	return {
		judged: raw.judged ?? null,
		departs: Array.isArray(raw.departs)
			? raw.departs.map((d) => d.server)
			: null,
	};
}

/** What binds a rule with no gating capability, by its kind. */
const UNGATED = { spec: "bound by 3.18", policy: "pi-lens policy" };

/**
 * #6279: one probed row's declared-versus-observed verdict. The first
 * matching line decides (the PR #6281 state table):
 *
 * - `unjudged`: the rule has no DECLARED entry, or its kind is neither
 *   `spec` nor `policy`. Fail closed: the census test reds on it.
 * - `not-exercised`: the cell is not a `yes` or `no` (inconclusive,
 *   unavailable, n/a), so there is no behaviour to compare.
 * - `not-declared`: the rule is gated on a capability the server did not
 *   declare (or the log holds no `initialize` reply to read it from).
 * - `conforms`: a `yes`. The server did what it declared, what 3.18 binds,
 *   or what pi-lens's policy assumes.
 * - `contradicts`: a `no` on a `spec` rule: the server did something other
 *   than what it declared or the 3.18 text binds.
 * - `policy-unmet`: a `no` on a `policy` rule, a measured deviation from
 *   pi-lens policy and never a spec departure.
 * - `client-fault`: a `no` on a rule whose DECLARED entry names the client
 *   as the actor (`actor: "client"`): the server row records it, and it never
 *   counts against the server (#6279 F7).
 *
 * @param {{ id: string, kind?: string }} rule
 * @param {{ cell: string, raw?: Record<string, unknown> }} entry
 * @param {Record<string, unknown> | undefined} capabilities
 */
export function judgeRow(rule, entry, capabilities) {
	const spec = DECLARED[rule.id];
	const bound = UNGATED[rule.kind];
	if (!spec || !bound)
		return {
			declared: { path: null, value: null },
			observed: entry.cell,
			agreement: "unjudged",
		};
	// #6279 slice 3: a declaration made by registration is read off the
	// probe's own record (`readRaw`), not the initialize reply.
	const actor = spec.actorOf ? spec.actorOf(entry.raw ?? {}) : spec.actor;
	const declared = spec.path
		? {
				path: spec.path,
				value: spec.readRaw
					? spec.readRaw(entry.raw ?? {})
					: capabilities
						? spec.read(capabilities)
						: null,
			}
		: {
				path: null,
				value: actor === "client" ? "the client's answer" : bound,
			};
	const observed = entry.raw ? spec.observe(entry.raw) : entry.cell;
	const verdict = (agreement) => ({ declared, observed, agreement });
	if (entry.cell !== "yes" && entry.cell !== "no")
		return verdict("not-exercised");
	if (spec.path && !spec.promises(declared.value))
		return verdict("not-declared");
	if (entry.cell === "yes") return verdict("conforms");
	if (actor === "client") return verdict("client-fault");
	return verdict(rule.kind === "policy" ? "policy-unmet" : "contradicts");
}

/**
 * #6279: the rules the driver measures per server and the rules it reports
 * once in the client row (`decidedBy: "client"`), from one rule list.
 *
 * @template {{ decidedBy?: string }} R
 * @param {ReadonlyArray<R>} rules
 */
export function splitRules(rules) {
	return {
		server: rules.filter((rule) => rule.decidedBy !== "client"),
		client: rules.filter((rule) => rule.decidedBy === "client"),
	};
}

/**
 * #6279: the client row. A rule marked `decidedBy: "client"` has the same
 * outcome on every server (the client sends or answers it), so it is
 * reported once here, not once per server. Slice 3 judges the probed ones
 * on every measured server's trace (`clientCells`, from `clientRuleCells`):
 * `no` when any trace departs (each named under `departs` with its record),
 * `yes` when at least one trace was judged and none departed, and
 * `inconclusive` when none was judged. A rule with no probe reads `pending`.
 *
 * @param {ReadonlyArray<{ id: string, probe: string, kind?: string }>} rules
 * @param {Record<string, { clientCells?: Record<string, { cell: string,
 *   raw?: Record<string, unknown> }> }>} [servers]
 */
export function clientRuleRows(rules, servers = {}) {
	return Object.fromEntries(
		rules.map((rule) => {
			if (rule.probe === "pending")
				return [
					rule.id,
					{
						probe: rule.probe,
						cell: "pending",
						raw: { reason: "decided by the client, the same on every server" },
					},
				];
			const traces = Object.entries(servers)
				.map(([server, s]) => ({ server, ...s.clientCells?.[rule.id] }))
				.filter((t) => t.cell !== undefined);
			const departs = traces.filter((t) => t.cell === "no");
			const conforms = traces.filter((t) => t.cell === "yes");
			const raw = {
				judged: departs.length + conforms.length,
				conforms: conforms.map((t) => t.server),
				departs: departs.map(({ server, raw: r }) => ({ server, raw: r })),
				notExercised: traces
					.filter((t) => t.cell !== "yes" && t.cell !== "no")
					.map((t) => ({ server: t.server, cell: t.cell })),
			};
			const cell =
				departs.length > 0
					? "no"
					: conforms.length > 0
						? "yes"
						: "inconclusive";
			const entry = { probe: rule.probe, cell, raw };
			return [rule.id, { ...entry, verdict: judgeRow(rule, entry, undefined) }];
		}),
	);
}

/**
 * #6279 slice 3: one server's cells for the client's rules, read off its
 * trace, for `clientRuleRows` to fold together. A rule with no probe is
 * left out.
 *
 * @param {ReadonlyArray<{ id: string, probe: string }>} rules
 * @param {Parameters<typeof serverRuleRows>[1]} input
 */
export function clientRuleCells(rules, input) {
	const ctx = probeContext(input);
	const truncated = (input.rows ?? []).some((r) => r.overflow !== undefined);
	return Object.fromEntries(
		rules
			.filter((rule) => rule.probe !== "pending" && PROBES[rule.probe])
			.map((rule) =>
				truncated
					? [
							rule.id,
							{
								cell: "inconclusive",
								raw: { reason: "the artifact wire capture was truncated" },
							},
						]
					: [rule.id, PROBES[rule.probe](input.rows ?? [], ctx)],
			)
			.map(([id, { cell, raw }]) => [id, { cell, raw }]),
	);
}

/**
 * #6279: every send the driver makes on the probed document, in order, with
 * the pauses after it: one `wait` after each text of `probeSequence`, the
 * `drain` after the last, then the last text again, unchanged, as
 * `resendVersion`, and one more `wait`. The driver sends exactly this list.
 *
 * #6279 slice 2 appends, each followed by a `wait`: a bare didSave; with a
 * `burst`, the seed (`older`) and the clean text (`newer`) with no pause
 * between, the newer one flagged `symbols` (the driver asks for document
 * symbols right after it, where the server provides them); and with a
 * `saveOrderVersion`, the last text as a ranged change over the whole text
 * the burst sent with a didSave in the same tick (`saveAfter`), flagged
 * `incremental` (the driver sends it only to a server with incremental sync).
 * Without a burst, a `confirmVersion` change back to the seed follows the save.
 *
 * @param {{ texts: string[], resendVersion: number,
 *   burst?: { older: number, newer: number, text?: string },
 *   saveOrderVersion?: number, confirmVersion?: number }} sequence
 */
export function sendPlan({
	texts,
	resendVersion,
	burst,
	saveOrderVersion,
	confirmVersion,
}) {
	const last = texts.length - 1;
	const burstText = burst?.text ?? texts[1];
	const change = "textDocument/didChange";
	const plan = [
		...texts.map((text, i) => ({
			method: i === 0 ? "textDocument/didOpen" : change,
			version: i + 1,
			text,
			after: i === last ? ["wait", "drain"] : ["wait"],
		})),
		{
			method: change,
			version: resendVersion,
			text: texts[last],
			after: ["wait"],
		},
		{ method: DID_SAVE, text: texts[last], after: ["wait"] },
	];
	if (confirmVersion !== undefined)
		plan.push({
			method: change,
			version: confirmVersion,
			text: texts[0],
			after: ["wait"],
		});
	if (burst)
		plan.push(
			// #6247 S3 B9: the burst's older change sends back to back with the
			// newer one, so the driver skips its post-step pulls and refresh
			// repulls until the burst's last change.
			{
				method: change,
				version: burst.older,
				text: texts[0],
				after: [],
				pullsAfter: false,
			},
			{
				method: change,
				version: burst.newer,
				text: burstText,
				symbols: true,
				after: ["wait"],
			},
		);
	if (saveOrderVersion !== undefined)
		plan.push({
			method: change,
			version: saveOrderVersion,
			text: texts[last],
			range: wholeRange(burstText),
			incremental: true,
			saveAfter: true,
			after: ["wait"],
		});
	return plan;
}

/**
 * #6247 CR5: the text the server holds after the driver sends `plan`: every
 * didOpen/didChange text that was actually sent, skipping the ranged
 * incremental step on a server without incremental sync and the didSave text
 * (which changes nothing). The driver computes its probe position from this
 * text, not the seed.
 */
export function lastSentText(plan, incremental) {
	let text = plan[0]?.text ?? "";
	for (const step of plan) {
		if (step.incremental && !incremental) continue;
		if (step.method === "textDocument/didSave") continue;
		text = step.text;
	}
	return text;
}

/**
 * #6279 F4, F15: the matrix's completeness. `measured` of `expected` counts
 * servers (the ones the night reached; two fixtures can share one server),
 * and `fixtures` counts fixtures: `total` the night was given, `reached`
 * those the loop visited (#6279 F19: a checkpoint written mid-run counts the
 * fixtures visited so far, never `total` minus `notReached`, which reads a
 * run killed after its first server as having reached them all). A cut
 * night reads `complete: false`.
 *
 * @param {{ servers: Record<string, { status: string }>, notReached: string[],
 *   budgetExhausted: boolean, total: number, visited: number }} input
 */
export function evaluation({
	servers,
	notReached,
	budgetExhausted,
	total,
	visited,
}) {
	const all = Object.values(servers);
	return {
		complete: !budgetExhausted,
		evaluated: {
			measured: all.filter((s) => s.status === "measured").length,
			expected: all.length,
			fixtures: { reached: visited, total },
			budgetExhausted,
			notReached,
		},
	};
}

/**
 * #6279 F19: the driver's fixture loop. Each fixture is visited (`visit`)
 * while the budget lasts, and `checkpoint` then gets the progress, so the
 * matrix on disk always says how far the night got; a fixture met after the
 * budget passed is listed under `notReached` and not visited. Returns the
 * final progress: `total` fixtures, `visited`, `notReached`,
 * `budgetExhausted`.
 *
 * @template {{ lang: string }} F
 * @param {ReadonlyArray<F>} fixtures
 * @param {{ budgetMs: number, now?: () => number,
 *   visit: (fixture: F) => Promise<void>,
 *   checkpoint: (progress: { total: number, visited: number,
 *     notReached: string[], budgetExhausted: boolean }) => void }} opts
 */
export async function visitFixtures(
	fixtures,
	{ budgetMs, now = Date.now, visit, checkpoint },
) {
	const startedAt = now();
	const progress = {
		total: fixtures.length,
		visited: 0,
		notReached: [],
		budgetExhausted: false,
	};
	for (const fixture of fixtures) {
		if (now() - startedAt > budgetMs) {
			progress.budgetExhausted = true;
			progress.notReached.push(fixture.lang);
			continue;
		}
		progress.visited += 1;
		await visit(fixture);
		checkpoint(progress);
	}
	return progress;
}

/**
 * #6279 F6: the FLAG_RULES flags a server carries: each one its definition
 * (`LSPServerInfo`) or its wait-policy strategy row sets to a value other
 * than its default. Defaults: absent, false, `"unmeasured"`, role
 * `"language"`, and the budgets every strategy row repeats.
 *
 * @param {Record<string, unknown> | undefined} info
 * @param {Record<string, unknown> | undefined} strategy
 */
export function serverFlags(info, strategy) {
	const isDefault = (flag, value) =>
		value === undefined ||
		value === false ||
		value === "unmeasured" ||
		(flag === "role" && value === "language");
	return FLAG_RULES.filter(({ why }) => why !== BUDGET)
		.map(({ flag }) => flag)
		.filter((flag) => {
			const value = info?.[flag] ?? strategy?.[flag];
			return !isDefault(flag, value);
		});
}

/**
 * What every probe reads besides the rows: the probed document, the
 * sequence's versions, the edit command's outcome, and since #6279 slice 3
 * the documents of the watched-files step (`watchedUri`) and of the client's
 * own sequence (`clientUri`).
 */
function probeContext(input) {
	const {
		rows,
		uri,
		cleanVersion,
		cleanAgainVersion,
		resendVersion,
		positionResolved,
	} = input;
	const {
		burst,
		saveOrderVersion,
		editProbe,
		watchedUri,
		watchedControlUri,
		clientUri,
		noDiagnostics,
	} = input;
	return {
		uri,
		capabilities: rows ? classifyInitializeRaw(rows).capabilities : undefined,
		cleanVersion,
		cleanAgainVersion,
		resendVersion,
		burst,
		saveOrderVersion,
		editProbe,
		watchedUri,
		watchedControlUri,
		clientUri,
		noDiagnostics,
		positionResolved,
		interrupted: input.interrupted,
	};
}

/** Whether the initialize handshake got its reply, closing the setup window. */
function initializeAnswered(rows) {
	return initializeReply(rows) !== undefined;
}

/** Whether the driver closed the probed document: the next step after its windows. */
function documentClosed(rows, uri) {
	return (
		typeof uri === "string" &&
		rows.some(
			(r) =>
				clientSend(r) && r.method === "textDocument/didClose" && r.uri === uri,
		)
	);
}

/** Whether the driver closed the document the client opened itself. */
function clientDocumentClosed(rows, clientUri) {
	return documentClosed(rows, clientUri);
}

/** Whether the driver sent graceful shutdown: the next step after the edit phase. */
function shutdownSent(rows) {
	return rows.some((r) => clientSend(r) && r.method === "shutdown");
}

/** Whether the driver ended the session with `exit`. */
function exitSent(rows) {
	return rows.some((r) => clientSend(r) && r.method === "exit");
}

/** Whether the client sent `initialized`, closing the initialize handshake. */
function initializedSent(rows) {
	return rows.some((r) => clientSend(r) && r.method === "initialized");
}

/**
 * Whether the driver waited the re-send's window out: it sent a later
 * document notification for the probed document. Nothing the server sends
 * closes the window (a late or version-less publish, or a failed pull, is not
 * the re-send's answer), and neither does a request.
 */
function resendWaitEnded(rows, ctx) {
	const at = rows.findIndex(
		(r) =>
			clientSend(r) &&
			r.method === "textDocument/didChange" &&
			r.version === ctx.resendVersion &&
			(ctx.uri === undefined || r.uri === ctx.uri),
	);
	return (
		at >= 0 &&
		rows.some(
			(r, i) =>
				i > at &&
				clientSend(r) &&
				r.kind === "notification" &&
				r.uri === ctx.uri &&
				(r.method === "textDocument/didSave" ||
					r.method === "textDocument/didClose" ||
					r.method === "textDocument/didChange"),
		)
	);
}

/** Whether every request of `method` in the log got a server response. */
function requestsAnswered(rows, method) {
	const cancelled = cancelledRequestIds(rows);
	const requests = [...rows.entries()].filter(
		([, r]) =>
			clientSend(r) &&
			r.kind === "request" &&
			!cancelled.has(r.id) &&
			r.method === method,
	);
	return (
		requests.length > 0 &&
		requests.every(([i, req]) => responseTo(rows, req.id, i) !== undefined)
	);
}

/** Whether every server request of one of `methods` got a client response. */
function serverRequestsClosed(rows, methods) {
	const requests = [...rows.entries()].filter(
		([, r]) =>
			r.dir === "recv" && r.kind === "request" && methods.includes(r.method),
	);
	return (
		requests.length > 0 &&
		requests.every(
			([i, req]) => clientResponseTo(rows, req.id, i) !== undefined,
		)
	);
}

/** Whether every cancelled request got its response. */
function cancelRequestsClosed(rows) {
	const cancels = [...rows.entries()].filter(
		([, r]) => clientSend(r) && r.method === "$/cancelRequest",
	);
	if (cancels.length === 0) return false;
	return cancels.every(([i, cancel]) => {
		const requestIndex = rows.findIndex(
			(x, j) =>
				j < i &&
				clientSend(x) &&
				x.kind === "request" &&
				x.id === cancel.cancels,
		);
		return (
			requestIndex >= 0 &&
			responseTo(rows, cancel.cancels, requestIndex) !== undefined
		);
	});
}

/** A crash-time n/a whose declaration is the initialize reply, not a phase. */
const capabilityNa = (result, reason) =>
	result.cell === "n/a" && result.raw?.reason === reason;

/**
 * The observation window of each probe, declared once beside the probe table:
 * a predicate over the partial wire capture that answers whether positive
 * evidence shows the window closed before the server exited. A probe missing
 * here, or whose window is open, reads `inconclusive` on a crash; nothing is
 * kept by default.
 */
export const CRASH_WINDOWS = {
	"initialize-raw": (rows) => initializeAnswered(rows),
	"publish-version": (rows, ctx) => documentClosed(rows, ctx.uri),
	"republish-on-change": (rows, ctx) => documentClosed(rows, ctx.uri),
	"resend-identical": (rows, ctx, result) =>
		result.cell === "n/a"
			? documentClosed(rows, ctx.uri)
			: // `yes` means the classifier matched an answer to the re-send.
				result.cell === "yes" || resendWaitEnded(rows, ctx),
	"workspace-edit-shape": (rows) => shutdownSent(rows),
	"apply-edit-answer": (rows) => shutdownSent(rows),
	"first-publish": (rows, ctx) => documentClosed(rows, ctx.uri),
	"stale-after-burst": (rows, ctx) => documentClosed(rows, ctx.uri),
	"save-changes-answer": (rows, ctx) => documentClosed(rows, ctx.uri),
	"save-after-change-order": (rows, ctx, result) =>
		documentClosed(rows, ctx.uri) ||
		(capabilityNa(result, "server declared textDocumentSync.save none") &&
			initializeAnswered(rows)) ||
		(capabilityNa(
			result,
			`${syncKind(ctx.capabilities)} sync takes no ranged change`,
		) &&
			initializeAnswered(rows)),
	"rules-refreshed": (rows) => shutdownSent(rows),
	"document-analyzed": (rows) => shutdownSent(rows),
	"workdone-progress": (rows, ctx, result) =>
		(capabilityNa(
			result,
			"the client did not advertise window.workDoneProgress",
		) &&
			initializeAnswered(rows)) ||
		shutdownSent(rows),
	"resource-operation-order": (rows) => shutdownSent(rows),
	"watched-files-notice": (rows) => shutdownSent(rows),
	"initialized-once": (rows) => initializedSent(rows),
	"shutdown-then-exit": (rows) => exitSent(rows),
	"open-close-balanced": (rows, ctx) =>
		clientDocumentClosed(rows, ctx.clientUri),
	"close-after-open": (rows, ctx) => clientDocumentClosed(rows, ctx.clientUri),
	"change-version-increases": (rows, ctx) =>
		clientDocumentClosed(rows, ctx.clientUri),
	"cancel-request": (rows, ctx) =>
		(initializeAnswered(rows) &&
			!providerDeclared(ctx.capabilities, "documentSymbolProvider")) ||
		shutdownSent(rows) ||
		cancelRequestsClosed(rows),
	"pull-unchanged": (rows, ctx) => documentClosed(rows, ctx.uri),
	"pull-related-documents": (rows, ctx) => documentClosed(rows, ctx.uri),
	"diagnostic-refresh": (rows) =>
		(initializeAnswered(rows) &&
			initializeRequest(rows)?.declares?.refreshSupport !== true) ||
		shutdownSent(rows),
	"server-cancelled-retrigger": (rows, ctx) => documentClosed(rows, ctx.uri),
	"position-encoding": (rows) => initializeAnswered(rows),
	"midwrite-recovery": (rows, ctx) => documentClosed(rows, ctx.uri),
	"server-status-ready": (rows) => shutdownSent(rows),
	"content-modified-retry": (rows) => shutdownSent(rows),
	"configuration-answer": (rows) =>
		exitSent(rows) || serverRequestsClosed(rows, ["workspace/configuration"]),
	"configuration-push": (rows) => shutdownSent(rows),
	"workspace-folders-answer": (rows) =>
		exitSent(rows) ||
		serverRequestsClosed(rows, ["workspace/workspaceFolders"]),
	"capability-gated-request": (rows) => shutdownSent(rows),
	"dynamic-registration": (rows) =>
		exitSent(rows) || serverRequestsClosed(rows, ["client/registerCapability"]),
	"dynamic-unregistration": (rows) =>
		exitSent(rows) ||
		serverRequestsClosed(rows, ["client/unregisterCapability"]),
	"progress-create-answer": (rows) =>
		exitSent(rows) ||
		serverRequestsClosed(rows, ["window/workDoneProgress/create"]),
	"show-message": (rows) => shutdownSent(rows),
	"telemetry-event": (rows) => shutdownSent(rows),
	"versioned-edit-stale": (rows) => shutdownSent(rows),
	"execute-command-edits": (rows) => shutdownSent(rows),
	"rename-result": (rows, ctx, result) =>
		(capabilityNa(result, "server declared no renameProvider") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "textDocument/rename"),
	"code-action-resolve": (rows, ctx) =>
		(initializeAnswered(rows) &&
			!providerDeclared(ctx.capabilities, "codeActionProvider")) ||
		documentClosed(rows, ctx.uri),
	"will-rename-edit": (rows, ctx, result) =>
		(capabilityNa(result, "server declared no willRename file operation") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "workspace/willRenameFiles"),
	"file-operation-notices": (rows, ctx, result) =>
		(capabilityNa(
			result,
			"server declared no didRename or didCreate file operation",
		) &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri),
	"location-result-shapes": (rows, ctx, result) =>
		(capabilityNa(result, "server advertised no location method") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "textDocument/definition") ||
		requestsAnswered(rows, "textDocument/declaration") ||
		requestsAnswered(rows, "textDocument/typeDefinition") ||
		requestsAnswered(rows, "textDocument/implementation"),
	"null-is-no-result": (rows, ctx, result) =>
		(capabilityNa(result, "server advertised no null-result method") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "textDocument/references") ||
		requestsAnswered(rows, "textDocument/hover") ||
		requestsAnswered(rows, "textDocument/signatureHelp"),
	"document-symbol-shapes": (rows, ctx, result) =>
		(capabilityNa(result, "server declared no documentSymbolProvider") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "textDocument/documentSymbol"),
	"workspace-symbol-shapes": (rows, ctx, result) =>
		(capabilityNa(result, "server declared no workspaceSymbolProvider") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri) ||
		requestsAnswered(rows, "workspace/symbol"),
	"call-hierarchy-two-step": (rows, ctx, result) =>
		(capabilityNa(result, "server declared no callHierarchyProvider") &&
			initializeAnswered(rows)) ||
		documentClosed(rows, ctx.uri),
};

/**
 * One server's matrix row per rule, in `rules` order. A `pending` rule reads
 * `pending`; a probed rule reads its probe's cell, or `unavailable` when the
 * server was not measured (`rows` undefined). `declared` is the server's
 * deviation for the rule, so a reader sees claim and measurement side by side.
 *
 * A timeout reads `inconclusive` on every probed rule with the bound reason.
 * A crash keeps a cell only when its declared observation window closed
 * before the exit (`CRASH_WINDOWS`), and voids the rest with the request the
 * driver was sending when it died (`exitedAt`). A server that died before any row was
 * captured reads `inconclusive`, never `unavailable`.
 *
 * @param {ReadonlyArray<{ id: string, probe: string, kind?: string }>} rules
 * @param {{ rows?: object[], uri?: string, cleanVersion?: number,
 *   cleanAgainVersion?: number, interrupted?: "timeout" | "crash",
 *   exitedAt?: string, deviationFor?: (ruleId: string) => unknown }} input
 */
export function serverRuleRows(rules, input) {
	const { rows, interrupted, exitedAt, deviationFor } = input;
	const ctx = probeContext(input);
	const crashReason = exitedAt
		? `server exited at ${exitedAt}`
		: "the probe failed after the server started";
	const out = {};
	for (const rule of rules) {
		const declared = deviationFor?.(rule.id);
		let entry;
		if (rule.probe === "pending") entry = { probe: "pending", cell: "pending" };
		else if (rows?.some((r) => r.overflow !== undefined)) {
			entry = {
				probe: rule.probe,
				cell: "inconclusive",
				raw: { reason: "the artifact wire capture was truncated" },
			};
		} else if (
			interrupted === "timeout" ||
			(interrupted === "crash" && !rows)
		) {
			entry = {
				probe: rule.probe,
				cell: "inconclusive",
				raw: {
					reason:
						interrupted === "timeout" ? "per-server timeout" : crashReason,
				},
			};
		} else if (!rows) entry = { probe: rule.probe, cell: "unavailable" };
		else {
			const probe = PROBES[rule.probe];
			let { cell, raw } = probe
				? probe(rows, { ...ctx, declared })
				: { cell: "inconclusive", raw: { reason: "unknown probe" } };
			if (interrupted === "crash") {
				const windowClosed = CRASH_WINDOWS[rule.probe];
				const kept =
					typeof windowClosed === "function" &&
					windowClosed(rows, ctx, { cell, raw });
				if (!kept) cell = "inconclusive";
				if (cell === "inconclusive") raw = { reason: crashReason };
			}
			entry = { probe: rule.probe, cell, raw };
		}
		if (rule.probe !== "pending")
			entry.verdict = judgeRow(rule, entry, ctx.capabilities);
		out[rule.id] = declared ? { ...entry, declared } : entry;
	}
	return out;
}

/**
 * #6279: every per-server flag the client reads (`server-traits.ts`, the
 * `LSPServerInfo` fields and the wait-policy strategy rows), with the rule
 * ids its behaviour rests on. A flag with no rule says why (`why`): pi-lens
 * policy, a budget, a vendor signal with no rule yet, or dead code. The
 * evidence table reads it, so a flag can go once its servers conform and
 * becomes a measured deviation where one contradicts its own declaration.
 *
 * A flag on a probed rule says what that probe measures of the flag's own
 * subject (`measures`), or why it measures none of it (`unprobed`): an
 * unprobed flag reads `not-exercised` on every server, so no `conforms`
 * stands for a subject nobody measured (#6279 F2, F6). A measured flag reads
 * its subject from the field of the raw record its `measures` names
 * (`subject`): `yes` conforms, `no` departs, null is not exercised
 * (#6279 F14). The row keeps the whole rule's verdict.
 */
const BUDGET = "a budget";

/**
 * #6279 F14: `silentAfter` read as a subject: a confirmed silence departs; no
 * silence at all holds; a silence no later answer confirms is not exercised.
 */
function silenceSubject(raw) {
	if (!Array.isArray(raw.silentAfter)) return null;
	if (raw.silentAfter.length > 0) return "no";
	const open = [
		...(raw.unconfirmedSilent ?? []),
		...(raw.versionlessOnly ?? []),
	];
	return open.length > 0 ? null : "yes";
}

/**
 * #6279 F14: `cleanToClean` and `emptyOnClean` answers, read as a subject.
 * `unconfirmed` (a silence nothing later confirmed) is not exercised.
 */
const answerSubject = (value) =>
	value === "yes" || value === "nonempty"
		? "yes"
		: value === "silent"
			? "no"
			: null;

/** A boolean raw field read as a subject: true holds, false departs. */
const boolSubject = (value) =>
	value === true ? "yes" : value === false ? "no" : null;
export const FLAG_RULES = [
	{
		flag: "resendRecheck",
		rules: ["RESEND_IDENTICAL_ANSWERED"],
		measures:
			"whether an identical re-send of the probed document, nothing else pending, is answered (`answers`); not a re-check against other documents' bytes",
		subject: {
			field: "answers",
			// Only once the last change was answered, as the cell reads it.
			// #6574: the probe re-sends the text with the finding, and `silent` is
			// about a clean one. `when-forced` declares silence, so there silence
			// is the match.
			read: (raw, value) =>
				raw.lastAnswered !== true ||
				typeof raw.answers !== "number" ||
				value === "silent"
					? null
					: raw.answers > 0 === (value !== "when-forced")
						? "yes"
						: "no",
		},
	},
	{
		// #6279 slice 2: PUBLISH_VERSION records only whether publishes carry
		// a version. The fence drops a version-less publish computed before the
		// server read a change, which is STALE_AFTER_BURST's question on a
		// server that stamps none.
		flag: "diagnosticsFence",
		rules: ["STALE_AFTER_BURST"],
		measures:
			"whether a reply-first fence keeps the fresh answer on a server that stamps no version (`fence`: no fresh publish before the documentSymbol reply, a fresh one after it, and no stale one after it); a server that stamps versions, or a burst with no seed start or clean answer, is not exercised",
		subject: {
			field: "fence",
			read: (raw) =>
				typeof raw.fence?.holds !== "boolean"
					? null
					: raw.fence.holds
						? "yes"
						: "no",
		},
	},
	{
		flag: "silentOnClean",
		rules: ["REPUBLISH_ON_CHANGE"],
		measures: "whether a clean-to-clean change is answered (`cleanToClean`)",
		subject: {
			field: "cleanToClean",
			read: (raw) => answerSubject(raw.cleanToClean),
		},
	},
	{
		flag: "silentQuietWindowMs",
		rules: ["REPUBLISH_ON_CHANGE"],
		measures:
			"the latest answer to a change from its send (`answerLatencyMs`), against the window the server carries; a server without one is not exercised",
		subject: {
			field: "answerLatencyMs",
			// `window` is the carrier's own value (#6279 slice 2).
			read: (raw, window) =>
				typeof window !== "number" || typeof raw.answerLatencyMs !== "number"
					? null
					: raw.answerLatencyMs <= window
						? "yes"
						: "no",
		},
	},
	{
		flag: "reopenOnResync",
		rules: ["REPUBLISH_ON_CHANGE"],
		measures:
			"whether each didChange is answered (`silentAfter`); a change no later answer confirms is not exercised",
		subject: {
			field: "silentAfter",
			read: (raw) => silenceSubject(raw),
		},
	},
	// #6279 slice 2: the flags on the seven new probes, each on its own field.
	{
		flag: "seedFirstPush",
		rules: ["FIRST_PUBLISH"],
		measures:
			"whether the first answer to didOpen is the answer for the opened text (`firstIsAnswer`)",
		subject: {
			field: "firstIsAnswer",
			read: (raw) => boolSubject(raw.firstIsAnswer),
		},
	},
	{
		flag: "emptyFirstPublish",
		rules: ["FIRST_PUBLISH"],
		measures:
			"whether an empty first answer to didOpen is provisional (`first`, its count, judged by `firstIsAnswer`); a non-empty first is no empty first publish",
		subject: {
			field: "first",
			read: (raw) =>
				typeof raw.firstIsAnswer !== "boolean"
					? null
					: raw.first > 0 || raw.firstIsAnswer
						? "yes"
						: "no",
		},
	},
	{
		flag: "rescansOnSave",
		rules: ["SAVE_CHANGES_ANSWER"],
		measures:
			"whether a bare didSave after an answered change adds a publish (`savePublishes`); a silent save counts once a later send is answered",
		subject: {
			field: "savePublishes",
			read: (raw) =>
				raw.changeAnswered !== true || typeof raw.savePublishes !== "number"
					? null
					: raw.savePublishes > 0
						? "no"
						: raw.confirmed === true
							? "yes"
							: null,
		},
	},
	{
		flag: "changeAnsweredOnSave",
		rules: ["SAVE_CHANGES_ANSWER"],
		measures:
			"whether the last change is answered before any save (`changeAnswered`); a silent one departs once the save is answered",
		subject: {
			field: "changeAnswered",
			read: (raw) =>
				raw.changeAnswered === true
					? "yes"
					: raw.changeAnswered === false && raw.savePublishes > 0
						? "no"
						: null,
		},
	},
	{
		flag: "didSaveOvertakesChange",
		rules: ["SAVE_AFTER_CHANGE_ORDER"],
		measures:
			"whether a ranged change and a didSave in one tick are answered with the set the same text got before (`sameSet`); incremental servers only",
		subject: {
			field: "sameSet",
			read: (raw) => boolSubject(raw.sameSet),
		},
	},
	{
		flag: "emptyUntilRefreshed",
		rules: ["RULES_REFRESHED"],
		measures:
			"the document's publishes around semgrep/rulesRefreshed (`notice`): findings before it depart, a settled answer after it holds; the `workspace/diagnostic/refresh` (#6503) and `$/progress` (#6634) carriers have no probe here",
		subject: {
			field: "notice",
			read: (raw) =>
				!raw.notice
					? null
					: raw.notice.findingsBefore > 0
						? "no"
						: raw.notice.after === 0
							? null
							: "yes",
		},
	},
	{
		flag: "emptyUntilAnalyzed",
		rules: ["DOCUMENT_ANALYZED"],
		measures:
			"whether a publish for a version follows fsharp/documentAnalyzed for it with another set (`analyzed`)",
		subject: {
			field: "analyzed",
			read: (raw) =>
				!raw.analyzed || !(raw.analyzed.judged > 0)
					? null
					: raw.analyzed.lateAfterNotice.length > 0
						? "no"
						: "yes",
		},
	},
	{
		flag: "workDoneProgress",
		rules: ["WORKDONE_PROGRESS_READY"],
		measures:
			"whether a publish with a new set arrives after every $/progress token begun since its send has ended (`late`)",
		subject: {
			field: "late",
			read: (raw) =>
				!Array.isArray(raw.late)
					? null
					: raw.late.length > 0
						? "no"
						: raw.cycles > 0
							? "yes"
							: null,
		},
	},
	{
		flag: "progressBeginGraceMs",
		rules: ["WORKDONE_PROGRESS_READY"],
		measures:
			"whether a send's first publish comes before its first $/progress begin and another set follows (`early`), the case the grace holds an empty answer for",
		subject: {
			field: "early",
			read: (raw) =>
				typeof raw.early !== "number"
					? null
					: raw.early > 0
						? "no"
						: raw.cycles > 0
							? "yes"
							: null,
		},
	},
	// #6279 slice 3: the watched-files step, each flag on its own field.
	{
		flag: "skipUnopenedCreatedWatch",
		rules: ["WATCHED_FILES_NOTICE"],
		measures:
			"whether a document opened right after a Created event for it, sent while it was unopened, is answered (`createdOpen`); a silence counts once the probed document's open was answered within the same span",
		subject: {
			field: "createdOpen",
			read: (raw) =>
				raw.createdOpen === "answered"
					? "yes"
					: raw.createdOpen === "silent"
						? "no"
						: null,
		},
	},
	{
		flag: "echoesOwnNotice",
		rules: ["WATCHED_FILES_NOTICE"],
		measures:
			"whether a Changed event for an open document whose bytes did not change brings a publish with another set (`echo`)",
		subject: {
			field: "echo",
			read: (raw) =>
				raw.echo === false ? "yes" : raw.echo === true ? "no" : null,
		},
	},
	{
		flag: "publishesOnClose",
		rules: [],
		why: "no rule yet: 3.18 lets a server clear its diagnostics on close",
	},
	{
		flag: "autoPropagateDiagnostics",
		rules: [],
		why: "no rule yet: `diagnosticProvider.interFileDependencies` is unread",
	},
	{
		flag: "timedOutPull",
		rules: [],
		why: "no rule yet: 3.18 does not say what a server keeps for a pull",
		unprobed:
			"no probe stalls a server to read what a pull left open answers; measured by hand on ruby-lsp 0.26.11 (#6162), and the nightly late-delivery layer checks each pull server",
	},
	{
		flag: "createdFileNotice",
		rules: ["FILE_OPERATION_NOTICES"],
		unprobed:
			"no probe reads whether a server's answers follow a new file after didCreateFiles; measured by hand on gopls 0.25.0 (#6712)",
	},
	{ flag: "role", rules: [], why: "pi-lens policy" },
	{ flag: "notifyInflightLimit", rules: [], why: "pi-lens pacing policy" },
	{
		flag: "replyOrdering",
		rules: [],
		why: "a property stronger than #messageOrdering that the barrier relies on",
	},
	{ flag: "idleEviction", rules: [], why: "lifecycle policy" },
	{ flag: "workspaceIndexing", rules: [], why: "a sweep budget" },
	{ flag: "workspaceIndexingWarmWaitMs", rules: [], why: "a sweep budget" },
	{ flag: "coldSpawnSyncConfirmMs", rules: [], why: "a cold-start budget" },
	{ flag: "pullRetryBudgetMs", rules: [], why: BUDGET },
	{ flag: "debounceMs", rules: [], why: BUDGET },
	{ flag: "aggregateWaitMs", rules: [], why: BUDGET },
	{
		flag: "expectSemanticSecondPush",
		rules: [],
		why: "dead: no strategy row sets it",
	},
];

/**
 * #6279: per flag and rule, the servers by agreement: `conforms` (with what
 * was observed), `contradicts` and `policyUnmet` (each with its row),
 * `notDeclared`, `unjudged` and `notExercised`. Fixtures the night's budget
 * left (`notReached`) are listed as not exercised, so a cut night shows its
 * holes (#6279 F4). A flag with `unprobed` lists every server as not
 * exercised. `carriers` are the servers that set the flag. A rule whose probe
 * is pending reads `pending`, with no server lists.
 *
 * A subject read gets the server's value of the flag (`flagValues`), so a
 * measured window is judged against the carrier's own (#6279 slice 2).
 *
 * @param {Record<string, { rows: Record<string, any>, flags?: string[],
 *   flagValues?: Record<string, unknown> }>} servers
 * @param {Record<string, { probe: string }>} ruleProbes
 * @param {string[]} [notReached]
 */
export function flagEvidence(servers, ruleProbes, notReached = []) {
	const unreached = notReached.map((fixture) => `${fixture} (not reached)`);
	return FLAG_RULES.map(
		({ flag, rules, why, measures, unprobed, subject }) => ({
			flag,
			...(why ? { why } : {}),
			...(measures ? { measures } : {}),
			...(unprobed ? { unprobed } : {}),
			carriers: Object.entries(servers)
				.filter(([, server]) => server.flags?.includes(flag))
				.map(([id]) => id),
			rules: Object.fromEntries(
				rules.map((rule) => {
					if ((ruleProbes[rule]?.probe ?? "pending") === "pending")
						return [rule, "pending"];
					const lists = {
						conforms: [],
						contradicts: [],
						policyUnmet: [],
						notDeclared: [],
						unjudged: [],
						notExercised: [],
					};
					for (const [id, server] of Object.entries(servers)) {
						const row = server.rows?.[rule];
						const agreement = unprobed
							? "not-exercised"
							: subject
								? subjectAgreement(subject, row, server.flagValues?.[flag])
								: (row?.verdict?.agreement ?? "not-exercised");
						if (agreement === "conforms")
							lists.conforms.push({
								server: id,
								observed: subject
									? { [subject.field]: row.raw[subject.field] }
									: row.verdict.observed,
							});
						else if (agreement === "contradicts")
							lists.contradicts.push({ server: id, row });
						else if (agreement === "policy-unmet")
							lists.policyUnmet.push({ server: id, row });
						else if (agreement === "not-declared") lists.notDeclared.push(id);
						else if (agreement === "unjudged") lists.unjudged.push(id);
						else lists.notExercised.push(id);
					}
					lists.notExercised.push(...unreached);
					return [rule, lists];
				}),
			),
		}),
	);
}

/**
 * #6279 F14: a flag's agreement from its own subject. A row outside any
 * promise or unjudged keeps that verdict; a client-fault row is not the
 * server's act and reads not exercised; otherwise the subject decides:
 * `yes` conforms, null is not exercised, and `no` departs the way the
 * rule's verdict departs (`policy-unmet` on a policy rule, else
 * `contradicts`).
 */
function subjectAgreement(subject, row, flagValue) {
	const whole = row?.verdict?.agreement ?? "not-exercised";
	if (whole === "not-declared" || whole === "unjudged") return whole;
	if (whole === "client-fault") return "not-exercised";
	const value = row.raw ? subject.read(row.raw, flagValue) : null;
	if (value === "yes") return "conforms";
	if (value !== "no") return "not-exercised";
	return whole === "policy-unmet" ? "policy-unmet" : "contradicts";
}

/** The cells that are a measurement, so the only ones that can reproduce. */
const MEASURED_CELLS = new Set(["yes", "no", "n/a"]);

/**
 * A server's identity across nights: its reported name and version, else the
 * version of what the probe launched (#6247, `serverVersion`).
 */
function serverIdentity(server) {
	const info = server?.serverInfo;
	const launched = server?.serverVersion;
	const installed = launched?.version
		? `${launched.package ? `${launched.package}@` : ""}${launched.version}`
		: "unversioned";
	return `${info?.name ?? "unnamed"} ${info?.version ?? installed}`;
}

/**
 * A matrix written before #6247 says nothing about an unversioned server's
 * installed version, so it is compared by name alone: no upgrade is claimed
 * that the older night never recorded.
 */
function sameServer(last, server) {
	if (
		!last.serverInfo?.version &&
		!last.serverVersion &&
		!server.serverInfo?.version
	)
		return last.serverInfo?.name === server.serverInfo?.name;
	return serverIdentity(last) === serverIdentity(server);
}

/**
 * The UTC `YYYY-MM-DD` of a matrix's capture `date`, only from the one form
 * the driver writes (`toISOString`): anything else is adjacent to nothing.
 */
function captureDay(date) {
	const at = new Date(date);
	return !Number.isNaN(at.getTime()) && at.toISOString() === date
		? date.slice(0, 10)
		: undefined;
}

/**
 * Stamp each cell with how many UTC days in a row it has read the same, so
 * the design's multi-night rule is a count of days, not of runs. `previous`
 * is the last run's matrix, or undefined; `date` is tonight's capture date. A
 * cell is compared only against the previous cell with the same schema, the
 * same server id and the same server name and version (reported, else
 * installed; an upgrade is a new server), and only when it is a measurement
 * (yes, no, n/a). `reproduced` says whether the two cells match. `nights`
 * then reads the previous count unchanged when both matrices have the same
 * date, one more when the previous one is dated the day before, and 1
 * otherwise: the cells differ, a day is missing, the previous date is later
 * than tonight's, or either date is missing or unreadable. Every other cell
 * reads `reproduced: null` with `nights: 1`: no comparable previous matrix
 * (absent, or another schema), another server version (`serverChanged`), or a
 * non-measurement (inconclusive, unavailable, pending).
 *
 * A crash-voided cell keeps the last measured verdict and count in
 * `lastMeasured`. A crash night is not a measured day: it adds nothing, and,
 * dated the same day as or the day after the previous matrix, it keeps the
 * run of days unbroken. After a missing day or an unreadable date it keeps
 * the verdict with a count of 0, so the next measurement starts at 1.
 * Returns the matrix-level status.
 *
 * @param {Record<string, { rows: Record<string, { cell: string }> }>} servers
 * @param {{ schema?: number, date?: string, servers?: Record<string, any> } | undefined} previous
 * @param {string | undefined} date
 * @returns {"absent" | "schema-mismatch" | "compared"}
 */
export function carryNights(servers, previous, date) {
	const status = !previous
		? "absent"
		: previous.schema !== MATRIX_SCHEMA
			? "schema-mismatch"
			: "compared";
	const days = elapsedDays(captureDay(previous?.date), captureDay(date));
	const unbroken = days === 0 || days === 1;
	for (const [id, server] of Object.entries(servers)) {
		const last = status === "compared" ? previous.servers?.[id] : undefined;
		for (const [rule, row] of Object.entries(server.rows)) {
			if (status !== "compared" || !MEASURED_CELLS.has(row.cell)) {
				const previousRow =
					status === "compared" && last && sameServer(last, server)
						? last.rows?.[rule]
						: undefined;
				const carried = MEASURED_CELLS.has(previousRow?.cell)
					? previousRow
					: previousRow?.lastMeasured;
				// A crash voided this cell: no verdict was kept tonight.
				if (
					status === "compared" &&
					server.status === "crash" &&
					row.cell === "inconclusive" &&
					Number.isInteger(carried?.nights)
				) {
					const nights = unbroken ? carried.nights : 0;
					row.reproduced = null;
					row.nights = Math.max(1, nights);
					row.lastMeasured = { cell: carried.cell, nights };
					continue;
				}
				row.reproduced = null;
				row.nights = 1;
				continue;
			}
			if (last && !sameServer(last, server)) {
				row.reproduced = null;
				row.nights = 1;
				row.serverChanged = {
					from: serverIdentity(last),
					to: serverIdentity(server),
				};
				continue;
			}
			const before = last?.rows?.[rule];
			const beforeMeasured = MEASURED_CELLS.has(before?.cell)
				? before
				: before?.lastMeasured;
			const same = beforeMeasured?.cell === row.cell;
			row.reproduced = same;
			row.nights =
				same && unbroken && Number.isInteger(beforeMeasured?.nights)
					? Math.max(1, beforeMeasured.nights + days)
					: 1;
		}
	}
	return status;
}

/** Cell counts over every server row, for the run summary. */
export function tallyCells(servers) {
	const tally = Object.fromEntries(CELLS.map((c) => [c, 0]));
	for (const server of Object.values(servers)) {
		for (const row of Object.values(server.rows)) tally[row.cell] += 1;
	}
	return tally;
}

/** #6279 F16: one step-summary line saying what a measured flag's probe measures. */
const caveatLine = ({ flag, measures }) => `- ${flag} measures ${measures}.`;

/** A Markdown summary: one line per server, one column per probed rule. */
export function renderSummary(matrix) {
	// The client's rules have no per-server cell (#6279 slice 3).
	const probed = Object.entries(matrix.rules)
		.filter(([, rule]) => rule.probe !== "pending" && !rule.decidedBy)
		.map(([id]) => id);
	const pending = Object.values(matrix.rules).filter(
		(rule) => rule.probe === "pending",
	).length;
	const { measured, expected, fixtures, notReached = [] } = matrix.evaluated;
	const reached = fixtures
		? `; ${fixtures.reached} of ${fixtures.total} fixtures reached`
		: "";
	const lines = [
		`## LSP conformance matrix (schema ${matrix.schema})`,
		"",
		`${measured} of ${expected} servers measured${reached}; ${pending} rule(s) pending a probe.`,
	];
	// #6279 F4: a budget-cut night says so and names what it did not reach.
	if (matrix.complete === false)
		lines.push(
			"",
			`Incomplete: the budget ran out; not reached: ${notReached.join(", ") || "none"}.`,
		);
	lines.push(
		"",
		`| server | status | ${probed.join(" | ")} |`,
		`| --- | --- | ${probed.map(() => "---").join(" | ")} |`,
	);
	for (const [id, server] of Object.entries(matrix.servers)) {
		lines.push(
			`| ${id} | ${server.status} | ${probed.map((rule) => server.rows[rule].cell).join(" | ")} |`,
		);
	}
	const names = (list) => list.map((e) => e.server ?? e).join(", ") || "none";
	// #6279 F7: a client fault measured on a server row is named once here.
	const faults = Object.entries(matrix.servers).flatMap(([id, server]) =>
		Object.entries(server.rows)
			.filter(([, row]) => row.verdict?.agreement === "client-fault")
			.map(([rule]) => `${id} ${rule}`),
	);
	if (faults.length > 0)
		lines.push("", `Client faults on server rows: ${faults.join(", ")}.`);
	// #6279 slice 3: each probed client rule, judged on every server's trace.
	const clientRows = Object.entries(matrix.client.rows);
	const judgedCount = clientRows.filter(
		([, row]) => row.cell !== "pending" && row.raw?.judged > 0,
	).length;
	const judged = clientRows
		.filter(([, row]) => row.cell !== "pending")
		.map(([rule, row]) => {
			const departs = (row.raw?.departs ?? []).map((d) => d.server);
			const on =
				departs.length > 0 ? ` (departs on ${departs.join(", ")})` : "";
			return `- ${rule}: ${row.cell}${on}.`;
		});
	lines.push(
		"",
		`Client row: ${clientRows.length} rule(s) decided by the client, ${judgedCount} judged on the servers' traces.`,
		...(judged.length > 0 ? ["", ...judged] : []),
		"",
		"| flag | rule | carriers | conforms | contradicts | policy unmet | not declared | unjudged | not exercised |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	);
	for (const { flag, why, unprobed, carriers, rules } of matrix.flags ?? []) {
		const entries = Object.entries(rules);
		const carry = names(carriers ?? []);
		if (entries.length === 0)
			lines.push(`| ${flag} | none: ${why} | ${carry} | | | | | | |`);
		for (const [rule, lists] of entries) {
			if (lists === "pending") {
				lines.push(`| ${flag} | ${rule} | ${carry} | pending | | | | | |`);
				continue;
			}
			const conforms = unprobed
				? `not exercised: ${unprobed}`
				: names(lists.conforms);
			lines.push(
				`| ${flag} | ${rule} | ${carry} | ${conforms} | ${names(lists.contradicts)} | ${names(lists.policyUnmet)} | ${names(lists.notDeclared)} | ${names(lists.unjudged)} | ${names(lists.notExercised)} |`,
			);
		}
	}
	// #6279 F16: what each measured flag's probe measures, and what it does not.
	const caveats = (matrix.flags ?? []).filter((f) => f.measures);
	if (caveats.length > 0) lines.push("", ...caveats.map(caveatLine));
	return `${lines.join("\n")}\n`;
}

/**
 * Wrap a connection's `sendRequest` so every request the probe sends records
 * its method before going out. vscode-jsonrpc treats an explicit `undefined`
 * third argument as a second positional parameter, so a request without a
 * cancellation token must keep the two-argument call.
 *
 * @param {{ sendRequest: Function }} connection
 * @param {(method: string, run: () => any) => any} trackSend
 */
export function trackConnectionRequests(connection, trackSend) {
	const rawRequest = connection.sendRequest.bind(connection);
	connection.sendRequest = (method, params, token) =>
		trackSend(method, () =>
			token === undefined
				? rawRequest(method, params)
				: rawRequest(method, params, token),
		);
}

/**
 * One pull send inside a visit's server bound: check the bound before the
 * request and after the bounded wait, outside the request's rejection swallow,
 * so an endless refresh drain stops once the visit's outer bound aborts it.
 *
 * @param {{ checkpoint: () => void, sendRequest: () => Promise<unknown>, ms: number }} input
 */
export async function sendPullWithinBound({ checkpoint, sendRequest, ms }) {
	checkpoint();
	const request = sendRequest();
	await settleWithin(
		request.catch(() => {}),
		ms,
	);
	checkpoint();
}

/**
 * The production pull sender: one bounded diagnostic pull through the
 * connection, with the server-bound checkpoint before sending and after the
 * wait.
 *
 * @param {{ connection: { sendRequest: (method: string, params: unknown) => Promise<unknown> },
 *   checkpoint: () => void, ms: number }} input
 */
export function createBoundedPullSender({ connection, checkpoint, ms }) {
	return async (pullUri) => {
		await sendPullWithinBound({
			checkpoint,
			sendRequest: () =>
				connection.sendRequest("textDocument/diagnostic", {
					textDocument: { uri: pullUri },
				}),
			ms,
		});
	};
}

/**
 * Resolve with `"done"` when `promise` settles within `ms`, or `"timeout"`.
 * Always clears its timer so no open handle leaks.
 *
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
export function settleWithin(promise, ms) {
	let timer;
	const guard = new Promise((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ms);
	});
	return Promise.race([
		Promise.resolve(promise).then(
			() => "done",
			() => "rejected",
		),
		guard,
	]).finally(() => clearTimeout(timer));
}

/**
 * #6279 CR-5: run graceful `client.shutdown({})` bounded by `waitMs`, then
 * invoke `afterGraceful` (which snapshots the wire tap before any fast
 * teardown), and if graceful shutdown timed out, run `client.shutdown({ fast: true })`
 * so a slow server (e.g. `PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS > waitMs`) is still
 * torn down fast instead of being skipped.
 *
 * @param {{ shutdown: (opts: { fast?: boolean }) => Promise<unknown> }} client
 * @param {number} waitMs
 * @param {() => void | Promise<void>} [afterGraceful]
 */
export async function runGracefulShutdown(client, waitMs, afterGraceful) {
	let rejection;
	const closing = client.shutdown({}).catch((error) => {
		rejection = error;
		throw error;
	});
	const outcome = await settleWithin(closing, waitMs);
	try {
		if (afterGraceful) await afterGraceful();
	} finally {
		if (outcome !== "done") {
			try {
				await settleWithin(client.shutdown({ fast: true }), waitMs);
			} catch {
				// Reaped by resetLSPService if fast teardown also fails.
			}
		}
	}
	// #6279 F5: a rejected graceful shutdown is not done: fast teardown ran
	// above, and the rejection reaches the caller instead of reading as success.
	if (outcome === "rejected")
		throw rejection ?? new Error("graceful shutdown rejected");
	return outcome;
}

/**
 * #6279 slice 4: exit 1 when no server was measured (#4514) or when the
 * budget cut the run short (`complete === false` / `budgetExhausted`), so a
 * partial matrix is never reported as a green step.
 *
 * @param {{ complete?: boolean, evaluated?: { measured?: number, budgetExhausted?: boolean } }} matrix
 */
export function conformanceExitCode(matrix) {
	if ((matrix?.evaluated?.measured ?? 0) === 0) return 1;
	if (matrix?.complete === false || matrix?.evaluated?.budgetExhausted === true)
		return 1;
	return 0;
}
