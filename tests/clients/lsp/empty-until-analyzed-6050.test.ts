/**
 * #6050: an empty publish of a server that declares `emptyUntilAnalyzed` is not
 * an answer until the server says it analyzed that document version.
 *
 * Recurrence this file prevents: fsautocomplete publishes the set it already
 * holds for an `.fsx`, stamped with the new version, BEFORE it type checks the
 * script. For a file it has not checked yet that set is `[]`; pi-lens stored it
 * and the check of a script with a type error read "confirmed clean".
 *
 * The orders come from the recorded trace
 * (tests/fixtures/lsp-wait-measurements/fsharp-script-6050.json). The end-to-end
 * cells through the real `lsp_diagnostics` handler and a real stdio wire are in
 * tests/tools/lsp-diagnostics-empty-first-publish-3310.test.ts. This file drives
 * the production handlers of `setupIncomingHandlers` and the production wait
 * for the arrival orders the wire cannot schedule.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clearDiagnosticsForPath,
	clientWaitForDiagnostics,
	closeDocument,
	diagnosticsVersionForPath,
	type LSPClientState,
	type LSPDiagnostic,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import {
	getStrategy,
	SERVER_DIAGNOSTIC_STRATEGIES,
} from "../../../clients/lsp/wait-policy/strategies.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
	clearLatencyLog,
} from "../../../clients/latency-logger.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import {
	normalizeMapKey,
	pathToUri,
	uriToPath,
} from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";
import { openDocumentRecords } from "../../support/lsp-open-documents.js";

// #6122: the fixture must spell the document the way the HOST names it. A
// hostless `file:///project/...` URI is not a Windows file URL: Node's win32
// `fileURLToPath` rejects it (ERR_INVALID_FILE_URL_PATH), so `uriToPath`'s
// undecodable-URI fallback keys the raw URI string, and the analyzed-marker
// wait — which keys the path — never sees the marker: 183 Windows-lane reds
// while every Linux lane stayed green. Derive both spellings from the host's
// own root and build the URI through `pathToUri`, the repo's one file-URI
// producer, so the record side (`normalizeMapKey(uriToPath(uri))`) and the
// lookup side (`normalizeMapKey(filePath)`) agree on every host.
const FILE = path.join(path.parse(process.cwd()).root, "project", "tool.fsx");
const KEY = normalizeMapKey(FILE);
const URI = pathToUri(FILE);
const OTHER_FILE = path.join(path.dirname(FILE), "b.fsx");
const OTHER_URI = pathToUri(OTHER_FILE);
const WAIT_MS = 5_000;
const QUIET_MS = 150;
const FINDING: LSPDiagnostic = {
	severity: 1,
	code: "1",
	message: "'Array.sum' does not support the type 'string'",
	range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
};

interface TraceEvent {
	atMs: number;
	publish?: number;
	analyzed?: boolean;
}
const recorded = JSON.parse(
	fs.readFileSync(
		new URL(
			"../../fixtures/lsp-wait-measurements/fsharp-script-6050.json",
			import.meta.url,
		),
		"utf8",
	),
) as { cells: Record<string, TraceEvent[][]> };

function arm(
	serverId = "fsharp",
	version = 0,
	overrides: Partial<LSPClientState> = {},
) {
	const state: LSPClientState = createMockState({ serverId, ...overrides });
	openDocumentRecords(state).openDocuments.add(KEY);
	openDocumentRecords(state).openDocumentUris.set(KEY, URI);
	openDocumentRecords(state).documentVersions.set(KEY, version);
	setupIncomingHandlers(state, {});
	const handlers = new Map(
		vi.mocked(state.connection.onNotification).mock.calls as unknown as Array<
			[string, (params: unknown) => void]
		>,
	);
	return {
		state,
		handlers,
		publish: (count: number, at = version, uri = URI) =>
			handlers.get("textDocument/publishDiagnostics")?.({
				uri,
				version: at,
				diagnostics: Array.from({ length: count }, () => FINDING),
			}),
		analyzed: (at: number | undefined = version, uri = URI) =>
			handlers.get("fsharp/documentAnalyzed")?.({
				textDocument: { uri, version: at },
			}),
	};
}

/** How many findings the client's readers give for the path; `undefined` while
 *  its stored answer does not stand (#6073's one question, asked at the read). */
