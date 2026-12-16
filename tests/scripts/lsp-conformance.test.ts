/**
 * #6247: the conformance matrix's cells, read off real servers' wire logs.
 *
 * Recurrence this file prevents: each classifier stands between a server's
 * wire and a matrix cell that later decides a declared deviation. A wrong
 * direction is a silent lie: the #6222 FSAC answer stamped `v1` for `v2`
 * bytes read as conformant, a pull server (pyright registers its pull
 * dynamically) read as a push server that never publishes, a server with no
 * publish at all read as `no` instead of `inconclusive`, or a rule silently
 * missing from a server's row.
 *
 * Fixtures (`tests/fixtures/lsp-conformance/`), all real-server logs in the
 * probe's wire-row format, host paths replaced by `file:///workspace`:
 *   - `fsautocomplete-0.87.0-{A,E,H}.jsonl`: the #6222 review's wire logs
 *     (`6222-wire-*.log`, fsautocomplete 0.87.0 on .NET 10.0.100, 2026-12-16),
 *     converted line for line from the review's text form. Their
 *     `initialize` line carried no reply, so their INITIALIZE_RAW is
 *     `inconclusive`; every publish kept its version and ranges.
 *   - `sumneko-lua-3.18.2-dev.jsonl` and `tinymist-0.15.14.jsonl`: the CI
 *     artifact of tool-smoke run 49756051744, byte for byte except lua's one
 *     scratch-directory glob in its capabilities, rewritten to `/workspace`.
 *   - the rest: `scripts/probe-lsp-conformance.mjs` runs on 2026-12-16
 *     against the servers installed on the maintainer host (versions in the
 *     file names), through the real pi-lens spawn path and the wire tap.
 *     `typescript-language-server-5.3.0-clean-to-clean.jsonl` and
 *     `yaml-language-server-2.0.0.jsonl` were taken with the #6255 r4
 *     sequence (`probeSequence`); the others with the earlier ones.
 *     `typescript-language-server-5.3.0-edit.jsonl` is the #6247 slice 3
 *     run on the same host, with the edit-command probe
 *     (`EDIT_COMMAND_PROBES`): its organizeImports applyEdit and the
 *     client's answer.
 * The #6222 review's ruff and rust-analyzer runs were never saved; ruff is
 * not a pi-lens server, so the probe cannot reach it, and rust-analyzer's log
 * here is the probe's own.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	type Cell,
	type MatrixServer,
	MATRIX_SCHEMA,
	PROBES,
	type WireRow,
	artifactRows,
	carryNights,
	classifyApplyEditAnswer,
	classifyInitializeRaw,
	classifyPublishVersion,
	classifyRepublishOnChange,
	classifyWorkspaceEditShape,
	probeSequence,
	serverRuleRows,
	wireRow,
} from "../../scripts/lib/lsp-conformance.mjs";
import {
	RULE_IDS,
	SPEC_RULES,
	deviationFor,
	ruleProbeKey,
	type ServerDeviations,
} from "../../clients/lsp/spec-contract.js";
import { commentFor } from "../../scripts/lib/probe-fixture.mjs";
import { readNdjsonRows } from "../support/ndjson-rows.js";

function wire(name: string): WireRow[] {
	const { rows, skipped } = readNdjsonRows<WireRow & Record<string, unknown>>(
		path.join(__dirname, "../fixtures/lsp-conformance", `${name}.jsonl`),
	);
	expect(skipped).toBe(0);
	expect(rows.length).toBeGreaterThan(0);
	return rows;
}

/** The URI the probe opened (the probe writes it relative to the workspace). */
function opened(rows: WireRow[]): string {
	const uri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
	expect(uri).toBeDefined();
	return uri as string;
}

/** The rule list as the driver builds it. */
const rules = RULE_IDS.map((id) => ({ id, probe: ruleProbeKey(id) }));

/**
 * Synthetic wire rows on one document, for timings no installed server
 * reproduces on demand. Same row shape `wireRow` writes.
 */
