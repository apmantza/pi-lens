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
//     method?, id?, uri?, version?, count?, ranges?, errorCode?, result? }
// `t` is milliseconds since the first row. `ranges` holds the first
// MAX_RANGES diagnostic starts as [line, character]. `result` is kept only on
// the `initialize` reply, as { capabilities, serverInfo }.
//
// Every cell is one of CELLS. `inconclusive` means the log cannot tell (no
// publish at all, so a silent server and a dead one look alike); it is never
// read as `no`. `n/a` means the server lacks the prerequisite, such as a pull
// server for a push rule.
//
// Node builtins only, and no `dist/` import: the rule list arrives as an
// argument, so a test passes the real `SPEC_RULES` and the driver the built one.

/** The cell vocabulary. */
export const CELLS = [
	"yes",
	"no",
	"n/a",
	"inconclusive",
	"unavailable",
	"pending",
];

/** Bump when a classifier or a sequence changes, so a diff can tell. */
export const MATRIX_SCHEMA = 1;

/** Diagnostic starts kept per publish. */
const MAX_RANGES = 20;

/** Wire rows no probe reads, kept per server in the artifact. */
const MAX_OTHER_WIRE_ROWS = 200;

const DOC_SENDS = new Set(["textDocument/didOpen", "textDocument/didChange"]);
const PUBLISH = "textDocument/publishDiagnostics";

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
 * One wire row from one vscode-jsonrpc JSON trace record
 * (`{ type: "send-request" | "receive-notification" | ..., message, timestamp }`).
 *
 * @param {{ type: string, message: Record<string, any>, timestamp: number }} record
 * @param {{ t0: number, workspaceUri: string }} opts
 */