const answer = (state: LSPClientState): number | undefined =>
	diagnosticsVersionForPath(state, KEY) > 0
		? state.evidence.pushDiagnostics.get(KEY)?.length
		: undefined;

/** Starts the wait a touch of version 0 arms, and records how it ended. */
function wait(state: LSPClientState, budgetMs = WAIT_MS) {
	const startedAt = Date.now();
	const result: { outcome?: string; atMs?: number; count?: number } = {};
	void clientWaitForDiagnostics(state, FILE, budgetMs, {
		minVersion: state.evidence.diagnosticsVersion,
	}).then((outcome) => {
		result.outcome = outcome;
		result.atMs = Date.now() - startedAt;
		result.count = state.evidence.pushDiagnostics.get(KEY)?.length;
	});
	return result;
}

describe("#6050 an empty publish counts once the server analyzed the version", () => {
	beforeEach(async () => {
		await flushLatencyLog();
		clearLatencyLog();
		vi.useFakeTimers();
		resetDegradationLedger();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		resetDegradationLedger();
	});

	// #6122: the record side keys the marker under normalizeMapKey(uriToPath(uri))
	// and the wait under normalizeMapKey(filePath); the fixture's URIs must
	// survive that round trip on THIS host. The old hostless spelling did not on
	// Windows (Node's win32 fileURLToPath rejects it), which is the 183-red
	// cluster this fixture now derives away from. Red on the Windows lane for
	// the old fixture; the win32 arm is simulated by the probe quoted in the PR
	// body, which does not prove Windows here.
	it("the fixture's URIs key the marker record and the wait lookup to the paths they name", () => {
		expect(normalizeMapKey(uriToPath(URI))).toBe(KEY);
		expect(normalizeMapKey(uriToPath(OTHER_URI))).toBe(
			normalizeMapKey(OTHER_FILE),
		);
		expect(normalizeMapKey(uriToPath(OTHER_URI))).not.toBe(KEY);
	});

	it("is declared by fsharp and lean, and a command override keeps it", () => {
		// Recurrence: a marker on a server that never sends the notification
		// turns every clean file into a wait to the budget.
		expect(
			Object.entries(SERVER_DIAGNOSTIC_STRATEGIES)
				.filter(([, strategy]) => strategy.emptyUntilAnalyzed !== undefined)
				.map(([id, strategy]) => [id, strategy.emptyUntilAnalyzed]),
		).toEqual([
			["fsharp", "fsharp/documentAnalyzed"],
			["lean", "$/lean/fileProgress"],
		]);
		expect(getStrategy("fsharp", "override").emptyUntilAnalyzed).toBe(
			"fsharp/documentAnalyzed",
		);
	});

	// Every recorded run of every step that published: the wait ends on what the
	// server said last for that version, and never before the server said it.
	const steps = Object.entries(recorded.cells).flatMap(([cell, runs]) =>
		runs.flatMap((events, run) =>
			events.length > 0 ? [{ cell, run: run + 1, events }] : [],
		),
	);
	it("replays a trace of every file kind and touch, five runs a cell", () => {
		expect(Object.keys(recorded.cells).length).toBeGreaterThanOrEqual(34);
		for (const [cell, runs] of Object.entries(recorded.cells))
			expect(runs.length, cell).toBeGreaterThanOrEqual(5);
	});
	it.each(steps.filter(({ events }) => events.at(-2)?.publish === 0))(
		"$cell (run $run): reads clean once analyzed, not before and not at the budget",
		async ({ events }) => {
			const { state, publish, analyzed } = arm();
			const result = wait(state, 30_000);
			let now = 0;
			for (const event of events) {
				await vi.advanceTimersByTimeAsync(event.atMs - now);
				now = event.atMs;
				if (event.analyzed) analyzed();
				else publish(event.publish ?? 0);
			}
			await vi.advanceTimersByTimeAsync(QUIET_MS * 3);
			expect(result.outcome).toBe("answered");
			// A stale finding repeated before the check of a fixed script is a
			// finding, not a clean: only a gap past the quiet window lets it end
			// the wait, and that gap is the accepted residual of the PR body.
			const analyzedAt = events.at(-1)?.atMs ?? 0;
			if (events[0]?.publish === 0) {
				expect(result.count).toBe(0);
				expect(result.atMs).toBeGreaterThanOrEqual(analyzedAt);
				// The two quiet windows every push answer pays: the store's, the wait's.
				expect(result.atMs).toBeLessThanOrEqual(analyzedAt + QUIET_MS * 2);
			}
		},
	);
	it.each(steps.filter(({ events }) => (events.at(-2)?.publish ?? 0) > 0))(
		"$cell (run $run): reads the finding, never clean",
		async ({ events }) => {
			const { state, publish, analyzed } = arm();
			const result = wait(state, 30_000);
			let now = 0;
			for (const event of events) {
				await vi.advanceTimersByTimeAsync(event.atMs - now);
				now = event.atMs;
				if (event.analyzed) analyzed();
				else publish(event.publish ?? 0);
			}
			await vi.advanceTimersByTimeAsync(QUIET_MS * 3);
			expect(result.outcome).toBe("answered");
			expect(result.count).toBe(events.at(-2)?.publish);
		},
	);

	it("a check the server never finished reads unanswered, with one record a session", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		// The state before the fix read "answered" here: the false clean.
		const { state, publish } = arm();
		for (const _touch of [1, 2]) {
			const result = wait(state);
			publish(0);
			await vi.advanceTimersByTimeAsync(WAIT_MS);
			expect(result).toMatchObject({
				outcome: "deadline-expired",
				atMs: WAIT_MS,
			});
			expect(answer(state)).toBeUndefined();
			clearDiagnosticsForPath(state, KEY);
		}
		await flushLatencyLog();
		const durable = readNdjsonRows<{
			phase?: string;
			metadata?: { kind?: string; count?: number };
		}>(getLatencyLogPath());
		expect(durable.skipped).toBe(0);
		expect(
			durable.rows.filter(
				(row) => row.metadata?.kind === "lsp-empty-publish-not-analyzed",
			),
		).toEqual([
			expect.objectContaining({
				phase: "degradation_ledger",
				metadata: expect.objectContaining({
					kind: "lsp-empty-publish-not-analyzed",
					count: 1,
				}),
			}),
		]);
		const rows = getDegradationSummary().filter(
			(row) => row.kind === "lsp-empty-publish-not-analyzed",
		);
		expect(rows).toEqual([
			expect.objectContaining({
				count: 1,
				latestReasons: [expect.objectContaining({ subject: "fsharp" })],
			}),
		]);
	});

	it("a wait that ends with no publish at all records nothing", async () => {
		const { state } = arm();
		const result = wait(state);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		expect(result.outcome).toBe("deadline-expired");
		expect(
			getDegradationSummary().filter(
				(row) => row.kind === "lsp-empty-publish-not-analyzed",
			),
		).toEqual([]);
	});

	it.each([
		["an older version", (h: ReturnType<typeof arm>) => h.analyzed(2)],
		["a newer version", (h: ReturnType<typeof arm>) => h.analyzed(4)],
		["another file", (h: ReturnType<typeof arm>) => h.analyzed(3, OTHER_URI)],
		[
			"no version",
			(h: ReturnType<typeof arm>) =>
				h.handlers.get("fsharp/documentAnalyzed")?.({
					textDocument: { uri: URI },
				}),
		],
		[
			"no document",
			(h: ReturnType<typeof arm>) =>
				h.handlers.get("fsharp/documentAnalyzed")?.(undefined),
		],
	])(
		"a notification that names %s does not make the answer stand",
		async (_name, notify) => {
			const harness = arm("fsharp", 3);
			harness.publish(0);
			notify(harness);
			await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
			expect(answer(harness.state)).toBeUndefined();
			// The control: the right one does.
			harness.analyzed(3);
			expect(answer(harness.state)).toBe(0);
		},
	);

	it("a versionless empty publish is not confirmed by an analyzed version", async () => {
		// A notice cannot bind an empty publish that named no document version.
		const { state, handlers, analyzed } = arm();
		handlers.get("textDocument/publishDiagnostics")?.({
			uri: URI,
			diagnostics: [],
		});
		analyzed(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(answer(state)).toBeUndefined();
	});

	it("a notification that comes after the quiet window ends the wait at once", async () => {
		const { state, publish, analyzed } = arm();
		const result = wait(state);
		publish(0);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(result.outcome).toBeUndefined();
		analyzed();
		await vi.advanceTimersByTimeAsync(1);
		expect(result).toMatchObject({ outcome: "answered", count: 0 });
	});

	it("the early empty set does not stand while the real one is in its quiet window", async () => {
		// Recurrence: the notification follows the finding by 0 to 5 ms, so for
		// one quiet window the version is analyzed and the store still holds the
		// set from before the check.
		const { state, publish, analyzed } = arm();
		const result = wait(state, 1_000);
		publish(0);
		await vi.advanceTimersByTimeAsync(950);
		publish(1);
		analyzed();
		expect(answer(state)).toBeUndefined();
		await vi.advanceTimersByTimeAsync(50);
		expect(result.outcome).toBe("deadline-expired");
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(answer(state)).toBe(1);
		// The server did finish, so this is no unfinished check.
		expect(
			getDegradationSummary().filter(
				(row) => row.kind === "lsp-empty-publish-not-analyzed",
			),
		).toEqual([]);
	});

	it("an empty publish that follows a finding in its quiet window replaces it", async () => {
		// The fix of a script: the repeated old finding, then the real `[]`.
		const { state, publish, analyzed } = arm();
		publish(1);
		publish(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(answer(state)).toBeUndefined();
		analyzed();
		expect(answer(state)).toBe(0);
	});

	it("a new empty publish under an analyzed version awaits its own notification", async () => {
		// #4782's case: a dependency changed, so the server checks the script
		// again under the same version and publishes the early set again.
		const { state, publish, analyzed } = arm();
		publish(0);
		analyzed();
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(answer(state)).toBe(0);
		publish(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(answer(state)).toBeUndefined();
		publish(1);
		analyzed();
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(answer(state)).toBe(1);
	});

	it("a finding answers without the notification", async () => {
		const { state, publish } = arm();
		const result = wait(state);
		publish(1);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 3);
		expect(result).toMatchObject({ outcome: "answered", count: 1 });
	});

	it("a reopened document's early empty set awaits its own notification", async () => {
		// Recurrence: a reopen counts versions from 0 again, so a notice kept
		// from before the close would speak for the new content.
		const { state, publish, analyzed } = arm();
		publish(0);
		analyzed();
		clearDiagnosticsForPath(state, KEY);
		publish(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(answer(state)).toBeUndefined();
	});

	it("closing a document drops its analyzed marker and rejects a late notice", async () => {
		const harness = arm();
		harness.publish(0);
		harness.analyzed();
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		expect(harness.state.evidence.analyzedVersions?.get(KEY)).toBe(0);

		await closeDocument(harness.state, FILE);
		expect(harness.state.evidence.analyzedVersions?.has(KEY)).toBe(false);
		harness.analyzed();
		expect(harness.state.evidence.analyzedVersions?.has(KEY)).toBe(false);
	});

	// Recurrence: PR #6087 review (Greptile, CodeRabbit): a notice for a version
	// the client no longer holds stored a marker nothing would remove.
	it("a notice for an older version of an open document stores no marker", () => {
		const harness = arm("fsharp", 3);
		harness.analyzed(2);
		expect(harness.state.evidence.analyzedVersions?.has(KEY) ?? false).toBe(
			false,
		);
		harness.analyzed(3);
		expect(harness.state.evidence.analyzedVersions?.get(KEY)).toBe(3);
	});

	it("an analyzed notice for the open stored version answers the wait", async () => {
		const harness = arm("fsharp", 3);
		const result = wait(harness.state);
		harness.publish(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(result.outcome).toBeUndefined();
		harness.analyzed(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(result).toMatchObject({ outcome: "answered", count: 0 });
	});

	it.each(["php", "opengrep", "typescript", "gopls"])(
		"%s has no such notification and keeps its own rule for an empty publish",
		async (serverId) => {
			// php holds one publish per client and opengrep holds until its rules
			// load; both release on the next signal of their own. The others take
			// the first one.
			const { state, handlers, publish } = arm(serverId);
			expect(handlers.has("fsharp/documentAnalyzed")).toBe(false);
			publish(0);
			await vi.advanceTimersByTimeAsync(1_000);
			const holds = serverId === "php" || serverId === "opengrep";
			expect(state.evidence.pushDiagnostics.has(KEY)).toBe(!holds);
			handlers.get("semgrep/rulesRefreshed")?.(undefined);
			publish(0);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(state.evidence.pushDiagnostics.get(KEY)).toEqual([]);
			expect(answer(state)).toBe(0);
			expect(state.evidence.analyzedVersions).toBeUndefined();
		},
	);
});

const lean = JSON.parse(
	fs.readFileSync(
		new URL(
			"../../fixtures/lsp-wait-measurements/lean-6722.json",
			import.meta.url,
		),
		"utf8",
	),
) as {
	cells: Record<
		string,
		Array<
			Array<{
				atMs: number;
				version: number;
				publish?: number;
				processing?: number[][];
			}>
		>
	>;
};

/**
 * #6722: `lake serve` publishes `[]` while it is still processing the file.
 * pi-lens stored it and a cold write of a type error read "Lean 4 clean".
 * Replays every recorded run (lean-6722.json) through the production handlers.
 */
describe("#6722 an empty Lean publish counts once nothing is processing", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetDegradationLedger();
	});
	afterEach(() => {
		vi.useRealTimers();
		resetDegradationLedger();
	});

	const progress = (
		harness: ReturnType<typeof arm>,
		processing: number[][],
		version: number,
	) =>
		harness.handlers.get("$/lean/fileProgress")?.({
			textDocument: { uri: URI, version },
			processing,
		});

	const steps = Object.entries(lean.cells).flatMap(([cell, runs]) =>
		runs.map((events, run) => ({ cell, run: run + 1, events })),
	);

	it.each(steps)(
		"$cell (run $run): never stands empty before the check ends",
		async ({ events }) => {
			const version = events[0].version;
			const harness = arm("lean", version);
			const expected = events
				.filter((e) => e.publish !== undefined)
				.at(-1)?.publish;
			let now = 0;
			let checked = false;
			for (const event of events) {
				await vi.advanceTimersByTimeAsync(event.atMs - now);
				now = event.atMs;
				if (event.processing) {
					checked = event.processing.length === 0;
					progress(harness, event.processing, event.version);
				} else harness.publish(event.publish ?? 0);
				if (!checked) expect(answer(harness.state)).not.toBe(0);
			}
			await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
			expect(answer(harness.state)).toBe(expected);
		},
	);

	it("a finding stands while ranges are still processing", async () => {
		const harness = arm("lean", 1);
		progress(harness, [[0, 4]], 1);
		harness.publish(1);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(answer(harness.state)).toBe(1);
	});

	it("a new check under the same version holds the empty set again", async () => {
		// #4782's case: the server says it is processing before it publishes.
		const harness = arm("lean", 1);
		progress(harness, [], 1);
		harness.publish(0);
		await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
		expect(answer(harness.state)).toBe(0);
		progress(harness, [[0, 4]], 1);
		expect(answer(harness.state)).toBeUndefined();
	});

	it("a server that never sends the notice reads unanswered, never clean", async () => {
		const harness = arm("lean", 1);
		const result = wait(harness.state);
		harness.publish(0);
		await vi.advanceTimersByTimeAsync(WAIT_MS);
		expect(result.outcome).toBe("deadline-expired");
		expect(answer(harness.state)).toBeUndefined();
	});
});