const DOC = "file:///workspace/doc.txt";
function send(t: number, method: string, version?: number): WireRow {
	return {
		t,
		dir: "send",
		kind: "notification",
		method: `textDocument/${method}`,
		uri: DOC,
		...(version === undefined ? {} : { version }),
	};
}
function publish(t: number, version: number | null, count = 0): WireRow {
	return {
		t,
		dir: "recv",
		kind: "notification",
		method: "textDocument/publishDiagnostics",
		uri: DOC,
		...(version === null ? {} : { version }),
		count,
	};
}

/**
 * Review r1 case A: a slow server whose every answer carries the version it
 * answers, landing 7 s after each send on 6 s windows. The drain keeps the
 * capture open until v3's answer arrives.
 */
const slowCorrect = [
	send(0, "didOpen", 1),
	send(6000, "didChange", 2),
	publish(7000, 1, 1),
	send(12000, "didChange", 3),
	publish(13000, 2, 1),
	publish(19000, 3, 0),
	send(26000, "didClose"),
];

/**
 * Review r1 case B: the server answers didOpen, then only re-sends that v1
 * answer after each change, never computing v2 or v3.
 */
const staleOnly = [
	send(0, "didOpen", 1),
	publish(500, 1, 1),
	send(6000, "didChange", 2),
	publish(6500, 1, 1),
	send(12000, "didChange", 3),
	publish(12500, 1, 1),
	send(26000, "didClose"),
];

/** Every cell of a server's row, as the nightly computes it. */
function cells(rows: WireRow[], cleanVersion?: number) {
	return serverRuleRows(rules, { rows, uri: opened(rows), cleanVersion });
}

describe("PUBLISH_VERSION over real wire logs (#6247)", () => {
	it("reads FSAC's v1 answer to v2 bytes as a departure, not a pass (#6222 A)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-A")).PUBLISH_VERSION;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({
			shape: "lagging",
			laggingSends: [{ sent: 2, answeredAs: 1 }],
		});
	});

	it("passes FSAC when each send's last publish carries its version, and counts the stale one before it (#6222 E)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-E")).PUBLISH_VERSION;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "versioned", staleInWindow: 1 });
	});

	it("names every lagging send of the resync run (#6222 H)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-H")).PUBLISH_VERSION;
		expect(row.raw?.laggingSends).toEqual([
			{ sent: 2, answeredAs: 1 },
			{ sent: 3, answeredAs: 1 },
		]);
	});

	it("passes typescript-language-server's version-less publishes: the spec makes the version optional", () => {
		const row = cells(wire("typescript-language-server-5.3.0")).PUBLISH_VERSION;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "absent", versioned: 0 });
	});

	it("reads a server that versions some publishes and not others as mixed", () => {
		const rows = [
			send(0, "didOpen", 1),
			publish(500, 1, 1),
			send(6000, "didChange", 2),
			publish(6500, null, 0),
			send(12000, "didClose"),
		];
		const row = classifyPublishVersion(rows, { uri: DOC });
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ shape: "mixed" });
	});

	it("passes a slow server whose answers arrive after the next send but carry their own version (review r1 case A)", () => {
		const row = classifyPublishVersion(slowCorrect, { uri: DOC });
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "versioned", laggingSends: [] });
	});

	it("names each change only ever answered with the opened version (review r1 case B)", () => {
		const row = classifyPublishVersion(staleOnly, { uri: DOC });
		expect(row.cell).toBe("no");
		expect(row.raw?.laggingSends).toEqual([
			{ sent: 2, answeredAs: 1 },
			{ sent: 3, answeredAs: 1 },
		]);
	});

	it("passes a send whose own-version answer came in its send's millisecond, before a stale re-send (#6255 r3, row order)", () => {
		// The v2 answer shares t6000 with the v2 send; a v1 re-send follows.
		// v2 was answered, so the stale tail is counted, never lagging.
		const rows = [
			send(0, "didOpen", 1),
			publish(500, 1, 1),
			send(6000, "didChange", 2),
			publish(6000, 2, 1),
			publish(6400, 1, 1),
			send(20000, "didClose"),
		];
		const row = classifyPublishVersion(rows, { uri: DOC });
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "versioned", staleInWindow: 1 });
	});

	it("passes rust-analyzer, whose push publishes are versioned", () => {
		expect(cells(wire("rust-analyzer-1.100.0")).PUBLISH_VERSION.cell).toBe(
			"yes",
		);
	});
});