export function wireRow(record, { t0, workspaceUri }) {
	const [direction, kind] = String(record.type).split("-");
	const message = record.message ?? {};
	const row = {
		t: record.timestamp - t0,
		dir: direction === "send" ? "send" : "recv",
		kind,
	};
	if (typeof message.method === "string") row.method = message.method;
	if (message.id !== undefined && message.id !== null) row.id = message.id;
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
	// announces pull diagnostics, so the methods it names are kept.
	const registrations = params.registrations ?? params.unregisterations;
	if (Array.isArray(registrations))
		row.registrations = registrations.map((r) => ({
			id: r?.id,
			method: r?.method,
		}));
	if (message.error && typeof message.error.code === "number")
		row.errorCode = message.error.code;
	const result = message.result;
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
 * `diagnosticProvider`, or a `textDocument/diagnostic` registration that was
 * not unregistered.
 */
function isPullServer(capabilities, rows) {
	if (capabilities?.diagnosticProvider) return true;
	const live = new Set();
	for (const row of rows) {
		if (row.dir !== "recv" || !row.registrations) continue;
		for (const { id, method } of row.registrations) {
			if (method !== "textDocument/diagnostic") continue;
			if (row.method === "client/registerCapability") live.add(id);
			else if (row.method === "client/unregisterCapability") live.delete(id);
		}
	}
	return live.size > 0;
}

/** The textDocumentSync kind a server declared: none | full | incremental. */
function syncKind(capabilities) {
	const sync = capabilities?.textDocumentSync;
	const change = typeof sync === "number" ? sync : sync?.change;
	return ["none", "full", "incremental"][change] ?? "absent";
}

/**
 * INITIALIZE_RAW: did the server answer `initialize` with capabilities, and
 * what did it announce. `yes` with the raw record; `no` when the reply carried
 * none or an error; `inconclusive` when no reply is in the log.
 */
export function classifyInitializeRaw(rows) {
	const reply = initializeReply(rows);
	if (!reply)
		return { cell: "inconclusive", raw: { reason: "no initialize reply" } };
	if (!reply.result) {
		return {
			cell: "no",
			raw: { reason: "reply without capabilities", errorCode: reply.errorCode },
		};
	}
	const { capabilities, serverInfo } = reply.result;
	const save = capabilities?.textDocumentSync?.save;
	return {
		cell: "yes",
		raw: {
			serverInfo: serverInfo ?? null,
			textDocumentSync: syncKind(capabilities),
			save:
				save === undefined || save === false
					? "none"
					: save?.includeText
						? "save+text"
						: "save",
			diagnosticProvider: capabilities?.diagnosticProvider ?? null,
			positionEncoding: capabilities?.positionEncoding ?? null,
		},
		capabilities,
	};
}

/**
 * The document sends on `uri` and the publishes on `uri` that arrived after
 * each one and before the next: one window per send.
 */
export function sendWindows(rows, uri) {
	const windows = [];
	for (const row of rows) {
		if (row.uri !== uri) continue;
		if (row.dir === "send" && DOC_SENDS.has(row.method)) {
			windows.push({
				method: row.method,
				version: row.version,
				t: row.t,
				publishes: [],
			});
		} else if (row.dir === "recv" && row.method === PUBLISH && windows.length) {
			windows.at(-1).publishes.push({
				t: row.t,
				version: Number.isInteger(row.version) ? row.version : null,
				count: row.count ?? 0,
			});
		}
	}
	return windows;
}

/** Push rules are `n/a` for a server that pulls and published nothing. */
function pushPrerequisite(windows, rows, capabilities) {
	const publishes = windows.reduce((n, w) => n + w.publishes.length, 0);
	if (publishes > 0) return undefined;
	if (isPullServer(capabilities, rows))
		return { cell: "n/a", raw: { reason: "pull server, no publish" } };
	return {
		cell: "inconclusive",
		raw: { reason: "no publish for the document", sends: windows.length },
	};
}

/**
 * PUBLISH_VERSION: every publish carries the version of the content it
 * answers. Per window the last publish is the server's answer to that send;
 * it conforms when it carries the sent version.
 *
 * `shape` names the departure: `absent` (no publish carries a version),
 * `mixed` (some do), `lagging` (versioned, but some window's answer carries an
 * older version, the #6222 FSAC `v1 []` for v2 bytes).
 */
export function classifyPublishVersion(rows, { uri, capabilities }) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(windows, rows, capabilities);
	if (missing) return missing;
	const publishes = windows.flatMap((w) => w.publishes);
	const versioned = publishes.filter((p) => p.version !== null).length;
	const answered = windows.filter((w) => w.publishes.length > 0);
	const lagging = answered.filter((w) => {
		const last = w.publishes.at(-1).version;
		return last !== null && last !== w.version;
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
		cell: shape === "versioned" ? "yes" : "no",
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
 * REPUBLISH_ON_CHANGE: after each didChange the server publishes, the empty
 * array included. didOpen windows are FIRST_PUBLISH's question and are only
 * reported. `emptyOnClean` reads the window of the send whose version is
 * `cleanVersion`: `yes` an empty publish, `silent` none, `nonempty` only
 * non-empty ones.
 */
export function classifyRepublishOnChange(
	rows,
	{ uri, capabilities, cleanVersion },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(windows, rows, capabilities);
	if (missing) return missing;
	const changes = windows.filter((w) => w.method === "textDocument/didChange");
	if (changes.length === 0)
		return { cell: "inconclusive", raw: { reason: "no didChange sent" } };
	const silentAfter = changes
		.filter((w) => w.publishes.length === 0)
		.map((w) => w.version);
	const clean = windows.find(
		(w) => cleanVersion !== undefined && w.version === cleanVersion,
	);
	const emptyOnClean = !clean
		? null
		: clean.publishes.some((p) => p.count === 0)
			? "yes"
			: clean.publishes.length === 0
				? "silent"
				: "nonempty";
	return {
		cell: silentAfter.length === 0 ? "yes" : "no",
		raw: {
			// A pull server that also publishes may push only part of its
			// answer (rust-analyzer pushes cargo check, pulls the rest).
			...(isPullServer(capabilities, rows) ? { alsoPulls: true } : {}),
			changes: changes.length,
			publishesPerSend: windows.map((w) => ({
				method: w.method,
				version: w.version,
				publishes: w.publishes.length,
			})),
			silentAfter,
			emptyOnClean,
		},
	};
}

/**
 * The rows the artifact keeps for one server: every row a probe reads (the
 * `initialize` pair, capability registrations, and every row on the probed
 * document), so the committed log re-classifies to the same cells, plus the
 * first MAX_OTHER_WIRE_ROWS of the rest (rust-analyzer sends about 160
 * `$/progress` notifications before its first publish).
 */
export function artifactRows(rows, uri) {
	const init = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	const read = (r) =>
		r.uri === uri ||
		r.registrations !== undefined ||
		r === init ||
		(init !== undefined &&
			r.dir === "recv" &&
			r.kind === "response" &&
			r.id === init.id);
	const kept = [];
	let others = 0;
	let omitted = 0;
	for (const row of rows) {
		if (read(row)) kept.push(row);
		else if (others < MAX_OTHER_WIRE_ROWS) {
			others += 1;
			kept.push(row);
		} else omitted += 1;
	}
	return { rows: kept, omitted };
}

/**
 * The implemented probes, keyed as `SpecRule.probe`. A probe here that no
 * rule names, or a rule naming a probe not here, fails
 * `tests/scripts/lsp-conformance.test.ts`.
 */
export const PROBES = {
	"initialize-raw": (rows) => classifyInitializeRaw(rows),
	"publish-version": (rows, ctx) => classifyPublishVersion(rows, ctx),
	"republish-on-change": (rows, ctx) => classifyRepublishOnChange(rows, ctx),
};

/**
 * One server's matrix row per rule, in `rules` order. A `pending` rule reads
 * `pending`; a probed rule reads its probe's cell, or `unavailable` when the
 * server was not measured (`rows` undefined). `declared` is the server's
 * deviation for the rule, so a reader sees claim and measurement side by side.
 *
 * @param {ReadonlyArray<{ id: string, probe: string }>} rules
 * @param {{ rows?: object[], uri?: string, cleanVersion?: number,
 *   deviationFor?: (ruleId: string) => unknown }} input
 */
export function serverRuleRows(rules, input) {
	const { rows, uri, cleanVersion, deviationFor } = input;
	const init = rows ? classifyInitializeRaw(rows) : undefined;
	const ctx = { uri, capabilities: init?.capabilities, cleanVersion };
	const out = {};
	for (const rule of rules) {
		const declared = deviationFor?.(rule.id);
		let entry;
		if (rule.probe === "pending") entry = { probe: "pending", cell: "pending" };
		else if (!rows) entry = { probe: rule.probe, cell: "unavailable" };
		else {
			const probe = PROBES[rule.probe];
			const { cell, raw } = probe
				? probe(rows, ctx)
				: { cell: "inconclusive", raw: { reason: "unknown probe" } };
			entry = { probe: rule.probe, cell, raw };
		}
		out[rule.id] = declared ? { ...entry, declared } : entry;
	}
	return out;
}

/** Cell counts over every server row, for the run summary. */
export function tallyCells(servers) {
	const tally = Object.fromEntries(CELLS.map((c) => [c, 0]));
	for (const server of Object.values(servers)) {
		for (const row of Object.values(server.rows)) tally[row.cell] += 1;
	}
	return tally;
}

/** A Markdown summary: one line per server, one column per probed rule. */
export function renderSummary(matrix) {
	const probed = Object.entries(matrix.rules)
		.filter(([, rule]) => rule.probe !== "pending")
		.map(([id]) => id);
	const pending = Object.keys(matrix.rules).length - probed.length;
	const lines = [
		`## LSP conformance matrix (schema ${matrix.schema})`,
		"",
		`${matrix.evaluated.measured} of ${matrix.evaluated.expected} servers measured; ${pending} rule(s) pending a probe.`,
		"",
		`| server | status | ${probed.join(" | ")} |`,
		`| --- | --- | ${probed.map(() => "---").join(" | ")} |`,
	];
	for (const [id, server] of Object.entries(matrix.servers)) {
		lines.push(
			`| ${id} | ${server.status} | ${probed.map((rule) => server.rows[rule].cell).join(" | ")} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}
