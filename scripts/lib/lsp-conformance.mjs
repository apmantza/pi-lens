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
export const MATRIX_SCHEMA = 5;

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
 * @param {{ seed: string, clean?: string, edit: string }} texts
 */
export function probeSequence({ seed, clean, edit }) {
	if (clean === undefined) return { texts: [seed, `${seed}${edit}`] };
	return {
		texts: [seed, clean, `${clean}${edit}`, `${seed}${edit}`],
		cleanVersion: 2,
		cleanAgainVersion: 3,
	};
}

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
	// #6247 slice 3, the edit family: what the client declared about edits at
	// initialize, the shape of each edit a server sent with applyEdit, and the
	// client's answer to it (a failure reason is counted, never kept: it names
	// host paths).
	if (direction === "send" && message.method === "initialize") {
		const workspace = params.capabilities?.workspace;
		row.declares = {
			applyEdit: workspace?.applyEdit === true,
			documentChanges: workspace?.workspaceEdit?.documentChanges === true,
		};
	}
	if (message.method === "workspace/applyEdit")
		row.edit = editShape(params.edit);
	const result = message.result;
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
	if (changes && documentChanges) return { shape: "both" };
	if (documentChanges) return { shape: "documentChanges" };
	return { shape: changes ? "changes" : "none" };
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
 * each one and before the next: one window per send. The last window runs
 * to the didClose (the driver drains before it); a publish after the close
 * answers no send, so none is kept. `index` is the row's position in the
 * log, which is the order the client saw the messages in; `t` is the clock,
 * whose milliseconds tie (tinymist's v2 answer shares its send's t6011), so
 * no classifier orders by it.
 */