describe("REPUBLISH_ON_CHANGE over real wire logs (#6247)", () => {
	it("passes a server that publishes after each change, the empty clean answer included", () => {
		const row = cells(
			wire("typescript-language-server-5.3.0"),
			3,
		).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ silentAfter: [], emptyOnClean: "yes" });
	});

	it("names the change marksman stayed silent after", () => {
		const row = cells(wire("marksman-2026-02-08"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ silentAfter: [2] });
	});

	it("leaves rust-analyzer's silent changes unconfirmed: nothing later shows its push channel answering", () => {
		// A pull server whose push half published once, after didOpen; a second
		// run published at a different moment, so `no` here was one night's noise.
		const row = cells(wire("rust-analyzer-1.100.0"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({
			alsoPulls: true,
			silentAfter: [],
			unconfirmedSilent: [2, 3],
		});
	});

	it("never counts FSAC's re-sent v1 answer as its answer to v2 (#6222 A)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-A")).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ unconfirmedSilent: [2] });
	});

	it("never counts a re-sent older answer as an answer to a change (review r1 case B)", () => {
		const row = classifyRepublishOnChange(staleOnly, { uri: DOC });
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ unconfirmedSilent: [2, 3] });
	});

	it("credits a versioned answer to its own change wherever it lands (review r1 case A)", () => {
		const row = classifyRepublishOnChange(slowCorrect, { uri: DOC });
		expect(row.cell).toBe("yes");
	});

	// The #6255 r3 state table, one row per wire pattern after change N. Each
	// row's recurrence is named in its case: two operators (`>=` on the
	// version, `<=` on the timestamp) survived mutation in r2 and gave CI
	// run 49756051744 a false `yes` (lua) and a false `no` (tinymist).

	it("counts an answer in the same millisecond as its send: row order decides, not the clock (tinymist, CI run 49756051744)", () => {
		// tinymist's v2 publish carries t6011, the same as the v2 send; the
		// timestamp rule dropped it and read `no`, silentAfter [2].
		const row = cells(wire("tinymist-0.15.14"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({
			silentAfter: [],
			unconfirmedSilent: [],
			emptyOnClean: "yes",
		});
	});

	it("counts a versioned answer in the same millisecond as its send (ast-grep, CI run 49756051744)", () => {
		const rows = [
			send(2, "didOpen", 1),
			publish(3, 1, 1),
			send(6006, "didChange", 2),
			publish(6006, 2, 1),
			send(20015, "didClose"),
		];
		const row = classifyRepublishOnChange(rows, { uri: DOC });
		expect(row.cell).toBe("yes");
	});

	it("never takes a publish that precedes its send as the answer, even stamped with the sent version", () => {
		// Same millisecond, but the publish row comes first: whatever it
		// carries, the server cannot have computed it from the v2 bytes.
		const rows = [
			send(0, "didOpen", 1),
			publish(500, 1, 1),
			publish(6000, 2, 1),
			send(6000, "didChange", 2),
			send(12000, "didChange", 3),
			publish(12500, 3, 0),
			send(26000, "didClose"),
		];
		const row = classifyRepublishOnChange(rows, { uri: DOC });
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ silentAfter: [2] });
	});

	it("never takes a later version's publish as the answer to an earlier change (lua, CI run 49756051744)", () => {
		// sumneko lua published nothing in its v2 window and answered v3; the
		// `>=` rule credited that v3 publish to v2 as well and read `yes`.
		const row = cells(wire("sumneko-lua-3.18.2-dev"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ silentAfter: [2], unconfirmedSilent: [] });
	});

	it("reads FSAC's v1-stamped answers to v2 and v3 as silence once v4 is answered (#6222 H)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-H")).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ silentAfter: [2, 3] });
	});

	it("takes a version-less publish as no answer from a server that stamps versions, so the change is inconclusive", () => {
		// v2 is followed only by a version-less publish; v3 is answered with
		// its version. The version-less one may be another source's push.
		const rows = [
			send(0, "didOpen", 1),
			publish(500, 1, 1),
			send(6000, "didChange", 2),
			publish(6500, null, 0),
			send(12000, "didChange", 3),
			publish(12500, 3, 0),
			send(26000, "didClose"),
		];
		const row = classifyRepublishOnChange(rows, { uri: DOC });
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({
			silentAfter: [],
			unconfirmedSilent: [],
			versionlessOnly: [2],
		});
	});

	// #6255 r4 (R3-N1): the clean-to-clean change was the last one sent, so a
	// silence on it could never read `no`, and typescript, terraform, cue,
	// gleam, dart and tinymist read `inconclusive` on CI run 49772117565, the
	// cell a crashed probe reads. The sequence now follows it with a change
	// back to the seed.

	/** The version roles of the driver's sequence for a fixture with clean text. */
	const withClean = () =>
		probeSequence({ seed: "seed", clean: "clean", edit: "+" });

	it("follows the clean-to-clean change with a change back to the seed, so its silence can read no (R3-N1)", () => {
		const { texts, cleanVersion, cleanAgainVersion } = withClean();
		expect(texts[(cleanVersion as number) - 1]).toBe("clean");
		expect(texts[(cleanAgainVersion as number) - 1]).toBe("clean+");
		expect(texts.slice(cleanAgainVersion)).toEqual(["seed+"]);
		// Without clean text there is no clean-to-clean change to read.
		expect(probeSequence({ seed: "seed", edit: "+" })).toEqual({
			texts: ["seed", "seed+"],
		});
	});

	it("reads typescript's silence after the clean-to-clean change as no once the change back is answered (R3-N1)", () => {
		const rows = wire("typescript-language-server-5.3.0-clean-to-clean");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withClean(),
		}).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({
			silentAfter: [withClean().cleanAgainVersion],
			unconfirmedSilent: [],
			emptyOnClean: "yes",
			cleanToClean: "silent",
		});
	});

	it("passes yaml-language-server, which answers the clean-to-clean change with the empty set (R3-N1)", () => {
		const rows = wire("yaml-language-server-2.0.0");
		const uri = opened(rows);
		const row = serverRuleRows(rules, {
			rows,
			uri,
			...withClean(),
		}).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ emptyOnClean: "yes", cleanToClean: "yes" });
		// The server's own answers bear out the roles: both clean texts answer
		// empty, and the change back to the seed brings its error back.
		const counts = rows
			.filter(
				(r) => r.uri === uri && r.method === "textDocument/publishDiagnostics",
			)
			.map((r) => r.count);
		expect(counts).toEqual([1, 0, 0, 1]);
	});

	it("reads a versioned server's clean-to-clean silence as no when the next change is answered, and inconclusive when nothing later is (R3-N1)", () => {
		const head = [
			send(0, "didOpen", 1),
			publish(500, 1, 1),
			send(6000, "didChange", 2),
			publish(6500, 2, 0),
			send(12000, "didChange", 3),
		];
		const ctx = { uri: DOC, ...withClean() };
		const confirmed = classifyRepublishOnChange(
			[
				...head,
				send(18000, "didChange", 4),
				publish(18500, 4, 1),
				send(32000, "didClose"),
			],
			ctx,
		);
		expect(confirmed.cell).toBe("no");
		expect(confirmed.raw).toMatchObject({
			silentAfter: [3],
			unconfirmedSilent: [],
			emptyOnClean: "yes",
			cleanToClean: "silent",
		});
		// Nothing answers v3 or v4: a server that stopped publishing and a
		// dead one look alike.
		const cut = classifyRepublishOnChange(
			[...head, send(18000, "didChange", 4), send(32000, "didClose")],
			ctx,
		);
		expect(cut.cell).toBe("inconclusive");
		expect(cut.raw).toMatchObject({
			silentAfter: [],
			unconfirmedSilent: [3, 4],
		});
		const answered = classifyRepublishOnChange(
			[
				...head,
				publish(12500, 3, 0),
				send(18000, "didChange", 4),
				publish(18500, 4, 1),
				send(32000, "didClose"),
			],
			ctx,
		);
		expect(answered.cell).toBe("yes");
		expect(answered.raw).toMatchObject({ cleanToClean: "yes" });
	});

	it("does not count a publish after didClose as an answer", () => {
		const rows = [
			send(0, "didOpen", 1),
			publish(500, null, 1),
			send(6000, "didChange", 2),
			send(12000, "didClose"),
			publish(12500, null, 0),
		];
		const row = classifyRepublishOnChange(rows, { uri: DOC });
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ unconfirmedSilent: [2] });
	});
});

