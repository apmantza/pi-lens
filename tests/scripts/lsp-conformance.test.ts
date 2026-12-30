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
 *   - `ast-grep-ci-49848293687.jsonl`, `zizmor-1.33.1.jsonl`,
 *     `typos-lsp-0.1.59.jsonl` and `docker-language-server-0.20.1.jsonl`: the
 *     CI artifact of tool-smoke run 49848293687, byte for byte (#6279 F14),
 *     and so is `rust-analyzer-0.3.3154-standalone.jsonl`; `expert-0.2.6.jsonl`
 *     is the artifact of run 49894678963 (the #6279 sequence, re-send v5),
 *     and so is `php-ci-49894678963.jsonl`; `dockerfile-ci-49848293687.jsonl`
 *     is the `docker` log of run 49848293687, byte for byte.
 *   - `*-6279s2.jsonl`: #6279 slice 2 runs of the driver on 2026-12-17
 *     against the servers on the maintainer host (save, burst, save-order
 *     and confirm steps; homes pinned under the lane TMPDIR), byte for byte
 *     except lua's one scratch-directory glob, rewritten to `/workspace`.
 *     `typos-lsp-0.1.59-6279s2-unconfirmed.jsonl` is a run before the driver
 *     sent the confirm change after the save.
 *     `dockerfile-ci-49940379817.jsonl`, `expert-ci-49940379817.jsonl` and
 *     `zls-ci-49940379817.jsonl` are the `docker`, `expert` and `zig` logs
 *     of run 49940379817 (this slice's sequence on CI), byte for byte.
 *     `fsautocomplete-ci-49848293687.jsonl` is the fsharp log of the CI
 *     artifact of run 49848293687, byte for byte (no dotnet on the host).
 *     The `*-ci-49952482867.jsonl` logs (fsautocomplete, sumneko-lua,
 *     expert, gleam, prisma, tinymist, rust-analyzer, opengrep) are the
 *     artifact of run 49952482867 (afa87960d9, the review r1 night), byte
 *     for byte.
 *   - `*-6279s3.jsonl`: #6279 slice 3 runs of the driver on 2026-12-17
 *     against the servers on the maintainer host (the cancel, pull,
 *     watched-files and client steps and the graceful shutdown; homes
 *     pinned under the lane TMPDIR), byte for byte except lua's one
 *     scratch-directory glob, rewritten to `/workspace`. Versions are the
 *     ones the server reported or its installed package's; ast-grep and
 *     fallow report none. `kotlin-ci-50003647855.jsonl` (Kotlin Language
 *     Server 1.3.13, no Java on the host) and
 *     `terraform-ci-50003647855.jsonl` (terraform-ls 0.39.1) are the logs
 *     of the slice's tool-smoke dispatch, run 50003647855 (c8f0a29c46),
 *     byte for byte.
 *   - `cmake-0.1.11-50619295900.jsonl` and `ocaml-1.21.0-50619295900.jsonl`
 *     are the `cmake` and `ocaml` logs of tool-smoke run 50619295900
 *     (94bcecb791, schema 18), byte for byte: the night capture S6 reads
 *     cmake's missing diagnostics provider and ocaml's late publish from.
 * The #6222 review's ruff and rust-analyzer runs were never saved; ruff is
 * not a pi-lens server, so the probe cannot reach it, and rust-analyzer's log
 * here is the probe's own.
 */
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import type { LspServerTraitDeclaration } from "../../clients/lsp/server-traits.js";
import {
	deviationFor,
	noDiagnosticsDeclarationFor,
	RULE_IDS,
	ruleProbeKey,
	type ServerDeviations,
	SPEC_RULES,
	type SpecRule,
} from "../../clients/lsp/spec-contract.js";
import type { DiagnosticStrategy } from "../../clients/lsp/wait-policy/strategies.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../clients/lsp/wait-policy/strategies.js";
import {
	artifactRows,
	type Cell,
	carryNights,
	classifyApplyEditAnswer,
	classifyCallHierarchyTwoStep,
	classifyCodeActionResolve,
	classifyDocumentSymbolShapes,
	classifyExecuteCommandEdits,
	classifyFileOperationNotices,
	classifyLocationResultShapes,
	classifyNullIsNoResult,
	classifyRenameResult,
	classifyVersionedEditStale,
	classifyWillRenameEdit,
	classifyWorkspaceSymbolShapes,
	classifyCapabilityGatedRequest,
	driveFileOperationProbes,
	fileOperationProbePlan,
	isPullServer,
	judgeRow,
	classifyConfigurationAnswer,
	classifyConfigurationPush,
	classifyContentModifiedRetry,
	classifyDocumentAnalyzed,
	classifyDiagnosticRefresh,
	classifyDynamicRegistration,
	classifyDynamicUnregistration,
	classifyFirstPublish,
	classifyInitializeRaw,
	classifyMidwriteRecovery,
	classifyProgressCreateAnswer,
	classifyPublishVersion,
	classifyRepublishOnChange,
	classifySaveChangesAnswer,
	classifyPullUnchanged,
	classifySaveAfterChangeOrder,
	probePosition,
	resultShapeProbePlan,
	classifyResendIdentical,
	classifyResourceOperationOrder,
	classifyServerStatusReady,
	classifyShowMessage,
	classifyShutdownThenExit,
	classifyStaleAfterBurst,
	classifyTelemetryEvent,
	classifyWatchedFilesNotice,
	classifyWorkDoneProgress,
	classifyWorkspaceEditShape,
	classifyWorkspaceFoldersAnswer,
	clientRuleCells,
	clientRuleRows,
	conformanceExitCode,
	conformanceIdleEvictMs,
	createPullProbe,
	DECLARED,
	evaluation,
	FLAG_RULES,
	type FlagRules,
	flagEvidence,
	lastSentText,
	MATRIX_SCHEMA,
	type MatrixServer,
	PROBES,
	probeChangeRange,
	probeRequestWindowMs,
	probeSequence,
	probeSequenceForFixture,
	renderSummary,
	runGracefulShutdown,
	setConformanceIdleEvictEnv,
	sendPlan,
	serverFlags,
	serverRuleRows,
	splitRules,
	startFixtureWithPreload,
	visitFixtures,
	watchedControlWindowMs,
	writeWatchedControlIfNeeded,
	type WireRow,
	wireRow,
} from "../../scripts/lib/lsp-conformance.mjs";
import { CancellationTokenSource } from "../../clients/deps/vscode-jsonrpc.js";
import * as lspConformance from "../../scripts/lib/lsp-conformance.mjs";
import { openTrackedConnection } from "../fixtures/vscode-jsonrpc-probe.mjs";
import { getLspIdleEvictMsForRoot } from "../../clients/lsp/client-registry.js";
import { commentFor } from "../../scripts/lib/probe-fixture.mjs";
import {
	isFakeLspFixture,
	LSP_FIXTURES,
	realServerFixtures,
} from "../../scripts/smoke-tools.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { assertNonEmptyScan, stripSource } from "../support/sweep-kit.js";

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

/** The driver's sequence for a fixture with clean text. */
const withCleanSequence = () =>
	probeSequence({ seed: "seed", clean: "clean", edit: "+" });

const PUBLISH_METHOD = "textDocument/publishDiagnostics";

/**
 * The matrix's rule table as `writeMatrix` writes it: each rule's probe, and
 * `decidedBy` on a rule the client decides (#6279 slice 3: the summary leaves
 * those out of the server columns).
 */
const matrixRulesOf = () =>
	Object.fromEntries(
		(SPEC_RULES as readonly SpecRule[]).map((r) => [
			r.id,
			{
				probe: r.probe as string,
				...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
			},
		]),
	);

/** The rule list as the driver passes it: every rule, with its kind. */
const rules = SPEC_RULES.map((rule) => ({
	id: rule.id,
	probe: ruleProbeKey(rule.id),
	kind: rule.kind,
}));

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
		envelope: "notification",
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
		envelope: "notification",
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

/** `carryNights` for a previous matrix captured the day before tonight's. */
function carryNextDay(
	servers: Parameters<typeof carryNights>[0],
	previous: Parameters<typeof carryNights>[1],
) {
	return carryNights(
		servers,
		previous && { date: "2026-12-20T07:00:00.000Z", ...previous },
		"2026-12-21T07:00:00.000Z",
	);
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
		// #6279 F3: 3.18 makes the field optional per publish, so presence is
		// recorded and the rule holds.
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "mixed", laggingSends: [] });
	});

	it("reads lua's real mixed publishes as yes, with the presence recorded (#6279 F3)", () => {
		// sumneko-lua sends a versioned set, then a version-less empty one.
		const rows = wire("sumneko-lua-3.18.2-dev");
		const row = classifyPublishVersion(rows, { uri: opened(rows) });
		expect(row.raw?.shape).toBe("mixed");
		expect(row.cell).toBe("yes");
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
			reason: "malformed pull report, failed pull, or late pull reply",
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
			resendVersion: 3,
			// #6279 slice 2: a change back to the seed after the save, so a
			// silent save is confirmed by a later answer.
			confirmVersion: 4,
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

	it("never reads a client-side APPLY_EDIT_ANSWER fault as a server contradiction (#6279 F7)", () => {
		// Recurrence: after #6276 merged, APPLY_EDIT_ANSWER had no DECLARED
		// entry, so the client not declaring applyEdit, or answering without a
		// failureReason, landed on typescript's row as a server `contradicts`.
		// The answer is the client's act; the server's act is the request.
		const verdictOf = (rows: WireRow[]) =>
			cells(rows).APPLY_EDIT_ANSWER.verdict?.agreement;
		const undeclared = withRow(edit(), (r) => r.method === "initialize", {
			declares: { applyEdit: false, documentChanges: false },
		});
		const malformed = withRow(edit(), isAnswer, {
			answer: { applied: false, reason: false },
		});
		expect(verdictOf(undeclared)).toBe("client-fault");
		expect(verdictOf(malformed)).toBe("client-fault");
		expect(verdictOf(edit())).toBe("conforms");
		expect(cells(malformed).APPLY_EDIT_ANSWER.verdict?.declared).toEqual({
			path: null,
			value: "the client's answer",
		});
	});

	it("still reads an edit the server sent with both shapes as the server contradicting 3.18 (#6279 F7)", () => {
		const both = withRow(edit(), isRequest, { edit: { shape: "both" } });
		expect(cells(both).WORKSPACE_EDIT_SHAPE.verdict).toMatchObject({
			observed: { shapes: { both: 1 } },
			agreement: "contradicts",
		});
		expect(cells(edit()).WORKSPACE_EDIT_SHAPE.verdict?.agreement).toBe(
			"conforms",
		);
	});

	it("names the client faults it saw on server rows in the run summary (#6279 F7)", () => {
		const malformed = withRow(edit(), isAnswer, {
			answer: { applied: false, reason: false },
		});
		const summary = renderSummary({
			schema: MATRIX_SCHEMA,
			rules: matrixRulesOf(),
			servers: { typescript: { status: "measured", rows: cells(malformed) } },
			evaluated: { measured: 1, expected: 1 },
			client: { rows: {} },
			flags: [],
		});
		expect(summary).toContain(
			"Client faults on server rows: typescript APPLY_EDIT_ANSWER.",
		);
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
		expect(request.edit).toEqual({
			shape: "both",
			entries: 0,
			resourceOps: 0,
			versionedTextEdits: 0,
			unversionedTextEdits: 0,
		});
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
		expect(init.declares).toEqual({
			applyEdit: true,
			documentChanges: false,
			workDoneProgress: false,
			positionEncodings: null,
			relatedDocuments: false,
			refreshSupport: false,
			serverStatusNotification: false,
			linkSupport: false,
			workspaceSymbolResolveSupport: false,
		});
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
			workDoneProgress: false,
			positionEncodings: null,
			relatedDocuments: false,
			refreshSupport: false,
			serverStatusNotification: false,
			linkSupport: false,
			workspaceSymbolResolveSupport: false,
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

	// #6247 RESOURCE_OPERATION_ORDER: the row was `pending`, so no night
	// measured the client's answer to an edit that creates, renames or
	// deletes. Recurrence: a client that answered such an edit with a
	// `failedChange` outside it (or not at all) read the same as no probe.
	describe("RESOURCE_OPERATION_ORDER", () => {
		const ordered = (answer?: WireRow["answer"]) =>
			withRow(
				withRow(edit(), isRequest, {
					edit: { shape: "documentChanges", entries: 3, resourceOps: 2 },
				}),
				isAnswer,
				answer === undefined ? {} : { answer },
			).filter((r) => answer !== undefined || !isAnswer(r));

		it("counts the resource operations of a documentChanges edit on the wire row", () => {
			const row = wireRow(
				{
					type: "receive-request",
					timestamp: 1,
					message: {
						id: 7,
						method: "workspace/applyEdit",
						params: {
							edit: {
								documentChanges: [
									{ kind: "create", uri: "file:///ws/a" },
									{ textDocument: { uri: "file:///ws/a" }, edits: [] },
									{ kind: "delete", uri: "file:///ws/b" },
								],
							},
						},
					},
				},
				{ t0: 0, workspaceUri: "file:///ws" },
			);
			expect(row.edit).toEqual({
				shape: "documentChanges",
				entries: 3,
				resourceOps: 2,
				versionedTextEdits: 0,
				unversionedTextEdits: 1,
			});
		});

		it("reads n/a, with the reason, when no edit carried a resource operation", () => {
			expect(cells(edit()).RESOURCE_OPERATION_ORDER).toMatchObject({
				probe: "resource-operation-order",
				cell: "n/a",
				raw: {
					reason: "no workspace/applyEdit carried a resource operation",
				},
			});
		});

		it("reads an applied edit, or a refusal naming a change inside it, as yes", () => {
			expect(
				classifyResourceOperationOrder(
					ordered({ applied: true, reason: false }),
				),
			).toEqual({
				cell: "yes",
				raw: { requests: 1, applied: 1, unanswered: 0, misplaced: 0 },
			});
			for (const answer of [
				{ applied: false, reason: true, failedChange: 2 },
				{ applied: false, reason: true },
			])
				expect(classifyResourceOperationOrder(ordered(answer)).cell).toBe(
					"yes",
				);
		});

		it("reads a failedChange outside the edit as no, and a missing answer as inconclusive", () => {
			for (const failedChange of [3, -1])
				expect(
					classifyResourceOperationOrder(
						ordered({ applied: false, reason: true, failedChange }),
					),
				).toMatchObject({ cell: "no", raw: { misplaced: 1 } });
			expect(classifyResourceOperationOrder(ordered())).toMatchObject({
				cell: "inconclusive",
				raw: { unanswered: 1 },
			});
		});

		it("judges the row as the client's act, never the server's", () => {
			const misplaced = cells(
				ordered({ applied: false, reason: true, failedChange: 3 }),
			).RESOURCE_OPERATION_ORDER.verdict;
			expect(misplaced).toMatchObject({
				declared: { path: null, value: "the client's answer" },
				observed: { requests: 1, applied: 0, misplaced: 1 },
				agreement: "client-fault",
			});
			expect(
				cells(ordered({ applied: true, reason: false }))
					.RESOURCE_OPERATION_ORDER.verdict?.agreement,
			).toBe("conforms");
		});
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

	it("keeps the initialize reply and the documentSymbol reply past the bound (#6279 slice 2)", () => {
		// clangd's slice-2 log: the burst's documentSymbol reply (id 1) decides
		// the fence's reply order, and the initialize reply (id 0) every gated
		// verdict. rust-analyzer's real progress rows push both past the bound.
		const rows = wire("clangd-22.1.0-6279s2");
		const progress = wire("rust-analyzer-1.100.0").filter(
			(r) => r.method === "$/progress",
		);
		const padded = [
			rows[0],
			...progress,
			...progress,
			...progress,
			...rows.slice(1),
		];
		const uri = opened(rows);
		const kept = artifactRows(padded, uri);
		expect(kept.omitted).toBeGreaterThan(0);
		const row = (log: WireRow[]) =>
			serverRuleRows(rules, { rows: log, uri, ...withCleanSequence() });
		expect(row(kept.rows)).toEqual(row(padded));
		expect(row(kept.rows).STALE_AFTER_BURST.raw).toMatchObject({
			fence: { replyOrder: "publish-first" },
		});
		expect(row(kept.rows).INITIALIZE_RAW.cell).toBe("yes");
	});

	it("keeps every progress report and the rules notice past the bound (#6279 slice 2 review r1 F7)", () => {
		// Recurrence: neither carries a document URI, so the bound would drop
		// them once 200 other rows came first, and WORKDONE and RULES_REFRESHED
		// would re-classify from a log without them. The padding is
		// rust-analyzer 1.100.0's real `$/progress` rows, which predate the
		// `progress` field and so count against the bound.
		const padding = wire("rust-analyzer-1.100.0").filter(
			(r) => r.method === "$/progress",
		);
		for (const [name, rule, kept] of [
			[
				"rust-analyzer-ci-49952482867",
				"WORKDONE_PROGRESS_READY",
				(r: WireRow) => r.progress !== undefined,
			],
			[
				"opengrep-ci-49952482867",
				"RULES_REFRESHED",
				(r: WireRow) => r.method === "semgrep/rulesRefreshed",
			],
		] as const) {
			const rows = wire(name);
			const padded = [rows[0], ...padding, ...padding, ...rows.slice(1)];
			const bounded = artifactRows(padded, opened(rows));
			expect(bounded.omitted, name).toBeGreaterThan(0);
			expect(bounded.rows.filter(kept), name).toEqual(rows.filter(kept));
			expect(bounded.rows.filter(kept).length, name).toBeGreaterThan(0);
			const cell = (log: WireRow[]) =>
				serverRuleRows(rules, {
					rows: log,
					uri: opened(rows),
					...withCleanSequence(),
				})[rule];
			expect(cell(bounded.rows), name).toEqual(cell(padded));
		}
	});
});

describe("the conformance fixture set excludes the fake LSP test double (#6247 S2)", () => {
	it("drops lua-custom-provenance so no matrix row names emmylua for the fake", () => {
		const repoRoot = path.resolve(import.meta.dirname, "..", "..");
		const source = stripSource(
			fs.readFileSync(
				path.join(repoRoot, "scripts", "probe-lsp-conformance.mjs"),
				"utf8",
			),
		);
		expect(source).toMatch(/\brealServerFixtures\(\)/);
		expect(source).not.toMatch(/\bLSP_FIXTURES\b/);
		expect(source).not.toMatch(/\bisFakeLspFixture\b/);
		const full = LSP_FIXTURES as Array<{
			lang: string;
			customServer?: { id?: string; args?: unknown[] };
		}>;
		expect(
			full.find((f) => f.lang === "lua-custom-provenance")?.customServer?.id,
		).toBe("emmylua");
		const kept = realServerFixtures();
		expect(kept.map((f) => f.lang)).not.toContain("lua-custom-provenance");
		expect(kept.map((f) => f.customServer?.id)).not.toContain("emmylua");
		expect(kept.map((f) => f.lang)).toContain("typescript");
		expect(kept.map((f) => f.lang)).toContain("fallow");
	});

	it("matches the fake server by relative or absolute path spelling only", () => {
		expect(
			isFakeLspFixture({
				customServer: { args: ["tests/fixtures/fake-lsp-server.mjs"] },
			}),
		).toBe(true);
		expect(
			isFakeLspFixture({
				customServer: {
					args: ["/repo/tests/fixtures/fake-lsp-server.mjs"],
				},
			}),
		).toBe(true);
		expect(
			isFakeLspFixture({
				customServer: {
					args: ["tests/./fixtures/fake-lsp-server.mjs"],
				},
			}),
		).toBe(false);
	});
});

describe("the matrix row covers the rule list (#6247)", () => {
	it("gives a measured server one cell per rule, pending where no probe exists", () => {
		const row = cells(wire("rust-analyzer-1.100.0"));
		expect(Object.keys(row)).toEqual([...RULE_IDS]);
		for (const rule of SPEC_RULES) {
			expect(row[rule.id].cell === "pending", rule.id).toBe(
				(rule.probe as string) === "pending",
			);
		}
	});

	it("reads a server cut by its per-server bound, or one that died before any capture, as inconclusive, never unavailable", () => {
		// Recurrence: a typescript server SIGKILLed 9 s into a real probe
		// read `unavailable` (the driver's "error: Connection is disposed."),
		// the cell for a server that never started (#6255 r3 state table).
		for (const interrupted of ["timeout", "crash"] as const) {
			const row = serverRuleRows(rules, { interrupted });
			for (const rule of SPEC_RULES) {
				expect(row[rule.id].cell, `${interrupted} ${rule.id}`).toBe(
					(rule.probe as string) === "pending" ? "pending" : "inconclusive",
				);
				if ((rule.probe as string) !== "pending" && interrupted === "crash")
					expect(row[rule.id].raw?.reason).toBe(
						"the probe failed after the server started",
					);
			}
		}
	});

	it("voids every open window at the crash and keeps only initialized-handshake cells", () => {
		// clangd's re-send log cut at the re-send send: the server died during
		// the re-send window, so the re-send silence is not a measured `no`.
		// The document windows stay open until didClose; only the initialize
		// handshake closed.
		const rows = wire("clangd-22.1.0-resend").slice(0, 12);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			resendVersion: 5,
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
		});
		expect(row.INITIALIZE_RAW.cell).toBe("yes");
		for (const id of [
			"PUBLISH_VERSION",
			"REPUBLISH_ON_CHANGE",
			"FIRST_PUBLISH",
			"PULL_RELATED_DOCUMENTS",
			"RESEND_IDENTICAL_ANSWERED",
		])
			expect(row[id].cell, id).toBe("inconclusive");
		expect(row.RESEND_IDENTICAL_ANSWERED).toMatchObject({
			cell: "inconclusive",
			raw: { reason: "server exited at textDocument/didClose" },
			verdict: { agreement: "not-exercised" },
		});
		const lists = flagEvidence(
			{
				clangd: {
					status: "measured",
					flags: ["resendRecheck"],
					flagValues: {},
					rows: row,
				},
			},
			matrixRulesOf(),
		).find((e) => e.flag === "resendRecheck")?.rules.RESEND_IDENTICAL_ANSWERED;
		expect(lists).toMatchObject({
			conforms: [],
			contradicts: [],
			policyUnmet: [],
			notExercised: ["clangd"],
		});
		// Once the driver has closed the document, the closed windows keep the
		// verdicts the full capture reads.
		const full = wire("clangd-22.1.0-resend");
		const closed = serverRuleRows(rules, {
			rows: full,
			uri: opened(full),
			resendVersion: 5,
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
		});
		expect(closed.PUBLISH_VERSION.cell).toBe("yes");
		expect(closed.REPUBLISH_ON_CHANGE.cell).toBe("yes");
		expect(closed.FIRST_PUBLISH.cell).toBe("yes");
		expect(closed.RESEND_IDENTICAL_ANSWERED.cell).toBe("no");
		expect(closed.PULL_RELATED_DOCUMENTS.cell).toBe("n/a");
	});

	it("keeps only initialize-decided n/a cells and voids a cell whose phase never opened", () => {
		const full = wire("fallow-6279s3");
		const rows = full.slice(0, 2);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(full),
			resendVersion: 5,
			interrupted: "crash",
			exitedAt: "textDocument/didOpen",
		});
		expect(row.INITIALIZE_RAW.cell).toBe("yes");
		expect(row.POSITION_ENCODING.cell).toBe("yes");
		expect(row.DOCUMENT_SYMBOL_SHAPES.cell).toBe("n/a");
		expect(row.WORKDONE_PROGRESS_READY.cell).toBe("n/a");
		expect(row.PUBLISH_VERSION.cell).toBe("inconclusive");
		expect(row.PULL_RELATED_DOCUMENTS.cell).toBe("inconclusive");
		expect(row.CANCEL_REQUEST.cell).toBe("n/a");
		const clientOpen = full.slice(0, 29);
		const clientUri = full.find(
			(r) =>
				r.method === "textDocument/didOpen" && r.uri?.includes("client-probe"),
		)?.uri;
		const clientRow = serverRuleRows(rules, {
			rows: clientOpen,
			uri: opened(full),
			clientUri,
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
		});
		expect(clientRow.OPEN_CLOSE_BALANCED.cell).toBe("inconclusive");
		expect(clientRow.CHANGE_VERSION_INCREASES.cell).toBe("inconclusive");
	});

	it("voids a lagging publish verdict when the crash cut its confirmation", () => {
		const rows = wire("fsautocomplete-0.87.0-A");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
		}).PUBLISH_VERSION;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw?.reason).toBe("server exited at textDocument/didClose");
	});

	it("voids a watched-files verdict cut before its step closed, and keeps one after it", () => {
		const full = wire("fallow-6279s3");
		const uri = opened(full);
		const watchedUri = full.find(
			(r) =>
				r.method === "textDocument/didOpen" && r.uri?.includes("watched-probe"),
		)?.uri;
		const clientUri = full.find(
			(r) =>
				r.method === "textDocument/didOpen" && r.uri?.includes("client-probe"),
		)?.uri;
		const cut = full.slice(0, 26);
		const voided = serverRuleRows(rules, {
			rows: cut,
			uri,
			watchedUri,
			clientUri,
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
		}).WATCHED_FILES_NOTICE;
		expect(voided.cell).toBe("inconclusive");
		expect(voided.raw?.reason).toBe("server exited at textDocument/didClose");
		const closed = full.slice(0, 31);
		const kept = serverRuleRows(rules, {
			rows: closed,
			uri,
			watchedUri,
			clientUri,
			interrupted: "crash",
			exitedAt: "textDocument/didOpen",
		}).WATCHED_FILES_NOTICE;
		expect(kept.cell).toBe("yes");
	});

	it("voids edit-family cells whose edit command did not run before the crash", () => {
		const full = wire("typescript-language-server-5.3.0-6279s3");
		const rows = full.slice(0, 29);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			interrupted: "crash",
			exitedAt: "workspace/executeCommand",
		});
		for (const id of [
			"WORKSPACE_EDIT_SHAPE",
			"APPLY_EDIT_ANSWER",
			"RESOURCE_OPERATION_ORDER",
			"EXECUTE_COMMAND_EDITS",
			"VERSIONED_EDIT_STALE",
		])
			expect(row[id].cell, id).toBe("inconclusive");
	});

	it("voids pull-family cells whose pull step the crash cut off", () => {
		const full = wire("pyright-1.1.414-6279s3");
		const rows = full.slice(0, 62);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			interrupted: "crash",
			exitedAt: "textDocument/documentSymbol",
		});
		for (const id of [
			"PULL_UNCHANGED",
			"PULL_RELATED_DOCUMENTS",
			"SERVER_CANCELLED_RETRIGGER",
		])
			expect(row[id].cell, id).toBe("inconclusive");
	});

	it("voids the rules whose driver phase the crash cut off", () => {
		// After initialize only: the server advertised workDoneProgress,
		// documentSymbolProvider and codeActionProvider, but the crash came
		// before the driver reached progress, the shape batch or the cancel.
		const rustFull = wire("rust-analyzer-1.100.0-6279s3");
		const cut = serverRuleRows(rules, {
			rows: rustFull.slice(0, 3),
			uri: opened(rustFull),
			interrupted: "crash",
			exitedAt: "textDocument/didOpen",
		});
		for (const id of [
			"WORKDONE_PROGRESS_READY",
			"CODE_ACTION_RESOLVE",
			"CANCEL_REQUEST",
			"RULES_REFRESHED",
		])
			expect(cut[id].cell, id).toBe("inconclusive");
		// A register request whose client response the crash cut off is not
		// a measured `no`.
		const pyrightFull = wire("pyright-1.1.414-6279s3");
		const registration = serverRuleRows(rules, {
			rows: pyrightFull.slice(0, 6),
			uri: opened(pyrightFull),
			interrupted: "crash",
			exitedAt: "textDocument/didOpen",
		}).DYNAMIC_REGISTRATION;
		expect(registration.cell).toBe("inconclusive");
	});

	it("declares a crash window for every probed rule and reads an unlisted window inconclusive", () => {
		expect(Object.keys(lspConformance.CRASH_WINDOWS).sort()).toEqual(
			Object.keys(PROBES).sort(),
		);
		for (const rule of SPEC_RULES) {
			if ((rule.probe as string) === "pending") continue;
			expect(
				typeof lspConformance.CRASH_WINDOWS[rule.probe as string],
				rule.id,
			).toBe("function");
			expect(
				serverRuleRows([rule], { interrupted: "crash" })[rule.id].cell,
				rule.id,
			).toBe("inconclusive");
		}
		const rows = wire("clangd-22.1.0-resend");
		const unlisted = serverRuleRows(
			[{ id: "UNLISTED", probe: "unlisted-probe", kind: "spec" }],
			{
				rows,
				uri: opened(rows),
				interrupted: "crash",
				exitedAt: "textDocument/didClose",
			},
		);
		expect(unlisted.UNLISTED.cell).toBe("inconclusive");
	});

	it("keeps every crashed prefix cell equal to the full capture's verdict on every fixture", () => {
		const dir = path.join(__dirname, "../fixtures/lsp-conformance");
		const fixtures = fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
		expect(fixtures.length).toBeGreaterThan(0);
		const sequence = withCleanSequence();
		for (const name of fixtures) {
			const rows = wire(name.slice(0, -".jsonl".length));
			const uri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
			const mk = (rs: WireRow[], extra: Record<string, unknown>) => {
				const openedUri = (part: string) =>
					rs.find(
						(r) => r.method === "textDocument/didOpen" && r.uri?.includes(part),
					)?.uri;
				return serverRuleRows(rules, {
					rows: rs,
					uri,
					...sequence,
					watchedUri: openedUri("watched-probe"),
					watchedControlUri: openedUri("watched-control"),
					clientUri: openedUri("client-probe"),
					...extra,
				});
			};
			const full = mk(rows, {});
			for (let k = 1; k < rows.length; k += 1) {
				const cut = mk(rows.slice(0, k), {
					interrupted: "crash",
					exitedAt: "x",
				});
				for (const rule of SPEC_RULES) {
					const kept = cut[rule.id].cell;
					if (kept === "inconclusive" || kept === "pending") continue;
					expect(kept, `${name} prefix ${k} ${rule.id}`).toBe(
						full[rule.id].cell,
					);
				}
			}
		}
	});

	describe("the crash windows close on their own evidence (#6247 r3)", () => {
		const uri = "file:///workspace/main.ml";
		const row = (
			t: number,
			dir: "send" | "recv",
			kind: "request" | "notification" | "response",
			fields: Partial<WireRow> = {},
		): WireRow => ({
			t,
			dir,
			kind,
			envelope: kind,
			...fields,
		});
		const initRows = (caps: Record<string, unknown>): WireRow[] => [
			row(0, "send", "request", { method: "initialize", id: 0 }),
			row(1, "recv", "response", {
				id: 0,
				responseIdPresent: true,
				responseIdValid: true,
				result: { capabilities: caps, serverInfo: { name: "x", version: "1" } },
			}),
		];
		const resendRule = [
			{
				id: "RESEND_IDENTICAL_ANSWERED",
				probe: "resend-identical",
				kind: "policy" as const,
			},
		];
		const resend = (rows: WireRow[]) =>
			serverRuleRows(resendRule, {
				rows,
				uri,
				resendVersion: 3,
				interrupted: "crash",
				exitedAt: "x",
			}).RESEND_IDENTICAL_ANSWERED;
		const pushCaps = { textDocumentSync: 1 };
		const pushPrefix = [
			...initRows(pushCaps),
			row(2, "send", "notification", {
				method: "textDocument/didOpen",
				uri,
				version: 1,
			}),
			row(3, "recv", "notification", {
				method: "textDocument/publishDiagnostics",
				uri,
				version: 1,
				count: 0,
				ranges: [],
			}),
			row(4, "send", "notification", {
				method: "textDocument/didChange",
				uri,
				version: 2,
			}),
			row(5, "recv", "notification", {
				method: "textDocument/publishDiagnostics",
				uri,
				version: 2,
				count: 0,
				ranges: [],
			}),
			row(6, "send", "notification", {
				method: "textDocument/didChange",
				uri,
				version: 3,
			}),
		];
		const pullCaps = {
			textDocumentSync: 1,
			diagnosticProvider: {
				interFileDependencies: false,
				workspaceDiagnostics: false,
			},
		};
		const digest =
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
		const pullAnswer = (t: number, id: number): WireRow[] => [
			row(t, "send", "request", {
				method: "textDocument/diagnostic",
				id,
				uri,
			}),
			row(t + 1, "recv", "response", {
				id,
				responseIdPresent: true,
				responseIdValid: true,
				report: { kind: "full", resultId: `r${id}`, related: 0 },
				pull: { count: 0, ranges: [], digest },
			}),
		];
		const pullPrefix = [
			...initRows(pullCaps),
			row(2, "send", "notification", {
				method: "textDocument/didOpen",
				uri,
				version: 1,
			}),
			...pullAnswer(3, 1),
			row(5, "send", "notification", {
				method: "textDocument/didChange",
				uri,
				version: 2,
			}),
			...pullAnswer(6, 2),
			row(8, "send", "notification", {
				method: "textDocument/didChange",
				uri,
				version: 3,
			}),
		];

		it("keeps the resend window open on its own pull request and closes it on the answer", () => {
			const waiting = [
				...pullPrefix,
				row(9, "send", "request", {
					method: "textDocument/diagnostic",
					id: 3,
					uri,
				}),
			];
			expect(resend(waiting).cell).toBe("inconclusive");
			const answered = [
				...pullPrefix,
				row(9, "send", "request", {
					method: "textDocument/diagnostic",
					id: 3,
					uri,
				}),
				row(10, "recv", "response", {
					id: 3,
					responseIdPresent: true,
					responseIdValid: true,
					report: { kind: "full", resultId: "r3", related: 0 },
					pull: { count: 0, ranges: [], digest },
				}),
			];
			expect(resend(answered).cell).toBe("yes");
		});

		it("keeps the resend window open on other requests and other-document notifications", () => {
			const otherRequest = [
				...pushPrefix,
				row(7, "send", "request", {
					method: "textDocument/hover",
					id: 9,
					uri,
				}),
			];
			expect(resend(otherRequest).cell).toBe("inconclusive");
			const otherDocument = [
				...pushPrefix,
				row(7, "send", "notification", {
					method: "textDocument/didSave",
					uri: "file:///workspace/other.ml",
				}),
			];
			expect(resend(otherDocument).cell).toBe("inconclusive");
		});

		// Recurrence (#6247 F7): any publish or pull reply closed the window, so
		// a server that died before it answered the re-send read `no`, and a
		// second such night read reproduced.
		it("keeps the resend window open on server traffic that does not answer the re-send", () => {
			const publish = (version?: number) =>
				row(10, "recv", "notification", {
					method: "textDocument/publishDiagnostics",
					uri,
					count: 0,
					ranges: [],
					...(version === undefined ? {} : { version }),
				});
			const ownPull = row(9, "send", "request", {
				method: "textDocument/diagnostic",
				id: 3,
				uri,
			});
			const failedPull = row(10, "recv", "response", {
				id: 3,
				responseIdPresent: true,
				responseIdValid: true,
				errorCode: -32603,
			});
			const open: Record<string, WireRow[]> = {
				"push, late publish": [...pushPrefix, publish(2)],
				"push, version-less publish": [...pushPrefix, publish()],
				"pull, publish for the re-send": [...pullPrefix, ownPull, publish(3)],
				"pull, late publish": [...pullPrefix, ownPull, publish(2)],
				"pull, version-less publish": [...pullPrefix, ownPull, publish()],
				"pull, failed pull": [...pullPrefix, ownPull, failedPull],
			};
			for (const [name, rows] of Object.entries(open))
				expect(resend(rows).cell, name).toBe("inconclusive");
		});

		it("closes the resend window on a probed-document publish or notification", () => {
			const published = [
				...pushPrefix,
				row(7, "recv", "notification", {
					method: "textDocument/publishDiagnostics",
					uri,
					version: 3,
					count: 0,
					ranges: [],
				}),
			];
			expect(resend(published).cell).toBe("yes");
			for (const method of [
				"textDocument/didSave",
				"textDocument/didClose",
				"textDocument/didChange",
			]) {
				const closed = [
					...pushPrefix,
					row(7, "send", "notification", {
						method,
						uri,
						...(method === "textDocument/didChange" ? { version: 4 } : {}),
					}),
				];
				expect(resend(closed).cell, method).toBe("no");
			}
		});

		it("keeps an answered documentSymbol cell before didClose, ignoring an unanswered cancelled request", () => {
			const caps = { documentSymbolProvider: true };
			const docSymbolRule = [
				{
					id: "DOCUMENT_SYMBOL_SHAPES",
					probe: "document-symbol-shapes",
					kind: "spec" as const,
				},
			];
			const shape = {
				array: true,
				count: 1,
				documentSymbols: 1,
				symbolInformations: 0,
			};
			const answered = [
				...initRows(caps),
				row(2, "send", "request", {
					method: "textDocument/documentSymbol",
					id: 1,
				}),
				row(3, "recv", "response", { id: 1, resultShape: shape }),
			];
			const rowOf = (rows: WireRow[]) =>
				serverRuleRows(docSymbolRule, {
					rows,
					interrupted: "crash",
					exitedAt: "x",
				}).DOCUMENT_SYMBOL_SHAPES;
			expect(rowOf(answered).cell).toBe("yes");
			const cancelled = [
				...answered,
				row(4, "send", "request", {
					method: "textDocument/documentSymbol",
					id: 2,
				}),
				row(4, "send", "notification", {
					method: "$/cancelRequest",
					cancels: 2,
				}),
			];
			expect(rowOf(cancelled).cell).toBe("yes");
		});

		it("closes the location and null-result windows on capability n/a or the requests' own answers", () => {
			const locationCaps = { definitionProvider: true };
			const nullCaps = { referencesProvider: true };
			const unanswered = initRows(locationCaps);
			expect(
				lspConformance.CRASH_WINDOWS["location-result-shapes"](
					unanswered,
					{ capabilities: locationCaps },
					{ cell: "inconclusive" },
				),
			).toBe(false);
			expect(
				lspConformance.CRASH_WINDOWS["null-is-no-result"](
					initRows(nullCaps),
					{ capabilities: nullCaps },
					{ cell: "inconclusive" },
				),
			).toBe(false);
			const noCaps = initRows({});
			expect(
				lspConformance.CRASH_WINDOWS["location-result-shapes"](
					noCaps,
					{ capabilities: {} },
					{
						cell: "n/a",
						raw: { reason: "server advertised no location method" },
					},
				),
			).toBe(true);
			expect(
				lspConformance.CRASH_WINDOWS["null-is-no-result"](
					noCaps,
					{ capabilities: {} },
					{
						cell: "n/a",
						raw: { reason: "server advertised no null-result method" },
					},
				),
			).toBe(true);
			const answeredLocation = [
				...initRows(locationCaps),
				row(2, "send", "request", {
					method: "textDocument/definition",
					id: 1,
				}),
				row(3, "recv", "response", { id: 1, resultShape: { array: false } }),
			];
			expect(
				lspConformance.CRASH_WINDOWS["location-result-shapes"](
					answeredLocation,
					{ capabilities: locationCaps },
					{ cell: "yes" },
				),
			).toBe(true);
			const answeredNull = [
				...initRows(nullCaps),
				row(2, "send", "request", {
					method: "textDocument/references",
					id: 1,
				}),
				row(3, "recv", "response", { id: 1, resultNull: true }),
			];
			expect(
				lspConformance.CRASH_WINDOWS["null-is-no-result"](
					answeredNull,
					{ capabilities: nullCaps },
					{ cell: "yes" },
				),
			).toBe(true);
		});
	});

	it("keeps no crash night count on a voided cell and does not reset the earlier count", () => {
		const night = (cell: Cell, nights: number, status = "measured") => ({
			x: {
				status,
				serverInfo: { name: "x-ls", version: "1.0" },
				rows: {
					RESEND_IDENTICAL_ANSWERED: {
						probe: "resend-identical",
						cell,
						...(cell === "inconclusive"
							? { raw: { reason: "server exited at x" } }
							: {}),
						nights,
						reproduced: cell === "inconclusive" ? null : true,
					},
				},
			},
		});
		const secondCrash = night("inconclusive", 1, "crash");
		carryNextDay(secondCrash, {
			schema: MATRIX_SCHEMA,
			servers: night("inconclusive", 1, "crash"),
		});
		expect(secondCrash.x.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
			reproduced: null,
			nights: 1,
		});
		const afterVerdict = night("inconclusive", 1, "crash");
		carryNextDay(afterVerdict, {
			schema: MATRIX_SCHEMA,
			servers: night("no", 2),
		});
		expect(afterVerdict.x.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
			reproduced: null,
			nights: 2,
		});
	});

	it("keeps the earlier count across any number of crash nights and resumes it on a repeat", () => {
		const night = (cell: Cell, status: string) => ({
			x: {
				status,
				serverInfo: { name: "x-ls", version: "1.0" },
				rows: {
					RESEND_IDENTICAL_ANSWERED: {
						probe: "resend-identical",
						cell,
						...(cell === "inconclusive"
							? { raw: { reason: "server exited at x" } }
							: {}),
					},
				},
			},
		});
		let previous: ReturnType<typeof night> | undefined;
		for (const [cell, status] of [
			["yes", "measured"],
			["yes", "measured"],
			["inconclusive", "crash"],
			["inconclusive", "crash"],
			["inconclusive", "crash"],
		] as const) {
			const today = night(cell, status);
			carryNextDay(
				today,
				previous ? { schema: MATRIX_SCHEMA, servers: previous } : undefined,
			);
			if (status === "crash")
				expect(today.x.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
					cell: "inconclusive",
					reproduced: null,
					nights: 2,
				});
			previous = today;
		}
		const resumed = night("yes", "measured");
		carryNextDay(resumed, { schema: MATRIX_SCHEMA, servers: previous! });
		expect(resumed.x.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
			reproduced: true,
			nights: 3,
		});
		const flipped = night("no", "measured");
		carryNextDay(flipped, { schema: MATRIX_SCHEMA, servers: previous! });
		expect(flipped.x.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
			reproduced: false,
			nights: 1,
		});
	});

	it("keeps a timeout identical to master: every probed cell inconclusive with the bound reason", () => {
		const rows = wire("typescript-language-server-5.3.0-clean-to-clean");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			interrupted: "timeout",
			exitedAt: "textDocument/didClose",
		});
		for (const rule of SPEC_RULES) {
			const probed = (rule.probe as string) !== "pending";
			expect(row[rule.id].cell, rule.id).toBe(
				probed ? "inconclusive" : "pending",
			);
			if (probed)
				expect(row[rule.id].raw?.reason, rule.id).toBe("per-server timeout");
		}
	});

	it("serialises the idle window in the registry's accepted integer grammar", () => {
		expect(conformanceIdleEvictMs(90_000)).toBe(150_000);
		const fractional = conformanceIdleEvictMs(90_000.1);
		expect(Number.isInteger(fractional)).toBe(true);
		expect(fractional).toBeGreaterThan(90_000.1);
		expect(String(fractional)).toMatch(/^\d+$/);
		expect(conformanceIdleEvictMs(Number.MAX_SAFE_INTEGER)).toBe(2_147_483_647);
	});

	it("sets the idle window env the probe applies before its dist imports", () => {
		const key = "PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS";
		const previous = process.env[key];
		try {
			process.env[key] = "90000.5";
			setConformanceIdleEvictEnv(90_000);
			expect(process.env[key]).toBe("150000");
			process.env[key] = "1e9";
			setConformanceIdleEvictEnv(90_000.1);
			expect(process.env[key]).toBe("150001");
		} finally {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		}
	});

	it("the registry reads the serialised idle window", () => {
		const { tmpDir, cleanup } = setupTestEnvironment(
			"pi-lens-conformance-idle-",
			{ rootMarker: false },
		);
		const key = "PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS";
		const previous = process.env[key];
		try {
			fs.mkdirSync(path.join(tmpDir, ".git", "objects"), { recursive: true });
			fs.writeFileSync(
				path.join(tmpDir, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);
			for (const perServerMs of [90_000.1, 90_000] as const) {
				const expected = conformanceIdleEvictMs(perServerMs);
				process.env[key] = String(expected);
				expect(getLspIdleEvictMsForRoot(tmpDir), `${perServerMs}`).toBe(
					expected,
				);
			}
		} finally {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
			cleanup();
		}
	});

	it("reads an unreached server's probed rules as unavailable", () => {
		const row = serverRuleRows(rules, {});
		for (const rule of SPEC_RULES)
			expect(row[rule.id].cell, rule.id).toBe(
				(rule.probe as string) === "pending" ? "pending" : "unavailable",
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

	it("declares the measured DIAGNOSTIC_REFRESH deviation on the zero-refresh pull servers", () => {
		assertNonEmptyScan(
			"LSP servers checked for DIAGNOSTIC_REFRESH",
			LSP_SERVERS.length,
			30,
		);
		const declared = LSP_SERVERS.filter(
			(server) => deviationFor(server, "DIAGNOSTIC_REFRESH") !== undefined,
		)
			.map((server) => server.id)
			.sort();
		expect(declared).toEqual([
			"csharp",
			"css",
			"deno",
			"html",
			"json",
			"ruby",
			"shuck",
		]);
		for (const server of LSP_SERVERS) {
			const deviation = deviationFor(server, "DIAGNOSTIC_REFRESH");
			if (!deviation) continue;
			expect(deviation.rule, server.id).toBe("DIAGNOSTIC_REFRESH");
			expect(deviation.measuredIn.probe, server.id).toBe(
				ruleProbeKey("DIAGNOSTIC_REFRESH"),
			);
			expect(deviation.measuredIn.probe, server.id).not.toBe("pending");
			expect(deviation.measuredIn.asOf, server.id).toBe("2026-12-20");
			expect(deviation.measuredIn.evidence, server.id).toMatch(/50617397712/);
			expect(deviation.measuredIn.evidence, server.id).toMatch(/50619295900/);
			expect(deviation.observed, server.id).toMatch(/refresh/);
		}
	});

	it("declares the measured no-diagnostics prerequisite on cmake only", () => {
		assertNonEmptyScan(
			"LSP servers checked for a no-diagnostics declaration",
			LSP_SERVERS.length,
			30,
		);
		const declared = LSP_SERVERS.filter(
			(server) => noDiagnosticsDeclarationFor(server) !== undefined,
		)
			.map((server) => server.id)
			.sort();
		expect(declared).toEqual(["cmake"]);
		const declaration = noDiagnosticsDeclarationFor(
			LSP_SERVERS.find((server) => server.id === "cmake"),
		);
		expect(declaration).toBeDefined();
		expect(declaration?.rule).toBe("REPUBLISH_ON_CHANGE");
		expect(declaration?.measuredIn.probe).toBe(
			ruleProbeKey("REPUBLISH_ON_CHANGE"),
		);
		expect(declaration?.measuredIn.probe).not.toBe("pending");
		expect(declaration?.measuredIn.asOf).toBe("2026-12-20");
		expect(declaration?.measuredIn.evidence).toMatch(/50619295900/);
		expect(declaration?.observed).toMatch(/diagnostics/i);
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
			carryNextDay(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) }),
		).toBe("compared");
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: true,
			nights: 4,
		});
	});

	it("restarts the count when the cell flips", () => {
		const today = night("no");
		carryNextDay(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) });
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: false,
			nights: 1,
		});
	});

	it("compares nothing across a server upgrade: the same cell from another version is not a reproduction (R2-N4)", () => {
		const today = night("yes", undefined, "2.0");
		carryNextDay(today, { schema: MATRIX_SCHEMA, servers: night("yes", 3) });
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
			serverChanged: { from: "x-ls 1.0", to: "x-ls 2.0" },
		});
	});

	it("never counts a non-measurement as reproduced, however many nights it repeats (R2-N4)", () => {
		for (const cell of ["unavailable", "inconclusive", "pending"] as const) {
			const today = night(cell);
			carryNextDay(today, { schema: MATRIX_SCHEMA, servers: night(cell, 2) });
			expect(today.x.rows.PUBLISH_VERSION, cell).toMatchObject({
				reproduced: null,
				nights: 1,
			});
		}
	});

	it("compares nothing across a schema change, whose cells meant other things", () => {
		const today = night("yes");
		expect(carryNextDay(today, { schema: 1, servers: night("yes", 5) })).toBe(
			"schema-mismatch",
		);
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
		});
		expect(carryNextDay(night("yes"), undefined)).toBe("absent");
	});

	it("bumps the schema to 24 so earlier capture rows are not compared cell by cell", () => {
		expect(MATRIX_SCHEMA).toBe(24);
		const today = night("yes");
		for (const schema of [
			10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
		])
			expect(carryNextDay(today, { schema, servers: night("yes", 3) })).toBe(
				"schema-mismatch",
			);
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
		});
	});

	it("parses schema-20 to schema-23 matrix fixtures as mismatches, never relabelled", () => {
		for (const schema of [20, 21, 22, 23]) {
			const legacy = JSON.parse(
				fs.readFileSync(
					path.join(
						__dirname,
						`../fixtures/lsp-conformance/legacy-schema-${schema}-matrix.json`,
					),
					"utf8",
				),
			);
			expect(legacy.schema, `schema ${schema}`).toBe(schema);
			expect(carryNextDay(night("yes"), legacy), `schema ${schema}`).toBe(
				"schema-mismatch",
			);
		}
	});

	it("parses a legacy schema-15 matrix as a mismatch", () => {
		const legacy = JSON.parse(
			fs.readFileSync(
				path.join(
					__dirname,
					"../fixtures/lsp-conformance/legacy-schema-15-matrix.json",
				),
				"utf8",
			),
		);
		expect(legacy.schema).toBe(15);
		expect(carryNextDay(night("yes"), legacy)).toBe("schema-mismatch");
	});

	it("still parses a legacy schema-12 matrix fixture", () => {
		const legacy = JSON.parse(
			fs.readFileSync(
				path.join(
					__dirname,
					"../fixtures/lsp-conformance/legacy-schema-12-matrix.json",
				),
				"utf8",
			),
		);
		expect(legacy.schema).toBe(12);
		expect(carryNextDay(night("yes"), legacy)).toBe("schema-mismatch");
	});

	it("parses a legacy schema-14 matrix fixture as a mismatch, not a crash", () => {
		const legacy = JSON.parse(
			fs.readFileSync(
				path.join(
					__dirname,
					"../fixtures/lsp-conformance/legacy-schema-14-matrix.json",
				),
				"utf8",
			),
		);
		expect(legacy.schema).toBe(14);
		expect(carryNextDay(night("yes"), legacy)).toBe("schema-mismatch");
		const today = night("yes");
		carryNextDay(today, legacy);
		expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: null,
			nights: 1,
		});
	});

	it("parses every committed capture and legacy matrix fixture", () => {
		const dir = path.join(__dirname, "../fixtures/lsp-conformance");
		const files = fs.readdirSync(dir);
		const captures = files.filter((file) => file.endsWith(".jsonl"));
		expect(captures.length).toBeGreaterThan(40);
		for (const file of captures) {
			const { rows, skipped } = readNdjsonRows<
				WireRow & Record<string, unknown>
			>(path.join(dir, file));
			expect(skipped, file).toBe(0);
			expect(rows.length, file).toBeGreaterThan(0);
			for (const row of rows) {
				expect(typeof row.t, file).toBe("number");
				expect(["send", "recv"], file).toContain(row.dir);
				expect(typeof row.kind, file).toBe("string");
			}
		}
		const matrices = files.filter((file) => file.endsWith(".json"));
		expect(matrices.length).toBeGreaterThan(0);
		for (const file of matrices) {
			const legacy = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
			expect(typeof legacy.schema, file).toBe("number");
			if (legacy.schema !== MATRIX_SCHEMA)
				expect(carryNextDay(night("yes"), legacy), file).toBe(
					"schema-mismatch",
				);
		}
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

/**
 * #6279: the fixtures named `*-resend.jsonl` are
 * `scripts/probe-lsp-conformance.mjs` runs on 2026-12-16 with the #6279
 * sequence (an identical re-send as `resendVersion` after the drain), on the
 * maintainer host: clangd 22.1.0 (pi-lens-managed), typescript-language-server
 * 5.3.0 and tinymist 0.15.14, through the real spawn path and the wire tap.
 */
describe("RESEND_IDENTICAL_ANSWERED over real wire logs (#6279)", () => {
	const resendCtx = (rows: WireRow[]) => ({
		uri: opened(rows),
		capabilities: classifyInitializeRaw(rows).capabilities,
		resendVersion: probeSequence({ seed: "s", clean: "c", edit: "+" })
			.resendVersion,
	});

	it("reads clangd's silence after an identical re-send as no: it answered the change before", () => {
		// Recurrence: the clangd measurement the `resendRecheck` doc cites
		// (no publish 2/2, #3405). A `yes` here would let a re-send wait for an
		// answer that never comes, and the read ends inconclusive.
		const rows = wire("clangd-22.1.0-resend");
		const { cell, raw } = classifyResendIdentical(rows, resendCtx(rows));
		expect(cell).toBe("no");
		expect(raw).toMatchObject({ sent: 5, answers: 0 });
		expect(raw?.lastAnswered).toBe(true);
	});

	it("reads typescript-language-server's publish after the re-send as an answer, though it stamps no version", () => {
		const rows = wire("typescript-language-server-5.3.0-resend");
		const { cell, raw } = classifyResendIdentical(rows, resendCtx(rows));
		expect(cell).toBe("yes");
		expect(raw).toMatchObject({ answers: 1 });
	});

	it("reads tinymist's silence after the re-send as no", () => {
		const rows = wire("tinymist-0.15.14-resend");
		expect(classifyResendIdentical(rows, resendCtx(rows)).cell).toBe("no");
	});

	it("reads a version-less publish after the re-send as inconclusive when the last change had none: it may be that change's late answer", () => {
		// The real typescript log with the last change's publishes dropped:
		// nothing then ties the re-send window's publish to the re-send.
		const rows = wire("typescript-language-server-5.3.0-resend");
		const lastChange = rows.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 4,
		);
		const resend = rows.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 5,
		);
		const cut = rows.filter(
			(r, i) => !(i > lastChange && i < resend && r.method === PUBLISH_METHOD),
		);
		expect(cut.length).toBeLessThan(rows.length);
		const { cell, raw } = classifyResendIdentical(cut, resendCtx(cut));
		expect(cell).toBe("inconclusive");
		expect(raw?.lastAnswered).toBe(false);
		expect(raw?.answers).toBe(1);
	});

	it("reads a log with no identical re-send as inconclusive, never no", () => {
		// The pre-#6279 sequence ended at v4: nothing was re-sent.
		const rows = wire("typescript-language-server-5.3.0-clean-to-clean");
		const { cell, raw } = classifyResendIdentical(rows, resendCtx(rows));
		expect(cell).toBe("inconclusive");
		expect(raw?.reason).toBe("no identical re-send");
	});

	it("reads pyright's pull as n/a", () => {
		const rows = wire("pyright-1.1.414");
		expect(classifyResendIdentical(rows, resendCtx(rows)).cell).toBe("n/a");
	});

	it("keeps the re-send out of REPUBLISH_ON_CHANGE, so clangd's silence on it is not a silent change", () => {
		const rows = wire("clangd-22.1.0-resend");
		const ctx = { ...resendCtx(rows), cleanVersion: 2, cleanAgainVersion: 3 };
		const kept = classifyRepublishOnChange(rows, ctx);
		expect(kept.cell).toBe("yes");
		expect(kept.raw?.changes).toBe(3);
		// Counted as a change, the re-send has no later answered change, so
		// the cell would fall to inconclusive.
		const counted = classifyRepublishOnChange(rows, {
			...ctx,
			resendVersion: undefined,
		});
		expect(counted.cell).toBe("inconclusive");
		expect(counted.raw?.unconfirmedSilent).toEqual([5]);
	});

	it("plans the identical re-send after the drain, as the driver sends it (#6279 F10)", () => {
		// Recurrence: removing the driver's re-send block stayed green in
		// round 1; the driver now sends exactly this plan.
		const sequence = withCleanSequence();
		const plan = sendPlan(sequence);
		// #6279 slice 2: the save, the burst and the save-order change follow.
		expect(plan.map((step) => step.version)).toEqual([
			1,
			2,
			3,
			4,
			5,
			undefined,
			6,
			7,
			8,
		]);
		expect(plan[0].method).toBe("textDocument/didOpen");
		const [last, resend, save] = plan.slice(3, 6);
		expect(last.after).toEqual(["wait", "drain"]);
		expect(resend).toEqual({
			method: "textDocument/didChange",
			version: 5,
			text: last.text,
			after: ["wait"],
		});
		expect(save).toEqual({
			method: "textDocument/didSave",
			text: last.text,
			after: ["wait"],
		});
		const [older, newer, order] = plan.slice(6);
		// The burst: the seed and then the clean text, no wait between.
		expect(older).toMatchObject({ text: sequence.texts[0], after: [] });
		expect(newer).toMatchObject({
			text: sequence.texts[1],
			symbols: true,
			after: ["wait"],
		});
		// The save-order change replaces the clean text whole, ranged, with a
		// save in the same tick.
		expect(order).toMatchObject({
			text: last.text,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: sequence.texts[1].length },
			},
			incremental: true,
			saveAfter: true,
		});
	});

	it("sends the re-send after the last text, for both sequences", () => {
		expect(withCleanSequence().resendVersion).toBe(5);
		expect(probeSequence({ seed: "seed", edit: "+" }).resendVersion).toBe(3);
	});
});

describe("declared against observed (#6279)", () => {
	/** One server's rows through the driver's own assembly. */
	function rowsOf(name: string) {
		const rows = wire(name);
		return serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			cleanVersion: 2,
			cleanAgainVersion: 3,
			resendVersion: 5,
		});
	}

	it("reads clangd's unanswered re-send as policy-unmet, never a contradiction of its declared sync (#6279 F1)", () => {
		// Recurrence: round 1 bound this policy rule to the declared sync kind
		// and read clangd, marksman, lua, tinymist and docker as contradicting
		// their declaration. A declared sync promises to take changes, not to
		// publish for identical bytes.
		const { verdict } = rowsOf(
			"clangd-22.1.0-resend",
		).RESEND_IDENTICAL_ANSWERED;
		expect(verdict).toEqual({
			declared: { path: null, value: "pi-lens policy" },
			observed: { answers: 0 },
			agreement: "policy-unmet",
		});
		expect(
			rowsOf("tinymist-0.15.14-resend").RESEND_IDENTICAL_ANSWERED.verdict
				?.agreement,
		).toBe("policy-unmet");
	});

	it("reads a probed rule missing from DECLARED as unjudged, whatever its cell (#6279 F1)", () => {
		// The real clangd log through a probed rule the verdict table does not
		// know: fail closed, never conforms or contradicts.
		const rows = wire("clangd-22.1.0-resend");
		const row = serverRuleRows(
			[{ id: "UNLISTED_RULE", probe: "publish-version", kind: "spec" }],
			{ rows, uri: opened(rows) },
		);
		expect(row.UNLISTED_RULE.cell).toBe("yes");
		expect(row.UNLISTED_RULE.verdict?.agreement).toBe("unjudged");
		const noKind = serverRuleRows(
			[{ id: "PUBLISH_VERSION", probe: "publish-version" }],
			{ rows, uri: opened(rows) },
		);
		expect(noKind.PUBLISH_VERSION.verdict?.agreement).toBe("unjudged");
	});

	it("has a DECLARED entry for every probed rule, so no row reads unjudged (#6279 F1)", () => {
		// The census: a probe landing without its verdict entry reds here.
		const probed = SPEC_RULES.filter((r) => (r.probe as string) !== "pending");
		// Six rules are probed today; fewer means the census judged nothing.
		assertNonEmptyScan("probed rules", probed.length, 6);
		expect(probed.filter((r) => !(r.id in DECLARED)).map((r) => r.id)).toEqual(
			[],
		);
	});

	it("reads typescript-language-server's answered re-send as conforming", () => {
		const row = rowsOf("typescript-language-server-5.3.0-resend");
		expect(row.RESEND_IDENTICAL_ANSWERED.verdict?.agreement).toBe("conforms");
		// Its clean-to-clean silence (#6175) contradicts REPUBLISH_ON_CHANGE.
		expect(row.REPUBLISH_ON_CHANGE.verdict).toMatchObject({
			observed: { silentAfter: [3], cleanToClean: "silent" },
			agreement: "contradicts",
		});
	});

	it("binds PUBLISH_VERSION on every server, and shows the publish shape it saw", () => {
		const absent = rowsOf("typescript-language-server-5.3.0-resend")
			.PUBLISH_VERSION.verdict;
		expect(absent).toEqual({
			declared: { path: null, value: "bound by 3.18" },
			observed: { shape: "absent", lagging: 0 },
			agreement: "conforms",
		});
		const lagging = rowsOf("fsautocomplete-0.87.0-A").PUBLISH_VERSION.verdict;
		expect(lagging?.observed).toEqual({ shape: "lagging", lagging: 1 });
		expect(lagging?.agreement).toBe("contradicts");
		const mixed = rowsOf("sumneko-lua-3.18.2-dev").PUBLISH_VERSION.verdict;
		expect(mixed).toMatchObject({
			observed: { shape: "mixed", lagging: 0 },
			agreement: "conforms",
		});
	});

	it("reads a gated rule as not-declared when the log holds no initialize reply to read the promise from", () => {
		// The #6222 FSAC logs carry no initialize reply: the sync kind that
		// promises an answer per change is unknown, so a `no` is no
		// contradiction of anything the server declared.
		const row = rowsOf("fsautocomplete-0.87.0-H");
		expect(row.REPUBLISH_ON_CHANGE.cell).toBe("no");
		expect(row.REPUBLISH_ON_CHANGE.verdict).toMatchObject({
			declared: { path: "textDocumentSync.change", value: null },
			agreement: "not-declared",
		});
	});

	it("reads a gated rule as not-declared when the server declared no change sync", () => {
		// The real clangd log with only its declared sync kind rewritten to
		// none (0): the same `no`, outside any promise.
		const rows = wire("clangd-22.1.0-resend").map((r) =>
			r.result
				? {
						...r,
						result: {
							...r.result,
							capabilities: {
								...r.result.capabilities,
								textDocumentSync: 0,
							},
						},
					}
				: r,
		);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			resendVersion: 5,
		});
		expect(row.REPUBLISH_ON_CHANGE.cell).toBe("yes");
		expect(row.REPUBLISH_ON_CHANGE.verdict).toMatchObject({
			declared: { value: "none" },
			agreement: "not-declared",
		});
	});

	it("reads every cell that is not a yes or no as not-exercised", () => {
		const pull = rowsOf("pyright-1.1.414");
		for (const id of ["PUBLISH_VERSION", "RESEND_IDENTICAL_ANSWERED"]) {
			expect(pull[id].cell, id).toBe("n/a");
			expect(pull[id].verdict?.agreement, id).toBe("not-exercised");
		}
		for (const interrupted of ["timeout", "crash"] as const) {
			const row = serverRuleRows(rules, { interrupted });
			expect(row.RESEND_IDENTICAL_ANSWERED.verdict?.agreement).toBe(
				"not-exercised",
			);
		}
	});

	it("puts a verdict on every probed rule and none on a pending one", () => {
		const row = rowsOf("clangd-22.1.0-resend");
		for (const rule of SPEC_RULES)
			expect(row[rule.id].verdict !== undefined, rule.id).toBe(
				(rule.probe as string) !== "pending",
			);
	});
});

describe("the client row (#6279)", () => {
	const clientRules = (SPEC_RULES as readonly SpecRule[]).filter(
		(r) => r.decidedBy === "client",
	);

	it("holds every rule the client decides, each once", () => {
		// #6279 slice 3: with no server's trace, a probed rule judged nothing.
		const row = clientRuleRows(clientRules);
		expect(Object.keys(row)).toEqual(clientRules.map((r) => r.id));
		for (const rule of clientRules)
			expect(row[rule.id].cell, rule.id).toBe(
				(rule.probe as string) === "pending" ? "pending" : "inconclusive",
			);
		expect(Object.keys(row)).toContain("INITIALIZED_ONCE");
	});

	it("keeps the three rules whose outcome depends on the server in the server rows (#6279 F5)", () => {
		// CONFIGURATION_PUSH goes only to a server with settings,
		// FILE_OPERATION_NOTICES only where the server registered filters, and
		// WATCHED_FILES_NOTICE carries the per-server reactions two flags name.
		const { server, client } = splitRules(SPEC_RULES as readonly SpecRule[]);
		const ids = client.map((r) => r.id);
		expect(ids).toHaveLength(11);
		for (const id of [
			"CONFIGURATION_PUSH",
			"FILE_OPERATION_NOTICES",
			"WATCHED_FILES_NOTICE",
		]) {
			expect(ids, id).not.toContain(id);
			expect(
				server.map((r) => r.id),
				id,
			).toContain(id);
		}
		expect(server.length + client.length).toBe(SPEC_RULES.length);
	});

	it("judges every probed client rule on each server's trace and folds it into the client row, never a server row (#6279 slice 3)", () => {
		// Recurrence this prevents: before slice 3 a probed rule marked as the
		// client's dropped out of every server row and its probe ran nowhere.
		// Now the driver runs it on every measured server's trace
		// (`clientRuleCells`) and the client row folds those cells together.
		const probed = clientRules.filter((r) => (r.probe as string) !== "pending");
		assertNonEmptyScan("probed client rules", probed.length, 5);
		const rows = wire("typescript-language-server-5.3.0-6279s3");
		const input = {
			rows,
			uri: opened(rows),
			clientUri: rows.find((r) => r.uri?.includes("client-probe-"))?.uri,
		};
		const cells = clientRuleCells(clientRules, input);
		expect(Object.keys(cells)).toEqual(probed.map((r) => r.id));
		const serverRow = serverRuleRows(
			splitRules(SPEC_RULES as readonly SpecRule[]).server,
			input,
		);
		const alwaysExercised = new Set([
			"INITIALIZED_ONCE",
			"SHUTDOWN_THEN_EXIT",
			"OPEN_CLOSE_BALANCED",
			"CLOSE_AFTER_OPEN",
			"CHANGE_VERSION_INCREASES",
			"CAPABILITY_GATED_REQUEST",
		]);
		for (const rule of probed) {
			expect(serverRow[rule.id], rule.id).toBeUndefined();
			if (alwaysExercised.has(rule.id))
				expect(cells[rule.id].cell, rule.id).toBe("yes");
			else
				expect(["yes", "n/a", "inconclusive"], rule.id).toContain(
					cells[rule.id].cell,
				);
		}
		const folded = clientRuleRows(clientRules, {
			typescript: { clientCells: cells },
		});
		for (const rule of probed)
			if (alwaysExercised.has(rule.id))
				expect(folded[rule.id], rule.id).toMatchObject({
					cell: "yes",
					raw: { judged: 1, conforms: ["typescript"], departs: [] },
					verdict: { agreement: "conforms" },
				});
			else
				expect(folded[rule.id], rule.id).toMatchObject({
					cell: "inconclusive",
					verdict: { agreement: "not-exercised" },
				});
	});
});

describe("per-flag evidence (#6279)", () => {
	const matrixRules = matrixRulesOf();
	function server(name: string, flags: string[]): MatrixServer {
		const rows = wire(name);
		return {
			status: "measured",
			flags,
			rows: serverRuleRows(rules, {
				rows,
				uri: opened(rows),
				cleanVersion: 2,
				cleanAgainVersion: 3,
				resendVersion: 5,
			}),
		};
	}
	const servers = {
		cpp: server("clangd-22.1.0-resend", []),
		typescript: server("typescript-language-server-5.3.0-resend", [
			"resendRecheck",
			"silentOnClean",
		]),
		python: server("pyright-1.1.414", ["resendRecheck"]),
		yaml: server("yaml-language-server-2.0.0", ["diagnosticsFence"]),
	};
	const evidence = flagEvidence(servers, matrixRules, ["json"]);
	const of = (flag: string) => {
		const found = evidence.find((e) => e.flag === flag);
		expect(found, flag).toBeDefined();
		return found as (typeof evidence)[number];
	};
	const listsOf = (flag: string, rule: string) => {
		const lists = of(flag).rules[rule];
		if (lists === undefined || lists === "pending")
			throw new Error(`${flag} ${rule} is probed`);
		return lists;
	};

	it("lists resendRecheck's carriers, what the probe measured, and a policy-unmet server with its row (#6279 F1, F6)", () => {
		const lists = listsOf("resendRecheck", "RESEND_IDENTICAL_ANSWERED");
		expect(of("resendRecheck").carriers).toEqual(["typescript", "python"]);
		expect(of("resendRecheck").measures).toMatch(/identical re-send/);
		expect(lists.conforms.map((e) => e.server)).toEqual(["typescript"]);
		expect(lists.contradicts).toEqual([]);
		expect(lists.policyUnmet.map((e) => e.server)).toEqual(["cpp"]);
		expect(lists.policyUnmet[0].row.cell).toBe("no");
		// The pull carrier and the server the night did not reach.
		expect(lists.notExercised).toEqual([
			"python",
			"yaml",
			"json (not reached)",
		]);
	});

	it("reads the fence as not exercised where no burst was sent (#6279 F2, slice 2)", () => {
		// Recurrence: round 1 listed yaml, a fence carrier, as conforming
		// because it omits the version, the very reason it needs the fence.
		// Slice 2 moves the flag to STALE_AFTER_BURST; these logs predate the
		// burst, so nothing measured the subject.
		const lists = listsOf("diagnosticsFence", "STALE_AFTER_BURST");
		expect(of("diagnosticsFence").measures).toMatch(/stamps no version/);
		expect(lists.conforms).toEqual([]);
		expect(lists.notExercised).toEqual([
			"cpp",
			"typescript",
			"python",
			"yaml",
			"json (not reached)",
		]);
	});

	it("reads a flag on a rule the night did not probe as pending, and a flag with no rule with its reason", () => {
		// A schema-7 night had no WATCHED_FILES_NOTICE probe.
		const older = flagEvidence(servers, {
			...matrixRules,
			WATCHED_FILES_NOTICE: { probe: "pending" },
		});
		expect(
			older.find((e) => e.flag === "skipUnopenedCreatedWatch")?.rules,
		).toEqual({ WATCHED_FILES_NOTICE: "pending" });
		expect(of("role").rules).toEqual({});
		expect(of("role").why).toBe("pi-lens policy");
	});

	it("names, for every flag on a probed rule, what the probe measures or why it does not", () => {
		const probed = new Set<string>(
			SPEC_RULES.filter((r) => (r.probe as string) !== "pending").map(
				(r) => r.id,
			),
		);
		for (const { flag, rules: ruleIds, measures, unprobed } of FLAG_RULES) {
			if (!ruleIds.some((id) => probed.has(id))) continue;
			expect(
				[measures, unprobed].filter((v) => (v ?? "").length > 0),
				flag,
			).toHaveLength(1);
		}
	});

	it("maps every strategy field and every declared trait, and only to rules that exist (#6279 F9)", () => {
		// Recurrence: round 1 pinned 13 of 29 flags, so a deleted row or a new
		// strategy field went unseen. The two records below fail to compile
		// when a field is added to either type without a row here.
		const strategyFields: { [K in keyof DiagnosticStrategy]-?: true } = {
			seedFirstPush: true,
			pullRetryBudgetMs: true,
			debounceMs: true,
			aggregateWaitMs: true,
			expectSemanticSecondPush: true,
			reopenOnResync: true,
			rescansOnSave: true,
			changeAnsweredOnSave: true,
			didSaveOvertakesChange: true,
			emptyUntilRefreshed: true,
			publishesOnClose: true,
			silentOnClean: true,
			workDoneProgress: true,
			progressBeginGraceMs: true,
			silentQuietWindowMs: true,
			coldSpawnSyncConfirmMs: true,
			emptyFirstPublish: true,
			emptyUntilAnalyzed: true,
			diagnosticsFence: true,
			workspaceIndexing: true,
			workspaceIndexingWarmWaitMs: true,
			skipUnopenedCreatedWatch: true,
		};
		const traitFields: {
			[K in keyof LspServerTraitDeclaration]-?: true;
		} = {
			role: true,
			notifyInflightLimit: true,
			replyOrdering: true,
			resendRecheck: true,
			createdFileNotice: true,
			timedOutPull: true,
		};
		const infoFlags = [
			"echoesOwnNotice",
			"idleEviction",
			"autoPropagateDiagnostics",
		];
		const mapped = FLAG_RULES.map((f) => f.flag).sort();
		expect(mapped).toEqual(
			[
				...Object.keys(strategyFields),
				...Object.keys(traitFields),
				...infoFlags,
			].sort(),
		);
		const ids = new Set<string>(RULE_IDS);
		for (const { flag, rules: ruleIds, why } of FLAG_RULES) {
			for (const id of ruleIds)
				expect(ids.has(id), `${flag} -> ${id}`).toBe(true);
			expect(ruleIds.length > 0 || (why ?? "").length > 0, flag).toBe(true);
		}
	});

	it("reads each server's carried flags off its definition and strategy row (#6279 F6)", () => {
		const of = (id: string) =>
			serverFlags(
				LSP_SERVERS.find((s) => s.id === id),
				SERVER_DIAGNOSTIC_STRATEGIES[id],
			);
		expect(of("typescript")).toContain("resendRecheck");
		expect(of("typescript")).toContain("silentOnClean");
		// yaml also declares its measured idle-eviction behaviour.
		expect(of("yaml")).toEqual(["diagnosticsFence", "idleEviction"]);
		expect(of("cpp")).toEqual(["resendRecheck", "idleEviction"]);
		// An `unmeasured` declaration is the default, not a carried flag.
		expect(of("go")).not.toContain("idleEviction");
		expect(of("ast-grep")).toEqual(
			expect.arrayContaining(["role", "notifyInflightLimit", "replyOrdering"]),
		);
	});

	it("prints the flag table in the run summary, carriers and unreached servers included", () => {
		const summary = renderSummary({
			schema: MATRIX_SCHEMA,
			rules: matrixRules,
			servers,
			evaluated: {
				measured: 4,
				expected: 5,
				budgetExhausted: true,
				notReached: ["json"],
			},
			complete: false,
			client: { rows: {} },
			flags: evidence,
		});
		expect(summary).toContain(
			"| resendRecheck | RESEND_IDENTICAL_ANSWERED | typescript, python | typescript | none | cpp | none | none | python, yaml, json (not reached) |",
		);
		expect(summary).toContain(
			"| diagnosticsFence | STALE_AFTER_BURST | yaml | none | none | none | none | none | cpp, typescript, python, yaml, json (not reached) |",
		);
		expect(summary).toContain("| role | none: pi-lens policy |");
		expect(summary).toContain(
			"Client row: 0 rule(s) decided by the client, 0 judged on the servers' traces.",
		);
		expect(summary).not.toContain("| resendRecheck | none:");
	});

	it("says a budget-cut night is incomplete and names what it did not reach (#6279 F4)", () => {
		// Recurrence: a 30 s budget run printed "1 of 1 servers measured" with
		// complete true and dropped the cut servers from the flag table.
		const cut = evaluation({
			servers,
			notReached: ["json"],
			budgetExhausted: true,
			total: 5,
			visited: 4,
		});
		const summary = renderSummary({
			schema: MATRIX_SCHEMA,
			rules: matrixRules,
			servers,
			...cut,
			client: { rows: {} },
			flags: evidence,
		});
		expect(summary).toContain(
			"4 of 4 servers measured; 4 of 5 fixtures reached",
		);
		expect(summary).toContain(
			"Incomplete: the budget ran out; not reached: json.",
		);
		expect(cut).toEqual({
			complete: false,
			evaluated: {
				measured: 4,
				expected: 4,
				fixtures: { reached: 4, total: 5 },
				budgetExhausted: true,
				notReached: ["json"],
			},
		});
	});

	it("counts servers over servers and fixtures over fixtures (#6279 F15)", () => {
		// Recurrence: `ast-grep ast-grep-baseline typescript cpp` with a 5 s
		// budget printed "1 of 4 servers measured" for 3 servers: the two
		// ast-grep fixtures share one server, and unreached fixtures were
		// counted as servers.
		const one = { "ast-grep": servers.cpp };
		const cut = evaluation({
			servers: one,
			notReached: ["typescript", "cpp"],
			budgetExhausted: true,
			total: 4,
			visited: 2,
		});
		const summary = renderSummary({
			schema: MATRIX_SCHEMA,
			rules: matrixRules,
			servers: one,
			...cut,
			client: { rows: {} },
			flags: [],
		});
		expect(summary).toContain(
			"1 of 1 servers measured; 2 of 4 fixtures reached",
		);
		expect(summary).not.toContain("1 of 4 servers");
	});

	it("prints what each measured flag's probe measures in the step summary (#6279 F16)", () => {
		const summary = renderSummary({
			schema: MATRIX_SCHEMA,
			rules: matrixRules,
			servers,
			evaluated: { measured: 4, expected: 4 },
			client: { rows: {} },
			flags: evidence,
		});
		for (const { flag, measures } of FLAG_RULES)
			if (measures)
				expect(summary, flag).toContain(`- ${flag} measures ${measures}.`);
	});
});

describe("per-flag subjects over real CI records (#6279 F14)", () => {
	// Recurrence: round 2 listed a flag's servers by the whole rule's verdict.
	// silentOnClean said it measures `cleanToClean` and never read it, so
	// ast-grep, zizmor and typos (no clean text sent, cleanToClean null)
	// read conforms, and docker-official (cleanToClean nonempty) read
	// contradicts, in run 49848293687.
	const matrixRules = matrixRulesOf();
	function server(name: string): MatrixServer {
		const rows = wire(name);
		const uri = opened(rows);
		const changes = rows.filter(
			(r) => r.uri === uri && r.method === "textDocument/didChange",
		).length;
		// The driver's sequence: with clean text, v2 is clean and v3 clean again.
		const clean = changes >= 3;
		return {
			status: "measured",
			rows: serverRuleRows(rules, {
				rows,
				uri,
				cleanVersion: clean ? 2 : undefined,
				cleanAgainVersion: clean ? 3 : undefined,
			}),
		};
	}
	const servers = {
		"ast-grep": server("ast-grep-ci-49848293687"),
		zizmor: server("zizmor-1.33.1"),
		typos: server("typos-lsp-0.1.59"),
		"docker-official": server("docker-language-server-0.20.1"),
		// #6175: its clean-to-clean change is silent, a confirmed silence.
		typescript: server("typescript-language-server-5.3.0-clean-to-clean"),
	};
	const evidence = flagEvidence(servers, matrixRules);
	const lists = (flag: string, rule: string) => {
		const found = evidence.find((e) => e.flag === flag)?.rules[rule];
		if (found === undefined || found === "pending")
			throw new Error(`${flag} ${rule}`);
		return found;
	};

	it("reads silentOnClean from cleanToClean: null is not exercised, nonempty conforms", () => {
		const of = lists("silentOnClean", "REPUBLISH_ON_CHANGE");
		for (const id of ["ast-grep", "zizmor", "typos"])
			expect(
				servers[id as keyof typeof servers].rows.REPUBLISH_ON_CHANGE.raw
					?.cleanToClean,
				id,
			).toBe(null);
		expect(of.conforms).toEqual([
			{ server: "docker-official", observed: { cleanToClean: "nonempty" } },
		]);
		expect(of.contradicts.map((e) => e.server)).toEqual(["typescript"]);
		expect(of.contradicts[0].row.raw?.cleanToClean).toBe("silent");
		expect(of.notExercised).toEqual(["ast-grep", "zizmor", "typos"]);
	});

	it("excludes a client-fault row from a subject flag's conforms and contradicts", () => {
		// #6315 F12: a client-attributed cell says nothing about the
		// server's trait, so it counts neither for nor against it.
		const rowFor = (cleanToClean: string): MatrixServer => {
			const base = server("typescript-language-server-5.3.0-clean-to-clean");
			return {
				...base,
				rows: {
					...base.rows,
					REPUBLISH_ON_CHANGE: {
						...base.rows.REPUBLISH_ON_CHANGE,
						raw: {
							...base.rows.REPUBLISH_ON_CHANGE.raw,
							cleanToClean,
						},
						verdict: {
							declared: { path: null, value: null },
							observed: null,
							agreement: "client-fault",
						},
					},
				},
			};
		};
		const evidence = flagEvidence(
			{ silent: rowFor("silent"), nonempty: rowFor("nonempty") },
			matrixRules,
		);
		const of = evidence.find((e) => e.flag === "silentOnClean")?.rules
			.REPUBLISH_ON_CHANGE;
		if (of === undefined || of === "pending") throw new Error("probed");
		expect(of).toMatchObject({
			conforms: [],
			contradicts: [],
			notExercised: ["silent", "nonempty"],
		});
	});

	it("keeps the aggregate verdict on the row while the flag reads its subject", () => {
		expect(
			servers["docker-official"].rows.REPUBLISH_ON_CHANGE.verdict,
		).toMatchObject({
			observed: { silentAfter: [2], cleanToClean: "nonempty" },
			agreement: "contradicts",
		});
		expect(
			servers["ast-grep"].rows.REPUBLISH_ON_CHANGE.verdict?.agreement,
		).toBe("conforms");
	});

	it("reads reopenOnResync from silentAfter: docker's silent v2 contradicts, ast-grep's answered change conforms", () => {
		const of = lists("reopenOnResync", "REPUBLISH_ON_CHANGE");
		expect(of.contradicts.map((e) => e.server)).toEqual([
			"docker-official",
			"typescript",
		]);
		expect(of.contradicts[0].row.raw?.silentAfter).toEqual([2]);
		expect(of.conforms).toContainEqual({
			server: "ast-grep",
			observed: { silentAfter: [] },
		});
		// rust-analyzer's real log: two silences no later answer confirms.
		const rust = server("rust-analyzer-1.100.0");
		expect(rust.rows.REPUBLISH_ON_CHANGE.raw).toMatchObject({
			reason: "malformed pull report, failed pull, or late pull reply",
		});
		const rustOf = flagEvidence({ rust }, matrixRules).find(
			(e) => e.flag === "reopenOnResync",
		)?.rules.REPUBLISH_ON_CHANGE;
		expect(rustOf).toMatchObject({ conforms: [], notExercised: ["rust"] });
	});

	it("reads resendRecheck's answers only once the last change was answered", () => {
		// The real typescript re-send log with the last change's publishes
		// dropped: the re-send's one answer may be that change's late answer.
		const rows = wire("typescript-language-server-5.3.0-resend");
		const lastChange = rows.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 4,
		);
		const resend = rows.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 5,
		);
		const cut = rows.filter(
			(r, i) => !(i > lastChange && i < resend && r.method === PUBLISH_METHOD),
		);
		const row = serverRuleRows(rules, {
			rows: cut,
			uri: opened(cut),
			cleanVersion: 2,
			cleanAgainVersion: 3,
			resendVersion: 5,
		});
		expect(row.RESEND_IDENTICAL_ANSWERED.raw).toMatchObject({
			answers: 1,
			lastAnswered: false,
		});
		const of = flagEvidence(
			{ typescript: { status: "measured", rows: row } },
			matrixRules,
		).find((e) => e.flag === "resendRecheck")?.rules.RESEND_IDENTICAL_ANSWERED;
		expect(of).toMatchObject({ conforms: [], notExercised: ["typescript"] });
	});

	// Recurrence #6574: clangd's declared silence read as a departure, and cue's
	// answer to the text with the finding read as one from its silence on a
	// clean text (run 51670562191 has both).
	it("reads the re-send against the value the server declares", () => {
		const read = FLAG_RULES.find((rule) => rule.flag === "resendRecheck")!
			.subject!.read!;
		const answered = { lastAnswered: true, answers: 1 };
		const silent = { lastAnswered: true, answers: 0 };
		expect(read(silent, "when-forced")).toBe("yes");
		expect(read(answered, "when-forced")).toBe("no");
		expect(read(answered, "silent")).toBeNull();
		expect(read(silent, "rechecks")).toBe("no");
		expect(read({ ...silent, lastAnswered: false }, "when-forced")).toBeNull();
	});

	it("reads a clean-to-clean silence no later answer confirms as not exercised, never a departure", () => {
		// Recurrence: round 3 read rust (run 49848293687) and expert (run
		// 49894678963) as departing silentOnClean from a silence nothing
		// later confirmed, while reopenOnResync read the same silence as not
		// exercised. A silence departs only once a later change is answered.
		const rustRows = wire("rust-analyzer-0.3.3154-standalone");
		const expertRows = wire("expert-0.2.6");
		const unconfirmed = {
			rust: {
				status: "measured",
				rows: serverRuleRows(rules, {
					rows: rustRows,
					uri: opened(rustRows),
					cleanVersion: 2,
					cleanAgainVersion: 3,
				}),
			},
			expert: {
				status: "measured",
				rows: serverRuleRows(rules, {
					rows: expertRows,
					uri: opened(expertRows),
					cleanVersion: 2,
					cleanAgainVersion: 3,
					resendVersion: 5,
				}),
			},
		};
		for (const [id, srv] of Object.entries(unconfirmed))
			expect(srv.rows.REPUBLISH_ON_CHANGE.raw, id).toMatchObject(
				id === "rust"
					? { reason: "malformed pull report, failed pull, or late pull reply" }
					: { silentAfter: [], cleanToClean: "unconfirmed" },
			);
		const evidence = flagEvidence(unconfirmed, matrixRules);
		for (const flag of ["silentOnClean", "reopenOnResync"]) {
			const of = evidence.find((e) => e.flag === flag)?.rules
				.REPUBLISH_ON_CHANGE;
			expect(of, flag).toMatchObject({
				conforms: [],
				contradicts: [],
				notExercised: ["rust", "expert"],
			});
		}
	});

	it("gives every flag that measures something a subject read naming its field", () => {
		for (const { flag, measures, subject } of FLAG_RULES) {
			if (!measures) continue;
			expect(subject?.field, flag).toBeTruthy();
			expect(measures, flag).toContain(`\`${subject?.field}\``);
		}
	});
});

describe("the seven slice-2 probes over real wire logs (#6279 slice 2)", () => {
	// Recurrence: before slice 2 these seven rules read `pending` on every
	// server, and their flags (seedFirstPush, rescansOnSave, the fence, the
	// progress pair and the vendor notices) read `not exercised` or borrowed
	// another rule's verdict. Each row below is read off a real server's log;
	// the PR body diffs every cell against the wire by hand.
	const matrixRules = matrixRulesOf();
	/** A server as the driver writes it: its row, flags and flag values. */
	function server(name: string, id: string): MatrixServer {
		const rows = wire(name);
		const uri = opened(rows);
		const changes = rows.filter(
			(r) => r.uri === uri && r.method === "textDocument/didChange",
		).length;
		// The CI fsautocomplete log predates the slice-2 sequence.
		const sequence = name.startsWith("fsautocomplete-ci")
			? { cleanVersion: 2, cleanAgainVersion: 3 }
			: changes >= 5
				? withCleanSequence()
				: probeSequence({ seed: "seed", edit: "+" });
		const info = LSP_SERVERS.find((s) => s.id === id);
		const strategy = SERVER_DIAGNOSTIC_STRATEGIES[id];
		const flags = serverFlags(info, strategy);
		const values = { ...strategy, ...info } as Record<string, unknown>;
		return {
			status: "measured",
			flags,
			flagValues: Object.fromEntries(flags.map((f) => [f, values[f]])),
			rows: serverRuleRows(rules, { rows, uri, ...sequence }),
		};
	}
	const servers = {
		typescript: server("typescript-language-server-5.3.0-6279s2", "typescript"),
		yaml: server("yaml-language-server-2.0.0-6279s2", "yaml"),
		cpp: server("clangd-22.1.0-6279s2", "cpp"),
		marksman: server("marksman-2026-02-08-6279s2", "marksman"),
		lua: server("sumneko-lua-3.18.2-dev-6279s2", "lua"),
		rust: server("rust-analyzer-1.99.1-6279s2", "rust"),
		opengrep: server("opengrep-2.2.0-6279s2", "opengrep"),
		zizmor: server("zizmor-1.33.1-6279s2", "zizmor"),
		fallow: server("fallow-3.37.0-6279s2", "fallow"),
		fsharp: server("fsautocomplete-ci-49848293687", "fsharp"),
	};
	type Id = keyof typeof servers;
	const row = (id: Id, rule: string) => servers[id].rows[rule];
	const evidence = flagEvidence(servers, matrixRules);
	const lists = (flag: string, rule: string) => {
		const found = evidence.find((e) => e.flag === flag)?.rules[rule];
		if (found === undefined || found === "pending")
			throw new Error(`${flag} ${rule}`);
		return {
			conforms: found.conforms.map((e) => e.server),
			contradicts: found.contradicts.map((e) => e.server),
			policyUnmet: found.policyUnmet.map((e) => e.server),
			notDeclared: found.notDeclared,
			notExercised: found.notExercised,
		};
	};

	/** A CI log of this slice's sequence, read as the driver reads it. */
	const ciRows = (name: string) => {
		const rows = wire(name);
		return serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});
	};

	/** Rows read as the driver reads them, with this slice's sequence. */
	const ruleRows = (rows: WireRow[]) =>
		serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});

	it("reads lua's first answer as provisional: [2,0] then [2,0],[4,0] two ms later", () => {
		expect(row("lua", "FIRST_PUBLISH")).toMatchObject({
			cell: "no",
			raw: { answers: 2, first: 1, settled: 2, firstIsAnswer: false },
		});
		for (const id of ["typescript", "yaml", "cpp", "marksman"] as const)
			expect(row(id, "FIRST_PUBLISH").raw, id).toMatchObject({
				first: 1,
				seedAgain: 1,
				firstIsAnswer: true,
			});
		// lua carries seedFirstPush: its own wire departs from it.
		expect(lists("seedFirstPush", "FIRST_PUBLISH")).toMatchObject({
			conforms: expect.arrayContaining(["zizmor", "fallow"]),
			policyUnmet: ["lua"],
		});
	});

	it("reads a stale burst answer as departing when the clean change sent alone was answered cleanly: lua's log without row 11 (r3 V3)", () => {
		// Recurrence: review r2 V3. STALE's only departure had no test once
		// lua read inconclusive. Without row 11 (v2's stamped [4,0], t6273),
		// lua's clean change sent alone is answered only by the version-less
		// [], so the burst's stamped [4,0] at v7 is the burst's doing.
		const rows = wire("sumneko-lua-3.18.2-dev-6279s2");
		expect(rows[11]).toMatchObject({ t: 6273, version: 2, ranges: [[4, 0]] });
		const without = rows.filter((_, i) => i !== 11);
		expect(ruleRows(without).STALE_AFTER_BURST).toMatchObject({
			cell: "no",
			raw: { stamped: true, stale: 1, cleanAlone: 0 },
		});
	});

	it("never compares a non-empty first with the seed-again count: the edit's comment is a finding on docker", () => {
		// Recurrence: the first draft read docker as departing. Its seed
		// answer is [5,5]; the seed plus a comment answers [5,5],[7,0], the
		// comment line itself flagged (tool-smoke run 49848293687, v4).
		const rows = wire("dockerfile-ci-49848293687");
		const row = classifyFirstPublish(rows, {
			uri: opened(rows),
			resendVersion: 5,
		});
		expect(row).toMatchObject({
			cell: "yes",
			raw: { first: 1, seedAgain: 2, firstIsAnswer: true },
		});
	});

	it("reads php's empty first publish, followed 500 ms later by its findings, as provisional", () => {
		// tool-smoke run 49894678963: [] at t244, then [5,22],[3,15] at t747,
		// both before the first change.
		const rows = wire("php-ci-49894678963");
		expect(
			classifyFirstPublish(rows, { uri: opened(rows), resendVersion: 5 }),
		).toMatchObject({
			cell: "no",
			raw: { answers: 2, first: 0, settled: 2, firstIsAnswer: false },
		});
	});

	it("reads an empty first publish alone against the seed-again answer: php's log without its t747 findings (review r1 F8)", () => {
		// Recurrence: the clause that measures `emptyFirstPublish` had no red.
		// php's real log with its second answer to didOpen removed leaves the
		// empty [] alone; the seed-again change was answered with findings,
		// so the empty first was not the answer.
		const rows = wire("php-ci-49894678963").filter(
			(r) => !(r.method === PUBLISH_METHOD && r.t === 747),
		);
		expect(
			classifyFirstPublish(rows, { uri: opened(rows), resendVersion: 5 }),
		).toMatchObject({
			cell: "no",
			raw: { answers: 1, first: 0, firstIsAnswer: false },
		});
	});

	it("counts only the answers before the next change: FSAC's v0 stamp after the change is PUBLISH_VERSION's", () => {
		// #6222 E: four [247,10] answers to didOpen v0, then an empty set
		// stamped v0 in the millisecond after didChange v1.
		const rows = wire("fsautocomplete-0.87.0-E");
		expect(
			classifyFirstPublish(rows, { uri: opened(rows), resendVersion: 5 }),
		).toMatchObject({
			cell: "yes",
			raw: { answers: 4, first: 1, settled: 1, firstIsAnswer: true },
		});
	});

	it("reads lua's stale-shaped v7 answer as inconclusive: the clean change sent alone got it too, and a server that stamps none by its own window", () => {
		// Recurrence: review r1 F2. lua answers the clean text with the seed's
		// [4,0] stamped with the clean version, then [] version-less, whether
		// the clean change is sent alone (v2) or in the burst (v7): the burst
		// is not the cause, so the cell cannot read contradicts.
		for (const rows of [servers.lua.rows, ciRows("sumneko-lua-ci-49952482867")])
			expect(rows.STALE_AFTER_BURST).toMatchObject({
				cell: "inconclusive",
				raw: { stamped: true, stale: 1, clean: 0, cleanAlone: 1 },
			});
		for (const id of ["typescript", "yaml", "marksman"] as const)
			expect(row(id, "STALE_AFTER_BURST").raw, id).toMatchObject({
				stamped: false,
				stale: 0,
				fence: { stale: 0, replyOrder: "reply-first" },
			});
		expect(row("cpp", "STALE_AFTER_BURST").raw).toMatchObject({
			stamped: true,
			fence: { replyOrder: "publish-first" },
		});
		// The fence is measured only where no version is stamped: yaml, its
		// carrier, holds; lua and clangd stamp versions.
		const fence = lists("diagnosticsFence", "STALE_AFTER_BURST");
		expect(fence.conforms).toEqual(["typescript", "yaml", "marksman"]);
		expect(fence.notExercised).toEqual(
			expect.arrayContaining(["cpp", "lua", "rust"]),
		);
	});

	it("reads docker's in-order answer to the older change as fence work, not a stale stamp (run 49940379817)", () => {
		// Recurrence: the first CI night read six servers that stamp no
		// version as departing. docker answers v6 (seed) with [5,5], then v7
		// (clean) with [], both in v7's window: the rule's "stamped as the
		// newer version" cannot happen, and the window settles clean.
		const rows = wire("dockerfile-ci-49940379817");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});
		expect(row.STALE_AFTER_BURST).toMatchObject({
			cell: "yes",
			raw: {
				stamped: false,
				answers: 2,
				stale: 0,
				fence: { stale: 1, replyOrder: "publish-first" },
			},
		});
		// The fence still reads the older answer the client would drop.
		const fence = flagEvidence(
			{ docker: { status: "measured", rows: row } },
			matrixRules,
		).find((e) => e.flag === "diagnosticsFence")?.rules.STALE_AFTER_BURST;
		if (fence === undefined || fence === "pending") throw new Error("probed");
		expect(fence.contradicts.map((e) => e.server)).toEqual(["docker"]);
		expect(row.STALE_AFTER_BURST.raw?.fence).toMatchObject({ holds: false });
	});

	/** Where each CI log lands in the diagnosticsFence lists. */
	const fenceLists = (logs: Record<string, string>) => {
		const servers = Object.fromEntries(
			Object.entries(logs).map(([id, name]) => [
				id,
				{ status: "measured" as const, rows: ciRows(name) },
			]),
		);
		const fence = flagEvidence(servers, matrixRules).find(
			(e) => e.flag === "diagnosticsFence",
		)?.rules.STALE_AFTER_BURST;
		if (fence === undefined || fence === "pending") throw new Error("probed");
		return {
			conforms: fence.conforms.map((e) => e.server),
			contradicts: fence.contradicts.map((e) => e.server),
			notExercised: fence.notExercised,
		};
	};

	it("reads no fence where the burst cell has no seed start or no clean answer: expert and gleam (run 49952482867)", () => {
		// Recurrence: review r1 F4 (CodeRabbit FV0Hj). With no seed start to
		// tell the texts apart by, every publish reads fresh, so expert's
		// reply-first order read as a fence that holds; one seed publish
		// planted before the reply would have flipped it to contradicts.
		// gleam's record has no fence answer at all.
		for (const name of ["expert-ci-49952482867", "gleam-ci-49952482867"])
			expect(ciRows(name).STALE_AFTER_BURST.raw?.fence, name).toMatchObject({
				holds: null,
			});
		expect(
			fenceLists({
				expert: "expert-ci-49952482867",
				gleam: "gleam-ci-49952482867",
			}),
		).toEqual({
			conforms: [],
			contradicts: [],
			notExercised: ["expert", "gleam"],
		});
	});

	it("reads the fence as broken when a stale publish follows the reply: prisma and tinymist (run 49952482867)", () => {
		// Recurrence: review r1 (CodeRabbit FV0HZ). prisma answers the
		// documentSymbol request, then publishes the seed's [15,2], then [];
		// tinymist the reply, [5,1], then []. A fence released by the reply
		// lets the older analysis through (client.ts armDiagnosticsFence
		// names the case), so neither can read as a fence that holds.
		for (const name of ["prisma-ci-49952482867", "tinymist-ci-49952482867"])
			expect(ciRows(name).STALE_AFTER_BURST.raw?.fence, name).toMatchObject({
				replyOrder: "reply-first",
				holds: false,
			});
		expect(
			fenceLists({
				prisma: "prisma-ci-49952482867",
				tinymist: "tinymist-ci-49952482867",
			}).conforms,
		).toEqual([]);
	});

	it("reads the fence by what it would drop: zls's stale answer before the reply, its fresh one after (run 49940379817)", () => {
		// Recurrence: review r1 (CodeRabbit) on the first fence reading, which
		// counted stale publishes. zls publishes [2,10] (the seed's), then the
		// documentSymbol reply, then [] (the clean text's): a reply-first fence
		// drops only the stale one, though the first publish came before the
		// reply. docker's fresh [] came before its reply, so the fence would
		// drop its only fresh answer.
		const rows = wire("zls-ci-49940379817");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});
		expect(row.STALE_AFTER_BURST.raw?.fence).toEqual({
			stale: 1,
			replyOrder: "publish-first",
			holds: true,
		});
		const fence = flagEvidence(
			{ zig: { status: "measured", rows: row } },
			matrixRules,
		).find((e) => e.flag === "diagnosticsFence")?.rules.STALE_AFTER_BURST;
		if (fence === undefined || fence === "pending") throw new Error("probed");
		expect(fence.conforms.map((e) => e.server)).toEqual(["zig"]);
	});

	it("cuts the burst's answers and each notice's stamps at the next change: FSAC stamps v8's answer as v7 (run 49952482867)", () => {
		// Recurrence: review r1 F1. The burst window is clean ([] stamped v7);
		// FSAC then stamps the save-order change's answer [4,21] as v7 four
		// times after v8 is sent. Read uncut, STALE read those as stale answers
		// to the burst and DOCUMENT_ANALYZED as late after v7's notice.
		const row = ciRows("fsautocomplete-ci-49952482867");
		expect.soft(row.STALE_AFTER_BURST).toMatchObject({
			cell: "yes",
			raw: { stamped: true, answers: 2, stale: 0 },
		});
		expect.soft(row.DOCUMENT_ANALYZED).toMatchObject({
			cell: "yes",
			raw: { analyzed: { lateAfterNotice: [] } },
		});
	});

	it("reads expert's same-start duplicate after the change-and-save as inconclusive, not an order departure (runs 49940379817, 49952482867)", () => {
		// Recurrence: review r1 F3. The bare save of seed+comment got [3,4];
		// the ranged change to the same text with a save in one tick got [3,4]
		// then [3,4],[3,4] 12 ms later. A save handled first would apply the
		// range to the wrong text, giving other starts, not one start twice.
		for (const name of ["expert-ci-49940379817", "expert-ci-49952482867"])
			expect(ciRows(name).SAVE_AFTER_CHANGE_ORDER, name).toMatchObject({
				cell: "inconclusive",
				raw: {
					expected: 1,
					settled: 2,
					sameSet: null,
					sameStarts: true,
				},
			});
	});

	it("reads a save rescan as a publish the save added, and a change answered only on save as departing", () => {
		expect(row("zizmor", "SAVE_CHANGES_ANSWER").raw).toMatchObject({
			changeAnswered: true,
			savePublishes: 1,
			saveText: true,
		});
		for (const id of ["opengrep", "fallow"] as const)
			expect(row(id, "SAVE_CHANGES_ANSWER").raw, id).toMatchObject({
				changeAnswered: false,
				savePublishes: 1,
			});
		// rust pulls: a change it does not publish for is no departure.
		expect(row("rust", "SAVE_CHANGES_ANSWER")).toMatchObject({
			cell: "inconclusive",
			raw: { changeAnswered: null },
		});
		expect(lists("rescansOnSave", "SAVE_CHANGES_ANSWER")).toMatchObject({
			policyUnmet: ["zizmor"],
			notExercised: expect.arrayContaining(["opengrep", "fallow", "rust"]),
		});
		expect(lists("changeAnsweredOnSave", "SAVE_CHANGES_ANSWER")).toMatchObject({
			policyUnmet: ["opengrep", "fallow"],
		});
	});

	it("reads a save silence nothing later confirms as inconclusive, never yes", () => {
		// typos' slice-2 log taken before the driver sent the confirm change:
		// v3 answered at t20042, the bare save at t26047, then nothing.
		const rows = wire("typos-lsp-0.1.59-6279s2-unconfirmed");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...probeSequence({ seed: "seed", edit: "+" }),
		});
		expect(row.SAVE_CHANGES_ANSWER).toMatchObject({
			cell: "inconclusive",
			raw: { changeAnswered: true, savePublishes: 0, confirmed: false },
		});
		const of = flagEvidence(
			{ typos: { status: "measured", rows: row } },
			matrixRules,
		).find((e) => e.flag === "rescansOnSave")?.rules.SAVE_CHANGES_ANSWER;
		expect(of).toMatchObject({ conforms: [], notExercised: ["typos"] });
	});

	it("reads the ranged change and same-tick save by the server's declaration (#6279 F20: not-declared passes through)", () => {
		for (const id of ["cpp", "lua", "rust"] as const)
			expect(row(id, "SAVE_AFTER_CHANGE_ORDER").raw, id).toMatchObject({
				sameSet: true,
			});
		// marksman takes full sync: no ranged change was sent.
		expect(row("marksman", "SAVE_AFTER_CHANGE_ORDER").cell).toBe("n/a");
		// typescript and yaml declare no save: the rule is n/a, never a
		// sameSet answer, and the flag lists them as not exercised (#6247 night 2).
		const order = lists("didSaveOvertakesChange", "SAVE_AFTER_CHANGE_ORDER");
		expect(order.notDeclared).toEqual([]);
		expect(order.conforms).toEqual(["cpp", "lua", "rust"]);
		for (const id of ["typescript", "yaml"] as const)
			expect(row(id, "SAVE_AFTER_CHANGE_ORDER"), id).toMatchObject({
				cell: "n/a",
				raw: { reason: "server declared textDocumentSync.save none" },
			});
	});

	it("reads the vendor notices: opengrep's rulesRefreshed and fsautocomplete's documentAnalyzed", () => {
		expect(row("opengrep", "RULES_REFRESHED")).toMatchObject({
			cell: "yes",
			raw: { notice: { findingsBefore: 0, after: 2 } },
		});
		expect(row("fsharp", "DOCUMENT_ANALYZED")).toMatchObject({
			cell: "yes",
			raw: { analyzed: { notices: 4, lateAfterNotice: [] } },
		});
		expect(lists("emptyUntilRefreshed", "RULES_REFRESHED").conforms).toEqual([
			"opengrep",
		]);
		expect(lists("emptyUntilAnalyzed", "DOCUMENT_ANALYZED").conforms).toEqual([
			"fsharp",
		]);
		expect(row("cpp", "RULES_REFRESHED").cell).toBe("n/a");
	});

	it("reads a vendor notice with nothing judged as inconclusive, never yes (real logs, one field or row class removed)", () => {
		// Recurrence: review r1 F6 and C4 (CodeRabbit FUdyG, FUdyT). Each case
		// is a committed real log with one thing taken away, the shapes no
		// night has shown yet: a notice without a version, notices with no
		// publish, progress that never ends or ends under another kind, and
		// opengrep's notice with no publish. Each read yes (or conforms).
		const fsharp = wire("fsautocomplete-ci-49848293687");
		const noVersion = fsharp.map((r) => {
			if (r.method !== "fsharp/documentAnalyzed") return r;
			const { version: _dropped, ...rest } = r;
			return rest;
		});
		const noPublish = fsharp.filter((r) => r.method !== PUBLISH_METHOD);
		for (const [label, rows] of [
			["no version", noVersion],
			["no publish", noPublish],
		] as const)
			expect
				.soft(classifyDocumentAnalyzed(rows, { uri: opened(rows) }).cell, label)
				.toBe("inconclusive");
		// r3 V1: and the emptyUntilAnalyzed subject reads nothing from them.
		for (const rows of [noVersion, noPublish]) {
			const analyzed = flagEvidence(
				{ fsharp: { status: "measured", rows: ruleRows(rows) } },
				matrixRules,
			).find((e) => e.flag === "emptyUntilAnalyzed")?.rules.DOCUMENT_ANALYZED;
			if (analyzed === undefined || analyzed === "pending")
				throw new Error("probed");
			expect.soft(analyzed.conforms).toEqual([]);
		}
		const rust = wire("rust-analyzer-ci-49952482867");
		const noEnd = rust.filter((r) => r.progress?.kind !== "end");
		const otherKind = rust.map((r) =>
			r.progress?.kind === "end"
				? { ...r, progress: { ...r.progress, kind: "done" } }
				: r,
		);
		for (const [label, rows] of [
			["no end", noEnd],
			["end renamed", otherKind],
		] as const)
			expect
				.soft(classifyWorkDoneProgress(rows, { uri: opened(rows) }).cell, label)
				.toBe("inconclusive");
		const opengrep = wire("opengrep-ci-49952482867").filter(
			(r) => r.method !== PUBLISH_METHOD,
		);
		const silent = ruleRows(opengrep);
		expect.soft(silent.RULES_REFRESHED.cell).toBe("inconclusive");
		const notice = flagEvidence(
			{ opengrep: { status: "measured", rows: silent } },
			matrixRules,
		).find((e) => e.flag === "emptyUntilRefreshed")?.rules.RULES_REFRESHED;
		if (notice === undefined || notice === "pending") throw new Error("probed");
		expect.soft(notice.conforms).toEqual([]);
		// The same logs whole still read yes.
		expect(ruleRows(rust).WORKDONE_PROGRESS_READY.cell).toBe("yes");
		expect(ruleRows(wire("opengrep-ci-49952482867")).RULES_REFRESHED.cell).toBe(
			"yes",
		);
	});

	it("pairs each progress begin with the end that follows it: rust-analyzer reuses its flycheck token (r3 V2)", () => {
		// Recurrence: review r2 V2. rust-analyzer begins and ends
		// `rust-analyzer/flycheck/0` three times (run 49952482867). With the
		// last end removed (t50168), a flycheck still running at didClose, an
		// end from an earlier cycle of the same token counted for the last
		// begin, and the log read cycles 3.
		const rows = wire("rust-analyzer-ci-49952482867");
		const lastEnd = rows
			.filter(
				(r) =>
					r.progress?.token === "rust-analyzer/flycheck/0" &&
					r.progress.kind === "end",
			)
			.at(-1);
		expect(lastEnd?.t).toBe(50168);
		const running = rows.filter((r) => r !== lastEnd);
		expect(
			classifyWorkDoneProgress(running, { uri: opened(rows) }).raw,
		).toMatchObject({ cycles: 2 });
		expect(
			classifyWorkDoneProgress(rows, { uri: opened(rows) }).raw,
		).toMatchObject({ cycles: 3 });
	});

	it("reads rust-analyzer's flycheck progress bracketing its publishes", () => {
		expect(row("rust", "WORKDONE_PROGRESS_READY")).toMatchObject({
			cell: "yes",
			raw: { cycles: 3, late: [], early: 0 },
		});
		expect(
			lists("workDoneProgress", "WORKDONE_PROGRESS_READY").conforms,
		).toEqual(["rust"]);
		expect(
			lists("progressBeginGraceMs", "WORKDONE_PROGRESS_READY").conforms,
		).toEqual(["rust"]);
	});

	it("judges marksman's latest answer against its own quiet window, and no server without one", () => {
		const latency = servers.marksman.rows.REPUBLISH_ON_CHANGE.raw
			?.answerLatencyMs as number;
		// The wire: v2 sent t6656, answered t6868; v3 silent; v4 sent t18667,
		// answered t18875. The latest answer is v2's, 212 ms.
		expect(latency).toBe(212);
		// opengrep answers no change before a save: nothing to time.
		expect(
			servers.opengrep.rows.REPUBLISH_ON_CHANGE.raw?.answerLatencyMs,
		).toBeNull();
		const quiet = lists("silentQuietWindowMs", "REPUBLISH_ON_CHANGE");
		expect(quiet.conforms).toEqual(["marksman"]);
		// With a window under the measured latency the same row departs.
		const tight = flagEvidence(
			{
				marksman: {
					...servers.marksman,
					flagValues: { silentQuietWindowMs: latency - 1 },
				},
			},
			matrixRules,
		).find((e) => e.flag === "silentQuietWindowMs")?.rules.REPUBLISH_ON_CHANGE;
		expect(tight).toMatchObject({ conforms: [] });
		if (tight === undefined || tight === "pending") throw new Error("probed");
		expect(
			[...tight.contradicts, ...tight.policyUnmet].map((e) => e.server),
		).toEqual(["marksman"]);
	});

	it("keeps a save rescan stamped with the re-sent version out of the re-send's answers", () => {
		// rust-analyzer stamps its save-time flycheck publish v5, the re-send's
		// version; that publish answers the save, not the re-send.
		const rows = wire("rust-analyzer-1.99.1-6279s2");
		const resend = rows.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 5,
		);
		const save = rows.findIndex((r) => r.method === "textDocument/didSave");
		expect(
			rows.some(
				(r, i) => i > save && r.method === PUBLISH_METHOD && r.version === 5,
			),
		).toBe(true);
		expect(
			rows.some(
				(r, i) => i > resend && i < save && r.method === PUBLISH_METHOD,
			),
		).toBe(false);
		expect(row("rust", "RESEND_IDENTICAL_ANSWERED").raw).toMatchObject({
			reason: "malformed pull report, failed pull, or late pull reply",
		});
		// The legacy capture has no resend pull. The push-only reading still excludes the save rescan.
		expect(
			classifyResendIdentical(rows, {
				uri: rows.find((r) => r.method === "textDocument/didOpen")!.uri!,
				capabilities: { textDocumentSync: 2 },
				resendVersion: 5,
			}).raw?.answers,
		).toBe(0);
	});

	it("maps every rule with a probe to that probe, and says what it measures", () => {
		for (const rule of SPEC_RULES) {
			const declared = DECLARED[rule.id as keyof typeof DECLARED];
			if (declared === undefined) continue;
			expect(declared.measures, rule.id).toMatch(/\S/);
		}
		for (const id of [
			"FIRST_PUBLISH",
			"STALE_AFTER_BURST",
			"SAVE_CHANGES_ANSWER",
			"SAVE_AFTER_CHANGE_ORDER",
			"RULES_REFRESHED",
			"DOCUMENT_ANALYZED",
			"WORKDONE_PROGRESS_READY",
		]) {
			expect(ruleProbeKey(id as (typeof RULE_IDS)[number]), id).not.toBe(
				"pending",
			);
			expect(
				PROBES[ruleProbeKey(id as (typeof RULE_IDS)[number])],
				id,
			).toBeTypeOf("function");
			expect(DECLARED[id as keyof typeof DECLARED], id).toBeDefined();
		}
	});
});

describe("flag subjects read nothing from a cell that judged nothing (#6279 slice 2 r3)", () => {
	// Recurrence: three review rounds on one shape (defect shape 97). A flag
	// subject read yes or no from a rule cell that could not judge: r1 the
	// fence and the rules notice, r2 expert's same-start duplicate
	// (didSaveOvertakesChange contradicts on an inconclusive SAVE_ORDER cell)
	// and documentAnalyzed with nothing judged, r3 the boolSubject mutant on
	// FIRST_PUBLISH's `{reason}` rows (expert, cmake).
	const fixtures = path.join(__dirname, "../fixtures/lsp-conformance");
	/**
	 * The known reads of a narrower field than their cell gates, keyed to the
	 * exact hit (flag, rule, cell->value, log): any other read by the same
	 * subjects on a cell that judged nothing is a hit (verify r3 W1).
	 */
	const LATENCY =
		"reads the latency of the changes that were answered; another change left unconfirmed makes the cell inconclusive, not the latency";
	const ALLOWLIST: Record<string, string> = {
		"silentQuietWindowMs REPUBLISH_ON_CHANGE inconclusive->yes fsautocomplete-0.87.0-A.jsonl":
			LATENCY,
		"silentQuietWindowMs REPUBLISH_ON_CHANGE inconclusive->yes fsautocomplete-0.87.0-H.jsonl":
			LATENCY,
		"changeAnsweredOnSave SAVE_CHANGES_ANSWER inconclusive->yes typos-lsp-0.1.59-6279s2-unconfirmed.jsonl":
			"reads whether the change was answered before the save; that holds whether or not a later send confirms the save",
	};
	/** Every subject that reads yes or no on a cell that judged nothing. */
	function census(flagRules: FlagRules[]): string[] {
		const hits = new Set<string>();
		const logs = fs.readdirSync(fixtures).filter((f) => f.endsWith(".jsonl"));
		expect(logs.length).toBeGreaterThan(40);
		for (const name of logs) {
			const rows = wire(name.replace(/\.jsonl$/, ""));
			const uri = rows.find(
				(r) => r.dir === "send" && r.method === "textDocument/didOpen",
			)?.uri;
			if (uri === undefined) continue;
			const burst = rows.some(
				(r) =>
					r.uri === uri &&
					r.method === "textDocument/didChange" &&
					r.version === 7,
			);
			// #6279 slice 3: the watched-files step's document, where the log
			// has one, so the watch flags' subjects are read too.
			const watchedUri = rows.find(
				(r) =>
					r.method === "textDocument/didOpen" &&
					r.uri?.includes("watched-probe-"),
			)?.uri;
			const ruleRows = serverRuleRows(rules, {
				rows,
				uri,
				watchedUri,
				...(burst
					? withCleanSequence()
					: probeSequence({ seed: "seed", edit: "+" })),
			});
			for (const { flag, rules: ids, subject } of flagRules) {
				if (!subject) continue;
				for (const id of ids) {
					const row = ruleRows[id];
					if (!row?.raw || ["yes", "no", "n/a"].includes(row.cell)) continue;
					// The widest window a carrier could hold, so a latency read is reached.
					const value = subject.read(row.raw, Number.MAX_SAFE_INTEGER);
					if (value === "yes" || value === "no")
						hits.add([flag, id, `${row.cell}->${value}`, name].join(" "));
				}
			}
		}
		return [...hits];
	}

	it("finds no subject reading a cell that judged nothing, over every committed log", () => {
		const hits = census(FLAG_RULES);
		expect(hits.filter((hit) => ALLOWLIST[hit] === undefined)).toEqual([]);
		// Every entry is still a real hit: a stale entry goes.
		for (const [hit, reason] of Object.entries(ALLOWLIST)) {
			expect(hits, hit).toContain(hit);
			expect(reason.length, hit).toBeGreaterThan(40);
		}
	});

	it("reds on a planted subject that reads an inconclusive cell", () => {
		const planted: FlagRules = {
			flag: "plantedReadsAnything",
			rules: ["SAVE_AFTER_CHANGE_ORDER"],
			subject: {
				field: "answers",
				read: (raw) => (typeof raw.answers === "number" ? "yes" : null),
			},
		};
		expect(
			census([planted]).some((hit) =>
				hit.startsWith(
					"plantedReadsAnything SAVE_AFTER_CHANGE_ORDER inconclusive->yes",
				),
			),
		).toBe(true);
	});

	it("keeps expert out of didSaveOvertakesChange's departures (runs 49940379817, 49952482867)", () => {
		const matrixRules = matrixRulesOf();
		for (const name of ["expert-ci-49940379817", "expert-ci-49952482867"]) {
			const rows = wire(name);
			const row = serverRuleRows(rules, {
				rows,
				uri: opened(rows),
				...withCleanSequence(),
			});
			const lists = flagEvidence(
				{ expert: { status: "measured", rows: row } },
				matrixRules,
			).find((e) => e.flag === "didSaveOvertakesChange")?.rules
				.SAVE_AFTER_CHANGE_ORDER;
			if (lists === undefined || lists === "pending") throw new Error("probed");
			expect(lists.contradicts, name).toEqual([]);
			expect(lists.notExercised, name).toEqual(["expert"]);
		}
	});
});

describe("the slice-3 probes over real wire logs (#6279 slice 3)", () => {
	// Recurrence: before slice 3, WATCHED_FILES_NOTICE (the last rule a
	// server-traits flag names), the five client obligations, CANCEL_REQUEST,
	// the pull family and POSITION_ENCODING read `pending` on every server:
	// skipUnopenedCreatedWatch and echoesOwnNotice had no evidence, and the
	// client row judged nothing. Each case reads a real log of the slice-3
	// driver (`*-6279s3.jsonl`); a `no` that no installed server produced is
	// pinned on a real log with one row changed, and the title says which.
	const { server: serverSide, client: clientSide } = splitRules(
		SPEC_RULES as readonly SpecRule[],
	);
	const docOf = (rows: WireRow[], part: string) =>
		rows.find(
			(r) => r.method === "textDocument/didOpen" && r.uri?.includes(part),
		)?.uri;
	function inputOf(rows: WireRow[]) {
		const uri = opened(rows);
		const changes = rows.filter(
			(r) => r.uri === uri && r.method === "textDocument/didChange",
		).length;
		return {
			rows,
			uri,
			...(changes >= 5
				? withCleanSequence()
				: probeSequence({ seed: "seed", edit: "+" })),
			watchedUri: docOf(rows, "watched-probe-"),
			clientUri: docOf(rows, "client-probe-"),
		};
	}
	const serverRow = (rows: WireRow[]) =>
		serverRuleRows(serverSide, inputOf(rows));
	const clientCellsOf = (rows: WireRow[]) =>
		clientRuleCells(clientSide, inputOf(rows));
	const PUBLISH_ON = (uri: string | undefined) => (r: WireRow) =>
		r.dir === "recv" && r.method === PUBLISH_METHOD && r.uri === uri;
	const event = (type: number) => (r: WireRow) =>
		r.method === "workspace/didChangeWatchedFiles" &&
		r.dir === "send" &&
		(r.watched ?? []).some(
			(c) => c.type === type && c.uri?.includes("watched-probe-"),
		);

	describe("WATCHED_FILES_NOTICE", () => {
		it("reads ast-grep and fallow, which registered a watcher, as answering an open after a Created event, with no echo", () => {
			for (const name of ["ast-grep-6279s3", "fallow-6279s3"]) {
				const row = serverRow(wire(name)).WATCHED_FILES_NOTICE;
				expect(row.cell, name).toBe("yes");
				expect(row.raw, name).toMatchObject({
					registered: true,
					createdOpen: "answered",
					echo: false,
				});
				expect(row.verdict, name).toMatchObject({
					declared: {
						path: "client/registerCapability workspace/didChangeWatchedFiles",
						value: true,
					},
					agreement: "conforms",
				});
			}
		});

		it("reads rust-analyzer's silent watched document as not exercised: it pulls, so a push silence measures nothing", () => {
			const rows = wire("rust-analyzer-1.100.0-6279s3");
			// The step ran: the Created event, the open and the Changed event.
			expect(rows.some(event(1)) && rows.some(event(2))).toBe(true);
			const row = serverRow(rows).WATCHED_FILES_NOTICE;
			expect(row.cell).toBe("inconclusive");
			expect(row.raw).toMatchObject({
				registered: true,
				createdOpen: null,
				before: 0,
				after: 0,
			});
			expect(row.verdict?.agreement).toBe("not-exercised");
		});

		it("reads kotlin, skipUnopenedCreatedWatch's carrier, as silencing an open after a Created event, with no watcher registered (run 50003647855)", () => {
			const row = serverRow(wire("kotlin-ci-50003647855")).WATCHED_FILES_NOTICE;
			expect(row).toMatchObject({
				cell: "no",
				raw: { registered: false, createdOpen: "silent", before: 0, after: 0 },
				verdict: { declared: { value: false }, agreement: "not-declared" },
			});
			// The control: kotlin answered the probed document's open in the span.
			expect(row.raw?.controlMs).toBeGreaterThan(0);
		});

		it("reads terraform-ls, which registered a watcher, as silencing an open after a Created event (run 50003647855)", () => {
			const rows = wire("terraform-ci-50003647855");
			// The step ran, and the server answered the probed open in 11 ms.
			expect(rows.some(event(1)) && rows.some(event(2))).toBe(true);
			expect(serverRow(rows).WATCHED_FILES_NOTICE).toMatchObject({
				cell: "no",
				raw: { registered: true, createdOpen: "silent", controlMs: 11 },
				verdict: { agreement: "contradicts" },
			});
		});

		it("reads a server that got no watched step as n/a, and records that it registered no watcher", () => {
			const row = serverRow(
				wire("typescript-language-server-5.3.0-6279s3"),
			).WATCHED_FILES_NOTICE;
			expect(row).toMatchObject({
				cell: "n/a",
				raw: { registered: false },
				verdict: { agreement: "not-exercised" },
			});
		});

		it("reads an open a Created event silenced as a departure where a watcher was registered, and as not declared where none was (ast-grep's log without its watched publishes)", () => {
			const rows = wire("ast-grep-6279s3");
			const watched = docOf(rows, "watched-probe-");
			const silenced = rows.filter((r) => !PUBLISH_ON(watched)(r));
			const row = serverRow(silenced).WATCHED_FILES_NOTICE;
			expect(row.cell).toBe("no");
			expect(row.raw).toMatchObject({ createdOpen: "silent", echo: null });
			expect(row.verdict?.agreement).toBe("contradicts");
			const unregistered = silenced.filter(
				(r) => r.method !== "client/registerCapability",
			);
			expect(
				serverRow(unregistered).WATCHED_FILES_NOTICE.verdict,
			).toMatchObject({
				declared: { value: false },
				agreement: "not-declared",
			});
		});

		it("reads the watcher in force at the Created event, so a later withdrawal leaves the declaration (ast-grep's log with an unregister planted; CodeRabbit on #6297)", () => {
			const rows = wire("ast-grep-6279s3");
			const reg = rows.find((r) => r.method === "client/registerCapability");
			const unregister: WireRow = {
				t: 0,
				dir: "recv",
				kind: "request",
				method: "client/unregisterCapability",
				registrations: reg?.registrations,
			};
			const at = (index: number) => [
				...rows.slice(0, index),
				{ ...unregister, t: rows[index].t },
				...rows.slice(index),
			];
			const after = serverRow(
				at(rows.findIndex(event(2)) + 1),
			).WATCHED_FILES_NOTICE;
			expect(after.raw).toMatchObject({ registered: true });
			expect(after.verdict?.agreement).toBe("conforms");
			const before = serverRow(
				at(rows.findIndex(event(1))),
			).WATCHED_FILES_NOTICE;
			expect(before.raw).toMatchObject({ registered: false });
			expect(before.verdict?.agreement).toBe("not-declared");
		});

		it("keeps a silence unjudged when the probed open took longer than the watched span (controlMs > span)", () => {
			const rows = wire("ast-grep-6279s3");
			const watched = docOf(rows, "watched-probe-");
			const probedUri = opened(rows);
			const probedOpen = rows.find(
				(r) =>
					r.dir === "send" &&
					r.method === "textDocument/didOpen" &&
					r.uri === probedUri,
			) as WireRow;
			const watchedOpen = rows.find(
				(r) =>
					r.dir === "send" &&
					r.method === "textDocument/didOpen" &&
					r.uri === watched,
			) as WireRow;
			const watchedClose = rows.find(
				(r) =>
					r.dir === "send" &&
					r.method === "textDocument/didClose" &&
					r.uri === watched,
			) as WireRow;
			const span = watchedClose.t - watchedOpen.t;
			const slowControl = rows
				.filter((r) => !PUBLISH_ON(watched)(r))
				.map((r) =>
					PUBLISH_ON(probedUri)(r) ? { ...r, t: probedOpen.t + span + 1 } : r,
				);
			const row = serverRow(slowControl).WATCHED_FILES_NOTICE;
			expect(row.raw?.controlMs).toBe(span + 1);
			expect(row.raw).toMatchObject({ createdOpen: null, before: 0, after: 0 });
			expect(row.cell).toBe("inconclusive");
		});

		it("keeps a silence unjudged when the probed open went unanswered too (the control; ast-grep's log without any publish)", () => {
			const rows = wire("ast-grep-6279s3").filter(
				(r) => r.method !== PUBLISH_METHOD,
			);
			const row = serverRow(rows).WATCHED_FILES_NOTICE;
			expect(row.raw).toMatchObject({ createdOpen: null, controlMs: null });
			expect(row.cell).toBe("inconclusive");
		});

		it("keeps an open answered only after the Changed event unjudged: a slow answer and a silenced one look alike (ast-grep's log without its publishes before the event)", () => {
			const rows = wire("ast-grep-6279s3");
			const watched = docOf(rows, "watched-probe-");
			const at = rows.findIndex(event(2));
			const late = rows.filter((r, i) => !(i < at && PUBLISH_ON(watched)(r)));
			const row = serverRow(late).WATCHED_FILES_NOTICE;
			expect(row.raw).toMatchObject({
				before: 0,
				createdOpen: null,
				echo: null,
			});
			expect(row.raw?.after).toBeGreaterThan(0);
			expect(row.cell).toBe("inconclusive");
		});

		it("reads a Changed event answered with another set as an echo (fallow's log with a cleared publish after the event)", () => {
			const rows = wire("fallow-6279s3");
			const watched = docOf(rows, "watched-probe-");
			const at = rows.findIndex(event(2));
			const cleared: WireRow = {
				t: rows[at].t + 5,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: watched,
				count: 0,
				ranges: [],
			};
			const echoed = [...rows.slice(0, at + 1), cleared, ...rows.slice(at + 1)];
			const row = serverRow(echoed).WATCHED_FILES_NOTICE;
			expect(row.cell).toBe("no");
			expect(row.raw).toMatchObject({ createdOpen: "answered", echo: true });
		});

		it("lists the watch flags' servers by their own subjects", () => {
			const matrixRules = matrixRulesOf();
			const servers: Record<string, MatrixServer> = {};
			for (const [id, name] of [
				["ast-grep", "ast-grep-6279s3"],
				["fallow", "fallow-6279s3"],
				["rust", "rust-analyzer-1.100.0-6279s3"],
				["typescript", "typescript-language-server-5.3.0-6279s3"],
			])
				servers[id] = { status: "measured", rows: serverRow(wire(name)) };
			const evidence = flagEvidence(servers, matrixRules);
			for (const flag of ["skipUnopenedCreatedWatch", "echoesOwnNotice"]) {
				const lists = evidence.find((e) => e.flag === flag)?.rules
					.WATCHED_FILES_NOTICE;
				if (lists === undefined || lists === "pending")
					throw new Error(`${flag} is probed`);
				expect(
					lists.conforms.map((e) => e.server),
					flag,
				).toEqual(["ast-grep", "fallow"]);
				expect(lists.notExercised, flag).toEqual(["rust", "typescript"]);
			}
		});
	});

	describe("CANCEL_REQUEST", () => {
		it("reads lua-language-server's cancelled documentSymbol, never answered while it answered the shutdown after it, as a contradiction", () => {
			const row = serverRow(
				wire("sumneko-lua-3.18.2-dev-6279s3"),
			).CANCEL_REQUEST;
			expect(row).toMatchObject({
				cell: "no",
				raw: { cancelled: 1, answered: 0 },
				verdict: { agreement: "contradicts" },
			});
		});

		it("reads rust-analyzer's RequestCancelled error and typescript's result as responses", () => {
			expect(
				serverRow(wire("rust-analyzer-1.100.0-6279s3")).CANCEL_REQUEST,
			).toMatchObject({
				cell: "yes",
				raw: { cancelled: 1, answered: 1, errorCodes: [-32800] },
			});
			expect(
				serverRow(wire("typescript-language-server-5.3.0-6279s3"))
					.CANCEL_REQUEST,
			).toMatchObject({ cell: "yes", raw: { errorCodes: [null] } });
		});

		it("keeps an unanswered cancel inconclusive when nothing later was answered (lua's log without its shutdown response), and n/a where nothing was cancelled", () => {
			const rows = wire("sumneko-lua-3.18.2-dev-6279s3");
			const shutdown = rows.find((r) => r.method === "shutdown");
			const cut = rows.filter(
				(r) =>
					!(r.dir === "recv" && r.kind === "response" && r.id === shutdown?.id),
			);
			expect(serverRow(cut).CANCEL_REQUEST.cell).toBe("inconclusive");
			expect(
				serverRow(wire("opengrep-1.30.0-6279s3")).CANCEL_REQUEST.cell,
			).toBe("n/a");
		});
	});

	describe("the client row", () => {
		const logs = [
			"typescript-language-server-5.3.0-6279s3",
			"sumneko-lua-3.18.2-dev-6279s3",
			"rust-analyzer-1.100.0-6279s3",
			"pyright-1.1.414-6279s3",
			"clangd-22.1.0-6279s3",
			"ast-grep-6279s3",
			"fallow-6279s3",
			"opengrep-1.30.0-6279s3",
		];

		it("folds every server's trace into one row: opengrep's unanswered shutdown is inconclusive, not a client fault", () => {
			const servers = Object.fromEntries(
				logs.map((name) => [name, { clientCells: clientCellsOf(wire(name)) }]),
			);
			const row = clientRuleRows(clientSide, servers);
			for (const id of [
				"INITIALIZED_ONCE",
				"SHUTDOWN_THEN_EXIT",
				"OPEN_CLOSE_BALANCED",
				"CLOSE_AFTER_OPEN",
				"CHANGE_VERSION_INCREASES",
			])
				expect(row[id], id).toMatchObject({
					cell: "yes",
					verdict: { agreement: "conforms" },
				});
			expect(row.INITIALIZED_ONCE.raw).toMatchObject({ judged: logs.length });
			expect(row.SHUTDOWN_THEN_EXIT).toMatchObject({
				cell: "yes",
				raw: {
					judged: logs.length - 1,
					departs: [],
					notExercised: [
						{ server: "opengrep-1.30.0-6279s3", cell: "inconclusive" },
					],
				},
				verdict: {
					declared: { value: "the client's answer" },
					observed: {
						judged: logs.length - 1,
						departs: [],
					},
					agreement: "conforms",
				},
			});
			// opengrep reopens on a change (reopenOnResync): no didChange to judge.
			expect(row.CHANGE_VERSION_INCREASES.raw).toMatchObject({
				notExercised: [
					{ server: "opengrep-1.30.0-6279s3", cell: "inconclusive" },
				],
			});
			const summary = renderSummary({
				schema: MATRIX_SCHEMA,
				rules: matrixRulesOf(),
				servers: {},
				evaluated: { measured: 0, expected: 0 },
				client: { rows: row },
				flags: [],
			});
			expect(summary).toContain("- SHUTDOWN_THEN_EXIT: yes.");
			expect(summary).toContain("- INITIALIZED_ONCE: yes.");
			// The client's rules have no server column.
			expect(summary).not.toContain("| INITIALIZED_ONCE");
			// CodeRabbit on #6297: the client's probed rules counted as pending
			// once they left the server columns, and a rule no trace judged
			// counted as judged.
			const pending = SPEC_RULES.filter(
				(r) => (r.probe as string) === "pending",
			).length;
			expect(summary).toContain(
				`0 of 0 servers measured; ${pending} rule(s) pending a probe.`,
			);
			const judgedClient = Object.values(row).filter(
				(r) => r.cell !== "pending" && Number(r.raw?.judged ?? 0) > 0,
			).length;
			expect(judgedClient).toBeGreaterThanOrEqual(5);
			expect(summary).toContain(
				`${clientSide.length} rule(s) decided by the client, ${judgedClient} judged on the servers' traces.`,
			);
			const unjudged = renderSummary({
				schema: MATRIX_SCHEMA,
				rules: matrixRulesOf(),
				servers: {},
				evaluated: { measured: 0, expected: 0 },
				client: { rows: clientRuleRows(clientSide, {}) },
				flags: [],
			});
			expect(unjudged).toContain(
				`${clientSide.length} rule(s) decided by the client, 0 judged on the servers' traces.`,
			);
			expect(unjudged).toContain("- INITIALIZED_ONCE: inconclusive.");
		});

		it("keeps an unanswered shutdown inconclusive when the client sends one exit and nothing else, and books exit-before-reply, double-exit, or post-shutdown sends as no", () => {
			const opengrep = wire("opengrep-1.30.0-6279s3");
			expect(clientCellsOf(opengrep).SHUTDOWN_THEN_EXIT).toMatchObject({
				cell: "inconclusive",
				raw: {
					answered: false,
					exitAfterAnswer: false,
					exits: 1,
					sendsAfter: [],
					reason: "server did not answer shutdown before exit",
				},
			});
			// Exit sent before a received shutdown reply is still a client fault.
			const ts = wire("typescript-language-server-5.3.0-6279s3");
			const shutdown = ts.findIndex((r) => r.method === "shutdown");
			const reply = ts.findIndex(
				(r, i) =>
					i > shutdown &&
					r.dir === "recv" &&
					r.kind === "response" &&
					r.id === ts[shutdown].id,
			);
			const exitRow = ts.find((r) => r.method === "exit") as WireRow;
			const exitBeforeReply = [
				...ts.slice(0, reply).filter((r) => r !== exitRow),
				exitRow,
				...ts.slice(reply).filter((r) => r !== exitRow),
			];
			const departed = clientCellsOf(exitBeforeReply).SHUTDOWN_THEN_EXIT;
			expect(departed).toMatchObject({
				cell: "no",
				raw: { answered: true, exitAfterAnswer: false, exits: 1 },
			});
			const folded = clientRuleRows(clientSide, {
				typescript: { clientCells: { SHUTDOWN_THEN_EXIT: departed } },
			});
			expect(folded.SHUTDOWN_THEN_EXIT.verdict?.agreement).toBe("client-fault");
			expect(
				renderSummary({
					schema: MATRIX_SCHEMA,
					rules: matrixRulesOf(),
					servers: {},
					evaluated: { measured: 0, expected: 0 },
					client: { rows: folded },
					flags: [],
				}),
			).toContain("- SHUTDOWN_THEN_EXIT: no (departs on typescript).");
			// More than one exit or another send after an unanswered shutdown stays no.
			const doubleExit = [...opengrep, opengrep.at(-1) as WireRow];
			expect(clientCellsOf(doubleExit).SHUTDOWN_THEN_EXIT).toMatchObject({
				cell: "no",
				raw: { answered: false, exits: 2 },
			});
			const config = opengrep.find(
				(r) => r.method === "workspace/didChangeConfiguration",
			) as WireRow;
			const ogShutdown = opengrep.findIndex((r) => r.method === "shutdown");
			const sendAfterUnanswered = [
				...opengrep.slice(0, ogShutdown + 1),
				config,
				...opengrep.slice(ogShutdown + 1),
			];
			expect(
				clientCellsOf(sendAfterUnanswered).SHUTDOWN_THEN_EXIT,
			).toMatchObject({
				cell: "no",
				raw: {
					answered: false,
					sendsAfter: ["workspace/didChangeConfiguration"],
				},
			});
		});

		it("reads an initialize error reply as inconclusive on INITIALIZED_ONCE, not a client fault", () => {
			const errorInit: WireRow[] = [
				{ t: 0, dir: "send", kind: "request", method: "initialize", id: 0 },
				{ t: 5, dir: "recv", kind: "response", id: 0, errorCode: -32603 },
			];
			expect(
				clientRuleCells(clientSide, { rows: errorInit }).INITIALIZED_ONCE,
			).toMatchObject({
				cell: "inconclusive",
				raw: { errorCode: -32603 },
			});
			const noResult: WireRow[] = [
				{ t: 0, dir: "send", kind: "request", method: "initialize", id: 0 },
				{ t: 5, dir: "recv", kind: "response", id: 0 },
			];
			expect(
				clientRuleCells(clientSide, { rows: noResult }).INITIALIZED_ONCE.cell,
			).toBe("inconclusive");
		});

		it("reads opengrep's reopen as balanced, and judges the client's own document, not the driver's", () => {
			const cells = clientCellsOf(wire("opengrep-1.30.0-6279s3"));
			expect(cells.OPEN_CLOSE_BALANCED).toEqual({
				cell: "yes",
				raw: { reopened: 0 },
			});
			expect(cells.CLOSE_AFTER_OPEN).toEqual({
				cell: "yes",
				raw: { unopened: 0 },
			});
			// The driver's raw sequence alone is no client trace.
			const rows = wire("typescript-language-server-5.3.0-6279s3");
			expect(
				clientRuleCells(clientSide, { rows, uri: opened(rows) })
					.OPEN_CLOSE_BALANCED.cell,
			).toBe("inconclusive");
		});

		it("reads each departure on typescript's log with one row changed", () => {
			const rows = wire("typescript-language-server-5.3.0-6279s3");
			const clientUri = docOf(rows, "client-probe-");
			const isClient = (method: string) => (r: WireRow) =>
				r.dir === "send" && r.uri === clientUri && r.method === method;
			const initialized = rows.findIndex((r) => r.method === "initialized");
			const config = rows.findIndex(
				(r) => r.method === "workspace/didChangeConfiguration",
			);
			const shutdown = rows.findIndex((r) => r.method === "shutdown");
			const open = rows.find(isClient("textDocument/didOpen")) as WireRow;
			const cases: Array<[string, WireRow[], string, Record<string, unknown>]> =
				[
					[
						"initialized sent twice",
						[
							...rows.slice(0, initialized + 1),
							rows[initialized],
							...rows.slice(initialized + 1),
						],
						"INITIALIZED_ONCE",
						{ initialized: 2 },
					],
					[
						"a notification before initialized",
						[
							...rows.slice(0, initialized),
							rows[config],
							rows[initialized],
							...rows.slice(config + 1),
						],
						"INITIALIZED_ONCE",
						{ sendsBefore: ["workspace/didChangeConfiguration"] },
					],
					[
						"a notification after shutdown",
						[
							...rows.slice(0, shutdown + 1),
							rows[config],
							...rows.slice(shutdown + 1),
						],
						"SHUTDOWN_THEN_EXIT",
						{ sendsAfter: ["workspace/didChangeConfiguration"] },
					],
					[
						"the client's open sent twice",
						rows.flatMap((r) => (r === open ? [r, r] : [r])),
						"OPEN_CLOSE_BALANCED",
						{ reopened: 1 },
					],
					[
						"the client's close with no open",
						rows.filter((r) => r !== open),
						"CLOSE_AFTER_OPEN",
						{ unopened: 1 },
					],
					[
						"the client's change at the open's version",
						rows.map((r) =>
							isClient("textDocument/didChange")(r)
								? { ...r, version: open.version }
								: r,
						),
						"CHANGE_VERSION_INCREASES",
						{ stale: [[open.version, open.version]] },
					],
				];
			for (const [what, changed, id, raw] of cases) {
				expect(clientCellsOf(rows)[id].cell, `${what}: base`).toBe("yes");
				// The client's document is named by the unchanged log.
				const cell = clientRuleCells(clientSide, {
					...inputOf(changed),
					clientUri,
				})[id];
				expect(cell.cell, what).toBe("no");
				expect(cell.raw, what).toMatchObject(raw);
			}
		});
	});

	describe("the pull family", () => {
		it("reads pyright's unchanged report, which answered the pull carrying the first resultId, as conforming", () => {
			const row = serverRow(wire("pyright-1.1.414-6279s3"));
			expect(row.PULL_UNCHANGED).toMatchObject({
				cell: "yes",
				raw: { pulls: 2, reports: ["full", "unchanged"], withPrevious: 1 },
				verdict: { agreement: "conforms" },
			});
			expect(
				serverRow(wire("rust-analyzer-1.100.0-6279s3")).PULL_UNCHANGED,
			).toMatchObject({ cell: "yes", raw: { reports: ["full", "full"] } });
			expect(
				serverRow(wire("typescript-language-server-5.3.0-6279s3"))
					.PULL_UNCHANGED.cell,
			).toBe("n/a");
		});

		it("reads an unchanged report to a pull with no previous result id as a departure (pyright's log, its second pull's id dropped)", () => {
			const rows = wire("pyright-1.1.414-6279s3").map((r) => {
				if (!r.previousResultId) return r;
				const copy = { ...r };
				delete copy.previousResultId;
				return copy;
			});
			expect(serverRow(rows).PULL_UNCHANGED).toMatchObject({
				cell: "no",
				raw: { withPrevious: 0 },
				verdict: { agreement: "contradicts" },
			});
		});

		it("keeps a pull left without a report inconclusive, though the first was answered (pyright's log, its second pull's reply dropped; CodeRabbit on #6297)", () => {
			const rows = wire("pyright-1.1.414-6279s3");
			const second = rows.filter(
				(r) => r.method === "textDocument/diagnostic" && r.dir === "send",
			)[1];
			const cut = rows.filter(
				(r) =>
					!(r.dir === "recv" && r.kind === "response" && r.id === second.id),
			);
			expect(serverRow(cut).PULL_UNCHANGED).toMatchObject({
				cell: "inconclusive",
				raw: { pulls: 2, reports: ["full"] },
			});
		});

		it("records what the undeclared pull capabilities would judge, and fails closed once the client declares one", () => {
			const rows = wire("pyright-1.1.414-6279s3");
			const row = serverRow(rows);
			expect(row.PULL_RELATED_DOCUMENTS).toMatchObject({
				cell: "n/a",
				raw: { related: 0 },
			});
			// pyright asks for refreshes the client never declared support for.
			expect(row.DIAGNOSTIC_REFRESH.cell).toBe("n/a");
			expect(row.DIAGNOSTIC_REFRESH.raw?.refreshes).toBeGreaterThan(0);
			const declaring = rows.map((r) =>
				r.declares
					? {
							...r,
							declares: {
								...r.declares,
								relatedDocuments: true,
								refreshSupport: true,
							},
						}
					: r,
			);
			const now = serverRow(declaring);
			expect(now.PULL_RELATED_DOCUMENTS.cell).toBe("inconclusive");
			expect(now.DIAGNOSTIC_REFRESH.cell).toBe("inconclusive");
		});

		it("records a ServerCancelled pull and its retrigger without judging the client's retrigger (pyright's log, its second pull cancelled)", () => {
			const rows = wire("pyright-1.1.414-6279s3");
			expect(serverRow(rows).SERVER_CANCELLED_RETRIGGER.cell).toBe("n/a");
			const second = rows.filter(
				(r) => r.method === "textDocument/diagnostic" && r.dir === "send",
			)[1];
			const cancelled = rows.map((r) =>
				r.dir === "recv" && r.kind === "response" && r.id === second.id
					? {
							t: r.t,
							dir: r.dir,
							kind: r.kind,
							id: r.id,
							errorCode: -32802,
							retrigger: false,
						}
					: r,
			);
			expect(serverRow(cancelled).SERVER_CANCELLED_RETRIGGER).toMatchObject({
				cell: "inconclusive",
				raw: { serverCancelled: 1, retrigger: [false] },
			});
		});
	});

	describe("POSITION_ENCODING", () => {
		it("reads rust-analyzer's utf-8, clangd's utf-16 and typescript's absent choice as conforming to the client's offer", () => {
			const choice = (name: string) => serverRow(wire(name)).POSITION_ENCODING;
			expect(choice("rust-analyzer-1.100.0-6279s3")).toMatchObject({
				cell: "yes",
				raw: { offered: ["utf-16", "utf-8"], chosen: "utf-8" },
				verdict: { agreement: "conforms" },
			});
			expect(choice("clangd-22.1.0-6279s3").raw).toMatchObject({
				chosen: "utf-16",
			});
			expect(choice("typescript-language-server-5.3.0-6279s3")).toMatchObject({
				cell: "yes",
				raw: { chosen: null },
			});
		});

		it("reads an encoding the client did not offer as a departure, and a log with no recorded offer as inconclusive (rust-analyzer's log rewritten to utf-32)", () => {
			const rows = wire("rust-analyzer-1.100.0-6279s3").map((r) =>
				r.result
					? {
							...r,
							result: {
								...r.result,
								capabilities: {
									...r.result.capabilities,
									positionEncoding: "utf-32",
								},
							},
						}
					: r,
			);
			expect(serverRow(rows).POSITION_ENCODING).toMatchObject({
				cell: "no",
				verdict: { agreement: "contradicts" },
			});
			expect(
				serverRow(wire("typescript-language-server-5.3.0-6279s2"))
					.POSITION_ENCODING.cell,
			).toBe("inconclusive");
		});
	});

	it("keeps the watched, client and lifecycle rows when it bounds the rest of the log", () => {
		for (const name of [
			"ast-grep-6279s3",
			"typescript-language-server-5.3.0-6279s3",
		])
			keepsWhatTheProbesRead(name);
		// CodeRabbit on #6297: CANCEL_REQUEST reads any later answered client
		// request as the server still answering. typescript's log with the
		// cancelled documentSymbol and the shutdown left unanswered keeps only
		// the executeCommand replies as that witness; the bound kept none of
		// them, so the artifact read inconclusive where the trace read no.
		const full = wire("typescript-language-server-5.3.0-6279s3");
		const silenced = new Set(
			full
				.filter(
					(r) =>
						r.dir === "send" &&
						(r.method === "shutdown" ||
							(r.method === "textDocument/documentSymbol" &&
								full.some(
									(c) => c.method === "$/cancelRequest" && c.cancels === r.id,
								))),
				)
				.map((r) => r.id),
		);
		const rows = pad(
			full.filter(
				(r) =>
					!(r.dir === "recv" && r.kind === "response" && silenced.has(r.id)),
			),
		);
		const input = inputOf(rows);
		expect(serverRuleRows(serverSide, input).CANCEL_REQUEST.cell).toBe("no");
		const kept = artifactRows(rows, input.uri, [
			input.watchedUri,
			input.clientUri,
		]);
		expect(kept.omitted).toBeGreaterThan(0);
		expect(
			serverRuleRows(serverSide, { ...input, rows: kept.rows }).CANCEL_REQUEST
				.cell,
		).toBe("no");
	});

	function pad(rows: WireRow[]): WireRow[] {
		const filler: WireRow[] = Array.from({ length: 300 }, (_, i) => ({
			t: i,
			dir: "recv",
			kind: "notification",
			method: "window/logMessage",
		}));
		return [rows[0], rows[1], ...filler, ...rows.slice(2)];
	}

	function keepsWhatTheProbesRead(name: string) {
		const padded = pad(wire(name));
		const input = inputOf(padded);
		const kept = artifactRows(padded, input.uri, [
			input.watchedUri,
			input.clientUri,
		]);
		expect(kept.omitted, name).toBeGreaterThan(0);
		const keptInput = { ...input, rows: kept.rows };
		expect(serverRuleRows(serverSide, keptInput), name).toEqual(
			serverRuleRows(serverSide, input),
		);
		expect(clientRuleCells(clientSide, keptInput), name).toEqual(
			clientRuleCells(clientSide, input),
		);
	}

	it("writes the slice-3 wire fields from trace records", () => {
		const opts = { t0: 0, workspaceUri: "file:///home/u/ws" };
		const row = (type: string, message: Record<string, unknown>) =>
			wireRow({ type, timestamp: 0, message }, opts);
		expect(
			row("send-notification", { method: "$/cancelRequest", params: { id: 4 } })
				.cancels,
		).toBe(4);
		expect(
			row("send-request", {
				id: 5,
				method: "textDocument/diagnostic",
				params: {
					textDocument: { uri: "file:///home/u/ws/a.py" },
					previousResultId: "r1",
				},
			}),
		).toMatchObject({
			uri: "file:///workspace/a.py",
			previousResultId: "r1",
		});
		const longId = "x".repeat(257);
		expect(
			row("send-request", {
				id: 5,
				method: "textDocument/diagnostic",
				params: {
					textDocument: { uri: "file:///home/u/ws/a.py" },
					previousResultId: longId,
				},
			}).previousResultId,
		).toBeUndefined();
		expect(
			row("send-request", {
				id: 5,
				method: "textDocument/diagnostic",
				params: {
					textDocument: { uri: "file:///home/u/ws/a.py" },
					previousResultId: "",
				},
			}).previousResultId,
		).toBeUndefined();
		expect(
			row("send-notification", {
				method: "workspace/didChangeWatchedFiles",
				params: { changes: [{ uri: "file:///home/u/ws/b.py", type: 1 }] },
			}).watched,
		).toEqual([{ uri: "file:///workspace/b.py", type: 1 }]);
		expect(
			row("receive-response", {
				id: 5,
				result: {
					kind: "full",
					resultId: "r2",
					items: [],
					relatedDocuments: {
						"file:///home/u/ws/c.py": { kind: "full", items: [] },
					},
				},
			}).report,
		).toEqual({ kind: "full", resultId: "r2", related: 1 });
		expect(
			row("receive-response", {
				id: 5,
				result: { kind: "unchanged", resultId: longId },
			}).report,
		).toEqual({ kind: "unchanged", related: 0, resultId: null });
		expect(
			row("receive-response", {
				id: 6,
				error: {
					code: -32802,
					message: "cancelled",
					data: { retriggerRequest: false },
				},
			}),
		).toMatchObject({ errorCode: -32802, retrigger: false });
		expect(
			row("send-request", {
				id: 0,
				method: "initialize",
				params: {
					capabilities: {
						general: { positionEncodings: ["utf-16"] },
						textDocument: { diagnostic: { relatedDocumentSupport: true } },
						workspace: { diagnostics: { refreshSupport: true } },
					},
				},
			}).declares,
		).toMatchObject({
			positionEncodings: ["utf-16"],
			relatedDocuments: true,
			refreshSupport: true,
		});
	});
});

describe("the night's progress on disk (#6279 F19)", () => {
	// Recurrence: a run killed after its first server wrote a checkpoint
	// counting every fixture as reached (total minus an empty notReached).
	const fixtures = ["typescript", "python", "yaml"].map((lang) => ({ lang }));

	it("counts in each checkpoint only the fixtures visited so far", async () => {
		const seen: number[] = [];
		const progress = await visitFixtures(fixtures, {
			budgetMs: 60_000,
			visit: async () => {},
			checkpoint: (soFar) =>
				seen.push(
					evaluation({ servers: {}, ...soFar }).evaluated.fixtures.reached,
				),
		});
		expect(seen).toEqual([1, 2, 3]);
		expect(progress).toEqual({
			total: 3,
			visited: 3,
			notReached: [],
			budgetExhausted: false,
		});
	});

	it("counts every fixture in total, the ones the budget cut too (#6279 F20)", async () => {
		let clock = 0;
		const progress = await visitFixtures(fixtures, {
			budgetMs: 10,
			now: () => clock,
			visit: async () => {
				clock += 20;
			},
			checkpoint: () => {},
		});
		expect(progress).toEqual({
			total: 3,
			visited: 1,
			notReached: ["python", "yaml"],
			budgetExhausted: true,
		});
		expect(evaluation({ servers: {}, ...progress })).toMatchObject({
			complete: false,
			evaluated: { fixtures: { reached: 1, total: 3 } },
		});
	});

	it("exits non-zero on a budget-cut partial matrix or zero measured servers (#6279 slice 4)", () => {
		expect(
			conformanceExitCode({
				complete: true,
				evaluated: { measured: 5, budgetExhausted: false },
			}),
		).toBe(0);
		expect(
			conformanceExitCode({
				complete: false,
				evaluated: { measured: 5, budgetExhausted: true },
			}),
		).toBe(1);
		expect(
			conformanceExitCode({
				complete: true,
				evaluated: { measured: 0, budgetExhausted: false },
			}),
		).toBe(1);
	});
});

describe("slice-4 carried reds CR-1 to CR-5 (#6279)", () => {
	it("CR-1: reads a post-shutdown send as no even when exit is missing", () => {
		const rows = [
			{ t: 0, dir: "send", kind: "request", method: "shutdown", id: 10 },
			{
				t: 5,
				dir: "send",
				kind: "notification",
				method: "textDocument/didChange",
				uri: "file:///workspace/a.ts",
				version: 2,
			},
		] as WireRow[];
		const res = classifyShutdownThenExit(rows);
		expect(res.cell).toBe("no");
		expect(res.raw).toMatchObject({
			exits: 0,
			sendsAfter: ["textDocument/didChange"],
		});
	});

	it("CR-2: keeps registerOptions.watchers on workspace/didChangeWatchedFiles registrations", () => {
		const row = wireRow(
			{
				type: "recv-request",
				timestamp: 10,
				message: {
					id: 1,
					method: "client/registerCapability",
					params: {
						registrations: [
							{
								id: "w1",
								method: "workspace/didChangeWatchedFiles",
								registerOptions: {
									watchers: [
										{ globPattern: "**/*.py", kind: 2 },
										{
											globPattern: {
												baseUri: "file:///tmp/ws",
												pattern: "*.tf",
											},
											kind: 1,
										},
									],
								},
							},
						],
					},
				},
			},
			{ t0: 0, workspaceUri: "file:///tmp/ws" },
		);
		expect(row.registrations?.[0]).toMatchObject({
			id: "w1",
			method: "workspace/didChangeWatchedFiles",
			watchers: [
				{ globPattern: "**/*.py", kind: 2 },
				{
					globPattern: { baseUri: "file:///workspace", pattern: "*.tf" },
					kind: 1,
				},
			],
		});
	});

	it("CR-2: judges watched-files registration by its globs and WatchKind bitmask", () => {
		const baseRows = wire("ast-grep-6279s3");
		const uri = opened(baseRows);
		const watchedUri = baseRows.find(
			(r) =>
				r.method === "textDocument/didOpen" &&
				r.uri?.includes("watched-probe-"),
		)?.uri;
		expect(watchedUri).toBeDefined();
		const withWatchers = (
			watchers: NonNullable<
				NonNullable<WireRow["registrations"]>[number]["watchers"]
			>,
		): WireRow[] =>
			baseRows.map((r) =>
				r.method === "client/registerCapability" && r.registrations
					? {
							...r,
							registrations: r.registrations.map((reg) =>
								reg.method === "workspace/didChangeWatchedFiles"
									? { ...reg, watchers }
									: reg,
							),
						}
					: r,
			);
		// Wrong glob (*.py for danger.js) -> not registered for this URI.
		expect(
			classifyWatchedFilesNotice(withWatchers([{ globPattern: "**/*.py" }]), {
				uri,
				watchedUri,
			}).raw?.registered,
		).toBe(false);
		// Delete-only kind (4) does not cover Create (1) or Change (2).
		expect(
			classifyWatchedFilesNotice(
				withWatchers([{ globPattern: "**/*.js", kind: 4 }]),
				{ uri, watchedUri },
			).raw?.registered,
		).toBe(false);
		// Create kind (1) matching *.js -> registered.
		expect(
			classifyWatchedFilesNotice(
				withWatchers([{ globPattern: "**/*.js", kind: 1 }]),
				{ uri, watchedUri },
			).raw?.registered,
		).toBe(true);
		// RelativePattern in workspace root matching *.js -> registered.
		expect(
			classifyWatchedFilesNotice(
				withWatchers([
					{
						globPattern: { baseUri: "file:///workspace", pattern: "*.js" },
						kind: 1,
					},
				]),
				{ uri, watchedUri },
			).raw?.registered,
		).toBe(true);
		// RelativePattern in a different subdir -> not registered.
		expect(
			classifyWatchedFilesNotice(
				withWatchers([
					{
						globPattern: {
							baseUri: "file:///workspace/other",
							pattern: "*.js",
						},
						kind: 1,
					},
				]),
				{ uri, watchedUri },
			).raw?.registered,
		).toBe(false);
		// An absolute glob normalized to workspace matches the watched document.
		expect(
			classifyWatchedFilesNotice(
				withWatchers([{ globPattern: "/workspace/**/*.js", kind: 1 }]),
				{ uri, watchedUri },
			).raw?.registered,
		).toBe(true);
	});

	it("CR-2: relativizes absolute watcher globs and redacts host paths before serialization (C2.1, C9.1)", () => {
		const opts = { t0: 0, workspaceUri: "file:///tmp/ws" };
		const registration = (watchers: unknown[]) =>
			wireRow(
				{
					type: "recv-request",
					timestamp: 10,
					message: {
						id: 1,
						method: "client/registerCapability",
						params: {
							registrations: [
								{
									id: "w1",
									method: "workspace/didChangeWatchedFiles",
									registerOptions: { watchers },
								},
							],
						},
					},
				},
				opts,
			);
		expect(
			registration([{ globPattern: "/tmp/ws/**/*.js", kind: 1 }])
				.registrations?.[0]?.watchers,
		).toEqual([{ globPattern: "/workspace/**/*.js", kind: 1 }]);
		expect(
			registration([
				{
					globPattern: {
						baseUri: "file:///home/secret/other",
						pattern: "*.js",
					},
					kind: 1,
				},
				{ globPattern: "/home/secret/proj/**/*.js", kind: 1 },
			]).registrations?.[0]?.watchers,
		).toEqual([
			{
				globPattern: {
					baseUri: "file:///outside-workspace",
					pattern: "*.js",
				},
				kind: 1,
			},
			{ globPattern: "/outside-workspace", kind: 1 },
		]);
		const serialized = JSON.stringify(
			artifactRows(
				[
					registration([
						{
							globPattern: {
								baseUri: "file:///home/secret/other",
								pattern: "*.js",
							},
							kind: 1,
						},
						{ globPattern: "/home/secret/proj/**/*.js", kind: 1 },
					]),
				],
				"file:///workspace/doc.js",
			),
		);
		expect(serialized).not.toContain("/home/secret");
		expect(serialized).not.toContain("/tmp/ws");
	});

	it("CR-2: refuses an over-complex or over-long watcher glob and reads inconclusive (C1.1)", () => {
		const baseRows = wire("ast-grep-6279s3");
		const uri = opened(baseRows);
		const watchedUri = baseRows.find(
			(r) =>
				r.method === "textDocument/didOpen" &&
				r.uri?.includes("watched-probe-"),
		)?.uri;
		expect(watchedUri).toBeDefined();
		const withWatchers = (
			watchers: NonNullable<
				NonNullable<WireRow["registrations"]>[number]["watchers"]
			>,
		): WireRow[] =>
			baseRows.map((r) =>
				r.method === "client/registerCapability" && r.registrations
					? {
							...r,
							registrations: r.registrations.map((reg) =>
								reg.method === "workspace/didChangeWatchedFiles"
									? { ...reg, watchers }
									: reg,
							),
						}
					: r,
			);
		expect(
			classifyWatchedFilesNotice(
				withWatchers([{ globPattern: `${"**/".repeat(16)}x`, kind: 1 }]),
				{ uri, watchedUri },
			),
		).toMatchObject({
			cell: "inconclusive",
			raw: { registered: false, refusedWatcherGlob: true },
		});
		expect(
			classifyWatchedFilesNotice(
				withWatchers([{ globPattern: `${"a".repeat(200)}.js`, kind: 1 }]),
				{ uri, watchedUri },
			).cell,
		).toBe("inconclusive");
	});

	it("CR-3: uses the pull mode in force during the watched interval, not after didClose", () => {
		const baseRows = wire("ast-grep-6279s3");
		const uri = opened(baseRows);
		const watchedUri = baseRows.find(
			(r) =>
				r.method === "textDocument/didOpen" &&
				r.uri?.includes("watched-probe-"),
		)?.uri;
		expect(watchedUri).toBeDefined();
		// Drop watched publishes so watchedUri is silent.
		const silent = baseRows.filter(
			(r) =>
				!(
					r.method === "textDocument/publishDiagnostics" && r.uri === watchedUri
				),
		);
		const watchedOpen = silent.findIndex(
			(r) => r.method === "textDocument/didOpen" && r.uri === watchedUri,
		);
		const watchedClose = silent.findIndex(
			(r) => r.method === "textDocument/didClose" && r.uri === watchedUri,
		);
		const rows = [
			...silent.slice(0, watchedOpen),
			{
				t: silent[watchedOpen].t - 1,
				dir: "recv",
				kind: "request",
				method: "client/registerCapability",
				id: 901,
				registrations: [{ id: "diag-pull", method: "textDocument/diagnostic" }],
			},
			...silent.slice(watchedOpen, watchedClose + 1),
			{
				t: silent[watchedClose].t + 1,
				dir: "recv",
				kind: "request",
				method: "client/unregisterCapability",
				id: 902,
				registrations: [{ id: "diag-pull", method: "textDocument/diagnostic" }],
			},
			...silent.slice(watchedClose + 1),
		] as WireRow[];
		const res = classifyWatchedFilesNotice(rows, { uri, watchedUri });
		expect(res.cell).toBe("inconclusive");
		expect(res.raw?.createdOpen).toBeNull();
	});

	it("CR-4: compares diagnostic ranges as a set so reordered diagnostics do not read as an echo", () => {
		const uri = "file:///workspace/bad.ts";
		const watchedUri = "file:///workspace/watched-probe-bad.ts";
		const rows: WireRow[] = [
			{
				t: 0,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri,
				version: 1,
			},
			{
				t: 10,
				dir: "recv",
				kind: "notification",
				method: "textDocument/publishDiagnostics",
				uri,
				count: 2,
				ranges: [
					[1, 0],
					[3, 4],
				],
			},
			{
				t: 20,
				dir: "send",
				kind: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 1 }],
			},
			{
				t: 21,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedUri,
				version: 1,
			},
			{
				t: 30,
				dir: "recv",
				kind: "notification",
				method: "textDocument/publishDiagnostics",
				uri: watchedUri,
				count: 2,
				ranges: [
					[1, 0],
					[3, 4],
				],
			},
			{
				t: 50,
				dir: "send",
				kind: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 2 }],
			},
			{
				t: 60,
				dir: "recv",
				kind: "notification",
				method: "textDocument/publishDiagnostics",
				uri: watchedUri,
				count: 2,
				ranges: [
					[3, 4],
					[1, 0],
				],
			},
			{
				t: 100,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedUri,
			},
		];
		const res = classifyWatchedFilesNotice(rows, { uri, watchedUri });
		expect(res.cell).toBe("yes");
		expect(res.raw?.echo).toBe(false);
	});

	it("CR-5: runs fast teardown after graceful shutdown times out, and skips it when graceful finishes", async () => {
		const calls: Array<string> = [];
		let releaseSlow: (() => void) | undefined;
		const slowClient = {
			shutdown: (opts: { fast?: boolean }) => {
				calls.push(opts.fast ? "fast" : "graceful");
				if (opts.fast) {
					releaseSlow?.();
					return Promise.resolve();
				}
				return new Promise<void>((resolve) => {
					releaseSlow = resolve;
				});
			},
		};
		const outcomeTimeout = await runGracefulShutdown(slowClient, 20, () => {
			calls.push("snapshot");
		});
		releaseSlow?.();
		expect(outcomeTimeout).toBe("timeout");
		expect(calls).toEqual(["graceful", "snapshot", "fast"]);

		const fastCalls: Array<string> = [];
		const responsiveClient = {
			shutdown: (opts: { fast?: boolean }) => {
				fastCalls.push(opts.fast ? "fast" : "graceful");
				return Promise.resolve();
			},
		};
		const outcomeDone = await runGracefulShutdown(responsiveClient, 200, () => {
			fastCalls.push("snapshot");
		});
		expect(outcomeDone).toBe("done");
		expect(fastCalls).toEqual(["graceful", "snapshot"]);
	});

	it("CR-5: runs fast teardown when graceful shutdown rejects and surfaces the rejection", async () => {
		const calls: Array<string> = [];
		const rejectingClient = {
			shutdown: (opts: { fast?: boolean }) => {
				calls.push(opts.fast ? "fast" : "graceful");
				return opts.fast
					? Promise.resolve()
					: Promise.reject(new Error("shutdown refused"));
			},
		};
		await expect(
			runGracefulShutdown(rejectingClient, 200, () => {
				calls.push("snapshot");
			}),
		).rejects.toThrow("shutdown refused");
		expect(calls).toEqual(["graceful", "snapshot", "fast"]);
	});

	it("fresh-document control: keeps a silent watched document inconclusive when a fresh control document is also silent", () => {
		const baseRows = wire("terraform-ci-50003647855");
		const uri = opened(baseRows);
		const watchedUri = "file:///workspace/watched-probe-bad.tf";
		const watchedControlUri = "file:///workspace/watched-control-bad.tf";
		const lastT = baseRows.at(-1)?.t ?? 70_000;
		const watchedOpen = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didOpen" &&
				r.uri === watchedUri,
		);
		const watchedClose = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didClose" &&
				r.uri === watchedUri,
		);
		const span = (watchedClose?.t ?? lastT) - (watchedOpen?.t ?? 0);
		expect(span).toBeGreaterThan(2000);
		const silentControlRows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 10 + span,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
		];
		const silentRes = classifyWatchedFilesNotice(silentControlRows, {
			uri,
			watchedUri,
			watchedControlUri,
		});
		expect(silentRes.cell).toBe("inconclusive");
		expect(silentRes.raw).toMatchObject({
			createdOpen: null,
			freshControlAnswered: false,
		});

		const answeredControlRows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 25,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: watchedControlUri,
				count: 1,
				ranges: [[2, 10]],
			},
			{
				t: lastT + 10 + span,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
		];
		const answeredRes = classifyWatchedFilesNotice(answeredControlRows, {
			uri,
			watchedUri,
			watchedControlUri,
		});
		expect(answeredRes.cell).toBe("no");
		expect(answeredRes.raw).toMatchObject({
			createdOpen: "silent",
			freshControlAnswered: true,
		});

		// A slow control answered at 3 s, inside the watched span, counts as answered.
		const slowAnsweredRows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 3000,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: watchedControlUri,
				count: 1,
				ranges: [[2, 10]],
			},
			{
				t: lastT + 10 + span,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
		];
		const slowAnsweredRes = classifyWatchedFilesNotice(slowAnsweredRows, {
			uri,
			watchedUri,
			watchedControlUri,
		});
		expect(slowAnsweredRes.cell).toBe("no");
		expect(slowAnsweredRes.raw).toMatchObject({
			createdOpen: "silent",
			freshControlAnswered: true,
		});
	});

	it("fresh-document control: keeps a silent watched document inconclusive when the control was observed for a shorter span than the watched document (F4, R3-2)", () => {
		const baseRows = wire("terraform-ci-50003647855");
		const uri = opened(baseRows);
		const watchedUri = "file:///workspace/watched-probe-bad.tf";
		const watchedControlUri = "file:///workspace/watched-control-bad.tf";
		const lastT = baseRows.at(-1)?.t ?? 70_000;
		const rows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 2010,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
			{
				t: lastT + 3000,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: watchedControlUri,
				count: 1,
				ranges: [[2, 10]],
			},
		];
		const res = classifyWatchedFilesNotice(rows, {
			uri,
			watchedUri,
			watchedControlUri,
		});
		expect(res.cell).toBe("inconclusive");
		expect(res.raw).toMatchObject({ createdOpen: null });
		expect(res.raw?.freshControlAnswered ?? null).toBeNull();
	});

	it("fresh-document control: a silent control measured for the old fixed 8000 ms window cannot clear the 8009 ms terraform watched span (R3-2)", () => {
		const baseRows = wire("terraform-ci-50003647855");
		const uri = opened(baseRows);
		const watchedUri = "file:///workspace/watched-probe-bad.tf";
		const watchedControlUri = "file:///workspace/watched-control-bad.tf";
		const lastT = baseRows.at(-1)?.t ?? 70_000;
		const watchedOpen = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didOpen" &&
				r.uri === watchedUri,
		);
		const watchedClose = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didClose" &&
				r.uri === watchedUri,
		);
		expect(watchedOpen).toBeDefined();
		expect(watchedClose).toBeDefined();
		const watchedSpan = (watchedClose?.t ?? 0) - (watchedOpen?.t ?? 0);
		expect(watchedSpan).toBe(8009);
		const rows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 8010,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
		];
		const res = classifyWatchedFilesNotice(rows, {
			uri,
			watchedUri,
			watchedControlUri,
		});
		expect(res.cell).toBe("inconclusive");
		expect(res.raw?.freshControlAnswered ?? null).toBeNull();
	});

	it("fresh-document control: the driver's control window covers the terraform fixture's real watched span (R3-2)", () => {
		const baseRows = wire("terraform-ci-50003647855");
		const watchedUri = "file:///workspace/watched-probe-bad.tf";
		const watchedOpen = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didOpen" &&
				r.uri === watchedUri,
		);
		const watchedClose = baseRows.find(
			(r) =>
				r.dir === "send" &&
				r.method === "textDocument/didClose" &&
				r.uri === watchedUri,
		);
		expect(watchedOpen).toBeDefined();
		expect(watchedClose).toBeDefined();
		const watchedSpan = (watchedClose?.t ?? 0) - (watchedOpen?.t ?? 0);
		expect(watchedSpan).toBe(8009);
		const controlWindow = watchedControlWindowMs(watchedSpan);
		expect(controlWindow).toBeGreaterThan(watchedSpan);
		const lastT = baseRows.at(-1)?.t ?? 70_000;
		const watchedControlUri = "file:///workspace/watched-control-bad.tf";
		const rows: WireRow[] = [
			...baseRows,
			{
				t: lastT + 10,
				dir: "send",
				kind: "notification",
				method: "textDocument/didOpen",
				uri: watchedControlUri,
				version: 1,
			},
			{
				t: lastT + 10 + controlWindow,
				dir: "send",
				kind: "notification",
				method: "textDocument/didClose",
				uri: watchedControlUri,
			},
		];
		const res = classifyWatchedFilesNotice(rows, {
			uri: opened(baseRows),
			watchedUri,
			watchedControlUri,
		});
		expect(res.cell).toBe("inconclusive");
		expect(res.raw?.freshControlAnswered).toBe(false);
	});
});

describe("the slice-4 probes over real wire logs (#6279 slice 4)", () => {
	it("MIDWRITE_RECOVERY: reads clean replacement as yes, stale leftover as no, and pull server as n/a", () => {
		const tsRows = wire("typescript-language-server-5.3.0-6279s3");
		const tsUri = opened(tsRows);
		expect(
			classifyMidwriteRecovery(tsRows, { uri: tsUri, cleanVersion: 2 }),
		).toMatchObject({
			cell: "yes",
			raw: { seedCount: expect.any(Number), cleanCount: 0 },
		});
		// Mutate the clean publish to keep a stale diagnostic -> no.
		const unreplaced = tsRows.map((r) =>
			r.method === PUBLISH_METHOD && r.uri === tsUri && r.count === 0
				? { ...r, count: 1, ranges: [[0, 0]] as Array<[number, number]> }
				: r,
		);
		expect(
			classifyMidwriteRecovery(unreplaced, { uri: tsUri, cleanVersion: 2 }),
		).toMatchObject({ cell: "no", raw: { cleanCount: 1 } });
		// Pull server -> n/a.
		const pyRows = wire("pyright-1.1.414-6279s3");
		expect(
			classifyMidwriteRecovery(pyRows, {
				uri: opened(pyRows),
				cleanVersion: 2,
			}).cell,
		).toBe("n/a");
	});

	it("MIDWRITE_RECOVERY: cuts answers at the next change so a lagging publish cannot flip the verdict (F9)", () => {
		const rows: WireRow[] = [
			send(0, "didOpen", 1),
			publish(1, 1, 2),
			send(2, "didChange", 2),
			publish(3, 2, 1),
			send(4, "didChange", 3),
			publish(5, 3, 0),
			publish(6, 2, 0),
		];
		expect(
			classifyMidwriteRecovery(rows, { uri: DOC, cleanVersion: 2 }),
		).toMatchObject({
			cell: "no",
			raw: { seedCount: 2, cleanCount: 1 },
		});
	});

	it("SERVER_STATUS_READY: reads quiescent readiness, flags empty-before-quiescent followed by non-empty, and keeps legacy logs inconclusive", () => {
		const raRows = wire("rust-analyzer-1.100.0-6279s3");
		const raUri = opened(raRows);
		// Legacy slice-3 log has experimental/serverStatus without serverStatus payload -> inconclusive.
		expect(classifyServerStatusReady(raRows, { uri: raUri })).toMatchObject({
			cell: "inconclusive",
			raw: { quiescent: false },
		});
		// With quiescent:true after an empty publish and before a non-empty publish -> no (policy-unmet).
		const earlyEmpty: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: raUri,
				count: 0,
				ranges: [],
			},
			{
				t: 2,
				dir: "recv",
				kind: "notification",
				method: "experimental/serverStatus",
				serverStatus: { health: "ok", quiescent: true },
			},
			{
				t: 3,
				dir: "recv",
				kind: "notification",
				method: PUBLISH_METHOD,
				uri: raUri,
				count: 1,
				ranges: [[1, 0]],
			},
		];
		expect(classifyServerStatusReady(earlyEmpty, { uri: raUri })).toMatchObject(
			{
				cell: "no",
				raw: { quiescent: true, emptyBefore: 1, nonEmptyAfter: 1 },
			},
		);
		// Quiescent before any non-empty publish with no empty before -> yes.
		expect(
			classifyServerStatusReady(earlyEmpty.slice(1), { uri: raUri }),
		).toMatchObject({
			cell: "yes",
			raw: { quiescent: true, emptyBefore: 0, nonEmptyAfter: 1 },
		});
		// No experimental/serverStatus -> n/a.
		expect(
			classifyServerStatusReady(
				wire("typescript-language-server-5.3.0-6279s3"),
				{ uri: raUri },
			).cell,
		).toBe("n/a");
	});

	it("SERVER_STATUS_READY: compares only the same document version and requires a ready-interval publish (F2, C3.1, C4.1)", () => {
		const uri = "file:///workspace/doc.ts";
		const notice = (t: number, quiescent: boolean): WireRow => ({
			t,
			dir: "recv",
			kind: "notification",
			method: "experimental/serverStatus",
			serverStatus: { health: "ok", quiescent },
		});
		const pub = (t: number, version: number, count: number): WireRow => ({
			t,
			dir: "recv",
			kind: "notification",
			method: PUBLISH_METHOD,
			uri,
			version,
			count,
			ranges: count > 0 ? [[0, 0]] : [],
		});
		const cross = classifyServerStatusReady(
			[pub(1, 2, 0), notice(2, true), pub(3, 4, 1)],
			{ uri },
		);
		expect(cross.cell).toBe("yes");
		expect(cross.raw).toMatchObject({ emptyBefore: 1, nonEmptyAfter: 1 });
		expect(
			classifyServerStatusReady([pub(1, 2, 0), notice(2, true), pub(3, 2, 1)], {
				uri,
			}).cell,
		).toBe("no");
		expect(
			classifyServerStatusReady(
				[notice(1, false), pub(2, 2, 0), notice(3, true)],
				{ uri },
			).cell,
		).toBe("inconclusive");
	});

	it("CONTENT_MODIFIED_RETRY: reads n/a when absent and inconclusive when -32801 arrives", () => {
		const tsRows = wire("typescript-language-server-5.3.0-6279s3");
		expect(classifyContentModifiedRetry(tsRows)).toMatchObject({
			cell: "n/a",
			raw: { contentModified: 0 },
		});
		const withCm: WireRow[] = [
			...tsRows,
			{ t: 99, dir: "recv", kind: "response", id: 5, errorCode: -32801 },
		];
		expect(classifyContentModifiedRetry(withCm)).toMatchObject({
			cell: "inconclusive",
			raw: { contentModified: 1 },
		});
	});

	it("CONFIGURATION_ANSWER: verifies response array length matches requested items", () => {
		const good: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "workspace/configuration",
				id: 1,
				configItems: 2,
			},
			{ t: 2, dir: "send", kind: "response", id: 1, resultLength: 2 },
		];
		expect(classifyConfigurationAnswer(good)).toMatchObject({
			cell: "yes",
			raw: { requests: 1, answered: 1, checked: 1, bad: 0 },
		});
		const mismatch: WireRow[] = [
			good[0],
			{ t: 2, dir: "send", kind: "response", id: 1, resultLength: 1 },
		];
		expect(classifyConfigurationAnswer(mismatch)).toMatchObject({
			cell: "no",
			raw: { bad: 1 },
		});
		// Legacy pyright log without configItems/resultLength -> inconclusive, not yes.
		expect(
			classifyConfigurationAnswer(wire("pyright-1.1.414-6279s3")).cell,
		).toBe("inconclusive");
	});

	it("CONFIGURATION_ANSWER and WORKSPACE_FOLDERS_ANSWER: keep partially checked responses inconclusive (F8, C5.1)", () => {
		const partialConfig: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "workspace/configuration",
				id: 1,
				configItems: 2,
			},
			{ t: 2, dir: "send", kind: "response", id: 1, resultLength: 2 },
			{
				t: 3,
				dir: "recv",
				kind: "request",
				method: "workspace/configuration",
				id: 2,
			},
			{ t: 4, dir: "send", kind: "response", id: 2 },
		];
		expect(classifyConfigurationAnswer(partialConfig)).toMatchObject({
			cell: "inconclusive",
			raw: { requests: 2, answered: 2, checked: 1, bad: 0 },
		});
		const partialFolders: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "workspace/workspaceFolders",
				id: 1,
			},
			{ t: 2, dir: "send", kind: "response", id: 1, resultLength: 1 },
			{
				t: 3,
				dir: "recv",
				kind: "request",
				method: "workspace/workspaceFolders",
				id: 2,
			},
			{ t: 4, dir: "send", kind: "response", id: 2 },
		];
		expect(classifyWorkspaceFoldersAnswer(partialFolders)).toMatchObject({
			cell: "inconclusive",
			raw: { requests: 2, answered: 2, checked: 1, bad: 0 },
		});
	});

	it("CONFIGURATION_PUSH: reads post-initialized push on pyright as yes and pre-initialized push as no", () => {
		const pyRows = wire("pyright-1.1.414-6279s3");
		expect(classifyConfigurationPush(pyRows).cell).toBe("yes");
		const beforeInit: WireRow[] = [
			{
				t: 1,
				dir: "send",
				kind: "notification",
				method: "workspace/didChangeConfiguration",
			},
			{ t: 2, dir: "send", kind: "notification", method: "initialized" },
		];
		expect(classifyConfigurationPush(beforeInit)).toMatchObject({
			cell: "no",
			raw: { beforeInit: 1 },
		});
		expect(classifyConfigurationPush(wire("clangd-22.1.0-6279s3")).cell).toBe(
			"n/a",
		);
	});

	it("WORKSPACE_FOLDERS_ANSWER: accepts array or null response and rejects invalid or missing response", () => {
		const good: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "workspace/workspaceFolders",
				id: 1,
			},
			{ t: 2, dir: "send", kind: "response", id: 1, resultLength: 1 },
		];
		expect(classifyWorkspaceFoldersAnswer(good).cell).toBe("yes");
		expect(
			classifyWorkspaceFoldersAnswer([
				good[0],
				{ t: 2, dir: "send", kind: "response", id: 1, resultNull: true },
			]).cell,
		).toBe("yes");
		expect(
			classifyWorkspaceFoldersAnswer([
				good[0],
				{ t: 2, dir: "send", kind: "response", id: 1, resultType: "string" },
			]).cell,
		).toBe("no");
		expect(classifyWorkspaceFoldersAnswer([good[0]]).cell).toBe("no");
		// Legacy ast-grep log without resultLength -> inconclusive.
		expect(classifyWorkspaceFoldersAnswer(wire("ast-grep-6279s3")).cell).toBe(
			"inconclusive",
		);
	});

	it("CAPABILITY_GATED_REQUEST: reads typescript and pyright as yes and flags an ungated request as no", () => {
		const tsRows = wire("typescript-language-server-5.3.0-6279s3");
		expect(classifyCapabilityGatedRequest(tsRows).cell).toBe("yes");
		const pyRows = wire("pyright-1.1.414-6279s3");
		expect(classifyCapabilityGatedRequest(pyRows).cell).toBe("yes");
		const withUngated: WireRow[] = [
			...tsRows,
			{
				t: 99_999,
				dir: "send",
				kind: "request",
				method: "textDocument/declaration",
				id: 999,
			},
		];
		expect(classifyCapabilityGatedRequest(withUngated)).toMatchObject({
			cell: "no",
			raw: { ungated: ["textDocument/declaration"] },
		});
	});

	it("DYNAMIC_REGISTRATION and DYNAMIC_UNREGISTRATION: reads pyright as yes and flags malformed or unknown ids", () => {
		const pyRows = wire("pyright-1.1.414-6279s3");
		expect(classifyDynamicRegistration(pyRows).cell).toBe("yes");
		expect(classifyDynamicUnregistration(pyRows).cell).toBe("yes");

		const malformedReg: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "client/registerCapability",
				id: 1,
				registrations: [{ id: "", method: "textDocument/diagnostic" }],
			},
			{ t: 2, dir: "send", kind: "response", id: 1 },
		];
		expect(classifyDynamicRegistration(malformedReg)).toMatchObject({
			cell: "no",
			raw: { malformed: 1 },
		});

		const unknownUnreg: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "client/unregisterCapability",
				id: 2,
				registrations: [
					{ id: "never-registered", method: "textDocument/diagnostic" },
				],
			},
			{ t: 2, dir: "send", kind: "response", id: 2 },
		];
		expect(classifyDynamicUnregistration(unknownUnreg)).toMatchObject({
			cell: "no",
			raw: { unknown: 1 },
		});
		const missingUnregList: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "client/unregisterCapability",
				id: 3,
			},
			{ t: 2, dir: "send", kind: "response", id: 3 },
		];
		expect(classifyDynamicUnregistration(missingUnregList)).toMatchObject({
			cell: "no",
			raw: { requests: 1, entries: 0, malformed: 1, unknown: 0, unanswered: 0 },
		});
	});

	it("PROGRESS_CREATE_ANSWER: reads rust-analyzer and gleam as yes and flags unanswered create requests", () => {
		expect(
			classifyProgressCreateAnswer(wire("rust-analyzer-1.100.0-6279s3")).cell,
		).toBe("yes");
		expect(
			classifyProgressCreateAnswer(wire("gleam-ci-49952482867")).cell,
		).toBe("yes");
		const unanswered: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "request",
				method: "window/workDoneProgress/create",
				id: "tok-1",
			},
		];
		expect(classifyProgressCreateAnswer(unanswered)).toMatchObject({
			cell: "no",
			raw: { bad: 1 },
		});
	});

	it("SHOW_MESSAGE and TELEMETRY_EVENT: validate notification shape and reject client responses", () => {
		const validMsg: WireRow[] = [
			{
				t: 1,
				dir: "recv",
				kind: "notification",
				method: "window/showMessage",
				showMessage: { type: 3, hasMessage: true },
			},
		];
		expect(classifyShowMessage(validMsg).cell).toBe("yes");
		expect(
			classifyShowMessage([
				{
					t: 1,
					dir: "recv",
					kind: "notification",
					method: "window/showMessage",
					showMessage: { type: 5, hasMessage: true },
				},
			]).cell,
		).toBe("yes");
		expect(
			classifyShowMessage([
				{
					t: 1,
					dir: "recv",
					kind: "notification",
					method: "window/showMessage",
					showMessage: { type: 6, hasMessage: true },
				},
			]).cell,
		).toBe("no");
		expect(
			classifyShowMessage([
				{
					t: 1,
					dir: "recv",
					kind: "notification",
					method: "window/showMessage",
					showMessage: { type: 99, hasMessage: true },
				},
			]).cell,
		).toBe("no");
		expect(
			classifyTelemetryEvent([
				{
					t: 1,
					dir: "recv",
					kind: "notification",
					method: "telemetry/event",
				},
			]).cell,
		).toBe("yes");
		expect(
			classifyTelemetryEvent([
				{
					t: 1,
					dir: "recv",
					kind: "request",
					method: "telemetry/event",
					id: 7,
				},
			]).cell,
		).toBe("no");
	});

	it("wireRow records slice-4 fields (serverStatus, configItems, showMessage, resultLength, resultNull)", () => {
		const opts = { t0: 0, workspaceUri: "file:///tmp/ws" };
		expect(
			wireRow(
				{
					type: "recv-notification",
					timestamp: 5,
					message: {
						method: "experimental/serverStatus",
						params: { health: "ok", quiescent: true },
					},
				},
				opts,
			).serverStatus,
		).toEqual({ health: "ok", quiescent: true });
		expect(
			wireRow(
				{
					type: "recv-request",
					timestamp: 6,
					message: {
						id: 1,
						method: "workspace/configuration",
						params: { items: [{ section: "a" }, { section: "b" }] },
					},
				},
				opts,
			).configItems,
		).toBe(2);
		expect(
			wireRow(
				{
					type: "send-response",
					timestamp: 7,
					message: { id: 1, result: [null, {}] },
				},
				opts,
			).resultLength,
		).toBe(2);
		expect(
			wireRow(
				{
					type: "send-response",
					timestamp: 8,
					message: { id: 2, result: null },
				},
				opts,
			).resultNull,
		).toBe(true);
		expect(
			wireRow(
				{
					type: "recv-notification",
					timestamp: 9,
					message: {
						method: "window/showMessage",
						params: { type: 2, message: "hello" },
					},
				},
				opts,
			).showMessage,
		).toEqual({ type: 2, hasMessage: true });
	});
});

describe("the slice-5 probes over wire rows (#6279 slice 5)", () => {
	const opts = { t0: 0, workspaceUri: "file:///workspace" };
	const rowAt = (
		t: number,
		type: string,
		message: Record<string, unknown>,
	): WireRow => wireRow({ type, timestamp: t, message } as never, opts);
	const initRows = (
		capabilities: Record<string, unknown> = {},
		declares: Record<string, unknown> = {},
	): WireRow[] => [
		rowAt(0, "send-request", {
			id: 0,
			method: "initialize",
			params: { capabilities: declares },
		}),
		rowAt(1, "receive-response", {
			id: 0,
			result: { capabilities },
		}),
	];
	const request = (
		t: number,
		id: number,
		method: string,
		params: Record<string, unknown> = {},
		extra: Partial<WireRow> = {},
	): WireRow => ({
		...rowAt(t, "send-request", { id, method, params }),
		...extra,
	});
	const response = (t: number, id: number, result: unknown): WireRow =>
		rowAt(t, "receive-response", { id, result });
	const range = {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	};
	const location = { uri: "file:///workspace/a.ts", range };
	const link = {
		targetUri: "file:///workspace/a.ts",
		targetRange: range,
		targetSelectionRange: range,
	};
	const docSymbol = { name: "x", kind: 12, range, selectionRange: range };
	const symbolInfo = { name: "x", kind: 12, location };
	const workspaceSymbol = { name: "x", kind: 12, location };
	const callItem = {
		name: "x",
		kind: 12,
		uri: "file:///workspace/a.ts",
		range,
		selectionRange: range,
	};

	it("LOCATION_RESULT_SHAPES: validates Location and LocationLink shapes and linkSupport", () => {
		const base = [
			...initRows({ definitionProvider: true }),
			request(2, 1, "textDocument/definition", {}),
			response(3, 1, [location]),
		];
		expect(
			classifyLocationResultShapes(base, {
				capabilities: { definitionProvider: true },
			}).cell,
		).toBe("yes");
		const links = [
			...initRows({ definitionProvider: true }),
			request(2, 1, "textDocument/definition", {}),
			response(3, 1, [link]),
		];
		expect(
			classifyLocationResultShapes(links, {
				capabilities: { definitionProvider: true },
			}),
		).toMatchObject({ cell: "no", raw: { linksWithoutSupport: 1 } });
		const withSupport = links.map((r) =>
			r.method === "initialize" && r.declares
				? { ...r, declares: { ...r.declares, linkSupport: true } }
				: r,
		);
		expect(
			classifyLocationResultShapes(withSupport, {
				capabilities: { definitionProvider: true },
			}).cell,
		).toBe("yes");
		const bad = [
			...initRows({ definitionProvider: true }),
			request(2, 1, "textDocument/definition", {}),
			response(3, 1, "nope"),
		];
		expect(
			classifyLocationResultShapes(bad, {
				capabilities: { definitionProvider: true },
			}).cell,
		).toBe("no");
		const waited = [
			...initRows({ definitionProvider: true }),
			request(2, 1, "textDocument/definition", {}),
		];
		expect(
			classifyLocationResultShapes(waited, {
				capabilities: { definitionProvider: true },
			}).cell,
		).toBe("inconclusive");
		expect(
			classifyLocationResultShapes(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("NULL_IS_NO_RESULT: accepts null, empty, and valid results and refuses others", () => {
		const rows = [
			...initRows({ referencesProvider: true, hoverProvider: true }),
			request(2, 1, "textDocument/references", {}),
			response(3, 1, null),
			request(4, 2, "textDocument/hover", {}),
			response(5, 2, { contents: "x" }),
		];
		const caps = { referencesProvider: true, hoverProvider: true };
		expect(classifyNullIsNoResult(rows, { capabilities: caps })).toMatchObject({
			cell: "yes",
			raw: { nulls: 1 },
		});
		const bad = [
			...initRows(caps),
			request(2, 1, "textDocument/references", {}),
			response(3, 1, "bad"),
		];
		expect(classifyNullIsNoResult(bad, { capabilities: caps }).cell).toBe("no");
		const waited = [...initRows(caps), request(2, 1, "textDocument/hover", {})];
		expect(classifyNullIsNoResult(waited, { capabilities: caps }).cell).toBe(
			"inconclusive",
		);
		expect(
			classifyNullIsNoResult(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("DOCUMENT_SYMBOL_SHAPES: accepts DocumentSymbol[] or SymbolInformation[] whole and null, never a mixture", () => {
		const caps = { documentSymbolProvider: true };
		for (const [name, result] of [
			["DocumentSymbol[]", [docSymbol]],
			["SymbolInformation[]", [symbolInfo]],
			["null", null],
		] as const) {
			const rows = [
				...initRows(caps),
				request(2, 1, "textDocument/documentSymbol", {}),
				response(3, 1, result),
			];
			expect(
				classifyDocumentSymbolShapes(rows, { capabilities: caps }).cell,
				name,
			).toBe("yes");
		}
		const mixed = [
			...initRows(caps),
			request(2, 1, "textDocument/documentSymbol", {}),
			response(3, 1, [docSymbol, symbolInfo]),
		];
		expect(
			classifyDocumentSymbolShapes(mixed, { capabilities: caps }).cell,
		).toBe("no");
		const bad = [
			...initRows(caps),
			request(2, 1, "textDocument/documentSymbol", {}),
			response(3, 1, [{ name: "x" }]),
		];
		expect(classifyDocumentSymbolShapes(bad, { capabilities: caps }).cell).toBe(
			"no",
		);
		const legacy: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/documentSymbol", {}),
			{ t: 3, dir: "recv", kind: "response", id: 1 },
		];
		expect(
			classifyDocumentSymbolShapes(legacy, { capabilities: caps }).cell,
		).toBe("inconclusive");
		expect(
			classifyDocumentSymbolShapes(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("WORKSPACE_SYMBOL_SHAPES: requires resolveSupport for a range-less location", () => {
		const caps = { workspaceSymbolProvider: true };
		const withRange = [
			...initRows(caps),
			request(2, 1, "workspace/symbol", {}),
			response(3, 1, [workspaceSymbol]),
		];
		expect(
			classifyWorkspaceSymbolShapes(withRange, { capabilities: caps }).cell,
		).toBe("yes");
		const noRange = {
			name: "x",
			kind: 12,
			location: { uri: "file:///workspace/a.ts" },
		};
		const missing = [
			...initRows(caps),
			request(2, 1, "workspace/symbol", {}),
			response(3, 1, [noRange]),
		];
		expect(
			classifyWorkspaceSymbolShapes(missing, { capabilities: caps }),
		).toMatchObject({ cell: "no", raw: { invalid: 1 } });
		const supported = missing.map((r) =>
			r.method === "initialize" && r.declares
				? {
						...r,
						declares: { ...r.declares, workspaceSymbolResolveSupport: true },
					}
				: r,
		);
		expect(
			classifyWorkspaceSymbolShapes(supported, { capabilities: caps }).cell,
		).toBe("yes");
		const bad = [
			...initRows(caps),
			request(2, 1, "workspace/symbol", {}),
			response(3, 1, { not: "array" }),
		];
		expect(
			classifyWorkspaceSymbolShapes(bad, { capabilities: caps }).cell,
		).toBe("no");
		expect(
			classifyWorkspaceSymbolShapes(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("CALL_HIERARCHY_TWO_STEP: asks calls only for a prepared item and validates replies", () => {
		const caps = { callHierarchyProvider: true };
		const good = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, [callItem]),
			request(4, 2, "callHierarchy/incomingCalls", { item: callItem }),
			response(5, 2, [{ from: callItem, fromRanges: [range] }]),
			request(6, 3, "callHierarchy/outgoingCalls", { item: callItem }),
			response(7, 3, [{ to: callItem, fromRanges: [range] }]),
		];
		expect(
			classifyCallHierarchyTwoStep(good, { capabilities: caps }).cell,
		).toBe("yes");
		const empty = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, null),
		];
		expect(
			classifyCallHierarchyTwoStep(empty, { capabilities: caps }).cell,
		).toBe("n/a");
		const noPrepare = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, null),
			request(4, 2, "callHierarchy/incomingCalls", {}),
			response(5, 2, []),
		];
		expect(
			classifyCallHierarchyTwoStep(noPrepare, { capabilities: caps }).cell,
		).toBe("no");
		expect(
			classifyCallHierarchyTwoStep(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("VERSIONED_EDIT_STALE: requires a version on every documentChanges text edit", () => {
		const apply = (versioned: boolean): WireRow[] =>
			[
				{
					t: 1,
					dir: "recv",
					kind: "request",
					method: "workspace/applyEdit",
					id: 1,
					edit: {
						shape: "documentChanges",
						entries: 1,
						resourceOps: 0,
						versionedTextEdits: versioned ? 1 : 0,
						unversionedTextEdits: versioned ? 0 : 1,
					},
				},
			] as WireRow[];
		expect(classifyVersionedEditStale(apply(true))).toMatchObject({
			cell: "yes",
			raw: { versioned: 1, unversioned: 0 },
		});
		expect(classifyVersionedEditStale(apply(false))).toMatchObject({
			cell: "no",
			raw: { unversioned: 1 },
		});
		expect(
			classifyVersionedEditStale([
				{
					t: 1,
					dir: "recv",
					kind: "request",
					method: "workspace/applyEdit",
					id: 1,
					edit: { shape: "changes" },
				},
			]).cell,
		).toBe("n/a");
		expect(
			classifyVersionedEditStale([
				{
					t: 1,
					dir: "recv",
					kind: "request",
					method: "workspace/applyEdit",
					id: 1,
					edit: { shape: "documentChanges", entries: 1, resourceOps: 0 },
				},
			]).cell,
		).toBe("inconclusive");
		const withChangesResult = [
			...initRows({}),
			rowAt(1, "receive-request", {
				id: 10,
				method: "workspace/applyEdit",
				params: {
					edit: {
						documentChanges: [
							{
								textDocument: {
									uri: "file:///workspace/a.ts",
									version: 2,
								},
								edits: [{ range, newText: "x" }],
							},
						],
					},
				},
			}),
			request(2, 3, "textDocument/rename", {}),
			response(3, 3, {
				changes: { "file:///workspace/a.ts": [{ range, newText: "x" }] },
			}),
		];
		expect(classifyVersionedEditStale(withChangesResult)).toMatchObject({
			cell: "yes",
			raw: { versioned: 1, unversioned: 0, unchecked: 0 },
		});
	});

	it("EXECUTE_COMMAND_EDITS: verifies advertisement and the applyEdit window", () => {
		const caps = { executeCommandProvider: { commands: ["c"] } };
		const base: WireRow[] = [
			...initRows(caps),
			request(2, 1, "workspace/executeCommand", {}, { command: "c" }),
			{
				t: 3,
				dir: "recv",
				kind: "request",
				method: "workspace/applyEdit",
				id: 2,
			},
			response(4, 1, null),
		];
		expect(
			classifyExecuteCommandEdits(base, { capabilities: caps }),
		).toMatchObject({ cell: "yes", raw: { inWindow: 1 } });
		const ungated: WireRow[] = [
			...initRows(caps),
			request(2, 1, "workspace/executeCommand", {}, { command: "bad" }),
			response(3, 1, null),
		];
		expect(
			classifyExecuteCommandEdits(ungated, { capabilities: caps }),
		).toMatchObject({ cell: "no", raw: { ungated: 1 } });
		const late: WireRow[] = [
			...initRows(caps),
			request(2, 1, "workspace/executeCommand", {}, { command: "c" }),
			response(3, 1, null),
			{
				t: 4,
				dir: "recv",
				kind: "request",
				method: "workspace/applyEdit",
				id: 2,
			},
		];
		expect(classifyExecuteCommandEdits(late, { capabilities: caps }).cell).toBe(
			"no",
		);
		expect(classifyExecuteCommandEdits([]).cell).toBe("n/a");
	});

	it("RENAME_RESULT: accepts WorkspaceEdit or null and refuses other shapes", () => {
		const caps = { renameProvider: true };
		const rows = (result: unknown) => [
			...initRows(caps),
			request(2, 1, "textDocument/rename", {}),
			response(3, 1, result),
		];
		expect(classifyRenameResult(rows(null), { capabilities: caps }).cell).toBe(
			"yes",
		);
		expect(
			classifyRenameResult(
				rows({ changes: { "file:///workspace/a.ts": [] } }),
				{
					capabilities: caps,
				},
			).cell,
		).toBe("yes");
		expect(classifyRenameResult(rows({}), { capabilities: caps }).cell).toBe(
			"yes",
		);
		expect(classifyRenameResult(rows("bad"), { capabilities: caps }).cell).toBe(
			"no",
		);
		expect(
			classifyRenameResult(initRows(caps), { capabilities: caps }).cell,
		).toBe("inconclusive");
		expect(classifyRenameResult(initRows({}), { capabilities: {} }).cell).toBe(
			"n/a",
		);
	});

	it("CODE_ACTION_RESOLVE: sends resolve only to a server declaring resolveProvider", () => {
		const caps = { codeActionProvider: { resolveProvider: false } };
		const action = { title: "fix", data: {} };
		const rows = [
			...initRows(caps),
			request(2, 1, "textDocument/codeAction", {}),
			response(3, 1, [action]),
		];
		expect(
			classifyCodeActionResolve(rows, { capabilities: caps }),
		).toMatchObject({ cell: "yes", raw: { declaredResolve: false } });
		const resolved = [
			...rows,
			request(4, 2, "codeAction/resolve", {}),
			response(5, 2, action),
		];
		expect(
			classifyCodeActionResolve(resolved, { capabilities: caps }),
		).toMatchObject({ cell: "no", raw: { resolveSentToUndeclared: 1 } });
		const declared = { codeActionProvider: { resolveProvider: true } };
		const allowed = [
			...initRows(declared),
			request(2, 1, "textDocument/codeAction", {}),
			response(3, 1, [action]),
			request(4, 2, "codeAction/resolve", {}),
			response(5, 2, action),
		];
		expect(
			classifyCodeActionResolve(allowed, { capabilities: declared }).cell,
		).toBe("yes");
		expect(
			classifyCodeActionResolve(
				[
					...initRows(caps),
					request(2, 1, "textDocument/codeAction", {}),
					response(3, 1, []),
				],
				{ capabilities: caps },
			).cell,
		).toBe("n/a");
		const boolCaps = { codeActionProvider: true };
		const boolRows = [
			...initRows(boolCaps),
			request(2, 1, "textDocument/codeAction", {}),
			response(3, 1, [action]),
			request(4, 2, "codeAction/resolve", {}),
			response(5, 2, action),
		];
		expect(
			classifyCodeActionResolve(boolRows, { capabilities: boolCaps }),
		).toMatchObject({
			cell: "no",
			raw: { declaredResolve: false, resolveSentToUndeclared: 1 },
		});
	});

	it("WILL_RENAME_EDIT: accepts WorkspaceEdit or null, and fails closed on a missing answer", () => {
		const caps = {
			workspace: {
				fileOperations: { willRename: [{ pattern: { glob: "**/*" } }] },
			},
		};
		const rows = (result: unknown) => [
			...initRows(caps),
			request(2, 1, "workspace/willRenameFiles", {}),
			response(3, 1, result),
		];
		expect(
			classifyWillRenameEdit(rows(null), { capabilities: caps }).cell,
		).toBe("yes");
		expect(
			classifyWillRenameEdit(rows({ documentChanges: [] }), {
				capabilities: caps,
			}).cell,
		).toBe("yes");
		expect(classifyWillRenameEdit(rows({}), { capabilities: caps }).cell).toBe(
			"yes",
		);
		expect(
			classifyWillRenameEdit(rows("bad"), { capabilities: caps }).cell,
		).toBe("no");
		expect(
			classifyWillRenameEdit(initRows(caps), { capabilities: caps }).cell,
		).toBe("inconclusive");
		expect(
			classifyWillRenameEdit(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("FILE_OPERATION_NOTICES: validates FileRename and FileCreate shapes, keeps legacy logs inconclusive, and names undriven didDelete", async () => {
		const renameCaps = {
			workspace: {
				fileOperations: { didRename: [{ pattern: { glob: "**/*" } }] },
			},
		};
		const notice: WireRow[] = [
			...initRows(renameCaps),
			rowAt(2, "send-notification", {
				method: "workspace/didRenameFiles",
				params: {
					files: [
						{
							oldUri: "file:///workspace/a.ts",
							newUri: "file:///workspace/b.ts",
						},
					],
				},
			}),
		];
		expect(notice[2].filePairs).toEqual([
			{ oldUri: "file:///workspace/a.ts", newUri: "file:///workspace/b.ts" },
		]);
		expect(
			classifyFileOperationNotices(notice, { capabilities: renameCaps }),
		).toMatchObject({ cell: "yes", raw: { invalid: 0 } });
		expect(
			judgeRow(
				{ id: "FILE_OPERATION_NOTICES", kind: "spec" },
				classifyFileOperationNotices(notice, { capabilities: renameCaps }),
				renameCaps,
			).agreement,
		).toBe("conforms");
		const malformed: WireRow[] = [
			...initRows(renameCaps),
			rowAt(2, "send-notification", {
				method: "workspace/didRenameFiles",
				params: { files: "not-an-array" },
			}),
		];
		expect(
			classifyFileOperationNotices(malformed, { capabilities: renameCaps }),
		).toMatchObject({ cell: "no", raw: { invalid: 1 } });
		const legacy: WireRow[] = [
			...initRows(renameCaps),
			{
				t: 2,
				dir: "send",
				kind: "notification",
				method: "workspace/didRenameFiles",
			},
		];
		expect(
			classifyFileOperationNotices(legacy, { capabilities: renameCaps }),
		).toMatchObject({ cell: "inconclusive", raw: { invalid: 0 } });
		const opengrep = wire("opengrep-1.30.0-6279s3");
		expect(cells(opengrep).FILE_OPERATION_NOTICES).toMatchObject({
			cell: "inconclusive",
			raw: { invalid: 0 },
		});
		const createCaps = {
			workspace: {
				fileOperations: {
					didCreate: [{ pattern: { glob: "**/*" } }],
					didDelete: [{ pattern: { glob: "**/*" } }],
				},
			},
		};
		const createNotice = [
			...initRows(createCaps),
			rowAt(2, "send-notification", {
				method: "workspace/didCreateFiles",
				params: { files: [{ uri: "file:///workspace/c.ts" }] },
			}),
		];
		expect(
			classifyFileOperationNotices(createNotice, { capabilities: createCaps }),
		).toMatchObject({
			cell: "yes",
			raw: { declaredDidDelete: true },
		});
		const malformedCreate = [
			...initRows(createCaps),
			rowAt(2, "send-notification", {
				method: "workspace/didCreateFiles",
				params: {},
			}),
		];
		expect(
			classifyFileOperationNotices(malformedCreate, {
				capabilities: createCaps,
			}),
		).toMatchObject({ cell: "no", raw: { invalid: 1 } });
		const createPlan = fileOperationProbePlan(createCaps);
		expect(createPlan.sends).toMatchObject({
			willRename: false,
			didRename: false,
			didCreate: true,
		});
		expect(createPlan.notDriven?.didDelete).toContain("didCreateFiles");
		// #6712: gopls declared didCreate and production withholds the notice; the
		// probe sent it anyway, so the nightly read "conforms" for it.
		const withheld = fileOperationProbePlan(
			createCaps,
			LSP_SERVERS.find((server) => server.id === "go"),
		);
		expect(withheld.sends.didCreate).toBe(false);
		expect(withheld.notDriven.didCreate).toContain("leaves-stale");
		const driven: string[] = [];
		await driveFileOperationProbes(
			createPlan,
			{ oldPath: "/a", newPath: "/b", createUri: "file:///workspace/c.ts" },
			{
				willRename: () => driven.push("willRename"),
				didRename: () => driven.push("didRename"),
				didCreate: (uri) => driven.push(`didCreate:${uri}`),
			},
		);
		expect(driven).toEqual(["didCreate:file:///workspace/c.ts"]);
		expect(
			classifyFileOperationNotices(initRows(renameCaps), {
				capabilities: renameCaps,
			}).cell,
		).toBe("inconclusive");
		expect(
			classifyFileOperationNotices(initRows({}), { capabilities: {} }).cell,
		).toBe("n/a");
	});

	it("writes slice-5 wire fields from trace records", () => {
		const result = rowAt(3, "receive-response", {
			id: 1,
			result: [{ name: "x", kind: 12, range, selectionRange: range }],
		});
		expect(result.resultShape).toMatchObject({
			array: true,
			count: 1,
			documentSymbols: 1,
			documentSymbolItems: 1,
		});
		const edit = rowAt(4, "receive-response", {
			id: 2,
			result: {
				documentChanges: [
					{
						textDocument: { uri: "file:///workspace/a.ts", version: 2 },
						edits: [],
					},
					{ textDocument: { uri: "file:///workspace/a.ts" }, edits: [] },
				],
			},
		});
		expect(edit.resultEdit).toMatchObject({
			shape: "documentChanges",
			versionedTextEdits: 1,
			unversionedTextEdits: 1,
		});
		const command = rowAt(5, "send-request", {
			id: 3,
			method: "workspace/executeCommand",
			params: { command: "c" },
		});
		expect(command.command).toBe("c");
		const pairsForRename = rowAt(6, "send-notification", {
			method: "workspace/didRenameFiles",
			params: {
				files: [
					{
						oldUri: "file:///workspace/a.ts",
						newUri: "file:///workspace/other.ts",
					},
				],
			},
		});
		expect(pairsForRename.filePairs).toEqual([
			{
				oldUri: "file:///workspace/a.ts",
				newUri: "file:///workspace/other.ts",
			},
		]);
		const created = rowAt(6.5, "send-notification", {
			method: "workspace/didCreateFiles",
			params: { files: [{ uri: "file:///workspace/new.ts" }] },
		});
		expect(created.files).toEqual(["file:///workspace/new.ts"]);
		const malformedCreate = rowAt(6.6, "send-notification", {
			method: "workspace/didCreateFiles",
			params: {},
		});
		expect(malformedCreate.files).toEqual([]);
		const pairs = rowAt(7, "send-request", {
			id: 4,
			method: "workspace/willRenameFiles",
			params: {
				files: [
					{
						oldUri: "file:///workspace/a.ts",
						newUri: "file:///workspace/b.ts",
					},
				],
			},
		});
		expect(pairs.filePairs).toEqual([
			{ oldUri: "file:///workspace/a.ts", newUri: "file:///workspace/b.ts" },
		]);
		const reg = rowAt(8, "receive-request", {
			id: 5,
			method: "client/registerCapability",
			params: {
				registrations: [
					{
						id: "e",
						method: "workspace/executeCommand",
						registerOptions: { commands: ["a", "b"] },
					},
				],
			},
		});
		expect(reg.registrations?.[0]).toMatchObject({ commands: ["a", "b"] });
	});

	it("derives the batched request window from a measured span, never a fixed cap", () => {
		expect(probeRequestWindowMs(100)).toBe(1200);
		expect(probeRequestWindowMs(900)).toBe(2800);
	});

	it("CALL_HIERARCHY_TWO_STEP: requires a prepare reply before the calls, and the prepared item itself", () => {
		const caps = { callHierarchyProvider: true };
		const ordered = [
			...initRows(caps),
			request(2, 1, "callHierarchy/incomingCalls", { item: callItem }),
			request(3, 2, "textDocument/prepareCallHierarchy", {}),
			response(4, 1, []),
			response(5, 2, [callItem]),
		];
		expect(
			classifyCallHierarchyTwoStep(ordered, { capabilities: caps }),
		).toMatchObject({ cell: "no" });
		const forgedItem = {
			...callItem,
			name: "forged",
			uri: "file:///workspace/other.ts",
		};
		const forged = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, [callItem]),
			request(4, 2, "callHierarchy/incomingCalls", { item: forgedItem }),
			response(5, 2, []),
		];
		expect(
			classifyCallHierarchyTwoStep(forged, { capabilities: caps }).cell,
		).toBe("no");
		const malformedPrepare = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, [{ name: "x" }, { bogus: true }]),
		];
		expect(
			classifyCallHierarchyTwoStep(malformedPrepare, {
				capabilities: caps,
			}),
		).toMatchObject({ cell: "no", raw: { prepareEmpty: 0, invalid: 1 } });
		// #6315 F11: the reply is CallHierarchyItem[] | null, never one item.
		const singleObjectPrepare = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy", {}),
			response(3, 1, callItem),
			request(4, 2, "callHierarchy/incomingCalls", { item: callItem }),
			response(5, 2, []),
		];
		expect(
			classifyCallHierarchyTwoStep(singleObjectPrepare, {
				capabilities: caps,
			}),
		).toMatchObject({ cell: "no", raw: { prepareItems: 0, invalid: 1 } });
	});

	it("judges client sends as client-fault, and splits EXECUTE_COMMAND_EDITS's ungated arm from afterResponse", () => {
		const caCaps = { codeActionProvider: { resolveProvider: false } };
		const caRows = [
			...initRows(caCaps),
			request(2, 1, "textDocument/codeAction", {}),
			response(3, 1, [{ title: "fix", data: {} }]),
			request(4, 2, "codeAction/resolve", {}),
			response(5, 2, { title: "fix", data: {} }),
		];
		expect(
			judgeRow(
				{ id: "CODE_ACTION_RESOLVE", kind: "spec" },
				classifyCodeActionResolve(caRows, { capabilities: caCaps }),
				caCaps,
			).agreement,
		).toBe("client-fault");
		const fileOpsCaps = {
			workspace: {
				fileOperations: { didCreate: [{ pattern: { glob: "**/*" } }] },
			},
		};
		const fileOpsRows = [
			...initRows(fileOpsCaps),
			rowAt(2, "send-notification", {
				method: "workspace/didCreateFiles",
				params: { files: [] },
			}),
		];
		expect(
			judgeRow(
				{ id: "FILE_OPERATION_NOTICES", kind: "spec" },
				classifyFileOperationNotices(fileOpsRows, {
					capabilities: fileOpsCaps,
				}),
				fileOpsCaps,
			).agreement,
		).toBe("client-fault");
		const execCaps = { executeCommandProvider: { commands: ["a"] } };
		const ungated = [
			...initRows(execCaps),
			request(2, 1, "workspace/executeCommand", {}, { command: "b" }),
			response(3, 1, null),
		];
		expect(
			judgeRow(
				{ id: "EXECUTE_COMMAND_EDITS", kind: "spec" },
				classifyExecuteCommandEdits(ungated, { capabilities: execCaps }),
				execCaps,
			).agreement,
		).toBe("client-fault");
		const late: WireRow[] = [
			...initRows(execCaps),
			request(2, 1, "workspace/executeCommand", {}, { command: "a" }),
			response(3, 1, null),
			{
				t: 4,
				dir: "recv",
				kind: "request",
				method: "workspace/applyEdit",
				id: 2,
			},
		];
		expect(
			judgeRow(
				{ id: "EXECUTE_COMMAND_EDITS", kind: "spec" },
				classifyExecuteCommandEdits(late, { capabilities: execCaps }),
				execCaps,
			).agreement,
		).toBe("contradicts");
	});
});

describe("#6247 night-2 judging fixes: cancelled probes, allowed errors, save=none (#6247)", () => {
	const opts = { t0: 0, workspaceUri: "file:///workspace" };
	const rowAt = (
		t: number,
		type: string,
		message: Record<string, unknown>,
	): WireRow => wireRow({ type, timestamp: t, message } as never, opts);
	const initRows = (capabilities: Record<string, unknown>): WireRow[] => [
		rowAt(0, "send-request", {
			id: 0,
			method: "initialize",
			params: { capabilities: {} },
		}),
		rowAt(1, "receive-response", { id: 0, result: { capabilities } }),
	];
	const request = (t: number, id: number, method: string): WireRow => ({
		...rowAt(t, "send-request", { id, method, params: {} }),
	});
	const response = (t: number, id: number, result: unknown): WireRow =>
		rowAt(t, "receive-response", { id, result });
	const error = (
		t: number,
		id: number,
		errorCode: number,
		message = "x",
	): WireRow =>
		rowAt(t, "receive-response", {
			id,
			error: { code: errorCode, message },
		});
	const range = {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	};
	const docSymbol = { name: "x", kind: 12, range, selectionRange: range };

	it("DOCUMENT_SYMBOL_SHAPES ignores the CANCEL_REQUEST probe's cancelled request", () => {
		const caps = { documentSymbolProvider: true };
		const rows: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/documentSymbol"),
			response(3, 1, [docSymbol]),
			request(4, 2, "textDocument/documentSymbol"),
			{
				...rowAt(4, "send-notification", {
					method: "$/cancelRequest",
					params: { id: 2 },
				}),
				cancels: 2,
			},
			error(5, 2, -32800),
		];
		expect(
			classifyDocumentSymbolShapes(rows, { capabilities: caps }),
		).toMatchObject({
			cell: "yes",
			raw: { requests: 1, errored: 0, unanswered: 0 },
		});
	});

	it("ignores a server-sent $/cancelRequest colliding with a client request id", () => {
		const caps = { documentSymbolProvider: true };
		const rows: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/documentSymbol"),
			response(3, 1, [docSymbol]),
			request(4, 2, "textDocument/documentSymbol"),
			{
				...rowAt(4, "send-notification", {
					method: "$/cancelRequest",
					params: { id: 2 },
				}),
				cancels: 2,
			},
			error(5, 2, -32800),
			{
				...rowAt(6, "receive-notification", {
					method: "$/cancelRequest",
					params: { id: 1 },
				}),
				cancels: 1,
			},
		];
		expect(
			classifyDocumentSymbolShapes(rows, { capabilities: caps }),
		).toMatchObject({
			cell: "yes",
			raw: { requests: 1, errored: 0, unanswered: 0 },
		});
	});

	it("never certifies a protocol or server error response as an answer", () => {
		const cases = [
			{
				method: "textDocument/definition",
				caps: { definitionProvider: true },
				classify: classifyLocationResultShapes,
				codes: [-32601, -32602, -32603],
				valid: [{ uri: "file:///workspace/a.ts", range }],
			},
			{
				method: "textDocument/hover",
				caps: { hoverProvider: true },
				classify: classifyNullIsNoResult,
				codes: [-32601, -32602, -32603, -32098],
				valid: null,
			},
			{
				method: "textDocument/documentSymbol",
				caps: { documentSymbolProvider: true },
				classify: classifyDocumentSymbolShapes,
				codes: [-32601, -32602, -32603, -32800],
				valid: [docSymbol],
			},
			{
				method: "workspace/symbol",
				caps: { workspaceSymbolProvider: true },
				classify: classifyWorkspaceSymbolShapes,
				codes: [-32601, -32602, -32603],
				valid: [
					{
						name: "x",
						kind: 12,
						location: { uri: "file:///workspace/a.ts", range },
					},
				],
			},
			{
				method: "textDocument/rename",
				caps: { renameProvider: true },
				classify: classifyRenameResult,
				codes: [-32601, -32602, -32603, -32001],
				valid: { changes: { "file:///workspace/a.ts": [] } },
			},
		] as const;
		for (const c of cases) {
			for (const code of c.codes)
				expect(
					c.classify(
						[...initRows(c.caps), request(2, 1, c.method), error(3, 1, code)],
						{ capabilities: c.caps },
					),
					`${c.method} ${code}`,
				).toMatchObject({ cell: "inconclusive", raw: { errored: 1 } });
			for (const code of [-32601, -32603])
				expect(
					c.classify(
						[
							...initRows(c.caps),
							request(2, 1, c.method),
							response(3, 1, c.valid),
							request(4, 2, c.method),
							error(5, 2, code),
						],
						{ capabilities: c.caps },
					),
					`${c.method} valid + ${code}`,
				).toMatchObject({ cell: "inconclusive", raw: { errored: 1 } });
		}
	});

	it("keeps call-hierarchy prepare and call errors inconclusive, never n/a or yes", () => {
		const caps = { callHierarchyProvider: true };
		const callItem = {
			name: "x",
			kind: 12,
			uri: "file:///workspace/a.ts",
			range,
			selectionRange: range,
		};
		const prepared: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy"),
			error(3, 1, -32603),
		];
		expect(
			classifyCallHierarchyTwoStep(prepared, { capabilities: caps }),
		).toMatchObject({ cell: "inconclusive", raw: { prepareErrored: 1 } });
		const callError: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareCallHierarchy"),
			response(3, 1, [callItem]),
			rowAt(4, "send-request", {
				id: 2,
				method: "callHierarchy/incomingCalls",
				params: { item: callItem },
			}),
			error(5, 2, -32603),
			rowAt(6, "send-request", {
				id: 3,
				method: "callHierarchy/outgoingCalls",
				params: { item: callItem },
			}),
			response(7, 3, []),
		];
		expect(
			classifyCallHierarchyTwoStep(callError, { capabilities: caps }),
		).toMatchObject({ cell: "inconclusive", raw: { callErrored: 1 } });
	});

	it("keeps every rename error inconclusive, whatever its code or message", () => {
		const caps = { renameProvider: true };
		const rows = (errorCode: number, message: string) => [
			...initRows(caps),
			request(2, 1, "textDocument/rename"),
			error(3, 1, errorCode, message),
		];
		const cases: Array<[number, string]> = [
			[-32603, "internal parser crashed: ambiguous AST node"],
			[-32603, "Cannot rename: internal server error"],
			[-32803, "internal parser crashed"],
			[-32600, "invalid request: ambiguous parameters"],
			[-32603, "internal parser crashed"],
			[-32602, "conformanceProbeRename is not a valid name"],
			[-32601, "method not found"],
			[-32098, "no reference origin found"],
		];
		for (const [code, message] of cases)
			expect(
				classifyRenameResult(rows(code, message), { capabilities: caps }),
				`${code} ${message}`,
			).toMatchObject({ cell: "inconclusive", raw: { errored: 1 } });
		const mixed = [
			...initRows(caps),
			request(2, 1, "textDocument/rename"),
			response(3, 1, { changes: { "file:///workspace/a.ts": [] } }),
			request(4, 2, "textDocument/rename"),
			error(5, 2, -32803),
		];
		expect(classifyRenameResult(mixed, { capabilities: caps })).toMatchObject({
			cell: "inconclusive",
			raw: { errored: 1, checked: 1 },
		});
	});

	it("keeps prepareRename null or error paired with a rename error inconclusive", () => {
		const caps = { renameProvider: true };
		const cases: Array<[string, WireRow[]]> = [
			[
				"prepare null then -32603",
				[
					...initRows(caps),
					request(2, 1, "textDocument/prepareRename"),
					response(3, 1, null),
					request(4, 2, "textDocument/rename"),
					error(5, 2, -32603, "internal parser crashed"),
				],
			],
			[
				"prepare error then -32603",
				[
					...initRows(caps),
					request(2, 1, "textDocument/prepareRename"),
					error(3, 1, -32803, "cannot rename"),
					request(4, 2, "textDocument/rename"),
					error(5, 2, -32603, "internal parser crashed"),
				],
			],
			[
				"prepare null then -32601",
				[
					...initRows(caps),
					request(2, 1, "textDocument/prepareRename"),
					response(3, 1, null),
					request(4, 2, "textDocument/rename"),
					error(5, 2, -32601, "method not found"),
				],
			],
		];
		for (const [name, rows] of cases)
			expect(
				classifyRenameResult(rows, { capabilities: caps }),
				name,
			).toMatchObject({ cell: "inconclusive" });
	});

	it("judges a spec-allowed rename refusal from the closed reason and fails closed on unknown text", () => {
		const caps = { renameProvider: true };
		const renameError = (
			serverId: string,
			errorCode: number,
			message: string,
		) => [
			...initRows(caps),
			request(2, 1, "textDocument/rename"),
			wireRow(
				{
					type: "receive-response",
					timestamp: 3,
					message: {
						jsonrpc: "2.0",
						id: 1,
						error: { code: errorCode, message },
					},
				},
				{ ...opts, serverId },
			),
		];
		for (const [serverId, code, message, reason] of [
			[
				"shuck",
				-32600,
				"rename is not available here: AmbiguousResolution",
				"rename-not-available",
			],
			["rust", -32803, "Request failed: cannot rename", "request-failed"],
			[
				"gleam",
				-32602,
				"conformance_probe_rename is not a valid name",
				"invalid-name",
			],
		] as const) {
			expect(
				classifyRenameResult(renameError(serverId, code, message), {
					capabilities: caps,
					positionResolved: true,
				}),
				`${serverId} ${reason}`,
			).toMatchObject({
				cell: "n/a",
				raw: { errored: 0, refused: 1, checked: 0 },
			});
		}
		expect(
			classifyRenameResult(
				renameError("rust", -32603, "internal parser crashed"),
				{ capabilities: caps },
			),
		).toMatchObject({ cell: "inconclusive", raw: { errored: 1 } });
		const mixed = [
			...initRows(caps),
			request(2, 1, "textDocument/rename"),
			response(3, 1, { changes: { "file:///workspace/a.ts": [] } }),
			request(4, 2, "textDocument/rename"),
			wireRow(
				{
					type: "receive-response",
					timestamp: 5,
					message: {
						jsonrpc: "2.0",
						id: 2,
						error: {
							code: -32803,
							message: "Request failed: cannot rename",
						},
					},
				},
				{ ...opts, serverId: "rust" },
			),
		];
		expect(
			classifyRenameResult(mixed, {
				capabilities: caps,
				positionResolved: true,
			}),
		).toMatchObject({
			cell: "yes",
			raw: { errored: 0, refused: 1, checked: 1 },
		});
	});

	it("reads prepareRename null or a spec-allowed refusal as inconclusive on a fallback probe position", () => {
		const caps = { renameProvider: true };
		const prepareNull: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareRename"),
			response(3, 1, null),
		];
		expect(
			classifyRenameResult(prepareNull, {
				capabilities: caps,
				positionResolved: false,
			}),
		).toMatchObject({ cell: "inconclusive" });
		expect(
			classifyRenameResult(prepareNull, {
				capabilities: caps,
				positionResolved: true,
			}),
		).toMatchObject({
			cell: "n/a",
			raw: { reason: "prepareRename returned null" },
		});
		const prepareRefusal: WireRow[] = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareRename"),
			wireRow(
				{
					type: "receive-response",
					timestamp: 3,
					message: {
						jsonrpc: "2.0",
						id: 1,
						error: {
							code: -32600,
							message: "rename is not available here: AmbiguousResolution",
						},
					},
				},
				{ ...opts, serverId: "shuck" },
			),
		];
		expect(
			classifyRenameResult(prepareRefusal, {
				capabilities: caps,
				positionResolved: false,
			}),
		).toMatchObject({ cell: "inconclusive" });
		expect(
			classifyRenameResult(prepareRefusal, {
				capabilities: caps,
				positionResolved: true,
			}),
		).toMatchObject({
			cell: "n/a",
			raw: { reason: "prepareRename refused with a spec-allowed refusal" },
		});
	});

	it("admits a refusal label only with its sourced refusal code", () => {
		const caps = { renameProvider: true };
		const renameError = (
			serverId: string,
			errorCode: number,
			message: string,
		) => [
			...initRows(caps),
			request(2, 1, "textDocument/rename"),
			wireRow(
				{
					type: "receive-response",
					timestamp: 3,
					message: {
						jsonrpc: "2.0",
						id: 1,
						error: { code: errorCode, message },
					},
				},
				{ ...opts, serverId },
			),
		];
		for (const [serverId, code, message] of [
			["rust", -32603, "Request failed: thread panicked"],
			["rust", -32601, "Request failed"],
			["shuck", -32603, "rename is not available here: AmbiguousResolution"],
			["gleam", -32603, "conformance_probe_rename is not a valid name"],
		] as const) {
			expect(
				classifyRenameResult(renameError(serverId, code, message), {
					capabilities: caps,
					positionResolved: true,
				}),
				`${serverId} ${code} ${message}`,
			).toMatchObject({ cell: "inconclusive" });
		}
		const refusal = renameError(
			"shuck",
			-32600,
			"rename is not available here: AmbiguousResolution",
		);
		expect(
			classifyRenameResult(refusal, {
				capabilities: caps,
				positionResolved: true,
			}),
		).toMatchObject({ cell: "n/a", raw: { refused: 1 } });
		expect(
			classifyRenameResult(refusal, {
				capabilities: caps,
				positionResolved: false,
			}),
		).toMatchObject({ cell: "inconclusive" });
	});

	it("reads prepareRename null or a spec-allowed refusal with no rename send as n/a, never yes", () => {
		const caps = { renameProvider: true };
		expect(
			classifyRenameResult(
				[
					...initRows(caps),
					request(2, 1, "textDocument/prepareRename"),
					response(3, 1, null),
				],
				{ capabilities: caps, positionResolved: true },
			),
		).toMatchObject({
			cell: "n/a",
			raw: { reason: "prepareRename returned null" },
		});
		const prepareRefusal = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareRename"),
			wireRow(
				{
					type: "receive-response",
					timestamp: 3,
					message: {
						jsonrpc: "2.0",
						id: 1,
						error: {
							code: -32600,
							message: "rename is not available here: AmbiguousResolution",
						},
					},
				},
				{ ...opts, serverId: "shuck" },
			),
		];
		expect(
			classifyRenameResult(prepareRefusal, {
				capabilities: caps,
				positionResolved: true,
			}),
		).toMatchObject({
			cell: "n/a",
			raw: {
				reason: "prepareRename refused with a spec-allowed refusal",
			},
		});
		const prepareUnknown = [
			...initRows(caps),
			request(2, 1, "textDocument/prepareRename"),
			error(3, 1, -32603, "internal parser crashed"),
		];
		expect(
			classifyRenameResult(prepareUnknown, { capabilities: caps }),
		).toMatchObject({
			cell: "inconclusive",
			raw: { reason: "prepareRename errored" },
		});
	});

	it("plans prepareRename gating and range position, a null-result rename skip and snake_case newName", () => {
		const uri = "file:///workspace/a.ts";
		const position = { line: 0, character: 2 };
		const input = (capabilities: Record<string, unknown>, windowMs = 120) =>
			resultShapeProbePlan({
				capabilities,
				uri,
				position,
				workspaceSymbolQuery: "a",
				windowMs,
			});
		const withPrepare = input({ renameProvider: { prepareProvider: true } });
		expect(withPrepare.prepare).toEqual({
			method: "textDocument/prepareRename",
			params: { textDocument: { uri }, position },
		});
		expect(input({ renameProvider: true }).prepare).toBeNull();
		expect(
			input({ renameProvider: { prepareProvider: false } }).prepare,
		).toBeNull();
		const range = {
			start: { line: 2, character: 7 },
			end: { line: 2, character: 11 },
		};
		expect(withPrepare.rename({ range })).toEqual({
			method: "textDocument/rename",
			params: {
				textDocument: { uri },
				position: { line: 2, character: 7 },
				newName: "conformance_probe_rename",
			},
		});
		expect(withPrepare.rename(range)).toMatchObject({
			params: { position: { line: 2, character: 7 } },
		});
		expect(withPrepare.rename({ defaultBehavior: true })).toMatchObject({
			params: { position },
		});
		expect(withPrepare.rename(null)).toBeNull();
		expect(withPrepare.rename(undefined)).toBeNull();
		expect(input({ renameProvider: true }).rename(undefined)).toEqual({
			method: "textDocument/rename",
			params: {
				textDocument: { uri },
				position,
				newName: "conformance_probe_rename",
			},
		});
		expect(
			input({ workspaceSymbolProvider: true }, 250).workspaceSymbol,
		).toEqual({
			method: "workspace/symbol",
			params: { query: "a" },
			waitMs: 500,
		});
		expect(input({}).workspaceSymbol).toBeNull();
	});

	it("wireRow records error code, length and reason with no message text", () => {
		const opts = {
			t0: 0,
			workspaceUri: "file:///tmp/ws",
			serverId: "ocaml",
		};
		const home = homedir();
		const homePath =
			home && home !== "/" && home !== "\\"
				? `${home}/.opam/default/bin/dune`
				: "~/.opam/default/bin/dune";
		const tail = " SENTINEL_TAIL token=abc123 /opt/My Tools/secret.json";
		const cases: Array<[string, string]> = [
			[
				"dune binary not found at /opt/My Tools/secret/config.json" + tail,
				"dune-binary-not-found",
			],
			[
				"Method not found: textDocument/rename token=abc123",
				"method-not-found",
			],
			[`{"error":{"token":"abc123"}}${tail}`, "unrecognized"],
			[`{"message":"failed token=abc123"}${tail}`, "unrecognized"],
			[
				`accessToken=supersecretvalue123 authToken=abc refreshToken=def clientSecret=ghi${tail}`,
				"unrecognized",
			],
			[
				`https://x/path?token=abc123&clientSecret=secret${tail}`,
				"unrecognized",
			],
			[
				`token="ghp_1234567890123456789012345" token: "[REDACTED:github-token]"${tail}`,
				"unrecognized",
			],
			[`/opt/My Tools/secret/config.json${tail}`, "unrecognized"],
			[
				`file:/opt/tools/secret/config.json path:/opt/tools/secret/config.json key=/opt/tools/secret.json (/opt/tools/secret.json)${tail}`,
				"unrecognized",
			],
			[`outside file:///opt/tools/secret/config.json${tail}`, "unrecognized"],
			[`C:\\tools\\dune.exe \\\\server\\share\\file${tail}`, "unrecognized"],
			[
				`workspace /tmp/ws/src/a.ts file:///tmp/ws/src/b.ts ${homePath}${tail}`,
				"unrecognized",
			],
			["", "unrecognized"],
			[
				"dune binary not found: " + "x".repeat(500) + tail,
				"dune-binary-not-found",
			],
			["dune binary not found: é😀 " + tail, "dune-binary-not-found"],
			[`line one\nline two /opt/tools/secret${tail}`, "unrecognized"],
			[`{"message":"line\\npath \\"quoted\\""}${tail}`, "unrecognized"],
			[`arbitrary unknown prose${tail}`, "unrecognized"],
			["a".repeat(310) + tail, "unrecognized"],
		];
		for (const [message, reason] of cases) {
			const row = wireRow(
				{
					type: "receive-response",
					timestamp: 5,
					message: {
						jsonrpc: "2.0",
						id: 1,
						error: { code: -32600, message },
					},
				},
				opts,
			);
			expect(row, message).toEqual({
				t: 5,
				dir: "recv",
				kind: "response",
				envelope: "response",
				id: 1,
				responseIdPresent: true,
				responseIdValid: true,
				errorCode: -32600,
				errorMessageLength: message.length,
				reason,
			});
			expect("errorMessage" in row, message).toBe(false);
			expect("error" in row, message).toBe(false);
			const serialized = JSON.stringify(row);
			for (const forbidden of [
				"SENTINEL_TAIL",
				"abc123",
				"supersecretvalue123",
				"authToken",
				"refreshToken",
				"clientSecret",
				"ghp_",
				"[REDACTED",
				"/opt/",
				"/tmp/ws",
				"C:",
				"server",
				"quoted",
				"unknown prose",
			]) {
				expect(serialized, `${message} leaks ${forbidden}`).not.toContain(
					forbidden,
				);
			}
		}
	});

	it("wireRow applies error evidence to send responses and refuses malformed errors", () => {
		const opts = {
			t0: 0,
			workspaceUri: "file:///tmp/ws",
			serverId: "typescript",
		};
		const sent = wireRow(
			{
				type: "send-response",
				timestamp: 7,
				message: {
					jsonrpc: "2.0",
					id: 9,
					error: { code: -32603, message: "Internal error SENTINEL" },
				},
			},
			opts,
		);
		expect(sent).toEqual({
			t: 7,
			dir: "send",
			kind: "response",
			envelope: "response",
			id: 9,
			errorCode: -32603,
			errorMessageLength: "Internal error SENTINEL".length,
			reason: "internal-error",
		});
		expect("errorMessage" in sent).toBe(false);
		const malformed = wireRow(
			{
				type: "receive-response",
				timestamp: 8,
				message: {
					jsonrpc: "2.0",
					id: 1,
					error: {
						code: -32603,
						message: 7,
						data: { token: "dataSecret SENTINEL" },
					},
				},
			},
			opts,
		);
		expect(malformed.envelope).toBe("malformed");
		expect("errorMessage" in malformed).toBe(false);
		expect("errorMessageLength" in malformed).toBe(false);
		expect("reason" in malformed).toBe(false);
		expect(JSON.stringify(malformed)).not.toContain("SENTINEL");
		expect(JSON.stringify(malformed)).not.toContain("dataSecret");
		const malformedString = wireRow(
			{
				type: "receive-response",
				timestamp: 8,
				message: {
					id: 4,
					error: { code: -32603, message: "malformed string SENTINEL" },
				},
			},
			opts,
		);
		expect(malformedString.envelope).toBe("malformed");
		expect("errorMessageLength" in malformedString).toBe(false);
		expect("reason" in malformedString).toBe(false);
		expect(JSON.stringify(malformedString)).not.toContain("SENTINEL");
		const successful = wireRow(
			{
				type: "receive-response",
				timestamp: 9,
				message: { jsonrpc: "2.0", id: 2, result: null },
			},
			opts,
		);
		expect(successful.envelope).toBe("response");
		expect("errorCode" in successful).toBe(false);
		expect("errorMessageLength" in successful).toBe(false);
		expect("reason" in successful).toBe(false);
	});

	it("wireRow matches reasons by server and literal prefix only", () => {
		const rowFor = (
			serverId: string | undefined,
			message: string,
			code = -32600,
		) =>
			wireRow(
				{
					type: "receive-response",
					timestamp: 1,
					message: { jsonrpc: "2.0", id: 1, error: { code, message } },
				},
				{
					t0: 0,
					workspaceUri: "file:///tmp/ws",
					...(serverId === undefined ? {} : { serverId }),
				},
			);
		expect(
			rowFor("ocaml", "dune binary not found at /workspace/main.ml").reason,
		).toBe("dune-binary-not-found");
		expect(rowFor("ocaml", "dune binary not found ok").reason).toBe(
			"dune-binary-not-found",
		);
		expect(
			rowFor("typescript", "Method not found: textDocument/documentSymbol")
				.reason,
		).toBe("method-not-found");
		expect(rowFor("rust", "Content modified").reason).toBe("content-modified");
		expect(rowFor("rust", "content modified").reason).toBe("content-modified");
		expect(rowFor("rust", "prefix Content modified").reason).toBe(
			"unrecognized",
		);
		expect(rowFor("rust", "unknown failure").reason).toBe("unrecognized");
		expect(rowFor("not-a-server", "Method not found").reason).toBe(
			"unrecognized",
		);
		expect(rowFor(undefined, "Method not found").reason).toBe("unrecognized");
		expect(rowFor("rust", "", -32802).errorMessageLength).toBe(0);
		expect(rowFor("rust", "", -32802).reason).toBe("unrecognized");
		expect(
			rowFor("shuck", "rename is not available here: AmbiguousResolution")
				.reason,
		).toBe("rename-not-available");
		expect(rowFor("shuck", "rename is not available here").reason).toBe(
			"rename-not-available",
		);
		expect(
			rowFor("gleam", "conformance_probe_rename is not a valid name").reason,
		).toBe("invalid-name");
		expect(
			rowFor("gleam", "x conformance_probe_rename is not a valid name").reason,
		).toBe("unrecognized");
	});

	it("wireRow never copies server-supplied request keys into paramsShape", () => {
		const opts = { t0: 0, workspaceUri: "file:///tmp/ws" };
		const params = JSON.parse(
			'{"__proto__":{"secret":"proto-secret"},"/home/akis/secret-project/.env":"string","token":"credential-value","safe":{"inner":"x"}}',
		);
		const request = wireRow(
			{
				type: "send-request",
				timestamp: 5,
				message: {
					jsonrpc: "2.0",
					id: 1,
					method: "textDocument/rename",
					params,
				},
			},
			opts,
		);
		expect(request.paramsShape).toEqual({
			object: [
				{ object: ["string"] },
				"string",
				"string",
				{ object: ["string"] },
			],
		});
		const serialized = JSON.stringify(request);
		for (const forbidden of [
			"__proto__",
			"/home/akis/secret-project",
			"token",
			"credential-value",
			"proto-secret",
			"safe",
			"inner",
		]) {
			expect(serialized, forbidden).not.toContain(forbidden);
		}
		expect(
			wireRow(
				{
					type: "send-request",
					timestamp: 6,
					message: { id: 2, method: "m", params: {} },
				},
				opts,
			).paramsShape,
		).toEqual({ object: [] });
		const reviewShape = wireRow(
			{
				type: "send-request",
				timestamp: 7,
				message: {
					id: 3,
					method: "m",
					params: {
						textDocument: { uri: "file:///tmp/ws/a.ts" },
						position: { line: 2, character: 3 },
						newName: "secretName",
					},
				},
			},
			opts,
		);
		expect(reviewShape.paramsShape).toEqual({
			object: [
				{ object: ["string"] },
				{ object: ["number", "number"] },
				"string",
			],
		});
		expect(JSON.stringify(reviewShape)).not.toContain("secretName");
	});

	it("paramsShape keeps the depth, property and node bounds independent", () => {
		const opts = { t0: 0, workspaceUri: "file:///tmp/ws" };
		const shape = (params: unknown) =>
			wireRow(
				{
					type: "send-request",
					timestamp: 5,
					message: { id: 1, method: "m", params },
				},
				opts,
			).paramsShape;
		expect(shape({ a: { b: "x" } })).toEqual({
			object: [{ object: ["string"] }],
		});
		expect(shape({ a: { b: { c: "x" } } })).toEqual({
			object: [{ object: ["object"] }],
		});
		const twelve = Object.fromEntries(
			Array.from({ length: 12 }, (_, i) => [`k${i}`, "x"]),
		);
		const thirteen = { ...twelve, k12: "x" };
		expect(shape(twelve)).toEqual({
			object: Array.from({ length: 12 }, () => "string"),
		});
		expect(shape(thirteen)).toEqual({
			object: Array.from({ length: 12 }, () => "string"),
		});
		const many = (extra: number) => {
			const out: Record<string, unknown> = {};
			for (let obj = 0; obj < 3; obj++) {
				out[`o${obj}`] = Object.fromEntries(
					Array.from({ length: 12 }, (_, i) => [`p${i}`, "x"]),
				);
			}
			out.d = Object.fromEntries(
				Array.from({ length: extra }, (_, i) => [`d${i}`, "x"]),
			);
			out.z = "z";
			return out;
		};
		const fullObject = {
			object: Array.from({ length: 12 }, () => "string"),
		};
		for (const [extra, zPresent] of [
			[5, true],
			[6, true],
			[7, false],
		] as const) {
			const kept = shape(many(extra));
			expect(kept, `extra ${extra}`).toEqual({
				object: [
					fullObject,
					fullObject,
					fullObject,
					{
						object: Array.from({ length: extra }, () => "string"),
					},
					...(zPresent ? ["string"] : []),
				],
			});
		}
	});

	it("probePosition uses the text the server holds after skipped incremental steps", () => {
		const sequence = probeSequence({
			seed: "// seed comment\nfn seed() {}\n",
			clean: "// clean comment\nfn clean() {}\n",
			edit: "\n// edit\n",
		});
		const plan = sendPlan(sequence);
		expect(lastSentText(plan, false)).toBe(sequence.texts[1]);
		expect(lastSentText(plan, true)).toBe(
			sequence.texts[sequence.texts.length - 1],
		);
	});

	it("SAVE_AFTER_CHANGE_ORDER reads n/a for a server declaring textDocumentSync.save none", () => {
		const caps = { textDocumentSync: { change: 2, save: false } };
		const rows: WireRow[] = [
			...initRows(caps),
			rowAt(2, "send-notification", {
				method: "textDocument/didOpen",
				params: { textDocument: { uri: "file:///workspace/a.ts", version: 1 } },
			}),
			rowAt(3, "receive-notification", {
				method: "textDocument/publishDiagnostics",
				params: {
					uri: "file:///workspace/a.ts",
					diagnostics: [{ range, message: "x" }],
				},
			}),
		];
		expect(
			classifySaveAfterChangeOrder(rows, {
				uri: "file:///workspace/a.ts",
				capabilities: caps,
				saveOrderVersion: 8,
				resendVersion: 5,
			}),
		).toMatchObject({ cell: "n/a" });
	});

	it("probePosition picks an identifier, not a comment or whitespace at the zero position", () => {
		const pos = probePosition("// comment\nfn main() {\n}\n");
		expect(pos.line).toBe(1);
		expect(pos.character).toBeGreaterThan(0);
	});

	it("probePosition skips quoted strings, headers and declaration keywords", () => {
		const terraform =
			'output "greeting" {\n  value = var.does_not_exist_gate_seed\n}\n';
		expect(probePosition(terraform)).toEqual({
			line: 1,
			character: 14,
			resolved: false,
		});
		const go =
			'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Printf("%d", "x")\n}\n';
		expect(probePosition(go)).toEqual({
			line: 4,
			character: 5,
			resolved: false,
		});
		const clojure = "(ns main)\n(defn broken [x\n";
		expect(probePosition(clojure)).toEqual({
			line: 1,
			character: 6,
			resolved: false,
		});
		const escaped = 'const s = "a \\" inside secret"; let target = 1;\n';
		expect(probePosition(escaped)).toEqual({
			line: 0,
			character: escaped.indexOf("target"),
			resolved: false,
		});
		const insideString = {
			name: "inside",
			kind: 12,
			range: {
				start: { line: 0, character: escaped.indexOf("inside") },
				end: { line: 0, character: escaped.indexOf("inside") + 6 },
			},
			selectionRange: {
				start: { line: 0, character: escaped.indexOf("inside") },
				end: { line: 0, character: escaped.indexOf("inside") + 6 },
			},
		};
		expect(probePosition(escaped, [insideString])).toEqual({
			line: 0,
			character: escaped.indexOf("target"),
			resolved: false,
		});
	});

	it("probePosition prefers a resolvable DocumentSymbol or SymbolInformation position", () => {
		const text = 'output "greeting" {\n  value = var.target actual\n}\n';
		const range = (line: number, character: number) => ({
			start: { line, character },
			end: { line, character: character + 6 },
		});
		const quoted = {
			name: "greeting",
			kind: 12,
			range: range(0, 8),
			selectionRange: range(0, 8),
		};
		const real = {
			name: "actual",
			kind: 12,
			range: range(1, 21),
			selectionRange: range(1, 21),
		};
		expect(probePosition(text, [quoted, real])).toEqual({
			line: 1,
			character: 21,
			resolved: true,
		});
		const info = {
			name: "actual",
			kind: 12,
			location: { uri: "file:///workspace/a.tf", range: range(1, 21) },
		};
		expect(probePosition(text, [info])).toEqual({
			line: 1,
			character: 21,
			resolved: true,
		});
		expect(probePosition(text, [{ name: "broken" }, null])).toEqual({
			line: 1,
			character: 14,
			resolved: false,
		});
	});

	// Recurrence: a probe sent at the declaration keyword (range.start) reads
	// the server's rename refusal for the keyword as the symbol's (#6247).
	it("probePosition takes a DocumentSymbol selectionRange, not its range", () => {
		const text = "function greet() {}\n";
		const symbol = {
			name: "greet",
			kind: 12,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 19 },
			},
			selectionRange: {
				start: { line: 0, character: 9 },
				end: { line: 0, character: 14 },
			},
		};
		expect(probePosition(text, [symbol])).toEqual({
			line: 0,
			character: 9,
			resolved: true,
		});
	});

	// Recurrence: a SymbolInformation name search that lands inside another
	// identifier or a string probes a position that is not the symbol (#6247).
	it.each([
		["a suffix of another identifier", "let myfoo = 1, foo = 2;\n"],
		["inside a string", 'log("foo"); let foo = 2;\n'],
	])("probePosition skips a SymbolInformation name that is %s", (_, text) => {
		const info = {
			name: "foo",
			kind: 13,
			location: {
				uri: "file:///workspace/a.js",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: text.length - 1 },
				},
			},
		};
		expect(probePosition(text, [info])).toEqual({
			line: 0,
			character: text.lastIndexOf("foo"),
			resolved: true,
		});
	});

	// Recurrence: a server-supplied end.line far past the document drove one
	// loop turn per claimed line (3.6 s at 2^31-1).
	it("probePosition does not walk past the document for a huge end.line", () => {
		const info = {
			name: "absent",
			kind: 13,
			location: {
				uri: "file:///workspace/a.js",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 10_000, character: 3 },
				},
			},
		};
		// A read of lines[5000] on a two-line document reaches this getter.
		let pastDocumentReads = 0;
		Object.defineProperty(Array.prototype, "5000", {
			configurable: true,
			get() {
				pastDocumentReads += 1;
				return undefined;
			},
		});
		try {
			expect(probePosition("let a = 1;\n", [info])).toMatchObject({
				resolved: false,
			});
		} finally {
			delete (Array.prototype as unknown as Record<string, unknown>)["5000"];
		}
		expect(pastDocumentReads).toBe(0);
	});

	it("probePosition records resolved from the real bash-ls and yaml-ls documentSymbol answers", () => {
		const bashText = '#!/bin/bash\necho "hello"\n';
		expect(probePosition(bashText, [])).toMatchObject({
			line: 0,
			character: 0,
			resolved: false,
		});
		const yamlText = "---\nservice:\n  name: demo\n";
		const yamlSymbols = [
			{
				name: "service",
				kind: 2,
				range: {
					start: { line: 1, character: 0 },
					end: { line: 3, character: 0 },
				},
				selectionRange: {
					start: { line: 1, character: 0 },
					end: { line: 1, character: 7 },
				},
				children: [
					{
						name: "name",
						kind: 15,
						range: {
							start: { line: 2, character: 2 },
							end: { line: 2, character: 12 },
						},
						selectionRange: {
							start: { line: 2, character: 2 },
							end: { line: 2, character: 6 },
						},
						children: [],
					},
				],
			},
		];
		expect(probePosition(yamlText, yamlSymbols)).toMatchObject({
			line: 1,
			character: 0,
			resolved: true,
		});
		const bashFunctionText =
			"#!/bin/bash\nfunction greet {\n  echo hi\n}\ngreet\n";
		const bashFunctionSymbols = [
			{
				name: "greet",
				kind: 12,
				location: {
					uri: "file:///workspace/bad.sh",
					range: {
						start: { line: 1, character: 0 },
						end: { line: 3, character: 1 },
					},
				},
			},
		];
		expect(probePosition(bashFunctionText, bashFunctionSymbols)).toMatchObject({
			line: 1,
			character: 9,
			resolved: true,
		});
	});

	it("probePosition visits DocumentSymbol children and accepts a quoted key", () => {
		const jsonText = '{\n  "name": "tool-smoke",\n  "count": 1\n}\n';
		const jsonSymbols = [
			{
				name: "name",
				kind: 15,
				range: {
					start: { line: 1, character: 2 },
					end: { line: 1, character: 22 },
				},
				selectionRange: {
					start: { line: 1, character: 2 },
					end: { line: 1, character: 8 },
				},
				children: [],
			},
		];
		expect(probePosition(jsonText, jsonSymbols)).toMatchObject({
			line: 1,
			character: 2,
			resolved: true,
		});
		const nestedText = "mod outer {\n}\n";
		const nestedSymbols = [
			{
				name: "outer",
				kind: 2,
				range: {
					start: { line: 9, character: 9 },
					end: { line: 9, character: 9 },
				},
				selectionRange: {
					start: { line: 9, character: 9 },
					end: { line: 9, character: 9 },
				},
				children: [
					{
						name: "outer",
						kind: 2,
						range: {
							start: { line: 0, character: 4 },
							end: { line: 0, character: 9 },
						},
						selectionRange: {
							start: { line: 0, character: 4 },
							end: { line: 0, character: 9 },
						},
						children: [],
					},
				],
			},
		];
		expect(probePosition(nestedText, nestedSymbols)).toMatchObject({
			line: 0,
			character: 4,
			resolved: true,
		});
	});
});

describe("the diagnostics prerequisite over the night capture (#6247 S6)", () => {
	const diagnosticRules = [
		"PUBLISH_VERSION",
		"REPUBLISH_ON_CHANGE",
		"FIRST_PUBLISH",
		"STALE_AFTER_BURST",
		"RESEND_IDENTICAL_ANSWERED",
		"SAVE_CHANGES_ANSWER",
		"MIDWRITE_RECOVERY",
		"SAVE_AFTER_CHANGE_ORDER",
	] as const;

	it("reads cmake's diagnostic cells as n/a from its declared prerequisite, leaving its other cells", () => {
		const rows = wire("cmake-0.1.11-50619295900");
		const initialize = classifyInitializeRaw(rows);
		expect(initialize.raw).toMatchObject({ diagnosticProvider: null });
		expect(rows.some((r) => r.method === PUBLISH_METHOD)).toBe(false);
		const noDiagnostics = noDiagnosticsDeclarationFor(
			LSP_SERVERS.find((server) => server.id === "cmake"),
		);
		expect(noDiagnostics).toBeDefined();
		const result = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
			noDiagnostics,
		});
		for (const id of diagnosticRules)
			expect(result[id], id).toMatchObject({
				cell: "n/a",
				raw: {
					reason: "no diagnostics provider",
					diagnosticProvider: null,
				},
			});
		expect(result.INITIALIZE_RAW.cell).toBe("yes");
		expect(result.POSITION_ENCODING.cell).toBe("yes");
	});

	it("keeps an undeclared push server with no publish on the document inconclusive", () => {
		const rows = wire("cmake-0.1.11-50619295900");
		expect(classifyInitializeRaw(rows).raw).toMatchObject({
			diagnosticProvider: null,
		});
		expect(rows.some((r) => r.method === PUBLISH_METHOD)).toBe(false);
		const result = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});
		for (const id of diagnosticRules)
			expect(result[id], id).toMatchObject({ cell: "inconclusive" });
		expect(result.PUBLISH_VERSION.raw).toMatchObject({
			reason: "no publish for the document",
		});
	});

	it("refuses a malformed or wrong-rule no-diagnostics declaration", () => {
		const rows = wire("cmake-0.1.11-50619295900");
		const valid = noDiagnosticsDeclarationFor(
			LSP_SERVERS.find((server) => server.id === "cmake"),
		);
		expect(valid).toBeDefined();
		const declarations = [
			{},
			{ ...valid, rule: "DIAGNOSTIC_REFRESH" },
			{ ...valid, observed: "" },
			{
				...valid,
				measuredIn: { ...valid?.measuredIn, evidence: "" },
			},
		];
		for (const noDiagnostics of declarations) {
			const result = serverRuleRows(rules, {
				rows,
				uri: opened(rows),
				...withCleanSequence(),
				noDiagnostics,
			});
			for (const id of diagnosticRules)
				expect(result[id], id).toMatchObject({ cell: "inconclusive" });
		}
	});

	it("keeps a declared server inconclusive when the capture disagrees", () => {
		const noDiagnostics = noDiagnosticsDeclarationFor(
			LSP_SERVERS.find((server) => server.id === "cmake"),
		);
		expect(noDiagnostics).toBeDefined();
		const published = wire("ocaml-1.21.0-50619295900");
		const withPublish = serverRuleRows(rules, {
			rows: published,
			uri: opened(published),
			...withCleanSequence(),
			noDiagnostics,
		});
		for (const id of diagnosticRules)
			expect(withPublish[id], id).toMatchObject({ cell: "inconclusive" });
		const noReply = wire("cmake-0.1.11-50619295900").filter(
			(row) => !(row.dir === "recv" && row.id === 0),
		);
		expect(classifyInitializeRaw(noReply).raw).toMatchObject({
			reason: "no initialize reply",
		});
		const withoutInitialize = serverRuleRows(rules, {
			rows: noReply,
			uri: opened(noReply),
			...withCleanSequence(),
			noDiagnostics,
		});
		for (const id of diagnosticRules)
			expect(withoutInitialize[id], id).toMatchObject({
				cell: "inconclusive",
			});
	});

	it("keeps a server that published diagnostics in the capture unconcluded on the document", () => {
		const rows = wire("ocaml-1.21.0-50619295900");
		const initialize = classifyInitializeRaw(rows);
		expect(initialize.raw).toMatchObject({ diagnosticProvider: null });
		const publish = rows.find((r) => r.method === PUBLISH_METHOD);
		expect(publish).toBeDefined();
		const result = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		});
		for (const id of diagnosticRules)
			expect(result[id], id).toMatchObject({ cell: "inconclusive" });
		expect(result.PUBLISH_VERSION.raw).toMatchObject({
			reason: "no publish for the document",
		});
	});
});

describe("spec-bounded inconclusive cells (#6247 remainder)", () => {
	const withRefreshSupport = (rows: WireRow[]) =>
		rows.map((r) =>
			r.declares
				? { ...r, declares: { ...r.declares, refreshSupport: true } }
				: r,
		);
	const withoutRefreshRequests = (rows: WireRow[]) =>
		rows.filter(
			(r) => !(r.dir === "recv" && r.method === "workspace/diagnostic/refresh"),
		);

	it("marks an optional refresh not exercised as n/a when the server provides no pull diagnostics", () => {
		const rows = withRefreshSupport(
			withoutRefreshRequests(wire("clangd-22.1.0-6279s2")),
		);
		expect(classifyInitializeRaw(rows).raw?.diagnosticProvider).toBeNull();
		expect(
			rows.some(
				(r) =>
					r.method === "client/registerCapability" &&
					JSON.stringify(r.registrations ?? {}).includes(
						"textDocument/diagnostic",
					),
			),
		).toBe(false);
		const row = classifyDiagnosticRefresh(rows);
		expect(row).toMatchObject({ cell: "n/a", raw: { refreshes: 0 } });
		expect(row.raw?.reason).toMatch(/no pull diagnostics/);
	});
	it("keeps a pull server's unexercised refresh inconclusive with a named reason", () => {
		const dynamic = withRefreshSupport(
			withoutRefreshRequests(wire("pyright-1.1.414-6279s3")),
		);
		const staticPull = withRefreshSupport(
			withoutRefreshRequests(wire("rust-analyzer-1.100.0-6279s3")),
		);
		expect(classifyInitializeRaw(dynamic).raw?.diagnosticProvider).toBeNull();
		expect(
			dynamic.some(
				(r) =>
					r.method === "client/registerCapability" &&
					JSON.stringify(r.registrations ?? {}).includes(
						"textDocument/diagnostic",
					),
			),
		).toBe(true);
		expect(
			classifyInitializeRaw(staticPull).raw?.diagnosticProvider,
		).not.toBeNull();
		for (const rows of [dynamic, staticPull]) {
			const row = classifyDiagnosticRefresh(rows);
			expect(row).toMatchObject({
				cell: "inconclusive",
				raw: { refreshes: 0 },
			});
			expect(row.raw?.reason).toMatch(/pull diagnostics/);
			expect(row.raw?.reason).toMatch(/no workspace\/diagnostic\/refresh/);
		}
	});
	it("keeps an unexercised refresh inconclusive when the initialize reply is absent", () => {
		const base = withoutRefreshRequests(wire("clangd-22.1.0-6279s2"));
		const request = base.find(
			(r) => r.dir === "send" && r.method === "initialize",
		);
		const rows = withRefreshSupport(
			base.filter(
				(r) =>
					!(r.dir === "recv" && r.kind === "response" && r.id === request?.id),
			),
		);
		const row = classifyDiagnosticRefresh(rows);
		expect(row).toMatchObject({ cell: "inconclusive", raw: { refreshes: 0 } });
		expect(row.raw?.reason).toMatch(/initialize/);
	});
	it("names the missing client repull when a refresh was observed", () => {
		const rows = withRefreshSupport(wire("pyright-1.1.414-6279s3"));
		const row = classifyDiagnosticRefresh(rows);
		expect(row.cell).toBe("inconclusive");
		expect(row.raw?.refreshes).toBeGreaterThan(0);
		expect(row.raw?.reason).toMatch(/refresh requests observed/);
		expect(row.raw?.reason).toMatch(/repull/);
	});
	it("does not judge refresh handling when the client never declared support", () => {
		const row = classifyDiagnosticRefresh(wire("pyright-1.1.414-6279s3"));
		expect(row.cell).toBe("n/a");
		expect(row.raw?.reason).toMatch(/does not declare/);
	});
	it("does not judge refresh handling when the log has no initialize request", () => {
		const row = classifyDiagnosticRefresh([]);
		expect(row).toMatchObject({ cell: "n/a", raw: { refreshes: 0 } });
		expect(row.raw?.reason).toMatch(/does not declare/);
	});
	it("names the missing confirmation when unconfirmed republish silence remains inconclusive", () => {
		const original = wire("typescript-language-server-5.3.0-clean-to-clean");
		const firstPublish = original.find((r) => r.method === PUBLISH_METHOD);
		const rows = original.filter(
			(r) => r.method !== PUBLISH_METHOD || r === firstPublish,
		);
		const row = cells(rows, 5).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ silentAfter: [] });
		const unconfirmed = row.raw?.unconfirmedSilent;
		expect(Array.isArray(unconfirmed)).toBe(true);
		expect((unconfirmed as unknown[]).length).toBeGreaterThan(0);
		expect(row.raw?.reason).toMatch(/unanswered changes/);
		expect(row.raw?.reason).toMatch(/confirm silence/);
	});
	it("names the preceding unanswered change when an identical resend got no answer", () => {
		const original = wire("typescript-language-server-5.3.0-clean-to-clean");
		const firstPublish = original.find((r) => r.method === PUBLISH_METHOD);
		const rows = original.filter(
			(r) => r.method !== PUBLISH_METHOD || r === firstPublish,
		);
		const row = classifyResendIdentical(rows, {
			uri: opened(rows),
			capabilities: { textDocumentSync: 2 },
			resendVersion: 4,
		});
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ answers: 0, lastAnswered: false });
		expect(row.raw?.reason).toMatch(/preceding change was not answered/);
		expect(row.raw?.reason).toMatch(/silence/);
	});
	it("names the re-send answer that cannot be attributed when only the preceding change was unanswered", () => {
		const original = wire("typescript-language-server-5.3.0-resend");
		const lastChange = original.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 4,
		);
		const resend = original.findIndex(
			(r) => r.method === "textDocument/didChange" && r.version === 5,
		);
		const rows = original.filter(
			(r, i) => !(i > lastChange && i < resend && r.method === PUBLISH_METHOD),
		);
		const row = classifyResendIdentical(rows, {
			uri: opened(rows),
			capabilities: { textDocumentSync: 2 },
			resendVersion: 5,
		});
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ answers: 1, lastAnswered: false });
		expect(row.raw?.reason).toMatch(/preceding change was not answered/);
		expect(row.raw?.reason).toMatch(/re-send answer/);
		expect(row.raw?.reason).not.toMatch(/silence/);
	});
	it("names the missing later publish when a silent save cannot confirm liveness", () => {
		const rows = wire("typos-lsp-0.1.59-6279s2-unconfirmed");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...probeSequence({ seed: "seed", edit: "+" }),
		}).SAVE_CHANGES_ANSWER;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({
			changeAnswered: true,
			savePublishes: 0,
			confirmed: false,
		});
		expect(row.raw?.reason).toMatch(/no later publish confirms/);
		expect(row.raw?.reason).toMatch(/didSave/);
	});
	it("names the unmeasured pull when a pull server's silent change is not a save-policy measurement", () => {
		const rows = wire("rust-analyzer-ci-49952482867");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		}).SAVE_CHANGES_ANSWER;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({ changeAnswered: null });
		expect(row.raw?.reason).toMatch(/pull server/);
		expect(row.raw?.reason).toMatch(/not measured/);
	});
	it("names both unanswered change and silent didSave when neither policy outcome is proven", () => {
		const rows = wire("typos-lsp-0.1.59-6279s2-unconfirmed").filter(
			(r) => r.method !== PUBLISH_METHOD || r.version === 1,
		);
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...probeSequence({ seed: "seed", edit: "+" }),
		}).SAVE_CHANGES_ANSWER;
		expect(row.cell).toBe("inconclusive");
		expect(row.raw).toMatchObject({
			changeAnswered: false,
			savePublishes: 0,
			confirmed: false,
		});
		expect(row.raw?.reason).toMatch(/neither the preceding change nor didSave/);
	});
	it("reads a save silence confirmed by a later publish as yes with its raw fields", () => {
		const rows = wire("clangd-22.1.0-6279s2");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			...withCleanSequence(),
		}).SAVE_CHANGES_ANSWER;
		expect(row).toMatchObject({
			cell: "yes",
			raw: {
				changeAnswered: true,
				savePublishes: 0,
				confirmed: true,
			},
		});
	});
	it("does not attach a missing-answer reason to conclusive republish cells", () => {
		const row = cells(
			wire("typescript-language-server-5.3.0-clean-to-clean"),
		).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw?.reason).toBeUndefined();
		const yes = cells(wire("ast-grep-6279s3")).REPUBLISH_ON_CHANGE;
		expect(yes.cell).toBe("yes");
		expect(yes.raw?.reason).toBeUndefined();
		expect(
			cells(wire("marksman-2026-02-08"), 3).REPUBLISH_ON_CHANGE.raw?.reason,
		).toBeUndefined();
	});
});

describe("the pull/refresh probe slice (#6247 S3)", () => {
	const PULL_CAPS = {
		textDocumentSync: 2,
		diagnosticProvider: {
			interFileDependencies: false,
			workspaceDiagnostics: false,
		},
	};
	const WORKSPACE_URI = "file:///workspace";
	const recordRow = (
		t: number,
		type: string,
		message: Record<string, unknown>,
	): WireRow =>
		wireRow(
			{ type, message: { jsonrpc: "2.0", ...message }, timestamp: t },
			{ t0: 0, workspaceUri: WORKSPACE_URI },
		);
	const diagnostic = (line: number, character = 0) => ({
		message: "probe finding",
		range: {
			start: { line, character },
			end: { line, character: character + 1 },
		},
	});
	const wireSend = (
		t: number,
		method: string,
		version?: number,
		uri = DOC,
	): WireRow =>
		recordRow(t, "send-notification", {
			method: `textDocument/${method}`,
			params: {
				textDocument: {
					uri,
					...(version === undefined ? {} : { version }),
				},
			},
		});
	const wirePublish = (
		t: number,
		version: number,
		items: Array<[number, number]> = [],
	): WireRow =>
		recordRow(t, "receive-notification", {
			method: "textDocument/publishDiagnostics",
			params: {
				uri: DOC,
				version,
				diagnostics: items.map(([line, character]) =>
					diagnostic(line, character),
				),
			},
		});
	const wirePullReq = (
		t: number,
		id: number,
		previousResultId?: string,
		uri = DOC,
	): WireRow =>
		recordRow(t, "send-request", {
			method: "textDocument/diagnostic",
			id,
			params: {
				textDocument: { uri },
				...(previousResultId === undefined ? {} : { previousResultId }),
			},
		});
	const wirePullFull = (
		t: number,
		id: number,
		items: Array<[number, number]> = [],
	): WireRow =>
		recordRow(t, "receive-response", {
			id,
			result: {
				kind: "full",
				resultId: "r1",
				items: items.map(([line, character]) => diagnostic(line, character)),
			},
		});
	const wirePullUnchanged = (t: number, id: number): WireRow =>
		recordRow(t, "receive-response", {
			id,
			result: { kind: "unchanged", resultId: "r1" },
		});
	const wireRefresh = (t: number, id: number): WireRow =>
		recordRow(t, "receive-request", {
			method: "workspace/diagnostic/refresh",
			id,
			params: {},
		});
	const wireInitialize = (
		capabilities: Record<string, unknown> = PULL_CAPS,
		refreshSupport = true,
	): WireRow[] => [
		recordRow(-2, "send-request", {
			method: "initialize",
			id: 0,
			params: {
				capabilities: {
					workspace: {
						applyEdit: true,
						workspaceEdit: { documentChanges: true },
						diagnostics: { refreshSupport },
					},
					textDocument: {},
				},
			},
		}),
		recordRow(-1, "receive-response", {
			id: 0,
			result: { capabilities },
		}),
	];
	const pullReq = (t: number, id: number, uri = DOC): WireRow => ({
		t,
		dir: "send",
		kind: "request",
		envelope: "request",
		method: "textDocument/diagnostic",
		id,
		uri,
	});
	const pullReply = (
		t: number,
		id: number,
		count = 0,
		ranges: Array<[number, number]> = [],
	): WireRow =>
		wirePullFull(
			t,
			id,
			ranges.length === count
				? ranges
				: Array.from({ length: count }, (_, i) => ranges[i] ?? [1, 0]),
		);

	// C1-C6: malformed, truncated and cross-window pull evidence must not certify a cell.
	const saveEvidenceRows = (before: WireRow, after?: WireRow): WireRow[] => [
		...wireInitialize(),
		wireSend(0, "didOpen", 1),
		wirePullReq(10, 1),
		wirePullFull(11, 1, [[1, 0]]),
		wireSend(100, "didChange", 4),
		wirePullReq(110, 4),
		before,
		wireSend(200, "didSave"),
		...(after ? [wirePullReq(210, 5), after] : []),
		wireSend(300, "didChange", 5),
		wirePullReq(310, 6),
		wirePullFull(311, 6),
		wireSend(400, "didClose"),
	];
	const saveCell = (rows: WireRow[]) =>
		classifySaveChangesAnswer(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
			resendVersion: 5,
		});

	// R6: totality holes and the eight reviewed wire/driver sequences.
	it("R6 T1 selects a preceding didChange across saves and refuses an absent change", () => {
		for (const preceding of [false, true]) {
			const prefix = [
				...wireInitialize(),
				wireSend(0, "didOpen", 1),
				wirePullReq(1, 1),
				wirePullFull(2, 1),
			];
			if (preceding) prefix.push(wireSend(10, "didChange", 2));
			const rows = [
				...prefix,
				wireSend(20, "didSave"),
				wirePullReq(21, 2),
				wirePullFull(22, 2),
				wireSend(30, "didChange", 3),
				wirePullReq(31, 3),
				wirePullFull(32, 3),
			];
			expect(
				classifyResendIdentical(rows, {
					uri: DOC,
					capabilities: PULL_CAPS,
					resendVersion: 3,
				}).cell,
			).toBe("inconclusive");
			if (preceding) {
				rows.splice(prefix.length, 0, wirePullReq(11, 4), wirePullFull(12, 4));
				expect(
					classifyResendIdentical(rows, {
						uri: DOC,
						capabilities: PULL_CAPS,
						resendVersion: 3,
					}).cell,
				).toBe("yes");
			}
		}
	});

	it("R6 T1 push keeps an absent preceding change inconclusive", () => {
		const rows = [
			wireSend(0, "didOpen", 1),
			wirePublish(1, 1),
			wireSend(10, "didSave"),
			wirePublish(11, 1),
			wireSend(20, "didChange", 2),
			wirePublish(21, 2),
		];
		expect(
			classifyResendIdentical(rows, {
				uri: DOC,
				capabilities: { textDocumentSync: 2 },
				resendVersion: 2,
			}).cell,
		).toBe("inconclusive");
	});

	it("R6 T2 refuses id-less pull pairs across republish save and watched", () => {
		const withoutId = (row: WireRow) =>
			recordRow(
				row.t,
				`${row.dir === "send" ? "send" : "receive"}-${row.kind}`,
				row.kind === "request"
					? { method: row.method, params: { textDocument: { uri: row.uri } } }
					: { result: { kind: "full", items: [] } },
			);
		const rows = saveEvidenceRows(
			wirePullFull(111, 4, [[1, 0]]),
			wirePullFull(211, 5, [[1, 0]]),
		);
		for (const [i, row] of rows.entries())
			if (row.id === 5) rows[i] = withoutId(row);
		expect(saveCell(rows).cell).toBe("inconclusive");
		const republish = [
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			wirePullFull(12, 1),
		];
		for (const [i, row] of republish.entries())
			if (row.id !== undefined) republish[i] = withoutId(row);
		expect(
			classifyRepublishOnChange(republish, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		const watchedUri = "file:///workspace/watched.txt";
		const watched = r6Watched();
		for (const [i, row] of watched.entries())
			if (row.id === 2 || row.id === 3) watched[i] = withoutId(row);
		expect(
			classifyWatchedFilesNotice(watched, {
				uri: DOC,
				watchedUri,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("R6 ids accepts JSON-RPC string and integer identities and refuses other forms", async () => {
		const classifyId = (id: unknown) =>
			classifyRepublishOnChange(
				[
					wireSend(0, "didOpen", 1),
					wireSend(10, "didChange", 2),
					recordRow(11, "send-request", {
						id,
						method: "textDocument/diagnostic",
						params: { textDocument: { uri: DOC } },
					}),
					recordRow(12, "receive-response", {
						id,
						result: { kind: "full", items: [] },
					}),
				],
				{ uri: DOC, capabilities: PULL_CAPS },
			).cell;
		await fc.assert(
			fc.asyncProperty(fc.oneof(fc.string(), fc.integer()), (id) => {
				expect(classifyId(id)).toBe("yes");
			}),
			{ numRuns: 40 },
		);
		for (const id of [undefined, null, false, {}, [], 1.5, NaN, Infinity])
			expect(classifyId(id)).toBe("inconclusive");
	});

	it("R6 T3 requires a successful null refresh response", () => {
		for (const response of [
			{ error: { code: -32603, message: "failure" } },
			{ result: {} },
			{},
			{ result: null },
		]) {
			const rows = [
				...wireInitialize(),
				wireRefresh(10, 1),
				recordRow(11, "send-response", { id: 1, ...response }),
				{ ...wirePullReq(20, 2), refreshOccurrence: 0 },
				wirePullFull(21, 2),
			];
			const result = classifyDiagnosticRefresh(rows);
			if ("error" in response) expect(result.raw?.failedReply).toBe(1);
			expect(result.cell).toBe(
				"result" in response && response.result === null
					? "yes"
					: "inconclusive",
			);
		}
	});

	it("R6 R rejects reversed ranges while retaining zero-width and empty reports", () => {
		for (const end of [
			{ line: 1, character: 9 },
			{ line: 2, character: 0 },
			{ line: 2, character: 1 },
		]) {
			const reply = recordRow(111, "receive-response", {
				id: 4,
				result: {
					kind: "full",
					items: [
						{
							message: "probe finding",
							range: { start: { line: 2, character: 1 }, end },
						},
					],
				},
			});
			expect(saveCell(saveEvidenceRows(reply, wirePullFull(211, 5))).cell).toBe(
				end.line === 2 && end.character === 1 ? "no" : "inconclusive",
			);
		}
		expect(
			saveCell(saveEvidenceRows(wirePullFull(111, 4), wirePullFull(211, 5)))
				.cell,
		).toBe("yes");
	});

	it("R6 T repulls each refresh occurrence when an id is reused", async () => {
		const rows = [wireRefresh(10, 9)];
		const sent: string[] = [];
		const probe = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => rows,
			sendPull: async (uri: string) => {
				sent.push(uri);
			},
		});
		await probe.repullOnRefresh(DOC);
		await probe.repullOnRefresh(DOC);
		rows.push(
			recordRow(11, "send-response", { id: 9, result: null }),
			wireRefresh(20, 9),
		);
		await probe.repullOnRefresh(DOC);
		expect(sent).toEqual([DOC, DOC]);
	});

	it("R6 V keeps a pull error distinct from confirmed silence", () => {
		const rows = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(1, 1),
			wirePullFull(2, 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 2),
			recordRow(12, "receive-response", {
				id: 2,
				error: { code: -32802, message: "cancelled" },
			}),
			wireSend(20, "didChange", 3),
			wirePullReq(21, 3),
			wirePullFull(22, 3),
		];
		expect(
			classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
				.cell,
		).toBe("inconclusive");
	});

	it("R6 X keeps an unmeasured resend out of flag evidence", () => {
		const rows = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(1, 1),
			wirePullFull(2, 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 2),
			wirePullFull(12, 2),
			wireSend(20, "didChange", 3),
		];
		const cell = classifyResendIdentical(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
			resendVersion: 3,
		});
		expect(
			FLAG_RULES.find((rule) => rule.flag === "resendRecheck")!.subject!.read!(
				cell.raw!,
			),
		).toBeNull();
	});

	it("R6 Y refuses a refresh repull that answers after close", () => {
		const rows = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wireRefresh(10, 1),
			recordRow(11, "send-response", { id: 1, result: null }),
			{ ...wirePullReq(20, 2), refreshOccurrence: 0 },
			wireSend(30, "didClose"),
			wirePullFull(31, 2),
		];
		expect(classifyDiagnosticRefresh(rows).cell).toBe("inconclusive");
		rows.splice(
			rows.length - 2,
			2,
			wirePullFull(29, 2),
			wireSend(30, "didClose"),
		);
		expect(classifyDiagnosticRefresh(rows).cell).toBe("yes");
	});

	const r6Watched = (): WireRow[] => {
		const watchedUri = "file:///workspace/watched.txt";
		const notice = (t: number, type: number): WireRow => ({
			t,
			dir: "send",
			kind: "notification",
			envelope: "notification",
			method: "workspace/didChangeWatchedFiles",
			watched: [{ uri: watchedUri, type }],
		});
		return [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			{ ...wirePullReq(1, 1), refreshOccurrence: 0 },
			wirePullFull(2, 1),
			notice(100, 1),
			wireSend(101, "didOpen", 1, watchedUri),
			wirePullReq(110, 2, undefined, watchedUri),
			wirePullFull(111, 2),
			notice(200, 2),
			wirePullReq(210, 3, undefined, watchedUri),
			wirePullFull(211, 3),
			wireSend(300, "didClose", undefined, watchedUri),
		];
	};

	it("R6 a refuses a fresh control answered only in the margin", () => {
		const watchedUri = "file:///workspace/watched.txt";
		const watchedControlUri = "file:///workspace/control.txt";
		const rows = r6Watched().filter((row) => row.id !== 2 && row.id !== 3);
		rows.splice(7, 0, wirePullReq(110, 2, undefined, watchedUri));
		rows.push(
			wireSend(400, "didOpen", 1, watchedControlUri),
			wirePullReq(410, 4, undefined, watchedControlUri),
			wirePullFull(610, 4),
			wireSend(700, "didClose", undefined, watchedControlUri),
		);
		expect(
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri,
				watchedControlUri,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		rows[rows.length - 2] = wirePullFull(599, 4);
		expect(
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri,
				watchedControlUri,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("no");
	});

	it("R6 d clears echo when another post-Changed report is malformed", () => {
		const rows = r6Watched();
		rows.splice(
			rows.length - 1,
			0,
			wirePullReq(220, 4, undefined, "file:///workspace/watched.txt"),
			recordRow(221, "receive-response", { id: 4, result: {} }),
		);
		const result = classifyWatchedFilesNotice(rows, {
			uri: DOC,
			watchedUri: "file:///workspace/watched.txt",
			capabilities: PULL_CAPS,
		});
		expect(result.cell).toBe("inconclusive");
		expect(result.raw?.echo).toBeNull();
	});

	it("R7 F1 records response ids and rejects malformed or unpaired pull responses", () => {
		const idlessReply = (t: number) =>
			recordRow(t, "receive-response", {
				result: { kind: "full", resultId: "r1", items: [] },
			});
		const valid = recordRow(1, "receive-response", {
			id: 7,
			result: { kind: "full", resultId: "r1", items: [] },
		});
		expect(valid).toMatchObject({
			responseIdPresent: true,
			responseIdValid: true,
		});
		expect(idlessReply(1)).toMatchObject({
			responseIdPresent: false,
			responseIdValid: false,
		});
		expect(
			recordRow(1, "receive-response", {
				id: null,
				result: { kind: "full", resultId: "r1", items: [] },
			}),
		).toMatchObject({ responseIdPresent: true, responseIdValid: false });
		expect(
			recordRow(1, "receive-response", {
				id: {},
				result: { kind: "full", resultId: "r1", items: [] },
			}),
		).toMatchObject({ responseIdPresent: true, responseIdValid: false });

		const republishIdless = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			idlessReply(12),
			wireSend(20, "didChange", 3),
			wirePullReq(21, 2),
			wirePullFull(22, 2),
			wireSend(30, "didClose"),
		];
		expect(
			classifyRepublishOnChange(republishIdless, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		const republishMismatch = republishIdless.map((row) =>
			row.t === 12 ? wirePullFull(12, 99) : row,
		);
		expect(
			classifyRepublishOnChange(republishMismatch, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		const republishErrorIdless = republishIdless.map((row) =>
			row.t === 12
				? recordRow(12, "receive-response", {
						error: { code: -32603, message: "x" },
					})
				: row,
		);
		expect(
			classifyRepublishOnChange(republishErrorIdless, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		for (const id of [{}, false, null]) {
			const rows = republishIdless.map((row) =>
				row.t === 12
					? recordRow(12, "receive-response", {
							id,
							result: { kind: "full", resultId: "r1", items: [] },
						})
					: row,
			);
			expect(
				classifyRepublishOnChange(rows, {
					uri: DOC,
					capabilities: PULL_CAPS,
				}).cell,
			).toBe("inconclusive");
		}
		const republishSibling = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			wirePullFull(12, 1),
			wirePullReq(13, 2),
			idlessReply(14),
			wireSend(20, "didClose"),
		];
		expect(
			classifyRepublishOnChange(republishSibling, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		const resendIdless = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(1, 1),
			wirePullFull(2, 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 2),
			wirePullFull(12, 2),
			wireSend(20, "didChange", 3),
			wirePullReq(21, 3),
			idlessReply(22),
			wireSend(30, "didClose"),
		];
		expect(
			classifyResendIdentical(resendIdless, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 3,
			}).cell,
		).toBe("inconclusive");
		const resendSibling = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(1, 1),
			wirePullFull(2, 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 2),
			wirePullFull(12, 2),
			wireSend(20, "didChange", 3),
			wirePullReq(21, 3),
			wirePullFull(22, 3),
			wirePullReq(23, 4),
			idlessReply(24),
			wireSend(30, "didClose"),
		];
		expect(
			classifyResendIdentical(resendSibling, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 3,
			}).cell,
		).toBe("inconclusive");
		const watched = r6Watched();
		watched.splice(
			watched.length - 1,
			0,
			wirePullReq(220, 4, undefined, "file:///workspace/watched.txt"),
			idlessReply(221),
		);
		const watchedResult = classifyWatchedFilesNotice(watched, {
			uri: DOC,
			watchedUri: "file:///workspace/watched.txt",
			capabilities: PULL_CAPS,
		});
		expect(watchedResult.cell).toBe("inconclusive");
		expect(watchedResult.raw?.echo).toBeNull();
		const refreshWithIdlessPull = [
			...wireInitialize(),
			wireRefresh(5, 9),
			recordRow(6, "send-response", { id: 9, result: null }),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wirePullReq(12, 2),
			idlessReply(13),
		];
		expect(classifyDiagnosticRefresh(refreshWithIdlessPull)).toMatchObject({
			cell: "inconclusive",
			raw: { pullRejected: true },
		});
	});

	it("R7 F2 consumes each refresh response once and fails closed on duplicate pending ids", () => {
		const duplicateOneReply = [
			...wireInitialize(),
			wireRefresh(5, 9),
			wireRefresh(6, 9),
			recordRow(7, "send-response", { id: 9, result: null }),
			{ ...wirePullReq(10, 1), refreshOccurrence: 0 },
			wirePullFull(11, 1),
		];
		expect(classifyDiagnosticRefresh(duplicateOneReply)).toMatchObject({
			cell: "inconclusive",
			raw: {
				refreshes: 2,
				replied: 0,
				missingReply: 2,
				duplicatePendingId: true,
			},
		});
		const duplicateTwoReplies = [
			...wireInitialize(),
			wireRefresh(5, 9),
			wireRefresh(6, 9),
			recordRow(7, "send-response", { id: 9, result: null }),
			recordRow(8, "send-response", { id: 9, result: null }),
			{ ...wirePullReq(10, 1), refreshOccurrence: 0 },
			wirePullFull(11, 1),
		];
		expect(classifyDiagnosticRefresh(duplicateTwoReplies).cell).toBe(
			"inconclusive",
		);
		const sequential = [
			...wireInitialize(),
			wireRefresh(5, 9),
			recordRow(6, "send-response", { id: 9, result: null }),
			{ ...wirePullReq(7, 1), refreshOccurrence: 0 },
			wirePullFull(8, 1),
			wireRefresh(10, 9),
			recordRow(11, "send-response", { id: 9, result: null }),
			{ ...wirePullReq(12, 2), refreshOccurrence: 1 },
			wirePullFull(13, 2),
		];
		expect(classifyDiagnosticRefresh(sequential)).toMatchObject({
			cell: "yes",
			raw: { refreshes: 2, replied: 2, missingReply: 0, missingRepull: 0 },
		});
	});

	it("R9 envelope admission rejects unknown forms in a measured pull window", async () => {
		const base = [
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			wirePullFull(12, 1),
		];
		const classify = (row: WireRow) =>
			classifyRepublishOnChange([...base, row], {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell;
		for (const message of [
			null,
			false,
			1,
			[],
			{},
			{ jsonrpc: "1.0", method: "notice" },
			{ jsonrpc: "2.0", method: 1 },
			{ jsonrpc: "2.0", method: "notice", result: null },
			{
				jsonrpc: "2.0",
				method: "notice",
				error: { code: 1, message: "error" },
			},
			{ jsonrpc: "2.0", method: "notice", id: null },
		]) {
			const row = wireRow(
				{ type: "receive-notification", message, timestamp: 13 } as never,
				{ t0: 0, workspaceUri: WORKSPACE_URI },
			);
			expect(classify(row), JSON.stringify(message)).toBe("inconclusive");
		}
		const notice = recordRow(13, "receive-notification", { method: "notice" });
		expect(classify(notice)).toBe("yes");
		const request = recordRow(13, "receive-request", {
			method: "server/request",
			id: "server",
		});
		expect(classify(request)).toBe("yes");
		const legacy = { ...notice };
		delete legacy.envelope;
		expect(classify(legacy)).toBe("inconclusive");
		await fc.assert(
			fc.asyncProperty(fc.jsonValue(), (value) => {
				const row = recordRow(13, "receive-response", {
					id: value,
					result: null,
				});
				// No request in this window remains pending, regardless of the id's spelling.
				expect(classify(row)).toBe("inconclusive");
			}),
			{ numRuns: 80 },
		);
	});

	it("R9 envelope admission retains valid refresh errors as failed replies", () => {
		const rows = [
			...wireInitialize(),
			wireRefresh(5, 9),
			recordRow(6, "send-response", {
				id: 9,
				error: { code: -32603, message: "failed" },
			}),
		];
		expect(classifyDiagnosticRefresh(rows)).toMatchObject({
			cell: "inconclusive",
			raw: { failedReply: 1 },
		});
	});

	it("R9 artifacts retain malformed envelopes and every request beyond the display cap", () => {
		const rows = [
			...wireInitialize(),
			...Array.from({ length: 205 }, (_, i) =>
				recordRow(i, "receive-notification", { method: "log" }),
			),
			wireSend(300, "didOpen", 1),
			wireSend(301, "didChange", 2),
			wirePullReq(302, 1),
			wirePullFull(303, 1),
			recordRow(304, "receive-request", { id: "aux", method: "aux" }),
			recordRow(305, "send-response", { id: "aux", result: null }),
		];
		expect(
			classifyRepublishOnChange(artifactRows(rows, DOC).rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("yes");
		rows.push(
			recordRow(306, "receive-notification", { method: "log", result: null }),
		);
		expect(
			classifyRepublishOnChange(artifactRows(rows, DOC).rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("R9 envelope admission requires structured request and notification params", () => {
		for (const params of [null, false, 1, "text"]) {
			const rows = [
				wireSend(0, "didOpen", 1),
				wireSend(10, "didChange", 2),
				wirePullReq(11, 1),
				wirePullFull(12, 1),
				recordRow(13, "receive-notification", { method: "notice", params }),
			];
			expect(
				classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
					.cell,
			).toBe("inconclusive");
		}
		for (const params of [{}, []]) {
			const rows = [
				wireSend(0, "didOpen", 1),
				wireSend(10, "didChange", 2),
				wirePullReq(11, 1),
				wirePullFull(12, 1),
				recordRow(13, "receive-notification", { method: "notice", params }),
			];
			expect(
				classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
					.cell,
			).toBe("yes");
		}
	});

	it("R9 rejects malformed auxiliary envelopes beside a valid pull", () => {
		const base = [
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			wirePullFull(12, 1),
		];
		const classify = (extra: WireRow[]) =>
			classifyRepublishOnChange([...base, ...extra], {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell;
		const request = recordRow(13, "send-request", { id: 2, method: "aux" });
		for (const error of [
			{ code: "bad", message: "error" },
			{ code: 1.5, message: "error" },
			{ code: 1 },
			{ code: 1, message: false },
			null,
		]) {
			expect(
				classify([
					request,
					recordRow(14, "receive-response", { id: 2, error }),
				]),
			).toBe("inconclusive");
		}
		expect(
			classify([request, recordRow(14, "receive-response", { id: 2 })]),
		).toBe("inconclusive");
		expect(
			classify([
				request,
				recordRow(14, "receive-response", {
					id: 2,
					result: null,
					method: 1,
				}),
			]),
		).toBe("inconclusive");
		for (const id of [null, false, {}, [], 1.5]) {
			expect(
				classify([recordRow(13, "receive-request", { method: "aux", id })]),
			).toBe("inconclusive");
		}
		expect(
			classify([
				request,
				recordRow(14, "send-request", { id: 2, method: "aux" }),
			]),
		).toBe("inconclusive");
		expect(
			classify([
				request,
				recordRow(14, "receive-response", {
					id: 2,
					error: { code: -32603, message: "error" },
				}),
			]),
		).toBe("yes");
	});

	it("R9 GdbYj consumes only earlier pending requests once", () => {
		const base = [
			wireSend(0, "didOpen", 1),
			wireSend(10, "didChange", 2),
			wirePullReq(11, 1),
			wirePullFull(12, 1),
		];
		const classify = (rows: WireRow[]) =>
			classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
				.cell;
		expect(classify(base)).toBe("yes");
		expect(classify([...base, wirePullFull(13, 1)])).toBe("inconclusive");
		expect(
			classify([base[0], base[1], wirePullFull(10, 1), ...base.slice(2)]),
		).toBe("inconclusive");
	});

	it("R9 GdbYl admits exactly one result or well-formed error", () => {
		for (const error of [
			{ code: "bad", message: "error" },
			{ code: 1.5, message: "error" },
			null,
			{ code: 1 },
			{ code: 1, message: "error" },
		]) {
			const bad = recordRow(111, "receive-response", {
				id: 4,
				result: { kind: "full", items: [] },
				error,
			});
			expect(saveCell(saveEvidenceRows(bad, wirePullFull(211, 5))).cell).toBe(
				"inconclusive",
			);
		}
	});

	it("R9 GdbYn admits only diagnostic items with message and severity", () => {
		const { message: _message, ...item } = diagnostic(1);
		for (const extra of [
			{},
			{ message: null },
			{ message: "x", severity: 0 },
			{ message: "x", severity: 9 },
			{ message: "x", severity: 1.5 },
			{ message: "x", severity: "error" },
		]) {
			const bad = recordRow(111, "receive-response", {
				id: 4,
				result: { kind: "full", items: [{ ...item, ...extra }] },
			});
			expect(saveCell(saveEvidenceRows(bad, wirePullFull(211, 5))).cell).toBe(
				"inconclusive",
			);
		}
		for (const severity of [undefined, 1, 2, 3, 4]) {
			const good = recordRow(111, "receive-response", {
				id: 4,
				result: {
					kind: "full",
					items: [
						{
							...item,
							message: "x",
							...(severity === undefined ? {} : { severity }),
						},
					],
				},
			});
			expect(saveCell(saveEvidenceRows(good, wirePullFull(211, 5))).cell).toBe(
				"no",
			);
		}
	});

	it("R9 Gc4zd requires every save pull to answer", () => {
		const rows = saveEvidenceRows(wirePullFull(111, 4), wirePullFull(211, 5));
		rows.splice(
			rows.findIndex((row) => row.t === 300),
			0,
			wirePullReq(290, 7),
		);
		expect(saveCell(rows).cell).toBe("inconclusive");
		rows.splice(
			rows.findIndex((row) => row.t === 300),
			0,
			wirePullFull(291, 7),
		);
		expect(saveCell(rows).cell).toBe("yes");
	});

	it("R9 Gc4zc keeps malformed watched silence unmeasured", () => {
		const rows = r6Watched();
		const at = rows.findIndex((row) => row.t === 111);
		rows[at] = recordRow(111, "receive-response", { id: 2, result: {} });
		rows.splice(
			rows.findIndex((row) => row.t === 210),
			2,
		);
		expect(
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri: "file:///workspace/watched.txt",
				capabilities: PULL_CAPS,
			}),
		).toMatchObject({ cell: "inconclusive", raw: { createdOpen: null } });
	});

	it("R9 GdbYq preserves push-only watch classification", () => {
		const rows = r6Watched().filter(
			(row) => row.kind !== "request" && row.kind !== "response",
		);
		rows.splice(
			rows.findIndex((row) => row.t === 100),
			0,
			wirePublish(2, 1),
		);
		const watched = recordRow(111, "receive-notification", {
			method: "textDocument/publishDiagnostics",
			params: { uri: "file:///workspace/watched.txt", diagnostics: [] },
		});
		rows.splice(
			rows.findIndex((row) => row.t === 200),
			0,
			watched,
			recordRow(112, "receive-response", { result: null }),
		);
		expect(
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri: "file:///workspace/watched.txt",
				capabilities: { textDocumentSync: 2 },
			}).cell,
		).toBe("yes");
	});

	it("R9 GdbYu rejects main-open duration without rejecting an independent watched answer", () => {
		const rows = r6Watched();
		rows.splice(
			rows.findIndex((row) => row.t === 100),
			0,
			recordRow(3, "receive-response", { result: null }),
		);
		expect(
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri: "file:///workspace/watched.txt",
				capabilities: PULL_CAPS,
			}),
		).toMatchObject({
			cell: "yes",
			raw: { controlMs: null, createdOpen: "answered" },
		});
	});

	it("R9 Gc4zY requires the answer to each occurrence's own repull", () => {
		const rows = [
			...wireInitialize(),
			wireRefresh(5, 9),
			recordRow(6, "send-response", { id: 9, result: null }),
			wireRefresh(7, 10),
			recordRow(8, "send-response", { id: 10, result: null }),
			{ ...wirePullReq(10, 1), refreshOccurrence: 0 },
			wirePullFull(11, 1),
			{ ...wirePullReq(12, 2), refreshOccurrence: 1 },
		];
		expect(classifyDiagnosticRefresh(rows).cell).toBe("inconclusive");
		rows.push(wirePullFull(13, 2));
		expect(classifyDiagnosticRefresh(rows).cell).toBe("yes");
	});

	it("R9 GdbYh schedules a refresh-specific control repull", async () => {
		const rows: WireRow[] = [];
		const sent: unknown[] = [];
		const probe = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => rows,
			sendPull: async (...args: unknown[]) => {
				sent.push(args);
			},
		});
		await probe.controlPulls(DOC, async () => {
			rows.push(wireRefresh(5, 9));
		});
		expect(sent).toEqual([[DOC], [DOC], [DOC]]);
	});

	it("R9 Gc4zW retries a refresh skipped after pull support disappears", async () => {
		const registration = (method: string): WireRow => ({
			t: 0,
			dir: "recv",
			kind: "request",
			envelope: "request",
			id: 30,
			method,
			registrations: [{ id: "pull", method: "textDocument/diagnostic" }],
		});
		const rows = [
			registration("client/registerCapability"),
			wireRefresh(1, 9),
			wireRefresh(2, 10),
		];
		const sent: unknown[] = [];
		const probe = createPullProbe({
			capabilities: {},
			rows: () => rows,
			sendPull: async (...args: unknown[]) => {
				sent.push(args);
				if (sent.length === 1)
					rows.push(registration("client/unregisterCapability"));
			},
		});
		await probe.repullOnRefresh(DOC);
		rows.push(registration("client/registerCapability"));
		await probe.repullOnRefresh(DOC);
		expect(sent).toEqual([[DOC], [DOC]]);
	});

	it("R6 i classifies every save-window answer before the next send", () => {
		const rows = saveEvidenceRows(
			wirePullFull(111, 4, [[1, 0]]),
			wirePullFull(211, 5, [[1, 0]]),
		);
		expect(saveCell(rows).cell).toBe("yes");
		rows.splice(
			rows.findIndex((row) => row.t === 300),
			0,
			wirePullReq(290, 7),
			wirePullFull(291, 7),
		);
		expect(saveCell(rows).cell).toBe("no");
	});

	it("refuses missing or invalid range ends across all full items (C1)", () => {
		for (const end of [
			undefined,
			null,
			{ line: -1, character: 0 },
			{ line: 0, character: 0.5 },
		]) {
			const malformed = recordRow(111, "receive-response", {
				id: 4,
				result: {
					kind: "full",
					items: [
						...Array.from({ length: 21 }, (_, n) => diagnostic(n)),
						{ range: { start: { line: 1, character: 0 }, end } },
					],
				},
			});
			expect(
				saveCell(saveEvidenceRows(malformed, wirePullFull(211, 5))).cell,
			).toBe("inconclusive");
		}
	});

	it("compares all items independently of order and beyond the display sample (C2)", () => {
		const items: Array<[number, number]> = Array.from(
			{ length: 21 },
			(_, n) => [n, 0],
		);
		expect(
			saveCell(
				saveEvidenceRows(
					wirePullFull(111, 4, items),
					wirePullFull(211, 5, [...items].reverse()),
				),
			).cell,
		).toBe("yes");
		const changed = [...items.slice(0, 20), [99, 0] as [number, number]];
		expect(
			saveCell(
				saveEvidenceRows(
					wirePullFull(111, 4, items),
					wirePullFull(211, 5, changed),
				),
			).cell,
		).toBe("no");
		const endChanged = recordRow(211, "receive-response", {
			id: 5,
			result: {
				kind: "full",
				items: items.map(([line, character], n) => ({
					...diagnostic(line, character),
					...(n === 20
						? {
								range: {
									start: { line, character },
									end: { line, character: 9 },
								},
							}
						: {}),
				})),
			},
		});
		expect(
			saveCell(saveEvidenceRows(wirePullFull(111, 4, items), endChanged)).cell,
		).toBe("no");
		const dataReply = (t: number, id: number, data: unknown) =>
			recordRow(t, "receive-response", {
				id,
				result: { kind: "full", items: [{ ...diagnostic(1), data }] },
			});
		expect(
			saveCell(
				saveEvidenceRows(
					dataReply(111, 4, [1, 2]),
					dataReply(211, 5, { 0: 1, 1: 2 }),
				),
			).cell,
		).toBe("no");
	});

	it("compares complete pull sets across arbitrary permutations and object-key order (C2)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.nat(10000), { minLength: 21, maxLength: 60 }),
				(lines) => {
					const items = lines.map((line) => diagnostic(line));
					const permuted = [...items].reverse().map(({ range, message }) => ({
						message,
						range: {
							end: { character: range.end.character, line: range.end.line },
							start: {
								character: range.start.character,
								line: range.start.line,
							},
						},
					}));
					const before = recordRow(111, "receive-response", {
						id: 4,
						result: { kind: "full", items },
					});
					const after = recordRow(211, "receive-response", {
						id: 5,
						result: { kind: "full", items: permuted },
					});
					expect(saveCell(saveEvidenceRows(before, after)).cell).toBe("yes");
				},
			),
			{ numRuns: 50 },
		);
	});

	it("refuses malformed digest, count, samples and result ids at the shared validator (C1/C2/C3)", () => {
		const full = wirePullFull(111, 4, [[1, 0]]);
		for (const broken of [
			{ ...full, pull: { ...full.pull, digest: undefined } },
			{ ...full, pull: { ...full.pull, digest: "z".repeat(64) } },
			{ ...full, pull: { ...full.pull, digest: { toString: 0 } } },
			{ ...full, pull: { ...full.pull, count: -1 } },
			{ ...full, pull: { ...full.pull, ranges: [] } },
			{ ...full, report: { ...full.report, resultId: "x".repeat(257) } },
			{ ...full, report: { ...full.report, resultId: "" } },
		] as WireRow[]) {
			expect(
				saveCell(saveEvidenceRows(broken, wirePullFull(211, 5))).cell,
			).toBe("inconclusive");
		}
	});

	it("compares complete burst seed and clean controls without certifying an unknown subset (C2)", () => {
		const items: Array<[number, number]> = Array.from(
			{ length: 21 },
			(_, n) => [n, 0],
		);
		const rows = (burstItems: Array<[number, number]>) => [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, items),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2),
			wireSend(200, "didChange", 4),
			wirePullReq(210, 4),
			wirePullFull(211, 4, items),
			wireSend(300, "didChange", 6),
			wireSend(301, "didChange", 7),
			wirePullReq(310, 7),
			wirePullFull(311, 7, burstItems),
			wireSend(400, "didClose"),
		];
		const ctx = {
			uri: DOC,
			capabilities: PULL_CAPS,
			cleanVersion: 2,
			resendVersion: 5,
			burst: { older: 6, newer: 7 },
		};
		expect(classifyStaleAfterBurst(rows([...items].reverse()), ctx).cell).toBe(
			"no",
		);
		expect(classifyStaleAfterBurst(rows(items.slice(0, 20)), ctx).cell).toBe(
			"inconclusive",
		);
		expect(classifyStaleAfterBurst(rows([]), ctx).cell).toBe("yes");
	});

	it("retains sent string-id presence without retaining overlong values (C3)", () => {
		const request = wirePullReq(10, 1, "x".repeat(257));
		expect(request.previousResultId).toBeUndefined();
		expect(
			classifyPullUnchanged([request, wirePullUnchanged(11, 1)], { uri: DOC })
				.cell,
		).toBe("inconclusive");
		expect(
			classifyPullUnchanged([request, wirePullUnchanged(11, 1)], { uri: DOC })
				.raw?.withPrevious,
		).toBe(1);
		expect(
			classifyPullUnchanged([request, wirePullUnchanged(11, 1)], { uri: DOC })
				.raw?.reason,
		).toMatch(/could not be retained/);
		const withoutId = wirePullReq(10, 1);
		expect(
			classifyPullUnchanged([withoutId, wirePullUnchanged(11, 1)], { uri: DOC })
				.cell,
		).toBe("no");
		const boundaryId = "x".repeat(256);
		const bounded = wirePullReq(10, 1, boundaryId);
		expect(bounded.previousResultId).toBe(boundaryId);
		expect(
			classifyPullUnchanged(
				[
					wirePullReq(0, 0),
					recordRow(1, "receive-response", {
						id: 0,
						result: { kind: "full", resultId: boundaryId, items: [] },
					}),
					bounded,
					recordRow(11, "receive-response", {
						id: 1,
						result: { kind: "unchanged", resultId: boundaryId },
					}),
				],
				{ uri: DOC },
			).cell,
		).toBe("yes");
		expect(
			classifyPullUnchanged(
				[wirePullReq(10, 1, ""), wirePullUnchanged(11, 1)],
				{ uri: DOC },
			).cell,
		).toBe("inconclusive");
	});

	it("refuses supplied invalid result ids even when capture cannot retain them (C3)", () => {
		for (const resultId of [null, 1, "", "x".repeat(257)]) {
			const before = recordRow(111, "receive-response", {
				id: 4,
				result: { kind: "full", resultId, items: [] },
			});
			expect(
				saveCell(saveEvidenceRows(before, wirePullFull(211, 5))).cell,
			).toBe("inconclusive");
		}
	});

	it("keeps late resend and change attempts inconclusive including all-late logs (C4)", () => {
		const rows = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wireSend(300, "didSave"),
			wirePullFull(311, 3),
			wireSend(400, "didClose"),
		];
		expect(
			classifyResendIdentical(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 3,
			}).cell,
		).toBe("inconclusive");
		const lateChange = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wireSend(200, "didChange", 3),
			wirePullFull(211, 2),
			wirePullReq(220, 3),
			wirePullFull(221, 3),
			wireSend(300, "didClose"),
		];
		expect(
			classifyRepublishOnChange(lateChange, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		const allLate = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(120, 1),
			wireSend(200, "didClose"),
			wirePullFull(211, 2),
		];
		expect(
			classifyRepublishOnChange(allLate, { uri: DOC, capabilities: PULL_CAPS })
				.cell,
		).toBe("inconclusive");
	});

	it("leaves unattempted change, resend and Created windows unmeasured (C4/C6)", () => {
		const rows = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wireSend(100, "didChange", 2),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3),
			wireSend(300, "didClose"),
		];
		expect(
			classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
				.cell,
		).toBe("inconclusive");
		const resend = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2),
			wireSend(200, "didChange", 3),
			wireSend(300, "didClose"),
		];
		expect(
			classifyResendIdentical(resend, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 3,
			}).cell,
		).toBe("inconclusive");
		expect(
			classifyResendIdentical(resend, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 3,
			}).raw?.reason,
		).toMatch(/re-send was not measured/);
		const watchedUri = "file:///workspace/watched.txt";
		const watched: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			{
				t: 100,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 1 }],
			},
			wireSend(101, "didOpen", 1, watchedUri),
			{
				t: 200,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 2 }],
			},
			wirePullReq(210, 8, undefined, watchedUri),
			wireSend(300, "didClose", undefined, watchedUri),
		];
		expect(
			classifyWatchedFilesNotice(watched, {
				uri: DOC,
				watchedUri,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("propagates rejected and late evidence to every S3 send-window classifier (C1/C4)", () => {
		const valid = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wirePullFull(311, 4, [[1, 0]]),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wirePullFull(411, 5, [[1, 0]]),
			wireSend(500, "didSave"),
			wirePullReq(510, 8),
			wirePullFull(511, 8, [[1, 0]]),
			wireSend(600, "didChange", 6),
			wireSend(601, "didChange", 7),
			wirePullReq(710, 7),
			wirePullFull(711, 7),
			wireSend(800, "didClose"),
		];
		const ctx = {
			uri: DOC,
			capabilities: PULL_CAPS,
			cleanVersion: 2,
			resendVersion: 5,
			burst: { older: 6, newer: 7 },
		};
		const classifiers = [
			classifyRepublishOnChange,
			classifyResendIdentical,
			classifyStaleAfterBurst,
			classifySaveChangesAnswer,
		];
		const at = valid.findIndex((r) => r.kind === "response" && r.id === 1);
		for (const classify of classifiers) {
			expect(classify(valid, ctx).cell).toBe("yes");
			for (const result of [
				null,
				{},
				{ kind: "alien" },
				{ kind: "full" },
				{
					kind: "full",
					items: [{ range: { start: { line: 0, character: 0 } } }],
				},
			]) {
				const broken = [...valid];
				broken[at] = recordRow(11, "receive-response", { id: 1, result });
				expect(
					classify(broken, ctx).cell,
					classify.name + JSON.stringify(result),
				).toBe("inconclusive");
			}
			const errored = [...valid];
			errored[at] = recordRow(11, "receive-response", {
				id: 1,
				error: { code: -32802, message: "cancelled" },
			});
			expect(classify(errored, ctx).cell, classify.name).toBe("inconclusive");
			const late = [...valid];
			const answer = late.splice(at, 1)[0];
			late.splice(at + 1, 0, answer);
			expect(classify(late, ctx).cell, classify.name).toBe("inconclusive");
			expect(classify(late, ctx).raw?.reason, classify.name).toMatch(/late/);
		}
	});

	it("refuses an unchanged request whose matching full report had not arrived when sent (C4)", () => {
		const future = recordRow(130, "receive-response", {
			id: 4,
			result: { kind: "full", resultId: "future", items: [] },
		});
		const rows = saveEvidenceRows(future, wirePullFull(211, 5));
		const replyAt = rows.indexOf(future);
		rows.splice(replyAt, 0, wirePullReq(120, 8, "future"));
		rows.splice(
			replyAt + 2,
			0,
			recordRow(140, "receive-response", {
				id: 8,
				result: { kind: "unchanged", resultId: "future" },
			}),
		);
		expect(saveCell(rows).cell).toBe("inconclusive");
	});

	it("uses reply order for the latest full report when requests overlap (C4)", () => {
		const future = recordRow(140, "receive-response", {
			id: 4,
			result: { kind: "full", resultId: "latest", items: [] },
		});
		const rows = saveEvidenceRows(future, wirePullFull(211, 5));
		const at = rows.indexOf(future);
		rows.splice(
			at,
			0,
			wirePullReq(120, 8),
			recordRow(130, "receive-response", {
				id: 8,
				result: { kind: "full", resultId: "earlier", items: [] },
			}),
		);
		rows.splice(
			at + 3,
			0,
			wirePullReq(150, 9, "earlier"),
			recordRow(160, "receive-response", {
				id: 9,
				result: { kind: "unchanged", resultId: "earlier" },
			}),
		);
		expect(saveCell(rows).cell).toBe("inconclusive");
	});

	it("requires a save-window pull observation to compare saved content (C5)", () => {
		expect(
			saveCell(saveEvidenceRows(wirePullFull(111, 4, [[1, 0]]))).cell,
		).toBe("inconclusive");
		expect(
			saveCell(
				saveEvidenceRows(
					wirePullFull(111, 4, [[1, 0]]),
					wirePullFull(211, 5, [[1, 0]]),
				),
			).cell,
		).toBe("yes");
	});

	it("leaves watched echo unmeasured when a request crosses Changed (C6)", () => {
		const watchedUri = "file:///workspace/watched.txt";
		for (const items of [[[2, 0]], [[99, 0]]] as Array<
			Array<[number, number]>
		>) {
			const notice = (t: number, type: number): WireRow => ({
				t,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type }],
			});
			const rows = [
				...wireInitialize(),
				wireSend(0, "didOpen", 1),
				wirePullReq(10, 1),
				wirePullFull(11, 1),
				notice(100, 1),
				wireSend(101, "didOpen", 1, watchedUri),
				wirePullReq(110, 2, undefined, watchedUri),
				wirePullFull(111, 2, [[2, 0]]),
				wirePullReq(120, 3, undefined, watchedUri),
				notice(200, 2),
				wirePullFull(211, 3, items),
				wireSend(300, "didClose", undefined, watchedUri),
			];
			const result = classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri,
				capabilities: PULL_CAPS,
			});
			expect(result.raw?.echo).toBeNull();
			expect(result.cell).toBe("inconclusive");
			expect(result.raw?.reason).toMatch(/unmeasured/);
		}
	});

	it("reads a pull server's change answers from the pull after each change, not its pushes", () => {
		const rows: WireRow[] = [
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1, [[1, 0]]),
			send(100, "didChange", 2),
			pullReq(110, 2),
			pullReply(111, 2, 1, [[1, 0]]),
			send(200, "didChange", 3),
			pullReq(210, 3),
			pullReply(211, 3, 0),
			send(300, "didClose"),
		];
		const row = classifyRepublishOnChange(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
		});
		expect(row.cell).toBe("yes");
		expect(row.raw?.publishesPerSend).toEqual([
			{
				method: "textDocument/didOpen",
				version: 1,
				publishes: 1,
				pulls: 1,
				answers: 1,
			},
			{
				method: "textDocument/didChange",
				version: 2,
				publishes: 0,
				pulls: 1,
				answers: 1,
			},
			{
				method: "textDocument/didChange",
				version: 3,
				publishes: 0,
				pulls: 1,
				answers: 1,
			},
		]);
	});

	it("admits a pull server with no publish row to REPUBLISH, RESEND, STALE and SAVE", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[2, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, []),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wirePullFull(311, 4, [[2, 0]]),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wirePullFull(411, 5, [[2, 0]]),
			wireSend(500, "didSave"),
			wirePullReq(510, 12),
			wirePullFull(511, 12, [[2, 0]]),
			wireSend(600, "didChange", 6),
			wireSend(700, "didChange", 7),
			wirePullReq(710, 7),
			wirePullFull(711, 7, []),
			wireSend(800, "didClose"),
		];
		expect(
			rows.some((r) => r.method === "textDocument/publishDiagnostics"),
		).toBe(false);
		const result = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...probeSequence({ seed: "seed", clean: "clean", edit: "+" }),
		});
		expect(result.REPUBLISH_ON_CHANGE.cell).toBe("yes");
		expect(result.RESEND_IDENTICAL_ANSWERED.cell).toBe("yes");
		expect(result.STALE_AFTER_BURST.cell).toBe("yes");
		expect(result.SAVE_CHANGES_ANSWER.cell).toBe("yes");
	});

	it("drops a pull server's post-change pull to unconfirmed silence", () => {
		const rows: WireRow[] = [
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1, [[1, 0]]),
			send(100, "didChange", 2),
			send(200, "didChange", 3),
			send(300, "didClose"),
		];
		const row = classifyRepublishOnChange(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
		});
		expect(row.cell).toBe("inconclusive");
		expect(row.raw?.unconfirmedSilent).toEqual([2, 3]);
	});

	it("keeps a full pull report without an items array inconclusive", () => {
		const rows: WireRow[] = [
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			recordRow(11, "receive-response", {
				id: 1,
				result: { kind: "full", resultId: "r1" },
			}),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didClose"),
		];
		expect(
			classifyRepublishOnChange(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("keeps an unchanged pull report with no previousResultId inconclusive", () => {
		const rows: WireRow[] = [
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			wirePullUnchanged(11, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didClose"),
		];
		expect(
			classifyRepublishOnChange(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("captures a full pull report's count and starts through wireRow", () => {
		const rows = [
			wirePullReq(10, 1),
			wirePullFull(11, 1, [
				[2, 22],
				[2, 11],
			]),
		];
		expect(rows[1]).toMatchObject({
			report: { kind: "full", resultId: "r1", related: 0 },
			pull: {
				count: 2,
				ranges: [
					[2, 22],
					[2, 11],
				],
			},
		});
	});

	it("answers RESEND_IDENTICAL_ANSWERED from pulls on a pull server through wireRow", () => {
		const rows: WireRow[] = [
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, [[1, 0]]),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, [[1, 0]]),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wirePullFull(311, 4, [[1, 0]]),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wirePullFull(411, 5, []),
			wireSend(500, "didClose"),
		];
		expect(
			classifyResendIdentical(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
				resendVersion: 5,
			}),
		).toMatchObject({
			cell: "yes",
			raw: { sent: 5, answers: 1, lastAnswered: true },
		});
	});

	it("answers STALE_AFTER_BURST from pulls on a pull server through wireRow", () => {
		const sequence = probeSequence({
			seed: "seed",
			clean: "clean",
			edit: "+",
		});
		const base: WireRow[] = [
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[2, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, []),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wirePullFull(311, 4, [[2, 0]]),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wirePullFull(411, 5, [[2, 0]]),
			wireSend(500, "didChange", 6),
			wireSend(600, "didChange", 7),
			wirePullReq(610, 7),
			wirePullFull(611, 7, []),
			wireSend(700, "didClose"),
		];
		expect(
			classifyStaleAfterBurst(base, {
				uri: DOC,
				capabilities: PULL_CAPS,
				...sequence,
			}),
		).toMatchObject({
			cell: "yes",
			raw: { stamped: false, answers: 1, stale: 0, clean: 0, cleanAlone: 0 },
		});
		const staleRows = base.map((r) =>
			r.t === 611 ? wirePullFull(611, 7, [[2, 0]]) : r,
		);
		expect(
			classifyStaleAfterBurst(staleRows, {
				uri: DOC,
				capabilities: PULL_CAPS,
				...sequence,
			}),
		).toMatchObject({
			cell: "no",
			raw: { answers: 1, stale: 1, clean: 0, cleanAlone: 0 },
		});
	});

	it("answers SAVE_CHANGES_ANSWER from a pull before the save and a later pull confirming liveness", () => {
		const rows: WireRow[] = [
			{
				t: -2,
				dir: "send",
				kind: "request",
				envelope: "request",
				method: "initialize",
				id: 0,
				declares: {
					applyEdit: true,
					documentChanges: true,
					refreshSupport: true,
				},
			},
			{
				t: -1,
				dir: "recv",
				kind: "response",
				id: 0,
				result: { capabilities: PULL_CAPS },
			},
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1),
			send(100, "didChange", 2),
			pullReq(110, 2),
			pullReply(111, 2, 1),
			send(200, "didChange", 3),
			pullReq(210, 3),
			pullReply(211, 3, 1),
			send(300, "didChange", 4),
			pullReq(310, 4),
			pullReply(311, 4, 1),
			send(400, "didChange", 5),
			pullReq(410, 5),
			pullReply(411, 5, 1),
			send(500, "didSave"),
			pullReq(510, 12),
			pullReply(511, 12, 1),
			send(600, "didChange", 6),
			pullReq(610, 6),
			pullReply(611, 6, 0),
			send(700, "didClose"),
		];
		const saveRow = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...probeSequence({
				seed: "seed",
				clean: "clean",
				edit: "+",
			}),
		}).SAVE_CHANGES_ANSWER;
		expect(saveRow.cell).toBe("yes");
		expect(saveRow.raw).toMatchObject({
			changeAnswered: true,
			savePublishes: 0,
			confirmed: true,
		});
	});

	it("does not read a refresh repull of the unchanged report in the save's window as a save answer (yes)", () => {
		const rows: WireRow[] = [
			{
				t: -2,
				dir: "send",
				kind: "request",
				envelope: "request",
				method: "initialize",
				id: 0,
				declares: {
					applyEdit: true,
					documentChanges: true,
					refreshSupport: true,
				},
			},
			{
				t: -1,
				dir: "recv",
				kind: "response",
				id: 0,
				result: { capabilities: PULL_CAPS },
			},
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1),
			send(100, "didChange", 2),
			pullReq(110, 2),
			pullReply(111, 2, 1),
			send(200, "didChange", 3),
			pullReq(210, 3),
			pullReply(211, 3, 1),
			send(300, "didChange", 4),
			pullReq(310, 4),
			pullReply(311, 4, 1),
			send(400, "didChange", 5),
			pullReq(410, 5),
			pullReply(411, 5, 1),
			send(500, "didSave"),
			pullReq(510, 12),
			pullReply(511, 12, 1),
			send(600, "didChange", 6),
			pullReq(610, 13),
			pullReply(611, 13, 0),
			send(700, "didClose"),
		];
		const saveRow = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...probeSequence({
				seed: "seed",
				clean: "clean",
				edit: "+",
			}),
		}).SAVE_CHANGES_ANSWER;
		expect(saveRow).toMatchObject({
			cell: "yes",
			raw: {
				changeAnswered: true,
				savePublishes: 0,
				confirmed: true,
			},
		});
	});

	it("reads a save-window pull carrying a different report as the save adding an answer (no)", () => {
		const rows: WireRow[] = [
			{
				t: -2,
				dir: "send",
				kind: "request",
				envelope: "request",
				method: "initialize",
				id: 0,
				declares: {
					applyEdit: true,
					documentChanges: true,
					refreshSupport: true,
				},
			},
			{
				t: -1,
				dir: "recv",
				kind: "response",
				id: 0,
				result: { capabilities: PULL_CAPS },
			},
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1),
			send(100, "didChange", 2),
			pullReq(110, 2),
			pullReply(111, 2, 1),
			send(200, "didChange", 3),
			pullReq(210, 3),
			pullReply(211, 3, 1),
			send(300, "didChange", 4),
			pullReq(310, 4),
			pullReply(311, 4, 1),
			send(400, "didChange", 5),
			pullReq(410, 5),
			pullReply(411, 5, 1),
			send(500, "didSave"),
			pullReq(510, 12),
			pullReply(511, 12, 2, [
				[1, 0],
				[2, 0],
			]),
			send(600, "didChange", 6),
			pullReq(610, 13),
			pullReply(611, 13, 0),
			send(700, "didClose"),
		];
		const saveRow = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...probeSequence({
				seed: "seed",
				clean: "clean",
				edit: "+",
			}),
		}).SAVE_CHANGES_ANSWER;
		expect(saveRow).toMatchObject({
			cell: "no",
			raw: {
				changeAnswered: true,
				savePublishes: 1,
				confirmed: true,
			},
		});
	});

	it("answers DIAGNOSTIC_REFRESH yes only with both the refresh reply and a pull after it", () => {
		const base: WireRow[] = [
			...wireInitialize(),
			wireRefresh(10, 1),
			recordRow(11, "send-response", { id: 1, result: null }),
			{ ...wirePullReq(20, 2), refreshOccurrence: 0 },
			wirePullFull(21, 2, []),
		];
		expect(classifyDiagnosticRefresh(base).cell).toBe("yes");
		const noRepull = base.filter((r) => r.method !== "textDocument/diagnostic");
		expect(classifyDiagnosticRefresh(noRepull)).toMatchObject({
			cell: "inconclusive",
			raw: { refreshes: 1, replied: 1, missingRepull: 1 },
		});
		const noReply = base.filter(
			(r) => !(r.dir === "send" && r.kind === "response" && r.id === 1),
		);
		expect(classifyDiagnosticRefresh(noReply)).toMatchObject({
			cell: "inconclusive",
			raw: { refreshes: 1, replied: 0, missingReply: 1 },
		});
	});

	it("judges a zero-refresh pull server as no from its declared DIAGNOSTIC_REFRESH deviation", () => {
		const deviation: NonNullable<ServerDeviations["DIAGNOSTIC_REFRESH"]> = {
			rule: "DIAGNOSTIC_REFRESH",
			observed: "sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "probe-fixture 1.0",
				asOf: "2026-12-20",
				evidence: "synthetic wire rows",
			},
		};
		const rows: WireRow[] = [
			...wireInitialize(),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
		];
		expect(classifyDiagnosticRefresh(rows)).toMatchObject({
			cell: "inconclusive",
			raw: { refreshes: 0 },
		});
		const judged = classifyDiagnosticRefresh(rows, { declared: deviation });
		expect(judged).toMatchObject({ cell: "no", raw: { refreshes: 0 } });
		expect(judged.raw?.reason).toMatch(/DIAGNOSTIC_REFRESH/);
		const server = { deviations: { DIAGNOSTIC_REFRESH: deviation } };
		const row = serverRuleRows(rules, {
			rows,
			uri: DOC,
			deviationFor: (id) => deviationFor(server, id as never),
		}).DIAGNOSTIC_REFRESH;
		expect(row).toMatchObject({ cell: "no", declared: deviation });
		const crashed = serverRuleRows(rules, {
			rows,
			uri: DOC,
			interrupted: "crash",
			exitedAt: "textDocument/didClose",
			deviationFor: (id) => deviationFor(server, id as never),
		}).DIAGNOSTIC_REFRESH;
		expect(crashed.cell).toBe("inconclusive");
		expect(crashed.raw?.reason).toBe("server exited at textDocument/didClose");
	});

	it("keeps a zero-refresh pull server inconclusive for a declaration on another rule", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
		];
		const wrong = {
			rule: "PUBLISH_VERSION",
			observed: "sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "publish-version",
				server: "probe-fixture 1.0",
				asOf: "2026-12-20",
				evidence: "synthetic wire rows",
			},
		};
		expect(
			classifyDiagnosticRefresh(rows, { declared: wrong as never }).cell,
		).toBe("inconclusive");
	});

	it("keeps a non-pull server n/a and an observed refresh inconclusive under a declared deviation", () => {
		const deviation: NonNullable<ServerDeviations["DIAGNOSTIC_REFRESH"]> = {
			rule: "DIAGNOSTIC_REFRESH",
			observed: "sends no workspace/diagnostic/refresh",
			measuredIn: {
				probe: "diagnostic-refresh",
				server: "probe-fixture 1.0",
				asOf: "2026-12-20",
				evidence: "synthetic wire rows",
			},
		};
		const push: WireRow[] = wireInitialize({ textDocumentSync: 2 });
		expect(
			classifyDiagnosticRefresh(push, { declared: deviation }),
		).toMatchObject({
			cell: "n/a",
			raw: { refreshes: 0 },
		});
		const observed: WireRow[] = [
			...wireInitialize(),
			wireRefresh(10, 1),
			wirePullReq(20, 2),
			wirePullFull(21, 2),
		];
		expect(
			classifyDiagnosticRefresh(observed, { declared: deviation }).cell,
		).toBe("inconclusive");
	});

	it("requires a validated refresh repull after the client reply (C1/C4)", () => {
		const prefix = [
			...wireInitialize(),
			wireRefresh(10, 1),
			recordRow(11, "send-response", { id: 1, result: null }),
			{ ...wirePullReq(20, 2), refreshOccurrence: 0 },
		];
		for (const result of [
			null,
			{},
			{ kind: "alien" },
			{ kind: "full" },
			{
				kind: "full",
				items: [{ range: { start: { line: 0, character: 0 } } }],
			},
			{ kind: "full", resultId: "x".repeat(257), items: [] },
		]) {
			expect(
				classifyDiagnosticRefresh([
					...prefix,
					recordRow(21, "receive-response", { id: 2, result }),
				]).cell,
			).toBe("inconclusive");
		}
		expect(classifyDiagnosticRefresh(prefix).cell).toBe("inconclusive");
		expect(
			classifyDiagnosticRefresh([
				...prefix,
				recordRow(21, "receive-response", {
					id: 2,
					error: { code: -32603, message: "failed" },
				}),
			]).cell,
		).toBe("inconclusive");
		const beforeReply = [
			...wireInitialize(),
			wireRefresh(10, 1),
			{ ...wirePullReq(10, 2), refreshOccurrence: 0 },
			recordRow(11, "send-response", { id: 1, result: null }),
			wirePullFull(21, 2),
		];
		expect(classifyDiagnosticRefresh(beforeReply).cell).toBe("inconclusive");
		for (const uri of [undefined, null, 0, {}, ""]) {
			const request = recordRow(20, "send-request", {
				id: 2,
				method: "textDocument/diagnostic",
				params: { textDocument: { uri } },
			});
			expect(
				classifyDiagnosticRefresh([
					...prefix.slice(0, -1),
					request,
					wirePullFull(21, 2),
				]).cell,
				JSON.stringify(uri),
			).toBe("inconclusive");
		}
	});

	it("reads WATCHED_FILES_NOTICE on a pull server from pulls after the watched events", () => {
		const watchedUri = "file:///workspace/watched-probe-doc.txt";
		const controlUri = "file:///workspace/watched-control-doc.txt";
		const rows: WireRow[] = [
			send(0, "didOpen", 1),
			publish(5, 1, 1),
			pullReq(10, 1),
			pullReply(11, 1, 1, [[1, 0]]),
			{
				t: 100,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 1 }],
			},
			{
				t: 101,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didOpen",
				uri: watchedUri,
				version: 1,
			},
			pullReq(120, 2, watchedUri),
			pullReply(121, 2, 1, [[2, 0]]),
			{
				t: 200,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 2 }],
			},
			pullReq(220, 3, watchedUri),
			pullReply(221, 3, 1, [[2, 0]]),
			{
				t: 300,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didClose",
				uri: watchedUri,
			},
			{
				t: 310,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didOpen",
				uri: controlUri,
				version: 1,
			},
			pullReq(320, 4, controlUri),
			pullReply(321, 4, 1, [[1, 0]]),
			{
				t: 600,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didClose",
				uri: controlUri,
			},
		];
		const row = classifyWatchedFilesNotice(rows, {
			uri: DOC,
			watchedUri,
			watchedControlUri: controlUri,
			capabilities: PULL_CAPS,
		});
		expect(row).toMatchObject({
			cell: "yes",
			raw: {
				createdOpen: "answered",
				echo: false,
				before: 1,
				after: 1,
				pull: true,
			},
		});
		const noPulls = rows.filter(
			(r) => r.method !== "textDocument/diagnostic" && !(r.pull !== undefined),
		);
		const silent = classifyWatchedFilesNotice(noPulls, {
			uri: DOC,
			watchedUri,
			watchedControlUri: controlUri,
			capabilities: PULL_CAPS,
		});
		expect(silent.cell).toBe("inconclusive");
		expect(silent.raw?.reason).toMatch(/no diagnostic pull/);
	});

	it("shares one pull predicate: a truthy capability or a live dynamic registration, never null", () => {
		const registration = recordRow(1, "receive-request", {
			method: "client/registerCapability",
			id: 1,
			params: {
				registrations: [{ id: "pull-1", method: "textDocument/diagnostic" }],
			},
		});
		const unregistration = recordRow(2, "receive-request", {
			method: "client/unregisterCapability",
			id: 2,
			params: {
				unregisterations: [{ id: "pull-1", method: "textDocument/diagnostic" }],
			},
		});
		expect(isPullServer({ diagnosticProvider: null }, [])).toBe(false);
		expect(isPullServer({ diagnosticProvider: false }, [])).toBe(false);
		expect(isPullServer(PULL_CAPS, [])).toBe(true);
		expect(isPullServer({}, [registration])).toBe(true);
		expect(isPullServer({}, [registration, unregistration])).toBe(false);
	});

	it("sends no pull to a push-only server across document, watched, control and refresh triggers", async () => {
		const sent: string[] = [];
		const refresh = wireRefresh(50, 9);
		const probe = createPullProbe({
			capabilities: { textDocumentSync: 2, diagnosticProvider: null },
			rows: () => [refresh],
			sendPull: async (uri: string) => {
				sent.push(uri);
			},
		});
		expect(probe.isPull()).toBe(false);
		await probe.pullDocument(DOC);
		await probe.repullOnRefresh(DOC);
		await probe.watchPull("file:///workspace/watched.txt");
		await probe.controlPulls("file:///workspace/control.txt", async () => {});
		expect(sent).toEqual([]);
	});

	it("pulls after opens, changes, watched events and each fresh refresh on a dynamically registered pull server", async () => {
		const registration = recordRow(1, "receive-request", {
			method: "client/registerCapability",
			id: 1,
			params: {
				registrations: [{ id: "pull-1", method: "textDocument/diagnostic" }],
			},
		});
		const refreshA = wireRefresh(50, 9);
		const refreshB = wireRefresh(60, 10);
		const watched = "file:///workspace/watched.txt";
		const sent: string[] = [];
		let rows: WireRow[] = [registration];
		const probe = createPullProbe({
			capabilities: {},
			rows: () => rows,
			sendPull: async (uri: string) => {
				sent.push(uri);
			},
		});
		expect(probe.isPull()).toBe(true);
		await probe.pullDocument(DOC); // didOpen
		await probe.pullDocument(DOC); // didChange
		await probe.watchPull(watched);
		rows = [registration, refreshA];
		await probe.repullOnRefresh(DOC);
		await probe.repullOnRefresh(DOC);
		rows = [registration, refreshA, refreshB];
		await probe.repullOnRefresh(DOC);
		expect(sent).toEqual([DOC, DOC, watched, DOC, DOC]);
	});

	it("pulls the control document on open and again after its window", async () => {
		const sent: string[] = [];
		const watched = "file:///workspace/watched.txt";
		const control = "file:///workspace/control.txt";
		const probe = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => [],
			sendPull: async (uri: string) => {
				sent.push(uri);
			},
		});
		await probe.watchPull(watched);
		await probe.controlPulls(control, async () => {
			sent.push("wait");
		});
		expect(sent).toEqual([watched, control, "wait", control]);
	});

	it("drives the probe's pull sends through the shared helper after changes, watched events and control opens", () => {
		const repoRoot = path.resolve(import.meta.dirname, "..", "..");
		const source = fs.readFileSync(
			path.join(repoRoot, "scripts", "probe-lsp-conformance.mjs"),
			"utf8",
		);
		// The driver is a CLI with real server spawning; this pins its use of the runtime-tested pull seam.
		expect(source).toMatch(
			/for \(const pauseName of after\) await bound.sleep\(pause\[pauseName\]\);\s*if \(method === "textDocument\/didSave"\)\s*await pullProbe.pullDocument\(uri\)/,
		);
		expect(source).toMatch(/createPullProbe\(/);
		expect(source).toContain("messages: pullMessages");
		expect(source).toMatch(
			/method === "textDocument\/didChange"[\s\S]*await pullProbe\.pullDocument\(uri\)/,
		);
		expect(source).toMatch(/method === "textDocument\/didSave"\s*\|\|/);
		expect(source).toMatch(/await pullProbe\.watchPull\(watchedUri\)/);
		expect(source).toMatch(/await pullProbe\.controlPulls\(controlUri/);
		expect(source).toMatch(/await pullProbe\.repullOnRefresh\(/);
		expect(source).toContain("trackConnectionRequests(connection, trackSend)");
		expect(source).not.toMatch(/serverId === "rust"|serverId === "python"/);
	});

	it("keeps a full pull report with a malformed item past MAX_RANGES inconclusive (B1)", () => {
		const items = [
			...Array.from({ length: 20 }, (_, i) => diagnostic(i)),
			null,
		];
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			recordRow(11, "receive-response", {
				id: 1,
				result: { kind: "full", resultId: "r1", items },
			}),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didClose"),
		];
		expect(
			classifyRepublishOnChange(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("keeps a full pull report with negative range coordinates inconclusive (B2)", () => {
		for (const start of [
			{ line: -1, character: 0 },
			{ line: 0, character: -2 },
		]) {
			const rows: WireRow[] = [
				...wireInitialize(),
				wireSend(0, "didOpen", 1),
				wirePullReq(10, 1),
				recordRow(11, "receive-response", {
					id: 1,
					result: {
						kind: "full",
						resultId: "r1",
						items: [{ range: { start, end: { line: 0, character: 0 } } }],
					},
				}),
				wireSend(100, "didChange", 2),
				wirePullReq(110, 2),
				wirePullFull(111, 2, []),
				wireSend(200, "didClose"),
			];
			expect(
				classifyRepublishOnChange(rows, {
					uri: DOC,
					capabilities: PULL_CAPS,
				}).cell,
				JSON.stringify(start),
			).toBe("inconclusive");
		}
	});

	it("keeps a successful pull response with result null or no kind inconclusive, distinct from error and no reply (B3)", () => {
		const base = (v2Reply?: WireRow): WireRow[] => [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			...(v2Reply ? [v2Reply] : []),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, []),
			wireSend(300, "didClose"),
		];
		for (const result of [null, { resultId: "r1" }]) {
			expect(
				classifyRepublishOnChange(
					base(recordRow(111, "receive-response", { id: 2, result })),
					{ uri: DOC, capabilities: PULL_CAPS },
				).cell,
				JSON.stringify(result),
			).toBe("inconclusive");
		}
		const errorReply = recordRow(111, "receive-response", {
			id: 2,
			error: { code: -32603, message: "x" },
		});
		expect(
			classifyRepublishOnChange(base(errorReply), {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
		expect(
			classifyRepublishOnChange(base(), {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("no");
	});

	it("keeps PUBLISH_VERSION n/a on a pure pull server with no publishes (B4)", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, []),
			wireSend(200, "didClose"),
		];
		expect(
			classifyPublishVersion(rows, { uri: DOC, capabilities: PULL_CAPS }).cell,
		).toBe("n/a");
		expect(
			classifyFirstPublish(rows, { uri: DOC, capabilities: PULL_CAPS }).cell,
		).toBe("n/a");
		expect(
			classifyRepublishOnChange(rows, { uri: DOC, capabilities: PULL_CAPS })
				.cell,
		).toBe("yes");
	});

	it("does not count a pull response received after didSave as pre-save evidence (B5)", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, [[1, 0]]),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, [[1, 0]]),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wireSend(500, "didSave"),
			wirePullFull(511, 4, [[1, 0]]),
			wirePullFull(512, 5, [[1, 0]]),
			wireSend(600, "didChange", 6),
			wirePullReq(610, 6),
			wirePullFull(611, 6, []),
			wireSend(700, "didClose"),
		];
		const saveRow = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...withCleanSequence(),
		}).SAVE_CHANGES_ANSWER;
		expect(saveRow.cell).toBe("inconclusive");
	});

	it("resolves an unchanged pull answer in the save window to the pre-save full report set (B6)", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2, [[1, 0]]),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3, [[1, 0]]),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			wirePullFull(311, 4, [[1, 0]]),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			wirePullFull(411, 5, [[1, 0]]),
			wireSend(500, "didSave"),
			wirePullReq(510, 12, "r1"),
			wirePullUnchanged(511, 12),
			wireSend(600, "didChange", 6),
			wirePullReq(610, 13),
			wirePullFull(611, 13, []),
			wireSend(700, "didClose"),
		];
		const saveRow = serverRuleRows(rules, {
			rows,
			uri: DOC,
			...withCleanSequence(),
		}).SAVE_CHANGES_ANSWER;
		expect(saveRow).toMatchObject({
			cell: "yes",
			raw: { changeAnswered: true, savePublishes: 0, confirmed: true },
		});
	});

	it("keeps an unchanged pull report whose ids do not match the prior validated full report inconclusive (N1)", () => {
		for (const [previousResultId, resultId] of [
			["WRONG-ID", "WRONG-ID"],
			["WRONG-ID", "r1"],
		]) {
			const rows: WireRow[] = [
				...wireInitialize(),
				wireSend(0, "didOpen", 1),
				wirePublish(5, 1, [[1, 0]]),
				wirePullReq(10, 1),
				wirePullFull(11, 1, [[1, 0]]),
				wireSend(100, "didChange", 2),
				wirePullReq(110, 2),
				wirePullFull(111, 2, [[1, 0]]),
				wireSend(200, "didChange", 3),
				wirePullReq(210, 3),
				wirePullFull(211, 3, [[1, 0]]),
				wireSend(300, "didChange", 4),
				wirePullReq(310, 4),
				wirePullFull(311, 4, [[1, 0]]),
				wireSend(400, "didChange", 5),
				wirePullReq(410, 5),
				wirePullFull(411, 5, [[1, 0]]),
				wireSend(500, "didSave"),
				recordRow(510, "send-request", {
					id: 12,
					method: "textDocument/diagnostic",
					params: {
						textDocument: { uri: DOC },
						previousResultId,
					},
				}),
				recordRow(511, "receive-response", {
					id: 12,
					result: { kind: "unchanged", resultId },
				}),
				wireSend(600, "didChange", 6),
				wirePullReq(610, 13),
				wirePullFull(611, 13, []),
				wireSend(700, "didClose"),
			];
			const saveRow = serverRuleRows(rules, {
				rows,
				uri: DOC,
				...withCleanSequence(),
			}).SAVE_CHANGES_ANSWER;
			expect(saveRow.cell, JSON.stringify({ previousResultId, resultId })).toBe(
				"inconclusive",
			);
		}
	});

	it("does not resolve an unchanged pull report to an earlier full report once a newer full report validated (N1)", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			recordRow(111, "receive-response", {
				id: 2,
				result: { kind: "full", resultId: "r2", items: [] },
			}),
			wireSend(200, "didChange", 3),
			recordRow(210, "send-request", {
				id: 3,
				method: "textDocument/diagnostic",
				params: {
					textDocument: { uri: DOC },
					previousResultId: "r1",
				},
			}),
			recordRow(211, "receive-response", {
				id: 3,
				result: { kind: "unchanged", resultId: "r1" },
			}),
			wireSend(300, "didClose"),
		];
		expect(
			classifyRepublishOnChange(rows, {
				uri: DOC,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("inconclusive");
	});

	it("does not resolve an unchanged pull report against another document's full report (N1)", () => {
		const docA = "file:///workspace/a.txt";
		const docB = "file:///workspace/b.txt";
		const rows: WireRow[] = [
			...wireInitialize(PULL_CAPS, true),
			wireSend(0, "didOpen", 1, docA),
			recordRow(10, "send-request", {
				id: 1,
				method: "textDocument/diagnostic",
				params: { textDocument: { uri: docA } },
			}),
			recordRow(11, "receive-response", {
				id: 1,
				result: { kind: "full", resultId: "r1", items: [] },
			}),
			recordRow(20, "receive-request", {
				id: 9,
				method: "workspace/diagnostic/refresh",
				params: {},
			}),
			recordRow(21, "send-response", { id: 9, result: null }),
			recordRow(30, "send-request", {
				id: 2,
				method: "textDocument/diagnostic",
				params: {
					textDocument: { uri: docB },
					previousResultId: "r1",
				},
			}),
			recordRow(31, "receive-response", {
				id: 2,
				result: { kind: "unchanged", resultId: "r1" },
			}),
		];
		expect(classifyDiagnosticRefresh(rows)).toMatchObject({
			cell: "inconclusive",
			raw: { refreshes: 1, replied: 1, missingRepull: 1 },
		});
	});

	it("does not count a control pull response received after didClose as answered (B7)", () => {
		const watchedUri = "file:///workspace/watched-probe-doc.txt";
		const controlUri = "file:///workspace/watched-control-doc.txt";
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			{
				t: 100,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 1 }],
			},
			{
				t: 101,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didOpen",
				uri: watchedUri,
				version: 1,
			},
			wirePullReq(120, 2, undefined, watchedUri),
			{
				t: 200,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 2 }],
			},
			{
				t: 300,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didClose",
				uri: watchedUri,
			},
			{
				t: 310,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didOpen",
				uri: controlUri,
				version: 1,
			},
			wirePullReq(320, 3, undefined, controlUri),
			{
				t: 600,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didClose",
				uri: controlUri,
			},
			wirePullFull(610, 3, [[1, 0]]),
		];
		const row = classifyWatchedFilesNotice(rows, {
			uri: DOC,
			watchedUri,
			watchedControlUri: controlUri,
			capabilities: PULL_CAPS,
		});
		expect(row.cell).toBe("inconclusive");
		expect(row.raw?.freshControlAnswered).not.toBe(true);
	});

	it("leaves echo null on a pull interval with no post-Changed pull answer (B8)", () => {
		const watchedUri = "file:///workspace/watched-probe-doc.txt";
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			{
				t: 100,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 1 }],
			},
			{
				t: 101,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didOpen",
				uri: watchedUri,
				version: 1,
			},
			wirePullReq(120, 2, undefined, watchedUri),
			wirePullFull(121, 2, [[2, 0]]),
			{
				t: 200,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "workspace/didChangeWatchedFiles",
				watched: [{ uri: watchedUri, type: 2 }],
			},
			{
				t: 300,
				dir: "send",
				kind: "notification",
				envelope: "notification",
				method: "textDocument/didClose",
				uri: watchedUri,
			},
		];
		const row = classifyWatchedFilesNotice(rows, {
			uri: DOC,
			watchedUri,
			capabilities: PULL_CAPS,
		});
		expect(row.raw?.echo).toBeNull();
	});

	it("defers post-step pulls past the burst's older change so both burst changes land back to back (B9)", () => {
		const plan = sendPlan(withCleanSequence());
		const older = plan.find((step) => step.version === 6) as
			| { pullsAfter?: boolean }
			| undefined;
		expect(older?.pullsAfter).toBe(false);
		const repoRoot = path.resolve(import.meta.dirname, "..", "..");
		const source = fs.readFileSync(
			path.join(repoRoot, "scripts", "probe-lsp-conformance.mjs"),
			"utf8",
		);
		expect(source).toMatch(/pullsAfter !== false/);
		expect(source).toMatch(
			/pullsAfter !== false[\s\S]*pullProbe\.pullDocument/,
		);
		expect(source).toMatch(
			/pullsAfter !== false[\s\S]*pullProbe\.repullOnRefresh/,
		);
	});

	it("R13 bounds request and malformed artifacts and fails a truncated capture closed", () => {
		const request = (i: number, extra: Partial<WireRow> = {}): WireRow => ({
			t: i,
			dir: "recv",
			kind: "request",
			envelope: "request",
			id: 1000 + i,
			method: "custom/unrelated",
			...extra,
		});
		const malformedRow = (
			i: number,
			extra: Partial<WireRow> = {},
		): WireRow => ({
			t: i,
			dir: "recv",
			kind: "notification",
			envelope: "malformed",
			method: "custom/bad",
			...extra,
		});
		const variants: Array<
			readonly [string, "request" | "malformed", (i: number) => WireRow]
		> = [
			["request", "request", (i) => request(i)],
			["malformed", "malformed", (i) => malformedRow(i)],
			[
				"request with the probed URI",
				"request",
				(i) => request(i, { uri: DOC }),
			],
			[
				"request with a recognized method",
				"request",
				(i) => request(i, { method: "window/showMessage" }),
			],
			[
				"malformed with the probed URI",
				"malformed",
				(i) => malformedRow(i, { uri: DOC }),
			],
			[
				"malformed with a recognized method",
				"malformed",
				(i) => malformedRow(i, { method: "window/showMessage" }),
			],
			[
				"malformed with registrations",
				"malformed",
				(i) =>
					malformedRow(i, {
						registrations: [{ id: "reg-1", method: "textDocument/diagnostic" }],
					}),
			],
		];
		const clientRules = (SPEC_RULES as readonly SpecRule[]).filter(
			(r) => r.decidedBy === "client",
		);
		for (const [label, kind, filler] of variants) {
			const padded = [
				...wireInitialize(),
				...Array.from({ length: 1000 }, (_, i) => filler(i)),
				wireSend(300, "didOpen", 1),
				wireSend(301, "didChange", 2),
				wirePullReq(302, 1),
				wirePullFull(303, 1, [[1, 0]]),
				wireSend(304, "didClose"),
			];
			const kept = artifactRows(padded, DOC);
			expect(kept.omitted, label).toBeGreaterThan(0);
			expect(kept.rows.length, label).toBeLessThan(padded.length);
			expect(
				kept.rows.some((r) => r.overflow === kind),
				label,
			).toBe(true);
			const row = serverRuleRows(rules, {
				rows: kept.rows,
				uri: DOC,
			});
			for (const rule of SPEC_RULES) {
				if ((rule.probe as string) === "pending") continue;
				expect(row[rule.id].cell, `${label} ${rule.id}`).toBe("inconclusive");
				expect(row[rule.id].raw?.reason, `${label} ${rule.id}`).toBe(
					"the artifact wire capture was truncated",
				);
			}
			const cells = clientRuleCells(clientRules, {
				rows: kept.rows,
				uri: DOC,
			});
			for (const rule of clientRules) {
				if ((rule.probe as string) === "pending") continue;
				expect(cells[rule.id], `${label} client ${rule.id}`).toEqual({
					cell: "inconclusive",
					raw: { reason: "the artifact wire capture was truncated" },
				});
			}
		}
	});

	it("R12 GJ5YL repulls a refresh that arrives during an in-flight repull and tags it", async () => {
		const sourceRows: WireRow[] = [wireRefresh(1, 9)];
		const records: Array<{
			type: string;
			message: Record<string, unknown>;
			refreshOccurrence?: number;
		}> = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const probe = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => [...sourceRows],
			messages: () => records,
			sendPull: async () => {
				records.push({
					type: "send-request",
					message: {
						jsonrpc: "2.0",
						id: records.length + 1,
						method: "textDocument/diagnostic",
						params: { textDocument: { uri: DOC } },
					},
				});
				if (records.length === 1) {
					sourceRows.push(wireRefresh(2, 10));
					await gate;
				}
			},
		});
		const running = probe.repullOnRefresh(DOC);
		expect(records).toHaveLength(1);
		release();
		await running;
		expect(records.map((r) => r.refreshOccurrence)).toEqual([0, 1]);
		await probe.repullOnRefresh(DOC);
		expect(records).toHaveLength(2);
		sourceRows.push(wireRefresh(3, 11));
		await probe.repullOnRefresh(DOC);
		expect(records).toHaveLength(3);
	});

	it("R12 GJ5YL aborts an awaited repull at the server-bound checkpoint and sends no later refresh", async () => {
		const helper = (
			lspConformance as unknown as {
				sendPullWithinBound?: (input: {
					checkpoint: () => void;
					sendRequest: () => Promise<unknown>;
					ms: number;
				}) => Promise<void>;
			}
		).sendPullWithinBound;
		expect(helper, "sendPullWithinBound export").toBeTypeOf("function");
		const sourceRows: WireRow[] = [wireRefresh(1, 9)];
		const sent: number[] = [];
		let pullCalls = 0;
		let aborted = false;
		const checkpoint = () => {
			if (aborted) throw new Error("per-server bound passed");
		};
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const probe = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => [...sourceRows],
			sendPull: async () => {
				pullCalls++;
				await helper!({
					checkpoint,
					sendRequest: () => {
						sent.push(sent.length + 1);
						return gate;
					},
					ms: 60_000,
				});
			},
		});
		const running = probe.repullOnRefresh(DOC);
		sourceRows.push(wireRefresh(2, 10));
		aborted = true;
		release();
		await expect(running).rejects.toThrow("per-server bound passed");
		expect(pullCalls).toBe(1);
		expect(sent).toHaveLength(1);
		// The pre-send checkpoint refuses before any request when already aborted.
		const refused = createPullProbe({
			capabilities: PULL_CAPS,
			rows: () => [...sourceRows],
			sendPull: async () => {
				await helper!({
					checkpoint,
					sendRequest: () => {
						sent.push(sent.length + 1);
						return Promise.resolve();
					},
					ms: 60_000,
				});
			},
		});
		await expect(refused.repullOnRefresh(DOC)).rejects.toThrow(
			"per-server bound passed",
		);
		expect(sent).toHaveLength(1);
		const createSender = (
			lspConformance as unknown as {
				createBoundedPullSender?: (input: {
					connection: {
						sendRequest: (method: string, params: unknown) => Promise<unknown>;
					};
					checkpoint: () => void;
					ms: number;
				}) => (uri: string) => Promise<void>;
			}
		).createBoundedPullSender;
		expect(createSender, "createBoundedPullSender export").toBeTypeOf(
			"function",
		);
		const sentCalls: Array<{ method: string; params: unknown }> = [];
		const connection = {
			sendRequest: (method: string, params: unknown) => {
				sentCalls.push({ method, params });
				return Promise.resolve({ kind: "full", items: [] });
			},
		};
		let sendAborted = true;
		const sendCheckpoint = () => {
			if (sendAborted) throw new Error("per-server bound passed");
		};
		const sender = createSender!({
			connection,
			checkpoint: sendCheckpoint,
			ms: 60_000,
		});
		await expect(sender(DOC)).rejects.toThrow("per-server bound passed");
		expect(sentCalls).toHaveLength(0);
		sendAborted = false;
		await sender(DOC);
		expect(sentCalls).toEqual([
			{
				method: "textDocument/diagnostic",
				params: { textDocument: { uri: DOC } },
			},
		]);
	});

	it("R12 GJ5YO accepts an unchanged report with a new resultId and retains its set", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2, "r1"),
			recordRow(111, "receive-response", {
				id: 2,
				result: { kind: "unchanged", resultId: "r2" },
			}),
			wireSend(200, "didClose"),
		];
		const result = classifyRepublishOnChange(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
		});
		expect(result.cell).toBe("yes");
		expect(result.raw?.publishesPerSend).toEqual([
			{
				method: "textDocument/didOpen",
				version: 1,
				publishes: 0,
				pulls: 1,
				answers: 1,
			},
			{
				method: "textDocument/didChange",
				version: 2,
				publishes: 0,
				pulls: 1,
				answers: 1,
			},
		]);
	});

	it("R12 GJ5YO chains token advancement through unchanged reports on a non-TypeScript document", () => {
		const gleam = "file:///workspace/main.gleam";
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1, gleam),
			wirePullReq(10, 1, undefined, gleam),
			recordRow(11, "receive-response", {
				id: 1,
				result: {
					kind: "full",
					resultId: "r1",
					items: [diagnostic(1)],
				},
			}),
			wireSend(100, "didChange", 2, gleam),
			wirePullReq(110, 2, "r1", gleam),
			recordRow(111, "receive-response", {
				id: 2,
				result: { kind: "unchanged", resultId: "r2" },
			}),
			wireSend(200, "didChange", 3, gleam),
			wirePullReq(210, 3, "r2", gleam),
			recordRow(211, "receive-response", {
				id: 3,
				result: { kind: "unchanged", resultId: "r3" },
			}),
			wireSend(300, "didClose", undefined, gleam),
		];
		expect(
			classifyRepublishOnChange(rows, {
				uri: gleam,
				capabilities: PULL_CAPS,
			}).cell,
		).toBe("yes");
	});

	it("R12 GJ5YO keeps the nonempty set through an advancing token in the save window", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2, "r1"),
			wirePullFull(111, 2, [[1, 0]]),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3, "r1"),
			wirePullFull(211, 3, [[1, 0]]),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4, "r1"),
			recordRow(311, "receive-response", {
				id: 4,
				result: { kind: "unchanged", resultId: "r2" },
			}),
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5, "r2"),
			wireSend(500, "didSave"),
			wirePullReq(510, 12, "r2"),
			wirePullFull(511, 12, [[1, 0]]),
			wireSend(600, "didChange", 6),
			wirePullReq(610, 13),
			wirePullFull(611, 13),
			wireSend(700, "didClose"),
		];
		const cell = classifySaveChangesAnswer(rows, {
			uri: DOC,
			capabilities: PULL_CAPS,
			resendVersion: 5,
		});
		expect(cell).toMatchObject({
			cell: "yes",
			raw: { changeAnswered: true, savePublishes: 0, confirmed: true },
		});
	});

	it("R12 GJ5YO keeps an unchanged report without a bounded resultId invalid", () => {
		for (const resultId of [undefined, "", null, "x".repeat(257), 5]) {
			const rows: WireRow[] = [
				...wireInitialize(),
				wireSend(0, "didOpen", 1),
				wirePullReq(10, 1),
				wirePullFull(11, 1, [[1, 0]]),
				wireSend(100, "didChange", 2),
				wirePullReq(110, 2, "r1"),
				recordRow(111, "receive-response", {
					id: 2,
					result: {
						kind: "unchanged",
						...(resultId === undefined ? {} : { resultId }),
					},
				}),
				wireSend(200, "didClose"),
			];
			expect(
				classifyRepublishOnChange(rows, {
					uri: DOC,
					capabilities: PULL_CAPS,
				}).cell,
				JSON.stringify(resultId),
			).toBe("inconclusive");
		}
	});

	const savePullRows = (parts: {
		seedAgain?: WireRow[];
		resend?: WireRow[];
		save?: WireRow[];
	}): WireRow[] => {
		const before: WireRow[] = parts.seedAgain ?? [];
		return [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1),
			wireSend(100, "didChange", 2),
			wirePullReq(110, 2),
			wirePullFull(111, 2),
			wireSend(200, "didChange", 3),
			wirePullReq(210, 3),
			wirePullFull(211, 3),
			wireSend(300, "didChange", 4),
			wirePullReq(310, 4),
			...before,
			wireSend(400, "didChange", 5),
			wirePullReq(410, 5),
			...(parts.resend ?? []),
			wireSend(500, "didSave"),
			wirePullReq(510, 12),
			...(parts.save ?? [wirePullFull(511, 12)]),
			wireSend(600, "didChange", 6),
			wirePullReq(610, 13),
			wirePullFull(611, 13),
			wireSend(700, "didClose"),
		];
	};

	it("R12 GJ5YU leaves a save unmeasured when no validated answer covers the saved bytes", () => {
		const rows = savePullRows({ save: [wirePullFull(511, 12, [[1, 0]])] });
		const cell = saveCell(rows);
		expect(cell.cell).toBe("inconclusive");
		expect(cell.raw?.reason).toMatch(/same-bytes|baseline/);
	});

	it("R12 GJ5YU uses an answered identical resend as the same-bytes control", () => {
		const rows = savePullRows({
			resend: [wirePullFull(411, 5, [[1, 0]])],
			save: [wirePullFull(511, 12, [[1, 0]])],
		});
		const cell = saveCell(rows);
		expect(cell.cell).toBe("yes");
		expect(cell.raw).toMatchObject({
			changeAnswered: true,
			savePublishes: 0,
			confirmed: true,
		});
	});

	it("R12 GJ5YU keeps the seed-again baseline and a different save set as no", () => {
		const yesRows = savePullRows({
			seedAgain: [wirePullFull(311, 4, [[1, 0]])],
			save: [wirePullFull(511, 12, [[1, 0]])],
		});
		expect(saveCell(yesRows).cell).toBe("yes");
		const noRows = savePullRows({
			seedAgain: [wirePullFull(311, 4, [[1, 0]])],
			save: [wirePullFull(511, 12, [[2, 0]])],
		});
		expect(saveCell(noRows).cell).toBe("no");
	});

	it("R12 GJ5YU refuses a save outside the known same-bytes pair", () => {
		const rows: WireRow[] = [
			...wireInitialize(),
			wireSend(0, "didOpen", 1),
			wirePullReq(10, 1),
			wirePullFull(11, 1, [[1, 0]]),
			wireSend(100, "didChange", 4),
			wirePullReq(110, 4),
			wirePullFull(111, 4, [[1, 0]]),
			wireSend(200, "didChange", 2),
			wirePullReq(210, 2),
			wirePullFull(211, 2, [[1, 0]]),
			wireSend(300, "didSave"),
			wirePullReq(310, 12),
			wirePullFull(311, 12, [[1, 0]]),
			wireSend(400, "didChange", 6),
			wirePullReq(410, 13),
			wirePullFull(411, 13, [[1, 0]]),
			wireSend(500, "didClose"),
		];
		const cell = saveCell(rows);
		expect(cell.cell).toBe("inconclusive");
		expect(cell.raw?.reason).toMatch(
			/didSave did not follow a known same-bytes change/,
		);
	});

	it("R12 GJ5YZ selects pull evidence for a transient registration around the watched window", () => {
		const watchedUri = "file:///workspace/watched.json";
		const notice = (t: number, type: number): WireRow => ({
			t,
			dir: "send",
			kind: "notification",
			envelope: "notification",
			method: "workspace/didChangeWatchedFiles",
			watched: [{ uri: watchedUri, type }],
		});
		const registrationRow = (t: number, id: number, method: string): WireRow =>
			recordRow(t, "receive-request", {
				method,
				id,
				params:
					method === "client/unregisterCapability"
						? {
								unregisterations: [
									{ id: "pull-1", method: "textDocument/diagnostic" },
								],
							}
						: {
								registrations: [
									{ id: "pull-1", method: "textDocument/diagnostic" },
								],
							},
			});
		const registrationReply = (t: number, id: number): WireRow =>
			recordRow(t, "send-response", { id, result: null });
		const push = (t: number, uri: string): WireRow =>
			recordRow(t, "receive-notification", {
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					version: 2,
					diagnostics: [diagnostic(1)],
				},
			});
		const transient = (reply?: WireRow, after?: WireRow[]): WireRow[] => [
			...wireInitialize({ textDocumentSync: 2 }),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			notice(100, 1),
			wireSend(101, "didOpen", 1, watchedUri),
			registrationRow(105, 20, "client/registerCapability"),
			registrationReply(106, 20),
			wirePullReq(110, 7, undefined, watchedUri),
			...(reply ? [reply] : []),
			push(120, watchedUri),
			notice(200, 2),
			...(after ?? []),
			push(210, watchedUri),
			registrationRow(250, 21, "client/unregisterCapability"),
			registrationReply(251, 21),
			wireSend(300, "didClose", undefined, watchedUri),
		];
		const cellOf = (rows: WireRow[]) =>
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri,
				capabilities: { textDocumentSync: 2 },
			});
		const failed = recordRow(111, "receive-response", {
			id: 7,
			error: { code: -32603, message: "failed" },
		});
		expect(cellOf(transient(failed)).cell).toBe("inconclusive");
		expect(cellOf(transient()).cell).toBe("inconclusive");
		const malformed = recordRow(111, "receive-response", {
			id: 7,
			result: {},
		});
		expect(cellOf(transient(malformed)).cell).toBe("inconclusive");
		const answered = transient(wirePullFull(111, 7, [[1, 0]]), [
			wirePullReq(205, 8, undefined, watchedUri),
			wirePullFull(206, 8, [[1, 0]]),
		]);
		expect(cellOf(answered).cell).toBe("yes");
	});

	it("R12 GJ5YZ keeps push-only isolation for unrelated or out-of-window pulls", () => {
		const watchedUri = "file:///workspace/watched.json";
		const notice = (t: number, type: number): WireRow => ({
			t,
			dir: "send",
			kind: "notification",
			envelope: "notification",
			method: "workspace/didChangeWatchedFiles",
			watched: [{ uri: watchedUri, type }],
		});
		const push = (t: number, uri: string): WireRow =>
			recordRow(t, "receive-notification", {
				method: "textDocument/publishDiagnostics",
				params: {
					uri,
					version: 2,
					diagnostics: [diagnostic(1)],
				},
			});
		const base: WireRow[] = [
			...wireInitialize({ textDocumentSync: 2 }),
			wireSend(0, "didOpen", 1),
			wirePublish(5, 1, [[1, 0]]),
			notice(100, 1),
			wireSend(101, "didOpen", 1, watchedUri),
			push(120, watchedUri),
			notice(200, 2),
			push(210, watchedUri),
			wireSend(300, "didClose", undefined, watchedUri),
		];
		const cellOf = (rows: WireRow[]) =>
			classifyWatchedFilesNotice(rows, {
				uri: DOC,
				watchedUri,
				capabilities: { textDocumentSync: 2 },
			});
		expect(cellOf(base).cell).toBe("yes");
		const unrelated = recordRow(111, "receive-response", { result: null });
		expect(cellOf([...base, unrelated]).cell).toBe("yes");
		const wrongUri = recordRow(111, "receive-response", {
			id: 7,
			error: { code: -32603, message: "failed" },
		});
		const wrongUriRows = [
			...base.slice(0, 5),
			wirePullReq(110, 7),
			wrongUri,
			...base.slice(5),
		];
		expect(cellOf(wrongUriRows).cell).toBe("yes");
		const outsideRows = [
			wirePullReq(90, 7, undefined, watchedUri),
			wrongUri,
			...base,
			wirePullReq(310, 8, undefined, watchedUri),
			recordRow(311, "receive-response", {
				id: 8,
				error: { code: -32603, message: "failed" },
			}),
		];
		expect(cellOf(outsideRows).cell).toBe("yes");
	});
});

describe("the probe's tracked connection preserves request params (#6247)", () => {
	const uri = "file:///workspace/doc.ts";
	const params = { textDocument: { uri } };

	it("sends a request without a token with its params as the object, not an array", async () => {
		const { connection, written } = openTrackedConnection();
		const tracked: string[] = [];
		lspConformance.trackConnectionRequests(connection, (method, run) => {
			tracked.push(method);
			return run();
		});
		const pending = connection
			.sendRequest("textDocument/documentSymbol", params)
			.catch(() => {});
		await Promise.resolve();
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({
			method: "textDocument/documentSymbol",
			params,
		});
		expect(Array.isArray(written[0].params)).toBe(false);
		expect(tracked).toEqual(["textDocument/documentSymbol"]);
		connection.dispose();
		await pending;
	});

	it("passes a cancellation token through and keeps the params object", async () => {
		const { connection, written } = openTrackedConnection();
		const source = new CancellationTokenSource();
		source.cancel();
		lspConformance.trackConnectionRequests(connection, (_method, run) => run());
		const pending = connection
			.sendRequest("textDocument/documentSymbol", params, source.token)
			.catch(() => {});
		await Promise.resolve();
		expect(written).toHaveLength(2);
		expect(written[0]).toMatchObject({
			method: "textDocument/documentSymbol",
			params,
		});
		expect(Array.isArray(written[0].params)).toBe(false);
		expect(written[1]).toMatchObject({
			method: "$/cancelRequest",
			params: { id: written[0].id },
		});
		source.dispose();
		connection.dispose();
		await pending;
	});
});

describe("S4 watched-control and burst fixtures (#6247)", () => {
	const fixture = (kit: Record<string, unknown>) => ({ kit });
	const planFor = (
		fx: { kit?: Record<string, unknown> },
		opts: { incremental?: boolean } = {},
	) =>
		probeSequenceForFixture(
			fx as Parameters<typeof probeSequenceForFixture>[0],
			{
				seed: "seed",
				edit: "+",
				controlFile: "/w/watched-control-seed.tf",
				...opts,
			},
		);
	const change = (
		plan: ReturnType<typeof probeSequenceForFixture>,
		version: number,
	) =>
		plan.sends.find(
			(step: { method: string; version?: number }) =>
				step.method === "textDocument/didChange" && step.version === version,
		);

	it("preloads a fixture's watched control text before server start", () => {
		const plan = planFor(
			fixture({ cleanText: "clean", watchedControlText: "control" }),
		);
		expect(plan.watchedControl).toEqual({
			file: "/w/watched-control-seed.tf",
			text: "control",
			preloaded: true,
		});
		expect(plan.preload).toEqual({
			file: "/w/watched-control-seed.tf",
			text: "control",
		});
		const calls: string[] = [];
		const started = startFixtureWithPreload(plan, {
			writeFile: (file, text) => calls.push(`write ${file} ${text}`),
			start: () => {
				calls.push("start");
				return "server";
			},
		});
		expect(started).toBe("server");
		expect(calls).toEqual([
			"write /w/watched-control-seed.tf control",
			"start",
		]);
		const writes: Array<[string, string]> = [];
		writeWatchedControlIfNeeded(plan.watchedControl, (file, text) =>
			writes.push([file, text]),
		);
		expect(writes).toEqual([]);
	});

	it("writes the control after start only for a fixture without watchedControlText", () => {
		const plan = planFor(fixture({ cleanText: "clean" }));
		expect(plan.watchedControl).toEqual({
			file: "/w/watched-control-seed.tf",
			text: "seed",
			preloaded: false,
		});
		expect(plan.preload).toBeUndefined();
		const calls: string[] = [];
		startFixtureWithPreload(plan, {
			writeFile: (file, text) => calls.push(`write ${file} ${text}`),
			start: () => {
				calls.push("start");
			},
		});
		expect(calls).toEqual(["start"]);
		const writes: Array<[string, string]> = [];
		writeWatchedControlIfNeeded(plan.watchedControl, (file, text) =>
			writes.push([file, text]),
		);
		expect(writes).toEqual([["/w/watched-control-seed.tf", "seed"]]);
	});

	it("sends ranged whole-document changes only on opted-in incremental fixtures", () => {
		const ranged = planFor(
			fixture({ cleanText: "clean", rangedChanges: true }),
			{ incremental: true },
		);
		expect(change(ranged, 2)?.range).toEqual({
			start: { line: 0, character: 0 },
			end: { line: 0, character: 4 },
		});
		expect(change(ranged, 3)?.range).toEqual({
			start: { line: 0, character: 0 },
			end: { line: 0, character: 5 },
		});
		expect(
			ranged.sends.find(
				(s: { method: string }) => s.method === "textDocument/didOpen",
			)?.range,
		).toBeUndefined();
		const nonRanged = planFor(fixture({ cleanText: "clean" }), {
			incremental: true,
		});
		expect(change(nonRanged, 2)?.range).toBeUndefined();
		const nonIncremental = planFor(
			fixture({ cleanText: "clean", rangedChanges: true }),
			{ incremental: false },
		);
		expect(change(nonIncremental, 2)?.range).toBeUndefined();
		// Explicit step ranges win even when they differ from wholeRange.
		const explicit = {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 0 },
		};
		expect(
			probeChangeRange({
				incremental: true,
				ranged: true,
				currentText: "a\nb",
				range: explicit,
			}),
		).toEqual(explicit);
	});

	it("replaces the whole burst document at v8 so the server holds the planned text", () => {
		const plan = probeSequenceForFixture(
			fixture({ cleanText: "a", conformanceCleanText: "ab" }),
			{
				seed: "s",
				edit: "+",
				controlFile: "/w/watched-control-s.tf",
				incremental: true,
			},
		);
		let serverText = "";
		let afterV8: string | undefined;
		for (const step of plan.sends) {
			if (step.method === "textDocument/didSave") continue;
			const text = step.text;
			if (text === undefined) continue;
			if (step.method === "textDocument/didOpen") {
				serverText = text;
				continue;
			}
			if (step.range) {
				const lines = serverText.split("\n");
				const offset = (position: { line: number; character: number }) =>
					lines
						.slice(0, position.line)
						.reduce((total, line) => total + line.length + 1, 0) +
					position.character;
				serverText =
					serverText.slice(0, offset(step.range.start)) +
					text +
					serverText.slice(offset(step.range.end));
			} else {
				serverText = text;
			}
			if (step.version === 8) afterV8 = serverText;
		}
		expect(afterV8).toBe(plan.texts.at(-1));
	});

	it("sends the conformance clean text only on the burst step", () => {
		const plan = planFor(
			fixture({
				cleanText: "smoke-clean",
				conformanceCleanText: "burst-clean",
				rangedChanges: true,
			}),
			{ incremental: true },
		);
		expect(plan.texts).toEqual([
			"seed",
			"smoke-clean",
			"smoke-clean+",
			"seed+",
		]);
		expect(plan.cleanVersion).toBe(2);
		expect(plan.cleanAgainVersion).toBe(3);
		expect(
			plan.sends
				.filter((s: { text?: string }) => s.text === "burst-clean")
				.map((s: { version?: number }) => s.version),
		).toEqual([7]);
		expect(change(plan, 2)?.text).toBe("smoke-clean");
		expect(change(plan, 3)?.text).toBe("smoke-clean+");
		expect(change(plan, 7)?.text).toBe("burst-clean");
		const plain = planFor(fixture({ cleanText: "smoke-clean" }));
		expect(change(plain, 7)?.text).toBe("smoke-clean");
	});

	it("gives the watched-control, ranged and burst fixture rows their opt-ins", () => {
		const fixtures = LSP_FIXTURES as Array<{
			lang: string;
			kit?: {
				cleanText?: string;
				watchedControlText?: string;
				conformanceCleanText?: string;
				rangedChanges?: boolean;
			};
		}>;
		const plan = (lang: string, opts: { incremental?: boolean } = {}) => {
			const fx = fixtures.find((f) => f.lang === lang);
			if (!fx) throw new Error(`missing fixture ${lang}`);
			return probeSequenceForFixture(fx, {
				seed: "seed",
				edit: "+",
				controlFile: `/w/${lang}.control`,
				...opts,
			});
		};
		for (const lang of ["terraform", "expert", "gleam"]) {
			const p = plan(lang);
			expect(p.preload?.file, lang).toBe(`/w/${lang}.control`);
			expect(p.watchedControl.preloaded, lang).toBe(true);
		}
		for (const lang of ["ruby", "elixir"]) {
			const p = plan(lang, { incremental: true });
			expect(change(p, 2)?.range, lang).toBeDefined();
		}
		const row = fixtures.find((f) => f.lang === "gleam");
		expect(row?.kit?.conformanceCleanText).toBe(
			"pub fn main() -> Int {\n  2\n}\n",
		);
		const gleam = plan("gleam");
		expect(gleam.texts[1]).toBe(row?.kit?.cleanText);
		expect(change(gleam, 7)?.text).toBe(row?.kit?.conformanceCleanText);
		expect(row?.kit?.conformanceCleanText).not.toBe(row?.kit?.cleanText);
	});
});

describe("an installed version in the night count (#6247)", () => {
	// Recurrence: 15 measured servers report no version, so identity read
	// "unversioned" on both sides and an upgrade never reset the count.
	type Launched = MatrixServer["serverVersion"];
	const night = (serverVersion?: Launched): Record<string, MatrixServer> => ({
		x: {
			status: "measured",
			...(serverVersion ? { serverVersion } : {}),
			rows: { PUBLISH_VERSION: { probe: "x", cell: "yes", nights: 3 } },
		},
	});
	const installed = (version: string): Launched => ({
		source: "package",
		package: "x-ls",
		version,
	});
	const carried = (
		today: Record<string, MatrixServer>,
		last: Record<string, MatrixServer>,
	) => {
		carryNextDay(today, { schema: MATRIX_SCHEMA, servers: last });
		return today.x.rows.PUBLISH_VERSION;
	};

	it("restarts the count when the installed version changes", () => {
		expect(
			carried(night(installed("2.0.0")), night(installed("1.0.0"))),
		).toMatchObject({
			reproduced: null,
			nights: 1,
			serverChanged: {
				from: "unnamed x-ls@1.0.0",
				to: "unnamed x-ls@2.0.0",
			},
		});
	});

	it("keeps counting when the installed version is unchanged", () => {
		expect(
			carried(night(installed("1.0.0")), night(installed("1.0.0"))),
		).toMatchObject({ reproduced: true, nights: 4 });
	});

	it("restarts when a known version can no longer be read", () => {
		expect(
			carried(
				night({ unknown: "version command gave no version" }),
				night(installed("1.0.0")),
			),
		).toMatchObject({ reproduced: null, nights: 1 });
	});

	it("claims no upgrade against a matrix written before #6247", () => {
		const old = JSON.parse(
			fs.readFileSync(
				path.join(
					import.meta.dirname,
					"../fixtures/lsp-conformance/matrix-pre-6247-50816810048.json",
				),
				"utf8",
			),
		) as Parameters<typeof carryNights>[1];
		const today = structuredClone(old!.servers!);
		today.typescript.serverVersion = installed("5.3.0");
		today["ast-grep"].serverVersion = installed("0.45.0");
		// The fixture is schema 22; this case is about the version stamp, so read
		// it at the current schema (a schema mismatch compares nothing).
		expect(
			carryNextDay(today, {
				...old,
				schema: MATRIX_SCHEMA,
				date: "2026-12-20T07:00:00.000Z",
			}),
		).toBe("compared");
		for (const id of ["typescript", "ast-grep", "yaml"]) {
			expect(today[id].rows.PUBLISH_VERSION, id).toMatchObject({
				reproduced: true,
				nights: 2,
			});
			expect(today[id].rows.PUBLISH_VERSION.serverChanged).toBeUndefined();
		}
	});

	it("still restarts against an old matrix when the server now reports a version", () => {
		const today = night();
		today.x.serverInfo = { version: "1.0" };
		expect(carried(today, night())).toMatchObject({ nights: 1 });
	});

	it("prefers the reported version to the installed one", () => {
		const withBoth = (version: string) => {
			const servers = night(installed(version));
			servers.x.serverInfo = { name: "x-ls", version: "9" };
			return servers;
		};
		expect(carried(withBoth("2.0.0"), withBoth("1.0.0"))).toMatchObject({
			nights: 4,
		});
	});

	it("keeps the count across any number of crash nights for a server versioned only by serverVersion", () => {
		const crashNight = (cell: Cell, status: string) => ({
			x: {
				status,
				serverVersion: installed("1.0.0"),
				rows: {
					PUBLISH_VERSION: {
						probe: "publish-version",
						cell,
						...(cell === "inconclusive"
							? { raw: { reason: "server exited at x" } }
							: {}),
					},
				},
			},
		});
		let previous: ReturnType<typeof crashNight> | undefined;
		for (const [cell, status] of [
			["yes", "measured"],
			["yes", "measured"],
			["inconclusive", "crash"],
			["inconclusive", "crash"],
		] as const) {
			const today = crashNight(cell, status);
			carryNextDay(
				today,
				previous ? { schema: MATRIX_SCHEMA, servers: previous } : undefined,
			);
			if (status === "crash")
				expect(today.x.rows.PUBLISH_VERSION).toMatchObject({
					cell: "inconclusive",
					reproduced: null,
					nights: 2,
				});
			previous = today;
		}
		const resumed = crashNight("yes", "measured");
		carryNextDay(resumed, { schema: MATRIX_SCHEMA, servers: previous! });
		expect(resumed.x.rows.PUBLISH_VERSION).toMatchObject({
			reproduced: true,
			nights: 3,
		});
	});
});

describe("a night is a UTC capture day, not a run (#6247)", () => {
	// Recurrence: three runs on 2026-12-21 read as three nights, so one day's
	// evidence could admit a server to a zero-wait policy.
	const TONIGHT = "2026-12-21T15:39:15.570Z";
	type Night = Record<string, MatrixServer>;
	const night = (cell: Cell, nights?: number, status = "measured"): Night => ({
		x: {
			status,
			rows: {
				PUBLISH_VERSION: {
					probe: "publish-version",
					cell,
					...(nights === undefined ? {} : { nights }),
				},
			},
		},
	});
	const rowOf = (today: Night, previous: Night, date: unknown) => {
		carryNights(
			today,
			{ schema: MATRIX_SCHEMA, date: date as string, servers: previous },
			TONIGHT,
		);
		return today.x.rows.PUBLISH_VERSION;
	};

	// [date relation, previous date, count for the same cell, crash carry]
	it.each([
		["the day before, late", "2026-12-20T23:59:59.999Z", 3, 2],
		["the same day", "2026-12-21T00:00:00.000Z", 2, 2],
		["the same day, later clock", "2026-12-21T23:00:00.000Z", 2, 2],
		["a missing day", "2026-12-19T23:59:59.999Z", 1, 0],
		["a future day", "2026-12-22T00:00:00.000Z", 1, 0],
		["absent", undefined, 1, 0],
		["unparsable", "yesterday", 1, 0],
		["not the written form", "2026-12-20", 1, 0],
		["a number", 1766215199999, 1, 0],
	])("previous matrix dated %s", (_label, date, same, carried) => {
		expect(rowOf(night("yes"), night("yes", 2), date)).toMatchObject({
			reproduced: true,
			nights: same,
		});
		expect(rowOf(night("no"), night("yes", 2), date)).toMatchObject({
			reproduced: false,
			nights: 1,
		});
		expect(
			rowOf(night("inconclusive", undefined, "crash"), night("yes", 2), date),
		).toMatchObject({
			reproduced: null,
			nights: Math.max(1, carried),
			lastMeasured: { cell: "yes", nights: carried },
		});
	});

	it("counts no unmeasured day after a crash night that followed a gap", () => {
		const crash = night("inconclusive", undefined, "crash");
		rowOf(crash, night("yes", 2), "2026-12-18T07:00:00.000Z");
		const sameDay = night("yes");
		expect(rowOf(sameDay, crash, TONIGHT)).toMatchObject({ nights: 1 });
		const nextDay = night("yes");
		expect(rowOf(nextDay, crash, "2026-12-20T07:00:00.000Z")).toMatchObject({
			reproduced: true,
			nights: 1,
		});
	});

	it("counts nothing when tonight's date is missing", () => {
		const today = night("yes");
		carryNights(
			today,
			{ schema: MATRIX_SCHEMA, date: TONIGHT, servers: night("yes", 2) },
			undefined,
		);
		expect(today.x.rows.PUBLISH_VERSION.nights).toBe(1);
	});
});