export function sendWindows(rows, uri) {
	const windows = [];
	for (const [index, row] of rows.entries()) {
		if (row.uri !== uri) continue;
		if (row.dir === "send" && row.method === "textDocument/didClose") break;
		if (row.dir === "send" && DOC_SENDS.has(row.method)) {
			windows.push({
				method: row.method,
				version: row.version,
				index,
				t: row.t,
				publishes: [],
			});
		} else if (row.dir === "recv" && row.method === PUBLISH && windows.length) {
			windows.at(-1).publishes.push({
				index,
				t: row.t,
				version: Number.isInteger(row.version) ? row.version : null,
				count: row.count ?? 0,
			});
		}
	}
	return windows;
}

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
 * PUBLISH_VERSION. The 3.18 text makes the field optional ("Optionally, the
 * version number of the document the diagnostics are published for"), so a
 * server that never sends it conforms (`shape: absent`, cell `yes`). A sent
 * version names the document the set was computed for, so two shapes depart:
 * `mixed` (some publishes carry a version, some do not) and `lagging`.
 *
 * A send is `lagging` when the last publish in its window carries an older
 * version and no publish stamped with the sent version arrives later in the
 * capture (the #6222 FSAC `v1 []` after v2 bytes, never followed by a `v2`).
 * Arrival order alone is not the verdict: a slow server whose v1 answer lands
 * after the v2 send, and whose v2 answer lands later still, conforms. A send
 * whose window is empty is FIRST_PUBLISH's or REPUBLISH_ON_CHANGE's question,
 * not this rule's.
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
		cell: shape === "absent" || shape === "versioned" ? "yes" : "no",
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
 * `emptyOnClean` reads the answers to the send whose version is
 * `cleanVersion` (dirty to clean), and `cleanToClean` those to
 * `cleanAgainVersion` (clean to clean, the #6175 case; `probeSequence` names
 * both): `yes` an empty one, `silent` none, `nonempty` only non-empty ones.
 */
export function classifyRepublishOnChange(
	rows,
	{ uri, capabilities, cleanVersion, cleanAgainVersion },
) {
	const windows = sendWindows(rows, uri);
	const missing = pushPrerequisite(windows, rows, capabilities);
	if (missing) return missing;
	const changes = windows.filter((w) => w.method === "textDocument/didChange");
	if (changes.length === 0)
		return { cell: "inconclusive", raw: { reason: "no didChange sent" } };
	const publishes = windows.flatMap((w) => w.publishes);
	const stamps = publishes.some((p) => p.version !== null);
	const answersOf = (w) => answersTo(w, publishes);
	const unanswered = changes.filter((w) => answersOf(w).length === 0);
	const versionless = unanswered.filter(
		(w) => stamps && w.publishes.some((p) => p.version === null),
	);
	const silent = unanswered.filter((w) => !versionless.includes(w));
	const confirmed = silent.filter((w) =>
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
		return answers.some((p) => p.count === 0)
			? "yes"
			: answers.length === 0
				? "silent"
				: "nonempty";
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
			...(isPullServer(capabilities, rows) ? { alsoPulls: true } : {}),
			changes: changes.length,
			publishesPerSend: windows.map((w) => ({
				method: w.method,
				version: w.version,
				publishes: w.publishes.length,
				answers: answersOf(w).length,
			})),
			silentAfter: confirmed.map((w) => w.version),
			unconfirmedSilent: silent
				.filter((w) => !confirmed.includes(w))
				.map((w) => w.version),
			versionlessOnly: versionless.map((w) => w.version),
			emptyOnClean: answerKind(cleanVersion),
			cleanToClean: answerKind(cleanAgainVersion),
		},
	};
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
	const answers = requests.map(
		(req) =>
			rows.find(
				(r) =>
					r.dir === "send" &&
					r.kind === "response" &&
					r.id === req.id &&
					r.answer !== undefined,
			)?.answer,
	);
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
 * The rows the artifact keeps for one server: every row a probe reads (the
 * `initialize` pair, capability registrations, every row on the probed
 * document, and the applyEdit requests and their answers), so the committed
 * log re-classifies to the same cells, plus the first MAX_OTHER_WIRE_ROWS of
 * the rest (rust-analyzer sends about 160 `$/progress` notifications before
 * its first publish).
 */
export function artifactRows(rows, uri) {
	const init = rows.find(
		(r) =>
			r.dir === "send" && r.kind === "request" && r.method === "initialize",
	);
	const read = (r) =>
		r.uri === uri ||
		r.registrations !== undefined ||
		r.edit !== undefined ||
		r.answer !== undefined ||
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
	"workspace-edit-shape": (rows, ctx) => classifyWorkspaceEditShape(rows, ctx),
	"apply-edit-answer": (rows, ctx) => classifyApplyEditAnswer(rows, ctx),
};

/**
 * One server's matrix row per rule, in `rules` order. A `pending` rule reads
 * `pending`; a probed rule reads its probe's cell, or `unavailable` when the
 * server was not measured (`rows` undefined). `declared` is the server's
 * deviation for the rule, so a reader sees claim and measurement side by side.
 *
 * A server that started and whose probe did not finish (`interrupted`: it
 * ran past its per-server bound, or the probe failed with the server
 * spawned, such as a server that died mid-sequence) reads `inconclusive` on
 * every probed rule: it started, so `unavailable` would hide it, and a cut
 * capture proves nothing either way.
 *
 * @param {ReadonlyArray<{ id: string, probe: string }>} rules
 * @param {{ rows?: object[], uri?: string, cleanVersion?: number,
 *   cleanAgainVersion?: number, interrupted?: "timeout" | "crash",
 *   deviationFor?: (ruleId: string) => unknown }} input
 */
export function serverRuleRows(rules, input) {
	const { rows, uri, cleanVersion, cleanAgainVersion, interrupted } = input;
	const { deviationFor, editProbe } = input;
	const init = rows ? classifyInitializeRaw(rows) : undefined;
	const ctx = {
		uri,
		capabilities: init?.capabilities,
		cleanVersion,
		cleanAgainVersion,
		editProbe,
	};
	const out = {};
	for (const rule of rules) {
		const declared = deviationFor?.(rule.id);
		let entry;
		if (rule.probe === "pending") entry = { probe: "pending", cell: "pending" };
		else if (interrupted)
			entry = {
				probe: rule.probe,
				cell: "inconclusive",
				raw: {
					reason:
						interrupted === "timeout"
							? "per-server timeout"
							: "the probe failed after the server started",
				},
			};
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

/** The cells that are a measurement, so the only ones that can reproduce. */
const MEASURED_CELLS = new Set(["yes", "no", "n/a"]);

/** A server's identity across nights: its reported name and version. */
function serverIdentity(server) {
	const info = server?.serverInfo;
	return `${info?.name ?? "unnamed"} ${info?.version ?? "unversioned"}`;
}

/**
 * Stamp each cell with how many nights in a row it has read the same, so the
 * design's two-night rule (a cell is trusted once it reproduces) is a count.
 * `previous` is the last night's matrix, or undefined. A cell is compared
 * only against last night's cell with the same schema, the same server id
 * and the same reported server name and version (an upgrade is a new
 * server), and only when it is a measurement (yes, no, n/a). It then reads
 * `reproduced: true` with `nights` one more than last night's when the cells
 * match, and `reproduced: false` with `nights: 1` when they differ or last
 * night's matrix lacks the server. Every other cell reads `reproduced: null`
 * with `nights: 1`: no comparable previous matrix (absent, or another
 * schema), another server version (`serverChanged`), or a non-measurement
 * (inconclusive, unavailable, pending). Returns the matrix-level status.
 *
 * @param {Record<string, { rows: Record<string, { cell: string }> }>} servers
 * @param {{ schema?: number, servers?: Record<string, any> } | undefined} previous
 * @returns {"absent" | "schema-mismatch" | "compared"}
 */
export function carryNights(servers, previous) {
	const status = !previous
		? "absent"
		: previous.schema !== MATRIX_SCHEMA
			? "schema-mismatch"
			: "compared";
	for (const [id, server] of Object.entries(servers)) {
		const last = status === "compared" ? previous.servers?.[id] : undefined;
		const from = last ? serverIdentity(last) : undefined;
		const to = serverIdentity(server);
		for (const [rule, row] of Object.entries(server.rows)) {
			if (status !== "compared" || !MEASURED_CELLS.has(row.cell)) {
				row.reproduced = null;
				row.nights = 1;
				continue;
			}
			if (last && from !== to) {
				row.reproduced = null;
				row.nights = 1;
				row.serverChanged = { from, to };
				continue;
			}
			const before = last?.rows?.[rule];
			const same = before?.cell === row.cell;
			row.reproduced = same;
			row.nights =
				same && Number.isInteger(before.nights) ? before.nights + 1 : 1;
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