describe("prerequisites and unmeasured logs (#6247)", () => {
	it("reads pyright's dynamically registered pull as n/a for both push rules", () => {
		const row = cells(wire("pyright-1.1.414"));
		expect(row.PUBLISH_VERSION.cell).toBe("n/a");
		expect(row.REPUBLISH_ON_CHANGE.cell).toBe("n/a");
		// It announced no static diagnosticProvider: only the registration says pull.
		expect(row.INITIALIZE_RAW.raw).toMatchObject({ diagnosticProvider: null });
	});

	it("reads a server's initialize reply as INITIALIZE_RAW", () => {
		expect(classifyInitializeRaw(wire("rust-analyzer-1.100.0"))).toMatchObject({
			cell: "yes",
			raw: {
				serverInfo: { name: "rust-analyzer" },
				positionEncoding: "utf-8",
				textDocumentSync: "incremental",
			},
		});
	});

	it("reads an initialize reply whose capabilities are null as no", () => {
		const rows: WireRow[] = [
			{ t: 0, dir: "send", kind: "request", method: "initialize", id: 0 },
			{
				t: 5,
				dir: "recv",
				kind: "response",
				id: 0,
				result: { capabilities: null as never },
			},
		];
		expect(classifyInitializeRaw(rows).cell).toBe("no");
		const empty = [rows[0], { ...rows[1], result: { capabilities: {} } }];
		expect(classifyInitializeRaw(empty).cell).toBe("yes");
	});

	it("reads a log with no initialize reply and no publish as inconclusive, never no", () => {
		const fsac = wire("fsautocomplete-0.87.0-A");
		expect(classifyInitializeRaw(fsac).cell).toBe("inconclusive");
		const sendsOnly = fsac.filter((r) => r.dir === "send");
		const ctx = { uri: opened(fsac) };
		expect(classifyPublishVersion(sendsOnly, ctx).cell).toBe("inconclusive");
		expect(classifyRepublishOnChange(sendsOnly, ctx).cell).toBe("inconclusive");
	});
});

// #6247 slice 3, the edit family. Recurrence: before slice 3 the client never
// declared `workspace.applyEdit` (ruff 0.17.3 then refuses every edit
// command), and an edit carrying both shapes applied both. These cells are
// what the nightly says about each server's edits and the client's answers.
describe("the edit family over a real wire log (#6247 slice 3)", () => {
	const edit = () => wire("typescript-language-server-5.3.0-edit");
	const withRow = (
		rows: WireRow[],
		match: (r: WireRow) => boolean,
		patch: Partial<WireRow>,
	): WireRow[] => rows.map((r) => (match(r) ? { ...r, ...patch } : r));
	const isRequest = (r: WireRow) =>
		r.dir === "recv" && r.method === "workspace/applyEdit";
	const isAnswer = (r: WireRow) => r.answer !== undefined;

	it("reads typescript-language-server's organizeImports edit as one shape, answered applied", () => {
		const row = cells(edit());
		expect(row.WORKSPACE_EDIT_SHAPE).toMatchObject({
			cell: "yes",
			raw: { shapes: { changes: 1 } },
		});
		expect(row.APPLY_EDIT_ANSWER).toMatchObject({
			cell: "yes",
			raw: { requests: 1, applied: 1, unanswered: 0, malformed: 0 },
		});
	});

	it("reads an edit carrying both shapes as a WORKSPACE_EDIT_SHAPE departure", () => {
		const rows = withRow(edit(), isRequest, { edit: { shape: "both" } });
		expect(classifyWorkspaceEditShape(rows)).toMatchObject({
			cell: "no",
			raw: { shapes: { both: 1 } },
		});
	});

	it("reads APPLY_EDIT_ANSWER as no when the client did not declare workspace.applyEdit", () => {
		const rows = withRow(edit(), (r) => r.method === "initialize", {
			declares: { applyEdit: false, documentChanges: false },
		});
		expect(classifyApplyEditAnswer(rows)).toMatchObject({
			cell: "no",
			raw: { reason: "the client did not declare workspace.applyEdit" },
		});
	});

	it("reads a refusal without a failureReason as no, and a refusal with one as yes", () => {
		const bare = withRow(edit(), isAnswer, {
			answer: { applied: false, reason: false },
		});
		expect(classifyApplyEditAnswer(bare).cell).toBe("no");
		const reasoned = withRow(edit(), isAnswer, {
			answer: { applied: false, reason: true, failedChange: 0 },
		});
		expect(classifyApplyEditAnswer(reasoned).cell).toBe("yes");
	});

	it("reads an unanswered applyEdit as inconclusive, never yes", () => {
		const rows = edit().filter((r) => !isAnswer(r));
		expect(classifyApplyEditAnswer(rows)).toMatchObject({
			cell: "inconclusive",
			raw: { unanswered: 1 },
		});
	});

	it("reads a server that sent no applyEdit as n/a on both edit rules", () => {
		const row = cells(
			wire("typescript-language-server-5.3.0-clean-to-clean"),
			3,
		);
		expect(row.WORKSPACE_EDIT_SHAPE.cell).toBe("n/a");
		expect(row.APPLY_EDIT_ANSWER.cell).toBe("n/a");
	});

	it("reads an edit command that timed out or was rejected as inconclusive, not n/a (#6276 r1 C5)", () => {
		// Recurrence: a probe that never measured read the same n/a as a
		// server whose command ran and sent no edit.
		const rows = wire("typescript-language-server-5.3.0-clean-to-clean");
		const command = "_typescript.organizeImports";
		for (const outcome of ["timeout", "rejected", "not executed"] as const) {
			const row = serverRuleRows(rules, {
				rows,
				uri: opened(rows),
				cleanVersion: 3,
				editProbe: { command, outcome },
			});
			for (const id of ["WORKSPACE_EDIT_SHAPE", "APPLY_EDIT_ANSWER"])
				expect(row[id], `${id} ${outcome}`).toMatchObject({
					cell: "inconclusive",
					raw: { reason: `edit command ${command}: ${outcome}` },
				});
		}
		const ran = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			cleanVersion: 3,
			editProbe: { command, outcome: "executed" },
		});
		expect(ran.APPLY_EDIT_ANSWER).toMatchObject({
			cell: "n/a",
			raw: { reason: `edit command ${command} sent no workspace/applyEdit` },
		});
	});

	it("reads edits that carry neither container as n/a on WORKSPACE_EDIT_SHAPE (#6276 r1 C7)", () => {
		// Recurrence: an empty edit read yes, a pass on a rule it cannot test.
		const rows = withRow(edit(), isRequest, { edit: { shape: "none" } });
		expect(classifyWorkspaceEditShape(rows)).toMatchObject({
			cell: "n/a",
			raw: { shapes: { none: 1 } },
		});
	});

	it("writes the edit rows from trace records, keeping no failure reason text (it names host paths)", () => {
		const opts = { t0: 0, workspaceUri: "file:///home/u/ws" };
		const request = wireRow(
			{
				type: "receive-request",
				timestamp: 1,
				message: {
					id: 7,
					method: "workspace/applyEdit",
					params: { edit: { changes: {}, documentChanges: [] } },
				},
			},
			opts,
		);
		expect(request.edit).toEqual({ shape: "both" });
		const answer = wireRow(
			{
				type: "send-response",
				timestamp: 2,
				message: {
					id: 7,
					result: {
						applied: false,
						failureReason: "stale text document version for /home/u/ws/a.ts",
						failedChange: 1,
					},
				},
			},
			opts,
		);
		expect(answer.answer).toEqual({
			applied: false,
			reason: true,
			failedChange: 1,
		});
		expect(JSON.stringify(answer)).not.toContain("/home/u");
		const init = wireRow(
			{
				type: "send-request",
				timestamp: 0,
				message: {
					id: 0,
					method: "initialize",
					params: { capabilities: { workspace: { applyEdit: true } } },
				},
			},
			opts,
		);
		expect(init.declares).toEqual({ applyEdit: true, documentChanges: false });
		// The pre-#6247 client: it declared neither.
		const silent = wireRow(
			{
				type: "send-request",
				timestamp: 0,
				message: { id: 0, method: "initialize", params: { capabilities: {} } },
			},
			opts,
		);
		expect(silent.declares).toEqual({
			applyEdit: false,
			documentChanges: false,
		});
	});

	it("keeps the edit rows when it bounds the rest of the log", () => {
		const rows = edit();
		const filler: WireRow[] = Array.from({ length: 300 }, (_, i) => ({
			t: i,
			dir: "recv",
			kind: "notification",
			method: "$/progress",
		}));
		const padded = [rows[0], ...filler, ...rows.slice(1)];
		const kept = artifactRows(padded, opened(rows));
		expect(kept.omitted).toBeGreaterThan(0);
		expect(classifyApplyEditAnswer(kept.rows)).toEqual(
			classifyApplyEditAnswer(padded),
		);
		expect(classifyWorkspaceEditShape(kept.rows)).toEqual(
			classifyWorkspaceEditShape(padded),
		);
	});
});

describe("the artifact's wire log (#6247)", () => {
	it("keeps every row a probe reads when it bounds the rest, so the log re-classifies to the same cells", () => {
		// rust-analyzer sends `$/progress` notifications by the hundred before
		// its first publish; the first probe run cut the log at 200 rows and
		// lost the publish. The real progress rows, repeated past the bound:
		const rows = wire("rust-analyzer-1.100.0");
		const progress = rows.filter((r) => r.method === "$/progress");
		expect(progress.length).toBeGreaterThan(50);
		const firstPublish = rows.findIndex(
			(r) => r.method === "textDocument/publishDiagnostics",
		);
		const padded = [
			...rows.slice(0, firstPublish),
			...progress,
			...progress,
			...progress,
			...rows.slice(firstPublish),
		];
		const kept = artifactRows(padded, opened(rows));
		expect(kept.omitted).toBeGreaterThan(0);
		expect(cells(kept.rows, 3)).toEqual(cells(padded, 3));
	});
});

describe("the matrix row covers the rule list (#6247)", () => {
	it("gives a measured server one cell per rule, pending where no probe exists", () => {
		const row = cells(wire("rust-analyzer-1.100.0"));
		expect(Object.keys(row)).toEqual([...RULE_IDS]);
		for (const rule of SPEC_RULES) {
			expect(row[rule.id].cell === "pending", rule.id).toBe(
				rule.probe === "pending",
			);
		}
	});

	it("reads a server cut by its per-server bound, or one that died mid-probe, as inconclusive, never unavailable", () => {
		// Recurrence: a typescript server SIGKILLed 9 s into a real probe
		// read `unavailable` (the driver's "error: Connection is disposed."),
		// the cell for a server that never started (#6255 r3 state table).
		for (const interrupted of ["timeout", "crash"] as const) {
			const row = serverRuleRows(rules, { interrupted });
			for (const rule of SPEC_RULES)
				expect(row[rule.id].cell, `${interrupted} ${rule.id}`).toBe(
					rule.probe === "pending" ? "pending" : "inconclusive",
				);
		}
	});

	it("reads an unreached server's probed rules as unavailable", () => {
		const row = serverRuleRows(rules, {});
		for (const rule of SPEC_RULES)
			expect(row[rule.id].cell, rule.id).toBe(
				rule.probe === "pending" ? "pending" : "unavailable",
			);
	});

	it("has a classifier for every probe a rule names, and no classifier without a rule", () => {
		const named = new Set(
			SPEC_RULES.map((rule) => rule.probe as string).filter(
				(probe) => probe !== "pending",
			),
		);
		expect(new Set(Object.keys(PROBES))).toEqual(named);
	});

	it("files a declared deviation beside its own rule only", () => {
		const server: { deviations: ServerDeviations } = {
			deviations: {
				PUBLISH_VERSION: {
					rule: "PUBLISH_VERSION",
					observed: "answers v2 bytes stamped v1 after didSave",
					measuredIn: {
						probe: "publish-version",
						server: "fsautocomplete 0.87.0",
						asOf: "2026-12-16",
						evidence:
							"tests/fixtures/lsp-conformance/fsautocomplete-0.87.0-A.jsonl",
					},
				},
			},
		};
		const rows = wire("fsautocomplete-0.87.0-A");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			deviationFor: (id) => deviationFor(server, id as never),
		});
		const declaredOn = Object.entries(row)
			.filter(([, entry]) => entry.declared !== undefined)
			.map(([id]) => id);
		expect(declaredOn).toEqual(["PUBLISH_VERSION"]);
		// The claim and the measurement sit side by side: here they agree.
		expect(row.PUBLISH_VERSION.cell).toBe("no");
	});
});

describe("the two-night count (#6247)", () => {
	// Recurrence: rust-analyzer's republish cell flipped between two runs on
	// one host, and a single night's cell was the artifact's whole answer.
	function night(
		cell: Cell,
		nights?: number,
		version = "1.0",
	): Record<string, MatrixServer> {
		return {
			x: {
				status: "measured",
				serverInfo: { name: "x-ls", version },
				rows: {
					PUBLISH_VERSION: {
						probe: "publish-version",
						cell,
						...(nights ? { nights } : {}),
					},
				},
			},
		};
	}

	it("counts a cell that reads the same as last night as reproduced, one night more", () => {
		const today = night("yes");
		expect(
			carryNights(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) }),
		).toBe("compared");
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: true,
			nights: 4,
		});
	});

	it("restarts the count when the cell flips", () => {
		const today = night("no");
		carryNights(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) });
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: false,
			nights: 1,
		});
	});

	it("compares nothing across a server upgrade: the same cell from another version is not a reproduction (R2-N4)", () => {
		const today = night("yes", undefined, "2.0");
		carryNights(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) });
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
			serverChanged: { from: "x-ls 1.0", to: "x-ls 2.0" },
		});
	});

	it("never counts a non-measurement as reproduced, however many nights it repeats (R2-N4)", () => {
		for (const cell of ["unavailable", "inconclusive", "pending"] as const) {
			const today = night(cell);
			carryNights(today, { schema: MATRIX_SCHEMA, servers: night(cell, 2) });
			expect(today.x.rows.PUBLISH_VERSION, cell).toMatchObject({
				reproduced: null,
				nights: 1,
			});
		}
	});

	it("compares nothing across a schema change, whose cells meant other things", () => {
		const today = night("yes");
		expect(carryNights(today, { schema: 1, servers: night("yes", 5) })).toBe(
			"schema-mismatch",
		);
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
		});
		expect(carryNights(night("yes"), undefined)).toBe("absent");
	});
});

describe("the probe's clean-plus-comment edit (#6247)", () => {
	it("writes a `#` comment for the languages whose files `//` is not a comment in", () => {
		// Recurrence: on tool-smoke run 49787728125 the docker servers read the
		// `//` fallback as code, one diagnostic more, so their clean-to-clean
		// change read `nonempty`. Dockerfile and CMakeLists.txt are known by
		// name: `path.extname` gives "" and ".txt".
		for (const file of [
			"Dockerfile",
			"tests/fixtures/tool-smoke/dockerfile/Dockerfile",
			"Dockerfile.dev",
			"build.dockerfile",
			"CMakeLists.txt",
			"messy.cmake",
			"bad.fish",
			"bad.zsh",
		])
			expect(commentFor(file), file).toBe("#");
	});

	it("keeps the other languages' comment syntax", () => {
		expect(commentFor("bad.ts")).toBe("//");
		expect(commentFor("notes.txt")).toBe("//");
		expect(commentFor("bad.py")).toBe("#");
		expect(commentFor("main.lua")).toBe("--");
	});

	it("writes a `--` comment for Lean, whose files `//` is not a comment in", () => {
		// Recurrence: the #6268 review found the Dockerfile sweep missed Lean;
		// Main.lean is a conformance fixture, and Lean 4 reads only `--` lines
		// as comments.
		expect(commentFor("tests/fixtures/tool-smoke/lean/Main.lean")).toBe("--");
	});
});
